// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// Step 8.4.5B.1 — finding F-8: ADD-ITEMS as one database transaction.
// The old route deducted stock and THEN saved the order. When requests raced, the losers' saves failed (HTTP 500) after their stock
// had been deducted, and nothing gave it back: in the audit, four simultaneous valid additions deducted four units but only one
// addition was stored (three units of inventory lost, with stock and ledger agreeing with each other). Stock-versus-ledger agreement
// is therefore NOT enough here: every scenario also reconciles the PERSISTED ORDER (item quantities and KOT records) against the stock.
// Synthetic data only; isolated single-node replica set. Fault injection is simulated (it is NOT a process-kill test).
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5023;
const BASE_URL = `http://localhost:${PORT}/api`;
const A = 'shop_laban_01';
const B = 'shop_f8_b';

let allPassed = true;
const assert = (condition, message) => {
  if (condition) console.log(`  ✓ PASS: ${message}`);
  else {
    console.error(`  ✗ FAIL: ${message}`);
    allPassed = false;
  }
};
const info = (m) => console.log(`INFO|${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pwd = () => `Ad!${crypto.randomBytes(9).toString('hex')}Zq`;
const client = () => mongoose.connection.getClient();
const tdb = (id) => client().db(`tenant_${id}`);
const round2 = (n) => Math.round(n * 100) / 100;

const api = async (method, route, { token, body, signal } = {}) => {
  const res = await fetch(`${BASE_URL}${route}`, {
    method,
    signal,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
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

// ------------------------------------------------------------------------------------------- instrumentation (test only)
const proto = mongoose.Collection.prototype;
const trace = { on: false, ops: [] };
const inject = { plan: null };
for (const method of ['findOne', 'find', 'updateOne', 'updateMany', 'insertOne', 'insertMany', 'findOneAndUpdate']) {
  const original = proto[method];
  proto[method] = function (...args) {
    if (trace.on) trace.ops.push({ method, coll: this.name, session: args.some((a) => a && typeof a === 'object' && !Array.isArray(a) && Boolean(a.session)) });
    const p = inject.plan;
    if (p && p.method === method && p.coll === this.name) {
      p.seen += 1;
      if (p.seen === p.nth) {
        p.fired = true;
        return Promise.reject(p.error());
      }
    }
    return original.apply(this, args);
  };
}
const injectOnce = (spec) => (inject.plan = { nth: 1, seen: 0, fired: false, error: () => new Error('injected failure'), ...spec });
const clearInject = () => {
  const p = inject.plan;
  inject.plan = null;
  return p;
};
const transientError = () => {
  const e = new mongoose.mongo.MongoServerError({ message: 'injected write conflict', code: 112 });
  e.addErrorLabel('TransientTransactionError');
  return e;
};
const failPoint = (mode, data) => client().db('admin').command({ configureFailPoint: 'failCommand', mode, ...(data ? { data } : {}) });

function wsConnect(token) {
  return new Promise((resolve) => {
    const events = [];
    const ws = new WebSocket(`ws://localhost:${PORT}/socket.io/?EIO=4&transport=websocket`);
    const state = { connected: false, events, ws };
    const timer = setTimeout(() => resolve(state), 4000);
    ws.onmessage = (m) => {
      const d = String(m.data);
      if (d.startsWith('0')) ws.send(`40${JSON.stringify({ token })}`);
      else if (d === '2') ws.send('3');
      else if (d.startsWith('40')) {
        state.connected = true;
        setTimeout(() => {
          clearTimeout(timer);
          resolve(state);
        }, 200);
      } else if (d.startsWith('42')) {
        try {
          events.push(JSON.parse(d.slice(2)));
        } catch {
          /* ignore */
        }
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      resolve(state);
    };
  });
}

