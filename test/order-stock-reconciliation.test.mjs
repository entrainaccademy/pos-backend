// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// Finding F-7 (Step 8.4.5): stock-versus-ledger reconciliation of ORDER CREATION under concurrency.
// The sale deduction used to apply an atomic $inc and then write an ABSOLUTE stock value read a moment earlier, overwriting any sale,
// rollback or restoration that landed in between. Every request here carries a synthetic id, and every database operation it performs
// is logged under that id, so each request's deduction, order insert, rollback and ledger rows can be reconciled one by one.
// The race is reproduced with controlled interleaving: a request is held at its first write to the product after its atomic
// deduction while another operation completes. Failed order creations caused by the separate order-number conflict (F-6) are
// expected and are NOT failures here: only the stock invariants are asserted. Synthetic data only; isolated replica set.
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5021;
const BASE_URL = `http://localhost:${PORT}/api`;
const A = 'shop_laban_01';
const B = 'shop_f7_b';

let allPassed = true;
const assert = (condition, message) => {
  if (condition) console.log(`  ✓ PASS: ${message}`);
  else {
    console.error(`  ✗ FAIL: ${message}`);
    allPassed = false;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pwd = () => `Rc!${crypto.randomBytes(9).toString('hex')}Zq`;
const tdb = (id) => mongoose.connection.getClient().db(`tenant_${id}`);
const close = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;

// ---- per-request tracing (test only): the request id travels in a header and is attached to the async context
const als = new AsyncLocalStorage();
const originalEmit = httpServer.emit.bind(httpServer);
httpServer.emit = function (event, req, ...rest) {
  if (event === 'request') {
    const id = req?.headers?.['x-diag-id'];
    if (id) return als.run(id, () => originalEmit(event, req, ...rest));
  }
  return originalEmit(event, req, ...rest);
};
const diag = { log: [], seq: 0, gate: null, product: null };
const rawStock = async () => (await tdb(A).collection('products').findOne({ name: diag.product }))?.stockQuantity;
const note = (entry) => diag.log.push({ n: (diag.seq += 1), rid: als.getStore() || '-', ...entry });
// an update that writes an absolute quantity without a history push: the stale write this finding is about
const isAbsoluteSaleWrite = (method, coll, args) => method === 'updateOne' && coll === 'products' && args[1]?.$set && 'stockQuantity' in args[1].$set && !args[1]?.$push;
const proto = mongoose.Collection.prototype;
for (const method of ['findOne', 'updateOne', 'insertOne', 'findOneAndUpdate']) {
  const original = proto[method];
  proto[method] = async function (...args) {
    const coll = this.name;
    const rid = als.getStore();
    if (rid && coll === 'products' && method === 'findOneAndUpdate') {
      const upd = args[1];
      const kind = Array.isArray(upd) ? 'rollback-credit' : upd?.$inc?.stockQuantity < 0 || upd?.$inc?.['variants.$.stockQuantity'] < 0 ? 'deduct-$inc' : 'other-fau';
      const res = await original.apply(this, args);
      note({ op: kind, applied: Boolean(res), resultingStock: res?.stockQuantity });
      return res;
    }
    if (rid && coll === 'products' && method === 'updateOne') {
      // the request's FIRST write to a product after its atomic deduction is the hold point (the absolute write in the old code)
      const g = diag.gate;
      if (g && g.active && g.only === rid) {
        g.active = false;
        g.reached();
        await g.released;
      }
      if (isAbsoluteSaleWrite(method, coll, args)) {
        const before = diag.product ? await rawStock() : undefined;
        note({ op: 'ABSOLUTE-$set', written: args[1].$set.stockQuantity, storedJustBefore: before, overwritesOtherChange: diag.product ? before !== args[1].$set.stockQuantity : undefined });
      }
      return original.apply(this, args);
    }
    if (rid && coll === 'orders' && method === 'insertOne') {
      try {
        const res = await original.apply(this, args);
        note({ op: 'order-insert', orderNumber: args[0]?.orderNumber, ok: true });
        return res;
      } catch (e) {
        note({ op: 'order-insert', orderNumber: args[0]?.orderNumber, ok: false, code: e?.code });
        throw e;
      }
    }
    if (rid && coll === 'inventorytransactions' && method === 'insertOne') {
      note({ op: 'ledger-row', type: args[0]?.transactionType, qty: args[0]?.quantityChanged, orderId: String(args[0]?.orderId || '') });
    }
    return original.apply(this, args);
  };
}
// Holds request `rid` at its first product write after its deduction, runs `duringFn`, then lets the held write proceed.
const holdAfterDeduction = async (rid, startFn, duringFn) => {
  let release;
  let reached;
  const released = new Promise((r) => (release = r));
  const reachedP = new Promise((r) => (reached = r));
  diag.gate = { active: true, only: rid, released, reached };
  const started = startFn();
  const hit = await Promise.race([reachedP.then(() => true), sleep(10000).then(() => false)]);
  const during = await duringFn();
  release();
  diag.gate = null;
  const result = await started;
  return { result, during, hit };
};

async function run() {
  console.log('\n=== ORDER-CREATION STOCK RECONCILIATION (finding F-7) ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));

  try {
    const api = async (method, route, { token, body, rid } = {}) => {
      const res = await fetch(`${BASE_URL}${route}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(rid ? { 'x-diag-id': rid } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* not json */
      }
      return { status: res.status, json, text };
    };
    const login = (email, password) => api('POST', '/auth/login', { body: { email, password } });
    const superTok = (await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD)).json.token;
    const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
    const bPw = pwd();
    await api('POST', '/superadmin/shops', { token: superTok, body: { shopId: B, name: 'F7 Shop B', branch: 'X', phone: '+91 90000 00066', email: 'f7_b@example.test', plan: 'Enterprise', adminName: 'F7 B Admin', adminEmail: 'f7_b@example.test', adminPassword: bPw } });
    const tokB = (await login('f7_b@example.test', bPw)).json.token;
    const email = `rc_cashier_${crypto.randomBytes(3).toString('hex')}@example.test`;
    const password = pwd();
    await api('POST', '/users', { token: tokA, body: { name: 'Rc cashier', email, password, role: 'cashier' } });
    const cashier = (await login(email, password)).json.token;

    const mkProduct = (token, body) => api('POST', '/products', { token, body: { category: 'Dessert', price: 100, trackStock: true, isAvailable: true, ...body } });
    for (const [n, s] of [['rc-A', 500], ['rc-B', 500], ['rc-L', 2], ['rc-Z', 1], ['rc-U', 1], ['rc-Q', 2], ['rc-M', 5], ['rc-T', 10], ['rc-T2', 10]]) await mkProduct(tokA, { name: n, stockQuantity: s });
    await mkProduct(tokA, { name: 'rc-Flour', stockQuantity: 5000, unit: 'g' });
    await mkProduct(tokA, { name: 'rc-Sauce', stockQuantity: 2000, unit: 'g' });
    await mkProduct(tokA, { name: 'rc-V', itemType: 'variants', stockQuantity: 60, variants: [{ name: 'Small', price: 100, stockQuantity: 30 }, { name: 'Large', price: 150, stockQuantity: 30 }] });
    await mkProduct(tokB, { name: 'rc-A', stockQuantity: 77 }); // same name in ANOTHER tenant
    const bProd = await tdb(B).collection('products').findOne({ name: 'rc-A' });
    const bBefore = { stock: bProd.stockQuantity, history: (bProd.stockHistory || []).length, ledger: await tdb(B).collection('inventorytransactions').countDocuments({}) };
    await tdb(A).collection('products').updateOne({ name: 'rc-M' }, { $set: { isAvailable: false } }); // disabled by hand
    const flour = await tdb(A).collection('products').findOne({ name: 'rc-Flour' });
    const sauce = await tdb(A).collection('products').findOne({ name: 'rc-Sauce' });
    const vProd = await tdb(A).collection('products').findOne({ name: 'rc-V' });
    const mkRecipe = async (dishName, ingredients) => {
      const r = await tdb(A).collection('recipes').insertOne({
        tenantId: A, dishName, normalizedName: dishName.toLowerCase(), category: 'Main Course', sellingPrice: 200, status: 'Active', isAvailable: true,
        ingredients: ingredients.map(([p, qty]) => ({ productId: p._id, ingredientName: p.name, quantity: qty, unit: 'g' })), calculatedCost: 0, createdBy: 'test', createdAt: new Date(), updatedAt: new Date(),
      });
      return String(r.insertedId);
    };
    const dish1 = await mkRecipe('rc-Dish1', [[flour, 200], [sauce, 50]]);
    const dish2 = await mkRecipe('rc-Dish2', [[flour, 100]]);

    const pdoc = (n) => tdb(A).collection('products').findOne({ name: n });
    const stock = async (n) => (await pdoc(n)).stockQuantity;
    const varState = async () => {
      const d = await pdoc('rc-V');
      const g = (v) => d.variants.find((x) => x.name === v).stockQuantity;
      return { small: g('Small'), large: g('Large'), total: d.stockQuantity };
    };
    const post = (items, rid) => {
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      return api('POST', '/orders', { token: cashier, rid, body: { serviceType: 'Takeaway', tableNumber: null, items: items.map((i) => ({ category: 'Dessert', total: i.price * i.quantity, ...i })), subtotal: total, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total, paymentMethod: 'Cash', cashTendered: total, changeDue: 0 } });
    };
    const std = (name, quantity = 1) => ({ name, price: 100, quantity });
    const variant = (v, quantity = 1) => ({ name: `rc-V - ${v}`, product: String(vProd._id), variantName: v, variant: v, price: 100, quantity });
    const dish = (name, recipeId, quantity = 1) => ({ name, recipeId, price: 200, quantity });
    const order = (name, rid, quantity = 1) => post([std(name, quantity)], rid);
    const refund = (o, name) => api('POST', `/orders/${o.json.data.orderNumber}/refund`, { token: tokA, body: { items: [{ name, quantity: 1 }], reason: 'f7 test' } });
    const cancelTx = (o) => api('POST', `/orders/${o.json.data.orderNumber}/cancel`, { token: tokA, body: { reason: 'f7 test' } });
    const ledgerSince = (re, mark) => tdb(A).collection('inventorytransactions').find({ ingredientName: { $regex: re }, createdAt: { $gte: mark } }).toArray();
    const signed = (rows) => rows.reduce((s, r) => s + Number(r.quantityChanged), 0);
    const created = (rs) => rs.filter((r) => r.status === 201).length;

    // ============================================================ [A] the original controlled interleaving
    console.log('\n[A] Two sales; the first one is held right after its atomic deduction while the second completes...');
    {
      diag.product = 'rc-A';
      diag.log = [];
      const start = await stock('rc-A');
      const mark = new Date();
      const r = await holdAfterDeduction('A-first', () => order('rc-A', 'A-first'), () => order('rc-A', 'A-second'));
      const final = await stock('rc-A');
      const rows = await ledgerSince('^rc-A$', mark);
      const mine = diag.log.filter((x) => x.rid === 'A-first');
      const credits = mine.filter((x) => x.op === 'rollback-credit' && x.applied).length;
      for (const e of diag.log.filter((x) => ['deduct-$inc', 'ABSOLUTE-$set', 'rollback-credit'].includes(x.op))) console.log(`INFO|[A] ${e.rid}: ${JSON.stringify(e)}`);
      const made = created([r.result, r.during]);
      console.log(`INFO|[A] start ${start}; first answered ${r.result.status}, second ${r.during.status}; final ${final}; signed ledger ${signed(rows)}; rollback credits of the first sale ${credits}`);
      assert(r.hit && r.during.status === 201, `Fixture: the first sale was held after its deduction while the second completed (first answered ${r.result.status}, second ${r.during.status})`);
      assert(r.result.status === 201 || credits === 1, 'A rejected first sale restored exactly its one confirmed deduction');
      assert(final === start - made, `Final stock = start - successful orders (${start} - ${made} = ${final})`);
      assert(signed(rows) === final - start, `The signed ledger total (${signed(rows)}) equals the actual stock change (${final - start})`);
      assert(diag.log.filter((x) => x.op === 'ABSOLUTE-$set' && x.overwritesOtherChange).length === 0, 'No stale absolute stock write overwrote the concurrent sale');
    }

    // ============================================================ [B] six simultaneous creations, reconciled request by request
    console.log('\n[B] Six simultaneous order creations, reconciled request by request...');
    {
      diag.product = 'rc-B';
      diag.log = [];
      const start = await stock('rc-B');
      const mark = new Date();
      const ids = Array.from({ length: 6 }, (_, i) => `B-${i + 1}`);
      const results = await Promise.all(ids.map((rid) => order('rc-B', rid)));
      const final = await stock('rc-B');
      const rows = await ledgerSince('^rc-B$', mark);
      let confirmedDeductions = 0;
      let rollbackCredits = 0;
      let overwrites = 0;
      let rollbacksWithoutDeduction = 0;
      let doubleRollbacks = 0;
      for (const [i, rid] of ids.entries()) {
        const mine = diag.log.filter((x) => x.rid === rid);
        const deducts = mine.filter((x) => x.op === 'deduct-$inc' && x.applied).length;
        const credits = mine.filter((x) => x.op === 'rollback-credit' && x.applied).length;
        const abs = mine.filter((x) => x.op === 'ABSOLUTE-$set');
        const ins = mine.find((x) => x.op === 'order-insert');
        confirmedDeductions += deducts;
        rollbackCredits += credits;
        overwrites += abs.filter((x) => x.overwritesOtherChange).length;
        if (credits > deducts) rollbacksWithoutDeduction += 1;
        if (credits > 1) doubleRollbacks += 1;
        console.log(`INFO|[B] ${rid}: HTTP ${results[i].status}; confirmed deduction(s) ${deducts}; absolute writes ${JSON.stringify(abs.map((x) => ({ wrote: x.written, storedJustBefore: x.storedJustBefore })))}; order insert ${ins ? (ins.ok ? 'ok ' + ins.orderNumber : 'REJECTED ' + ins.code + ' ' + ins.orderNumber) : 'none'}; rollback credits ${credits}`);
      }
      const made = created(results);
      const expected = start - confirmedDeductions + rollbackCredits;
      console.log(`INFO|[B] start ${start}; created ${made}, failed ${6 - made}; confirmed deductions ${confirmedDeductions}; rollback credits ${rollbackCredits}; expected final ${expected}; actual final ${final}; signed ledger ${signed(rows)}; absolute writes that overwrote another change: ${overwrites}`);
      assert(rollbacksWithoutDeduction === 0 && doubleRollbacks === 0, 'No failed request restored stock it never deducted, and none restored more than once');
      assert(confirmedDeductions - rollbackCredits === made, `Confirmed deductions - rollbacks = successful orders (${confirmedDeductions} - ${rollbackCredits} = ${made})`);
      assert(final === expected && final === start - made, `Final stock = start - confirmed deductions + rollbacks = start - successful orders (${final})`);
      assert(signed(rows) === final - start, `The signed ledger total (${signed(rows)}) equals the actual stock change (${final - start})`);
      assert(overwrites === 0, `No absolute stock write overwrote a concurrent change (${overwrites} did)`);
    }

    // ============================================================ [C] variants: aggregate and variant stock under a controlled interleaving
    console.log('\n[C] Variant sales: the second completes while the first is held right after its deduction...');
    {
      diag.product = 'rc-V';
      const v0 = await varState();
      const mark = new Date();
      const r = await holdAfterDeduction('C-first', () => post([variant('Small')], 'C-first'), () => post([variant('Small')], 'C-second'));
      const v1 = await varState();
      const made = created([r.result, r.during]);
      const rows = await ledgerSince('^rc-V - Small$', mark);
      console.log(`INFO|[C] Small ${v0.small} -> ${v1.small}, total ${v0.total} -> ${v1.total}; created ${made}; signed ledger ${signed(rows)}`);
      assert(r.hit && r.during.status === 201, 'Fixture: the first variant sale was held after its deduction while the second completed');
      assert(v1.small === v0.small - made && v1.total === v0.total - made, `Variant and aggregate stock both equal start - successful orders (${v1.small}, ${v1.total})`);
      assert(v1.total === v1.small + v1.large, `The aggregate (${v1.total}) still equals the sum of the variants (${v1.small} + ${v1.large})`);
      assert(signed(rows) === v1.small - v0.small, `The signed variant ledger total (${signed(rows)}) equals the actual variant stock change (${v1.small - v0.small})`);
    }
    {
      diag.product = 'rc-V';
      const v0 = await varState();
      const mark = new Date();
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => post([variant(i % 2 ? 'Large' : 'Small')], `C2-${i + 1}`)));
      const v1 = await varState();
      const madeSmall = created(results.filter((_, i) => i % 2 === 0));
      const madeLarge = created(results.filter((_, i) => i % 2 === 1));
      const rows = await ledgerSince('^rc-V - ', mark);
      console.log(`INFO|[C2] six simultaneous variant sales: Small ${v0.small} -> ${v1.small} (created ${madeSmall}), Large ${v0.large} -> ${v1.large} (created ${madeLarge}), total ${v0.total} -> ${v1.total}`);
      assert(v1.small === v0.small - madeSmall && v1.large === v0.large - madeLarge, 'Concurrent variant sales: each variant equals start - its successful orders');
      assert(v1.total === v0.total - madeSmall - madeLarge && v1.total === v1.small + v1.large, `The aggregate stays consistent with the variants (${v1.total} = ${v1.small} + ${v1.large})`);
      assert(signed(rows) === v1.total - v0.total, `The signed variant ledger (${signed(rows)}) equals the aggregate change (${v1.total - v0.total})`);
    }

    // ============================================================ [D] availability follows the CURRENT stock
    console.log('\n[D] A sale takes the last unit while a restoration lands; manual availability is respected...');
    {
      diag.product = 'rc-L';
      const rOrder = await order('rc-L', 'D-R'); // stock 2 -> 1
      const mark = new Date();
      const r = await holdAfterDeduction('D-A', () => order('rc-L', 'D-A'), () => refund(rOrder, 'rc-L')); // A takes the last unit (0), the refund restores 1
      const d = await pdoc('rc-L');
      const rows = await ledgerSince('^rc-L$', mark);
      console.log(`INFO|[D] after the last-unit sale and a concurrent refund: stock ${d.stockQuantity}, isAvailable ${d.isAvailable}; signed ledger ${signed(rows)}`);
      assert(r.hit && r.result.status === 201 && r.during.status === 200, 'Fixture: the last unit was sold while a refund restored one unit');
      assert(d.stockQuantity === 1 && d.isAvailable === true, `The replenished product is NOT marked unavailable from stale information (stock ${d.stockQuantity}, available ${d.isAvailable})`);
      assert(signed(rows) === d.stockQuantity - 1, `The ledger of the two operations (${signed(rows)}) equals the actual stock change (${d.stockQuantity} now, 1 before)`);
    }
    {
      diag.product = 'rc-Z';
      const sold = await order('rc-Z', 'D-Z');
      const d = await pdoc('rc-Z');
      assert(sold.status === 201 && d.stockQuantity === 0 && d.isAvailable === false, 'The existing rule is preserved: a product whose stock reaches 0 becomes unavailable');
      const m = await order('rc-M', 'D-M');
      const dm = await pdoc('rc-M');
      assert(m.status === 400 && dm.stockQuantity === 5 && dm.isAvailable === false, `A product disabled by hand stays disabled and is not sold or re-enabled (HTTP ${m.status})`);
    }

    // ============================================================ [E] stock eligibility under concurrency
    console.log('\n[E] Insufficient-stock protection under concurrency...');
    {
      diag.product = 'rc-U';
      const mark = new Date();
      const r = await holdAfterDeduction('E-A', () => order('rc-U', 'E-A'), () => order('rc-U', 'E-B')); // A holds the only unit (stock 0); B must be refused
      const final = await stock('rc-U');
      const rows = await ledgerSince('^rc-U$', mark);
      assert(r.hit && r.during.status === 400 && /insufficient/i.test(r.during.text) && r.result.status === 201, `Two sales competing for the last unit: one succeeds (${r.result.status}) and the other is refused as insufficient (${r.during.status})`);
      assert(final === 0 && signed(rows) === -1, `Stock never went negative (${final}) and the ledger shows exactly one deduction (${signed(rows)})`);
      const results = await Promise.all([order('rc-U', 'E-C'), order('rc-U', 'E-D')]); // nothing left: neither may succeed
      assert(results.every((x) => x.status >= 400) && (await stock('rc-U')) === 0, 'With no stock left, simultaneous sales are all refused and stock stays 0');
      const q0 = await stock('rc-Q');
      const big = await order('rc-Q', 'E-Q', 3);
      assert(big.status === 400 && (await stock('rc-Q')) === q0, `A sale for more than the available quantity is refused (${big.status}) and changes nothing`);
    }

    // ============================================================ [F] recipes sharing an ingredient
    console.log('\n[F] Concurrent recipe sales sharing an ingredient...');
    {
      diag.product = 'rc-Flour';
      const f0 = await stock('rc-Flour');
      const s0 = await stock('rc-Sauce');
      const mark = new Date();
      const specs = [dish('rc-Dish1', dish1), dish('rc-Dish2', dish2), dish('rc-Dish1', dish1), dish('rc-Dish2', dish2), dish('rc-Dish1', dish1), dish('rc-Dish2', dish2)];
      const results = await Promise.all(specs.map((s, i) => post([s], `F-${i + 1}`)));
      const made1 = created(results.filter((_, i) => specs[i].recipeId === dish1));
      const made2 = created(results.filter((_, i) => specs[i].recipeId === dish2));
      const f1 = await stock('rc-Flour');
      const s1 = await stock('rc-Sauce');
      const rows = await ledgerSince('^rc-Flour$', mark);
      console.log(`INFO|[F] created Dish1 ${made1}, Dish2 ${made2}; flour ${f0} -> ${f1}; sauce ${s0} -> ${s1}; signed flour ledger ${signed(rows)}`);
      assert(close(f1, f0 - 200 * made1 - 100 * made2) && close(s1, s0 - 50 * made1), 'Flour and sauce equal start - the ingredients of the successful orders only');
      assert(close(signed(rows), f1 - f0), `The signed flour ledger (${signed(rows)}) equals the actual flour change (${f1 - f0})`);
    }

    // ============================================================ [G] a sale racing a restoration and a transactional cancellation
    console.log('\n[G] A sale held after its deduction while a refund and a transactional cancellation complete...');
    {
      diag.product = 'rc-T2';
      const o1 = await order('rc-T2', 'G-R'); // 10 -> 9
      const t0 = await stock('rc-T2');
      const r = await holdAfterDeduction('G-A', () => order('rc-T2', 'G-A'), () => refund(o1, 'rc-T2')); // A deducts (8), refund +1 (9)
      const final = await stock('rc-T2');
      assert(r.hit && r.result.status === 201 && r.during.status === 200 && final === t0 - 1 + 1, `Sale racing a restoration: ${t0} - 1 sold + 1 restored = ${final}`);
    }
    {
      diag.product = 'rc-T';
      const o1 = await order('rc-T', 'G-C'); // 10 -> 9
      const t0 = await stock('rc-T');
      const r = await holdAfterDeduction('G-B', () => order('rc-T', 'G-B'), () => cancelTx(o1)); // B deducts (8), the committed cancellation +1 (9)
      const final = await stock('rc-T');
      assert(r.hit && r.result.status === 201 && r.during.status === 200 && final === t0 - 1 + 1, `Sale racing a transactional cancellation: ${t0} - 1 sold + 1 restored = ${final}`);
    }

    // ============================================================ [H] history, ledger and tenant isolation
    console.log('\n[H] History and ledger accuracy of the corrected deductions, and tenant isolation...');
    {
      let rowBad = 0;
      let unpaired = 0;
      let checked = 0;
      for (const n of ['rc-A', 'rc-B', 'rc-L', 'rc-Z', 'rc-U', 'rc-T', 'rc-T2', 'rc-Flour', 'rc-Sauce', 'rc-V']) {
        const hist = ((await pdoc(n)).stockHistory || []).filter((h) => ['Product Sale', 'Recipe Sale'].includes(h.type));
        const rows = await tdb(A).collection('inventorytransactions').find({ ingredientName: { $regex: `^${n}` }, transactionType: { $in: ['Product Sale', 'Recipe Sale'] } }).toArray();
        for (const r of rows) {
          checked += 1;
          if (!close(r.previousStock + r.quantityChanged, r.remainingStock) || r.tenantId !== A || !r.orderId) rowBad += 1;
          if (!hist.some((h) => close(h.previousStock, r.previousStock) && close(h.newStock, r.remainingStock))) unpaired += 1;
        }
      }
      assert(rowBad === 0, `Every sale ledger row has previous + signed change = remaining, the tenant and the order reference (${rowBad} bad of ${checked})`);
      assert(unpaired === 0, `Every sale ledger row has a history entry with identical previous and resulting quantities (${unpaired} unpaired of ${checked})`);
      const b = await tdb(B).collection('products').findOne({ name: 'rc-A' });
      assert(b.stockQuantity === bBefore.stock && (b.stockHistory || []).length === bBefore.history && (await tdb(B).collection('inventorytransactions').countDocuments({})) === bBefore.ledger, `Tenant isolation: the same-named product of another tenant was never touched (stock ${bBefore.stock})`);
    }

    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> ORDER-CREATION STOCK RECONCILIATION PASSED <<<' : '>>> ORDER-CREATION STOCK RECONCILIATION FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    diag.gate = null;
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Reconciliation harness error:', err);
  process.exit(1);
});