async function run() {
  console.log('\n=== TRANSACTIONAL ADD-ITEMS (finding F-8) ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));

  try {
    const topology = await client().db('admin').command({ hello: 1 });
    assert(Boolean(topology.setName) && topology.isWritablePrimary === true, `Fixture: the isolated database is a single-node replica set (${topology.setName})`);

    const superTok = (await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD)).json.token;
    const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
    const bPw = pwd();
    await api('POST', '/superadmin/shops', { token: superTok, body: { shopId: B, name: 'F8 Shop B', branch: 'X', phone: '+91 90000 00068', email: 'f8_b@example.test', plan: 'Enterprise', adminName: 'F8 B Admin', adminEmail: 'f8_b@example.test', adminPassword: bPw } });
    const tokBAdmin = (await login('f8_b@example.test', bPw)).json.token;
    const mkStaff = async (admin, role, tag) => {
      const email = `f8_${tag}_${crypto.randomBytes(3).toString('hex')}@example.test`;
      const password = pwd();
      await api('POST', '/users', { token: admin, body: { name: `F8 ${tag}`, email, password, role } });
      return (await login(email, password)).json.token;
    };
    const staff = [await mkStaff(tokA, 'cashier', 'c1'), await mkStaff(tokA, 'cashier', 'c2'), await mkStaff(tokA, 'cashier', 'c3'), await mkStaff(tokA, 'waiter', 'w1')];
    const cashierA = staff[0];
    const cashierB = await mkStaff(tokBAdmin, 'cashier', 'bc');

    // ----------------------------------------------------------------------------------------------- fixtures
    const mkProduct = (token, body) => api('POST', '/products', { token, body: { category: 'Dessert', price: 100, trackStock: true, isAvailable: true, ...body } });
    for (const n of ['f8-Base', 'f8-A', 'f8-B', 'f8-C', 'f8-D', 'f8-E', 'f8-F', 'f8-G', 'f8-H', 'f8-J']) await mkProduct(tokA, { name: n, stockQuantity: 200 });
    await mkProduct(tokA, { name: 'f8-Last', stockQuantity: 3 });
    await mkProduct(tokA, { name: 'f8-Flour', stockQuantity: 5000, unit: 'g' });
    await mkProduct(tokA, { name: 'f8-Sauce', stockQuantity: 2000, unit: 'g' });
    await mkProduct(tokA, { name: 'f8-V', itemType: 'variants', stockQuantity: 200, variants: [{ name: 'Small', price: 100, stockQuantity: 100 }, { name: 'Large', price: 150, stockQuantity: 100 }] });
    await mkProduct(tokBAdmin, { name: 'f8-A', stockQuantity: 200 });
    await mkProduct(tokBAdmin, { name: 'f8-Base', stockQuantity: 200 });
    const pdoc = (n, db = A) => tdb(db).collection('products').findOne({ name: n });
    const flour = await pdoc('f8-Flour');
    const sauce = await pdoc('f8-Sauce');
    const vProd = await pdoc('f8-V');
    const mkRecipe = async (dishName, ings) => {
      const r = await tdb(A).collection('recipes').insertOne({
        tenantId: A, dishName, normalizedName: dishName.toLowerCase(), category: 'Main Course', sellingPrice: 200, status: 'Active', isAvailable: true,
        ingredients: ings.map(([p, qty]) => ({ productId: p._id, ingredientName: p.name, quantity: qty, unit: 'g' })), calculatedCost: 0, createdBy: 'test', createdAt: new Date(), updatedAt: new Date(),
      });
      return String(r.insertedId);
    };
    const dish1 = await mkRecipe('f8-Dish1', [[flour, 100], [sauce, 20]]);
    const dish2 = await mkRecipe('f8-Dish2', [[flour, 50]]);
    let tableSeq = 0;
    const mkTable = async (token = tokA) => {
      const name = `f8-T${(tableSeq += 1)}`;
      await api('POST', '/tables', { token, body: { name, section: 'Main', capacity: 4 } });
      return tdb(token === tokBAdmin ? B : A).collection('restauranttables').findOne({ name });
    };

    const stock = async (n, db = A) => (await pdoc(n, db)).stockQuantity;
    const line = (i) => ({ category: 'Dessert', total: i.price * i.quantity, ...i });
    const std = (name, quantity = 1) => ({ name, price: 100, quantity });
    const variant = (v, quantity = 1) => ({ name: `f8-V - ${v}`, product: String(vProd._id), variantName: v, variant: v, price: v === 'Large' ? 150 : 100, quantity });
    const dish = (name, recipeId, quantity = 1) => ({ name, recipeId, itemType: 'recipe', price: 200, quantity });
    const openOrder = async (items, { token = cashierA, db = A, adminTok = tokA } = {}) => {
      const t = await mkTable(adminTok);
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      const r = await api('POST', '/orders', { token, body: { serviceType: 'Dine in', tableId: String(t._id), tableNumber: t.name, items: items.map(line), subtotal: total, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total, paymentMethod: 'Pending' } });
      if (r.status !== 201) throw new Error(`fixture order failed: ${r.status} ${r.text}`);
      return { orderNumber: r.json.data.orderNumber, id: String(r.json.data._id), table: t, db };
    };
    const addItems = (token, order, items, rid) => api('POST', `/orders/${order.orderNumber}/add-items`, { token, body: { items: items.map(line), kitchenNotes: rid ? `n-${rid}` : '' } });
    const orderDoc = (order) => tdb(order.db || A).collection('orders').findOne({ orderNumber: order.orderNumber });
    const qtyOf = (doc, name) => (doc.items || []).filter((i) => i.name === name).reduce((s, i) => s + i.quantity, 0);
    const ledger = (re, since, db = A) => tdb(db).collection('inventorytransactions').find({ ingredientName: { $regex: re }, createdAt: { $gte: since } }).toArray();
    const signed = (rows) => rows.reduce((s, r) => s + Number(r.quantityChanged), 0);
    const ok = (rs) => rs.filter((r) => r.status === 200);
    const summary = (rs) => rs.map((r) => r.status).join(',');
    const kotNums = (doc) => (doc.kotRecords || []).map((k) => k.kotNumber);
    const historySince = async (n, since, db = A) => ((await pdoc(n, db)).stockHistory || []).filter((h) => new Date(h.createdAt) >= since);
    const expectedTotals = (doc) => {
      const sub = (doc.items || []).reduce((s, i) => s + i.price * i.quantity, 0);
      let disc = Number(doc.discount || 0);
      if (Number(doc.discountPercent || 0) > 0) disc = (sub * Number(doc.discountPercent)) / 100;
      disc = Math.min(sub, Math.max(0, disc));
      const taxable = Math.max(0, sub - disc);
      let tax = 0;
      let total = Math.round(taxable);
      if (doc.gstEnabled !== false && Number(doc.taxRate) > 0) {
        if (doc.taxPricingType === 'inclusive') tax = round2(taxable - taxable / (1 + doc.taxRate / 100));
        else {
          tax = round2((taxable * doc.taxRate) / 100);
          total = Math.round(taxable + tax);
        }
      }
      return { subtotal: round2(sub), tax, total };
    };
    const totalsOk = (doc) => {
      const e = expectedTotals(doc);
      return doc.subtotal === e.subtotal && doc.tax === e.tax && doc.total === e.total;
    };
    // the complete reconciliation of one standard product: stock, ledger, history and the PERSISTED order all agree
    const reconcile = async (label, { product, start, order, baseQty, mark, db = A }) => {
      const doc = await orderDoc(order);
      const now = await stock(product, db);
      const persisted = qtyOf(doc, product) - baseQty;
      const rows = await ledger(new RegExp(`^${product}$`), mark, db);
      const hist = await historySince(product, mark, db);
      assert(start - now === persisted, `${label}: units deducted from stock (${start - now}) = units persisted on the order (${persisted})`);
      assert(signed(rows) === now - start, `${label}: the signed ledger (${signed(rows)}) equals the stock change (${now - start})`);
      assert(rows.every((r) => Math.abs(r.previousStock + r.quantityChanged - r.remainingStock) < 1e-6) && new Set(rows.map((r) => r.previousStock)).size === rows.length, `${label}: every ledger row is internally consistent and no two deductions saw the same previous stock`);
      assert(hist.length === rows.length && hist.every((h) => Math.abs(h.previousStock + h.quantity - h.newStock) < 1e-6), `${label}: the stock history has one accurate entry per ledger row (${hist.length} vs ${rows.length})`);
      return { doc, persisted, rows };
    };
    const events = (ws, order, type) => ws.events.filter((e) => e[0] === type && (e[1]?.order?.orderNumber === order.orderNumber || e[1]?.order?.orderId === order.id)).length;
    const ws = await wsConnect(tokA);
    assert(ws.connected, 'Fixture: a realtime client for the shop is connected');

    // ============================================================ [1] the original F-8 scenario
    console.log('\n[1] Four simultaneous valid additions to one order (the original F-8 scenario)...');
    {
      const order = await openOrder([std('f8-Base')]);
      const start = await stock('f8-A');
      const mark = new Date();
      const k0 = events(ws, order, 'kot:created');
      const rs = await Promise.all(staff.map((t, i) => addItems(t, order, [std('f8-A')], `A${i}`)));
      await sleep(400);
      info(`[1] statuses ${summary(rs)}`);
      assert(ok(rs).length === 4, `All four legitimate additions succeed (${summary(rs)})`);
      const { doc } = await reconcile('[1]', { product: 'f8-A', start, order, baseQty: 0, mark });
      const nums = kotNums(doc);
      assert(nums.length === 1 + ok(rs).length && new Set(nums).size === nums.length, `One KOT record per successful addition and all KOT numbers are distinct (${nums.join(', ')})`);
      assert(nums.every((n, i) => n === `KOT-${order.orderNumber}-${i + 1}`), 'The KOT numbers keep the format KOT-<orderNumber>-<sequence> and are sequential');
      assert(totalsOk(doc), `Subtotal, tax and total equal the recalculation from the stored items (${doc.subtotal} / ${doc.tax} / ${doc.total})`);
      assert(events(ws, order, 'kot:created') - k0 === ok(rs).length, `Exactly one KOT event per committed addition (${events(ws, order, 'kot:created') - k0})`);
      assert(rs.every((r) => r.status !== 200 || (r.json?.newKot?.kotNumber && r.json?.data?.orderNumber === order.orderNumber)), 'The API response format is unchanged (success, message, data, newKot)');
    }

    // ============================================================ [2] higher concurrency
    console.log('\n[2] Twelve simultaneous additions (sufficient stock)...');
    {
      const order = await openOrder([std('f8-Base')]);
      const start = await stock('f8-B');
      const mark = new Date();
      const k0 = events(ws, order, 'kot:created');
      const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => addItems(staff[i % 4], order, [std('f8-B')], `B${i}`)));
      await sleep(500);
      info(`[2] statuses ${summary(rs)}`);
      const { doc } = await reconcile('[2]', { product: 'f8-B', start, order, baseQty: 0, mark });
      assert(ok(rs).length === 12, `All twelve succeed through bounded transaction retries (${ok(rs).length} of 12)`);
      assert(rs.every((r) => r.status === 200 || (r.status >= 400 && r.status < 500) || r.status === 503), 'Any request that does not succeed fails with a clean client/503 response, never a 500');
      const nums = kotNums(doc);
      assert(nums.length === 1 + ok(rs).length && new Set(nums).size === nums.length, `KOT records match successes and are unique (${nums.length} records)`);
      assert(events(ws, order, 'kot:created') - k0 === ok(rs).length, `No event was duplicated by retries (${events(ws, order, 'kot:created') - k0} events for ${ok(rs).length} commits)`);
      assert(totalsOk(doc), 'The totals equal the recalculation from the stored items');
    }

    // ============================================================ [3] last units
    console.log('\n[3] Six simultaneous additions of a product with only 3 units left...');
    {
      const order = await openOrder([std('f8-Base')]);
      const start = await stock('f8-Last');
      const mark = new Date();
      const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => addItems(staff[i % 4], order, [std('f8-Last')], `L${i}`)));
      info(`[3] statuses ${summary(rs)}`);
      const { doc } = await reconcile('[3]', { product: 'f8-Last', start, order, baseQty: 0, mark });
      const rejected = rs.filter((r) => r.status !== 200);
      assert(ok(rs).length === 3 && rejected.length === 3, `Exactly the 3 available units are sold (${ok(rs).length} succeeded, ${rejected.length} rejected)`);
      info(`[3] rejection messages: ${[...new Set(rejected.map((r) => r.json?.error))].join(' | ')}`);
      assert(rejected.every((r) => r.status === 400 && /insufficient|not available for sale/i.test(r.json?.error || '')), 'The rejected requests are clean 400 answers (insufficient stock, or the product already marked unavailable by the last sale)');
      const p = await pdoc('f8-Last');
      assert(p.stockQuantity === 0 && p.isAvailable === false, `Stock is exactly 0 (never negative) and the product is marked unavailable (${p.stockQuantity}, ${p.isAvailable})`);
      assert(kotNums(doc).length === 1 + 3, `Rejected requests left no KOT record (${kotNums(doc).length} records)`);
    }

    // ============================================================ [4] variants
    console.log('\n[4] Six simultaneous variant additions...');
    {
      const order = await openOrder([std('f8-Base')]);
      const v0 = await pdoc('f8-V');
      const sm0 = v0.variants.find((v) => v.name === 'Small').stockQuantity;
      const lg0 = v0.variants.find((v) => v.name === 'Large').stockQuantity;
      const rs = await Promise.all(['Small', 'Large', 'Small', 'Large', 'Small', 'Large'].map((v, i) => addItems(staff[i % 4], order, [variant(v)], `V${i}`)));
      const v1 = await pdoc('f8-V');
      const doc = await orderDoc(order);
      const sm1 = v1.variants.find((v) => v.name === 'Small').stockQuantity;
      const lg1 = v1.variants.find((v) => v.name === 'Large').stockQuantity;
      info(`[4] statuses ${summary(rs)}; Small ${sm0}->${sm1}; Large ${lg0}->${lg1}; aggregate ${v1.stockQuantity}`);
      assert(ok(rs).length === 6, `All six variant additions succeed (${summary(rs)})`);
      assert(sm0 - sm1 === qtyOf(doc, 'f8-V - Small') && lg0 - lg1 === qtyOf(doc, 'f8-V - Large'), `Each variant's deduction equals its persisted quantity (Small ${sm0 - sm1}, Large ${lg0 - lg1})`);
      assert(v1.stockQuantity === sm1 + lg1, `The aggregate stock (${v1.stockQuantity}) equals the sum of the variants (${sm1 + lg1})`);
      assert(totalsOk(doc), 'Totals with mixed variant prices equal the recalculation from the stored items');
    }

    // ============================================================ [5] shared recipe ingredients
    console.log('\n[5] Six simultaneous recipe additions sharing one ingredient...');
    {
      const order = await openOrder([std('f8-Base')]);
      const f0 = await stock('f8-Flour');
      const s0 = await stock('f8-Sauce');
      const mark = new Date();
      const rs = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => addItems(staff[i % 4], order, [i % 2 ? dish('f8-Dish2', dish2) : dish('f8-Dish1', dish1)], `R${i}`)));
      const doc = await orderDoc(order);
      const f1 = await stock('f8-Flour');
      const s1 = await stock('f8-Sauce');
      const d1 = qtyOf(doc, 'f8-Dish1');
      const d2 = qtyOf(doc, 'f8-Dish2');
      info(`[5] statuses ${summary(rs)}; persisted dishes ${d1}/${d2}; flour ${f0}->${f1}; sauce ${s0}->${s1}`);
      assert(ok(rs).length === 6, `All six recipe additions succeed (${summary(rs)})`);
      assert(f0 - f1 === d1 * 100 + d2 * 50 && s0 - s1 === d1 * 20, `Ingredient deductions equal the persisted dishes' recipes (flour ${f0 - f1} = ${d1 * 100 + d2 * 50}, sauce ${s0 - s1} = ${d1 * 20})`);
      assert(signed(await ledger(/^f8-Flour$/, mark)) === f1 - f0 && signed(await ledger(/^f8-Sauce$/, mark)) === s1 - s0, 'The ledgers equal the ingredient stock changes');
    }

    // ============================================================ [6] two tenants at the same instant
    console.log('\n[6] Additions to an order in each of two tenants at the same instant...');
    {
      const orderA = await openOrder([std('f8-Base')]);
      const orderB = await openOrder([std('f8-Base')], { token: cashierB, db: B, adminTok: tokBAdmin });
      const a0 = await stock('f8-A'); const bA0 = await stock('f8-A', B);
      const markA = new Date();
      const rs = await Promise.all([
        addItems(staff[0], orderA, [std('f8-A')]), addItems(cashierB, orderB, [std('f8-A')]),
        addItems(staff[1], orderA, [std('f8-A')]), addItems(cashierB, orderB, [std('f8-A')]),
        addItems(staff[2], orderA, [std('f8-A')]), addItems(cashierB, orderB, [std('f8-A')]),
      ]);
      const docA = await orderDoc(orderA);
      const docB = await orderDoc(orderB);
      info(`[6] statuses ${summary(rs)}`);
      assert(ok(rs).length === 6, 'All six additions succeed across the two tenants');
      assert(a0 - (await stock('f8-A')) === 3 && qtyOf(docA, 'f8-A') === 3, 'Tenant A: three units deducted and three persisted');
      assert(bA0 - (await stock('f8-A', B)) === 3 && qtyOf(docB, 'f8-A') === 3, 'Tenant B: its own same-named product lost exactly its own three units');
      assert(signed(await ledger(/^f8-A$/, markA, B)) === -3 && signed(await ledger(/^f8-A$/, markA, A)) === -3, 'Each tenant\'s ledger holds only its own rows');
    }

    // ============================================================ [7] session propagation
    console.log('\n[7] Session propagation: every database operation of one addition carries the transaction session...');
    {
      const order = await openOrder([std('f8-Base')]);
      trace.ops = [];
      trace.on = true;
      const r = await addItems(staff[0], order, [dish('f8-Dish1', dish1)], 'S');
      trace.on = false;
      const ops = trace.ops.filter((o) => ['products', 'orders', 'recipes', 'inventorytransactions'].includes(o.coll));
      const outside = ops.filter((o) => !o.session);
      info(`[7] ${ops.length} operations on products/orders/recipes/ledger; ${outside.length} without a session: ${outside.map((o) => `${o.method}:${o.coll}`).join(', ') || '-'}`);
      assert(r.status === 200 && ops.length >= 8, `A recipe addition performs the expected reads and writes (${ops.length} operations)`);
      assert(outside.length === 0, 'No product, recipe, order or ledger operation ran outside the transaction session');
      assert(['findOne', 'findOneAndUpdate', 'updateOne', 'insertOne'].every((m) => ops.some((o) => o.method === m)), 'Reads, atomic stock updates, history writes and ledger inserts are all among the traced operations');
    }

    // ============================================================ [8] KOT history is preserved
    console.log('\n[8] Existing KOT records stay intact...');
    {
      const order = await openOrder([std('f8-Base', 2)]);
      const before = await orderDoc(order);
      await Promise.all([addItems(staff[0], order, [std('f8-C')]), addItems(staff[1], order, [std('f8-C')])]);
      const after = await orderDoc(order);
      const first0 = JSON.stringify({ n: before.kotRecords[0].kotNumber, i: before.kotRecords[0].items.map((i) => [i.name, i.quantity]), t: new Date(before.kotRecords[0].printedAt).getTime() });
      const first1 = JSON.stringify({ n: after.kotRecords[0].kotNumber, i: after.kotRecords[0].items.map((i) => [i.name, i.quantity]), t: new Date(after.kotRecords[0].printedAt).getTime() });
      assert(first0 === first1, 'The original KOT record is byte-for-byte unchanged');
      assert(after.kotRecords.slice(1).every((k) => k.items.length === 1 && k.items[0].name === 'f8-C' && k.items[0].quantity === 1), 'Each new KOT lists exactly the items of its own addition');
      assert(after.paymentMethod === before.paymentMethod && after.paymentStatus === before.paymentStatus && after.orderStatus === before.orderStatus && after.tableId === before.tableId, 'Payment fields, status and table assignment are unchanged by additions');
    }

    // ============================================================ [9] races with other order operations
    console.log('\n[9] Additions racing with cancellation, refund, bill settlement, status change and table transfer/merge...');
    {
      // full cancellation
      const order = await openOrder([std('f8-Base', 2)]);
      const base0 = await stock('f8-D') + 0;
      const start = await stock('f8-Base');
      const mark = new Date();
      const rs = await Promise.all([
        api('POST', `/orders/${order.orderNumber}/cancel`, { token: tokA, body: { reason: 'f8 race' } }),
        addItems(staff[0], order, [std('f8-D')]), addItems(staff[1], order, [std('f8-D')]), addItems(staff[2], order, [std('f8-D')]),
      ]);
      const doc = await orderDoc(order);
      info(`[9a] cancel ${rs[0].status}; adds ${summary(rs.slice(1))}; order ${doc.orderStatus}`);
      assert(rs[0].status === 200 && doc.orderStatus === 'CANCELLED', 'The cancellation succeeded');
      assert(rs.slice(1).every((r) => r.status === 200 || r.status === 400), `Each racing addition either committed before the cancellation or was refused as ineligible (${summary(rs.slice(1))})`);
      assert((await stock('f8-D')) === base0 && (await stock('f8-Base')) === start + 2, `Everything the cancelled order held was restored, including additions that committed first (f8-D ${await stock('f8-D')} vs ${base0})`);
      assert(Math.abs(signed(await ledger(/^f8-D$/, mark))) < 1e-9, 'The f8-D ledger nets to zero after the race');

      // the same race with the additions dispatched first
      {
        const oA = await openOrder([std('f8-Base', 2)]);
        const dStart = await stock('f8-D');
        const bStart = await stock('f8-Base');
        const markA = new Date();
        const adds = [0, 1, 2].map((i) => addItems(staff[i], oA, [std('f8-D')]));
        await sleep(5);
        const cancelP = api('POST', `/orders/${oA.orderNumber}/cancel`, { token: tokA, body: { reason: 'f8 race 2' } });
        const rsA = await Promise.all([cancelP, ...adds]);
        const docA = await orderDoc(oA);
        info(`[9a2] cancel ${rsA[0].status}; adds ${summary(rsA.slice(1))}; order ${docA.orderStatus}; f8-D quantity on the cancelled order ${qtyOf(docA, 'f8-D')}`);
        assert(rsA[0].status === 200 && docA.orderStatus === 'CANCELLED', 'The cancellation succeeded (additions dispatched first)');
        assert(rsA.slice(1).every((r) => r.status === 200 || r.status === 400), `Each addition committed before the cancellation or was refused cleanly (${summary(rsA.slice(1))})`);
        assert((await stock('f8-D')) === dStart && (await stock('f8-Base')) === bStart + 2 && Math.abs(signed(await ledger(/^f8-D$/, markA))) < 1e-9, 'Whatever interleaving occurred, all stock (including committed additions) was restored and the f8-D ledger nets to zero');
      }

      // partial refund
      const o2 = await openOrder([std('f8-Base', 3)]);
      const d0 = await stock('f8-E');
      const rs2 = await Promise.all([
        api('POST', `/orders/${o2.orderNumber}/refund`, { token: tokA, body: { items: [{ name: 'f8-Base', quantity: 1 }], reason: 'f8 race' } }),
        addItems(staff[0], o2, [std('f8-E')]), addItems(staff[1], o2, [std('f8-E')]),
      ]);
      const doc2 = await orderDoc(o2);
      info(`[9b] refund ${rs2[0].status} ${rs2[0].status >= 500 ? rs2[0].text.slice(0, 120) : ''}; adds ${summary(rs2.slice(1))}`);
      const addOk = ok(rs2.slice(1)).length;
      assert(d0 - (await stock('f8-E')) === qtyOf(doc2, 'f8-E') && qtyOf(doc2, 'f8-E') === addOk, `Refund race: units of f8-E deducted (${d0 - (await stock('f8-E'))}) = persisted (${qtyOf(doc2, 'f8-E')}) = successful additions (${addOk})`);
      assert(rs2[0].status === 200 || rs2[0].status === 409 || rs2[0].status === 400, `The refund answered cleanly (${rs2[0].status})`);

      // bill settlement (counter bill) racing with additions
      const o3 = await openOrder([std('f8-Base')]);
      const s0 = await stock('f8-F');
      const rs3 = await Promise.all([
        api('POST', `/orders/${o3.orderNumber}/settle`, { token: cashierA, body: { paymentMethod: 'Cash', cashTendered: 5000, changeDue: 0 } }),
        addItems(staff[1], o3, [std('f8-F')]), addItems(staff[2], o3, [std('f8-F')]),
      ]);
      const doc3 = await orderDoc(o3);
      info(`[9c] settle ${rs3[0].status} ${rs3[0].status >= 500 ? rs3[0].text.slice(0, 120) : ''}; adds ${summary(rs3.slice(1))}; order ${doc3.paymentStatus}/${doc3.orderStatus}`);
      assert(s0 - (await stock('f8-F')) === qtyOf(doc3, 'f8-F') && qtyOf(doc3, 'f8-F') === ok(rs3.slice(1)).length, `Settlement race: stock deducted (${s0 - (await stock('f8-F'))}) = persisted (${qtyOf(doc3, 'f8-F')}) = successful additions (${ok(rs3.slice(1)).length})`);
      assert(rs3.slice(1).every((r) => r.status === 200 || r.status === 400), 'A refused addition is a clean 400');

      // status change racing with additions
      const o4 = await openOrder([std('f8-Base')]);
      const t0 = await stock('f8-G');
      const rs4 = await Promise.all([
        api('PATCH', `/orders/${o4.orderNumber}/status`, { token: cashierA, body: { orderStatus: 'PREPARING' } }),
        addItems(staff[1], o4, [std('f8-G')]), addItems(staff[2], o4, [std('f8-G')]),
      ]);
      const doc4 = await orderDoc(o4);
      info(`[9d] status ${rs4[0].status} ${rs4[0].status >= 500 ? rs4[0].text.slice(0, 120) : ''}; adds ${summary(rs4.slice(1))}; order ${doc4.orderStatus}`);
      assert(t0 - (await stock('f8-G')) === qtyOf(doc4, 'f8-G') && qtyOf(doc4, 'f8-G') === ok(rs4.slice(1)).length, `Status-change race: stock deducted = persisted = successful additions (${qtyOf(doc4, 'f8-G')})`);

      // table transfer racing with additions
      const o5 = await openOrder([std('f8-Base')]);
      const dest = await mkTable();
      const h0 = await stock('f8-H');
      const rs5 = await Promise.all([
        api('POST', '/tables/transfer', { token: cashierA, body: { sourceTableId: String(o5.table._id), destinationTableId: String(dest._id) } }),
        addItems(staff[1], o5, [std('f8-H')]), addItems(staff[2], o5, [std('f8-H')]),
      ]);
      const doc5 = await orderDoc(o5);
      info(`[9e] transfer ${rs5[0].status} ${rs5[0].status >= 500 ? rs5[0].text.slice(0, 120) : ''}; adds ${summary(rs5.slice(1))}; order table ${doc5.tableNumber}`);
      assert(h0 - (await stock('f8-H')) === qtyOf(doc5, 'f8-H') && qtyOf(doc5, 'f8-H') === ok(rs5.slice(1)).length, `Transfer race: stock deducted = persisted = successful additions (${qtyOf(doc5, 'f8-H')})`);

      // table merge racing with additions
      const o6 = await openOrder([std('f8-Base')]);
      const sec = await mkTable();
      const j0 = await stock('f8-J');
      const rs6 = await Promise.all([
        api('POST', '/tables/merge', { token: cashierA, body: { primaryTableId: String(o6.table._id), secondaryTableIds: [String(sec._id)] } }),
        addItems(staff[1], o6, [std('f8-J')]), addItems(staff[2], o6, [std('f8-J')]),
      ]);
      const doc6 = await orderDoc(o6);
      info(`[9f] merge ${rs6[0].status} ${rs6[0].status >= 500 ? rs6[0].text.slice(0, 120) : ''}; adds ${summary(rs6.slice(1))}`);
      assert(j0 - (await stock('f8-J')) === qtyOf(doc6, 'f8-J') && qtyOf(doc6, 'f8-J') === ok(rs6.slice(1)).length, `Merge race: stock deducted = persisted = successful additions (${qtyOf(doc6, 'f8-J')})`);
    }

    // ============================================================ [10] fault injection
    console.log('\n[10] Simulated failures at each stage: an aborted addition leaves no partial order, stock, ledger or KOT change...');
    {
      const snapshot = async (order, names) => {
        const doc = await orderDoc(order);
        const stocks = {};
        for (const n of names) stocks[n] = await stock(n);
        return { stocks, qty: (doc.items || []).reduce((s, i) => s + i.quantity, 0), kots: kotNums(doc).length, total: doc.total, ledgerRows: await tdb(A).collection('inventorytransactions').countDocuments({}), hist: JSON.stringify((await pdoc(names[0])).stockHistory?.length) };
      };
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const cases = [
        ['before any stock deduction (the order read fails)', { method: 'findOne', coll: 'orders' }, [std('f8-A')], ['f8-A']],
        ['before any stock deduction (the product read fails)', { method: 'findOne', coll: 'products' }, [std('f8-A')], ['f8-A']],
        ['after the first of two ingredient deductions', { method: 'findOneAndUpdate', coll: 'products', nth: 2 }, [dish('f8-Dish1', dish1)], ['f8-Flour', 'f8-Sauce']],
        ['during the history write after a deduction', { method: 'updateOne', coll: 'products' }, [std('f8-A')], ['f8-A']],
        ['during ledger persistence (first row)', { method: 'insertOne', coll: 'inventorytransactions' }, [std('f8-A')], ['f8-A']],
        ['during ledger persistence (second row, after the first was written)', { method: 'insertOne', coll: 'inventorytransactions', nth: 2 }, [dish('f8-Dish1', dish1)], ['f8-Flour', 'f8-Sauce']],
        ['during the order update (items, KOT record and totals are written together)', { method: 'updateOne', coll: 'orders' }, [std('f8-A')], ['f8-A']],
      ];
      for (const [label, spec, items, names] of cases) {
        const order = await openOrder([std('f8-Base')]);
        const before = await snapshot(order, names);
        const k0 = events(ws, order, 'kot:created');
        const u0 = events(ws, order, 'order:updated');
        injectOnce({ ...spec });
        const r = await addItems(staff[0], order, items, 'F');
        const p = clearInject();
        await sleep(300);
        const after = await snapshot(order, names);
        info(`[10] ${label}: fired=${p?.fired}, HTTP ${r.status}`);
        assert(p?.fired === true && r.status >= 400, `Failure ${label}: the failure was injected and the request failed (HTTP ${r.status})`);
        assert(same(before, after), `Failure ${label}: stock, order quantities, KOT records, totals, history and ledger are exactly as before`);
        assert(events(ws, order, 'kot:created') === k0 && events(ws, order, 'order:updated') === u0, `Failure ${label}: no event was published`);
        const retry = await addItems(staff[0], order, items, 'F2');
        assert(retry.status === 200, `Failure ${label}: the same addition succeeds afterwards (${retry.status})`);
      }

      // a transient conflict is retried by the driver exactly once and nothing is duplicated
      {
        const order = await openOrder([std('f8-Base')]);
        const start = await stock('f8-A');
        const mark = new Date();
        const k0 = events(ws, order, 'kot:created');
        injectOnce({ method: 'findOneAndUpdate', coll: 'products', error: transientError });
        const r = await addItems(staff[0], order, [std('f8-A')], 'T');
        const p = clearInject();
        await sleep(300);
        const doc = await orderDoc(order);
        assert(p?.fired && r.status === 200, 'A transient transaction error is retried by the driver and the request succeeds');
        assert(start - (await stock('f8-A')) === 1 && qtyOf(doc, 'f8-A') === 1 && kotNums(doc).length === 2 && (await ledger(/^f8-A$/, mark)).length === 1, 'The retry deducted once, stored one item, one KOT record and one ledger row');
        assert(events(ws, order, 'kot:created') - k0 === 1, 'The retry published exactly one event');
      }

      // a commit failure the server reports before applying anything: confirmed abort
      {
        const order = await openOrder([std('f8-Base')]);
        const names = ['f8-A'];
        const before = await snapshot(order, names);
        await failPoint({ times: 1 }, { failCommands: ['commitTransaction'], errorCode: 2, errmsg: 'injected commit failure' });
        const r = await addItems(staff[0], order, [std('f8-A')], 'C');
        await failPoint('off');
        await sleep(300);
        assert(r.status >= 400 && same(before, await snapshot(order, names)), `A commit that fails before being applied leaves nothing behind (HTTP ${r.status})`);
      }

      // an ambiguous commit that the driver resolves by retrying the commit
      for (const [label, data] of [
        ['a write-concern error on the commit (the commit was applied)', { failCommands: ['commitTransaction'], writeConcernError: { code: 64, codeName: 'WriteConcernFailed', errmsg: 'injected' } }],
        ['a connection that closes before the commit (the commit was not applied)', { failCommands: ['commitTransaction'], closeConnection: true }],
      ]) {
        const order = await openOrder([std('f8-Base')]);
        const start = await stock('f8-A');
        const k0 = events(ws, order, 'kot:created');
        await failPoint({ times: 1 }, data);
        const r = await addItems(staff[0], order, [std('f8-A')], 'U');
        await failPoint('off');
        await sleep(300);
        const doc = await orderDoc(order);
        assert(r.status === 200 && start - (await stock('f8-A')) === 1 && qtyOf(doc, 'f8-A') === 1 && kotNums(doc).length === 2 && events(ws, order, 'kot:created') - k0 === 1, `Resolved ambiguity — ${label}: exactly one addition, one deduction, one KOT, one event`);
      }

      // a client that disconnects mid-request (the commit still happens or not as a whole)
      {
        const order = await openOrder([std('f8-Base')]);
        const start = await stock('f8-A');
        const ac = new AbortController();
        const pending = addItems(staff[0], order, [std('f8-A')], 'X').catch(() => null);
        const aborted = api('POST', `/orders/${order.orderNumber}/add-items`, { token: staff[1], body: { items: [line(std('f8-A'))] }, signal: ac.signal }).catch(() => null);
        ac.abort();
        await Promise.all([pending, aborted]);
        await sleep(800);
        const doc = await orderDoc(order);
        assert(start - (await stock('f8-A')) === qtyOf(doc, 'f8-A') && kotNums(doc).length === 1 + qtyOf(doc, 'f8-A'), `A client that disconnects before the response does not break consistency (${qtyOf(doc, 'f8-A')} stored = ${start - (await stock('f8-A'))} deducted)`);
      }
    }

    // ============================================================ [11] persistent commit uncertainty
    console.log('\n[11] Commit uncertainty that persists (each case takes about two minutes)...');
    {
      const order = await openOrder([std('f8-Base')]);
      const start = await stock('f8-A');
      const k0 = events(ws, order, 'kot:created');
      await failPoint('alwaysOn', { failCommands: ['commitTransaction'], errorCode: 91, errorLabels: ['UnknownTransactionCommitResult'] });
      const r = await addItems(staff[0], order, [std('f8-A')], 'P');
      for (let i = 0; i < 5; i += 1) {
        try {
          await failPoint('off');
          break;
        } catch {
          await sleep(1000);
        }
      }
      await sleep(300);
      const doc = await orderDoc(order);
      info(`[11] unknown commit (not applied): HTTP ${r.status} ${r.json?.code}`);
      assert(r.status === 503 && r.json?.code === 'ADD_ITEMS_RESULT_UNKNOWN' && !/mongo|replica|stack|transaction/i.test(r.text), 'An unconfirmed commit is reported as an unknown result (503), sanitized, never as success');
      assert(start === (await stock('f8-A')) && qtyOf(doc, 'f8-A') === 0 && kotNums(doc).length === 1 && events(ws, order, 'kot:created') === k0, 'Nothing was changed or published for the unconfirmed request');
      const again = await addItems(staff[0], order, [std('f8-A')], 'P2');
      assert(again.status === 200, 'The addition can be made again afterwards');
    }
    {
      const order = await openOrder([std('f8-Base')]);
      const start = await stock('f8-A');
      const k0 = events(ws, order, 'kot:created');
      await failPoint('alwaysOn', { failCommands: ['commitTransaction'], writeConcernError: { code: 64, codeName: 'WriteConcernFailed', errmsg: 'injected' } });
      const r = await addItems(staff[0], order, [std('f8-A')], 'Q');
      await failPoint('off');
      await sleep(300);
      const doc = await orderDoc(order);
      info(`[11] unknown commit (applied): HTTP ${r.status} ${r.json?.code}; stored ${qtyOf(doc, 'f8-A')}; deducted ${start - (await stock('f8-A'))}`);
      assert(r.status === 503 && r.json?.code === 'ADD_ITEMS_RESULT_UNKNOWN', 'An unconfirmed commit that WAS applied is still reported as unknown (add-items has no durable per-request marker to prove it)');
      assert(start - (await stock('f8-A')) === qtyOf(doc, 'f8-A') && kotNums(doc).length === 1 + qtyOf(doc, 'f8-A'), 'The stored state is nevertheless internally consistent (deduction = persisted item = KOT record)');
      assert(events(ws, order, 'kot:created') === k0, 'No event is published when the outcome is not confirmed (clients reconcile from the database)');
    }

    ws.ws.close();
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> TRANSACTIONAL ADD-ITEMS CHECKS PASSED <<<' : '>>> SOME TRANSACTIONAL ADD-ITEMS CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    clearInject();
    try {
      await failPoint('off');
    } catch {
      /* ignore */
    }
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Add-items transaction harness error:', err);
  process.exit(1);
});
