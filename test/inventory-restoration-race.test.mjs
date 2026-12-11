// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// Finding F-5 (Step 8.4.5): a stock restoration used to write an absolute quantity computed from an earlier read, so a sale (or
// another restoration, or a committed cancellation) that landed between that read and the write was silently overwritten, and
// the history and ledger recorded values derived from the stale read. Restorations now credit stock atomically and record the
// real previous and resulting quantities. The race is reproduced deterministically: the restoration is held between its read
// and its write ("gate") while the competing operation completes. Synthetic data only; runs on the isolated replica set.
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5020;
const BASE_URL = `http://localhost:${PORT}/api`;
const A = 'shop_laban_01';
const B = 'shop_f5_b';

let allPassed = true;
const assert = (condition, message) => {
  if (condition) console.log(`  ✓ PASS: ${message}`);
  else {
    console.error(`  ✗ FAIL: ${message}`);
    allPassed = false;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pwd = () => `F5!${crypto.randomBytes(9).toString('hex')}Zq`;
const api = async (method, route, { token, body } = {}) => {
  const res = await fetch(`${BASE_URL}${route}`, {
    method,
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
const tdb = (id) => mongoose.connection.getClient().db(`tenant_${id}`);
const EPS = 1e-6;
const close = (a, b) => Math.abs(Number(a) - Number(b)) < EPS;

// ------------------------------------------------------------------------------------------- race instrumentation (test only)
const hook = { gate: null, inject: null };
// the write that credits stock back during a restoration: the atomic pipeline update (current code) or, in the earlier
// implementation, an update with an absolute `$set.stockQuantity` / variant `$inc` plus the history push
const isRestorationWrite = (method, coll, args) =>
  coll === 'products' &&
  ((method === 'findOneAndUpdate' && Array.isArray(args[1])) ||
    (method === 'updateOne' && args[1]?.$set && 'stockQuantity' in args[1].$set && args[1]?.$push?.stockHistory) ||
    (method === 'updateOne' && args[1]?.$inc && 'variants.$.stockQuantity' in args[1].$inc && args[1]?.$push?.stockHistory));
const proto = mongoose.Collection.prototype;
for (const method of ['findOne', 'find', 'updateOne', 'updateMany', 'insertOne', 'insertMany', 'findOneAndUpdate']) {
  const original = proto[method];
  if (typeof original !== 'function') continue;
  proto[method] = function (...args) {
    const g = hook.gate;
    if (g && g.active && isRestorationWrite(method, this.name, args)) {
      g.active = false; // only the first restoration write is held
      g.reached();
      return g.released.then(() => original.apply(this, args));
    }
    const inj = hook.inject;
    if (inj && inj.match(method, this.name, args)) {
      inj.seen += 1;
      if (inj.seen === inj.nth) {
        inj.fired = true;
        return Promise.reject(new Error('injected fault'));
      }
    }
    return original.apply(this, args);
  };
}
// Starts `startFn`, holds its restoration write, runs `duringFn` to completion, then lets the held write proceed.
const race = async (startFn, duringFn) => {
  let release;
  let reached;
  const released = new Promise((r) => (release = r));
  const reachedP = new Promise((r) => (reached = r));
  hook.gate = { active: true, released, reached };
  const started = startFn();
  const gateHit = await Promise.race([reachedP.then(() => true), sleep(10000).then(() => false)]);
  const during = await duringFn();
  release();
  hook.gate = null;
  const result = await started;
  return { result, during, gateHit };
};

async function run() {
  console.log('\n=== INVENTORY RESTORATION: LOST-UPDATE RACE (finding F-5) ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));

  try {
    const superTok = (await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD)).json.token;
    const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
    const bPw = pwd();
    await api('POST', '/superadmin/shops', { token: superTok, body: { shopId: B, name: 'F5 Shop B', branch: 'X', phone: '+91 90000 00077', email: 'f5_b@example.test', plan: 'Enterprise', adminName: 'F5 B Admin', adminEmail: 'f5_b@example.test', adminPassword: bPw } });
    const tokB = (await login('f5_b@example.test', bPw)).json.token;
    const cashierEmail = `f5_cashier_${crypto.randomBytes(3).toString('hex')}@example.test`;
    const cashierPw = pwd();
    await api('POST', '/users', { token: tokA, body: { name: 'F5 cashier', email: cashierEmail, password: cashierPw, role: 'cashier' } });
    const cashier = { token: (await login(cashierEmail, cashierPw)).json.token };

    // ------------------------------------------------------------------------------------------------ fixtures
    const mkProduct = (token, body) => api('POST', '/products', { token, body: { category: 'Dessert', price: 100, trackStock: true, isAvailable: true, ...body } });
    for (const n of ['f5-P1', 'f5-P2', 'f5-P3', 'f5-P4', 'f5-P5', 'f5-P6', 'f5-P7', 'f5-P8']) await mkProduct(tokA, { name: n, stockQuantity: 500 });
    await mkProduct(tokA, { name: 'f5-Flour', stockQuantity: 5000, unit: 'g' });
    await mkProduct(tokA, { name: 'f5-Sauce', stockQuantity: 2000, unit: 'g' });
    await mkProduct(tokA, { name: 'f5-Var', itemType: 'variants', stockQuantity: 30, variants: [{ name: 'Small', price: 100, stockQuantity: 10 }, { name: 'Large', price: 150, stockQuantity: 20 }] });
    await mkProduct(tokB, { name: 'f5-P1', stockQuantity: 77 }); // same name in ANOTHER tenant
    const bBefore = { stock: (await tdb(B).collection('products').findOne({ name: 'f5-P1' })).stockQuantity, history: ((await tdb(B).collection('products').findOne({ name: 'f5-P1' })).stockHistory || []).length, ledger: await tdb(B).collection('inventorytransactions').countDocuments({}) };
    const ids = {};
    for (const n of ['f5-Flour', 'f5-Sauce', 'f5-Var']) ids[n] = await tdb(A).collection('products').findOne({ name: n });
    const mkRecipe = async (dishName, ingredients) => {
      const r = await tdb(A).collection('recipes').insertOne({
        tenantId: A, dishName, normalizedName: dishName.toLowerCase(), category: 'Main Course', sellingPrice: 200, status: 'Active', isAvailable: true,
        ingredients: ingredients.map(([p, qty]) => ({ productId: p._id, ingredientName: p.name, quantity: qty, unit: 'g' })), calculatedCost: 0, createdBy: 'test', createdAt: new Date(), updatedAt: new Date(),
      });
      return String(r.insertedId);
    };
    const dish1 = await mkRecipe('f5-Dish1', [[ids['f5-Flour'], 200], [ids['f5-Sauce'], 50]]);
    const dish2 = await mkRecipe('f5-Dish2', [[ids['f5-Flour'], 100]]);
    const varId = String(ids['f5-Var']._id);

    const prodDoc = (n, db = A) => tdb(db).collection('products').findOne({ name: n });
    const stock = async (n) => (await prodDoc(n)).stockQuantity;
    const variantStock = async (v) => (await prodDoc('f5-Var')).variants.find((x) => x.name === v).stockQuantity;
    const mk = async (items) => {
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      const r = await api('POST', '/orders', {
        token: cashier.token,
        body: { serviceType: 'Takeaway', tableNumber: null, items: items.map((i) => ({ category: 'Dessert', total: i.price * i.quantity, ...i })), subtotal: total, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total, paymentMethod: 'Cash', cashTendered: total, changeDue: 0 },
      });
      if (r.status !== 201) throw new Error(`fixture order failed (${r.status} ${r.text.slice(0, 140)})`);
      return r.json.data;
    };
    const item = (name, quantity = 1) => ({ name, price: 100, quantity });
    const dishItem = (name, recipeId, quantity = 1) => ({ name, recipeId, price: 200, quantity });
    const vItem = (variant, quantity = 1) => ({ name: `f5-Var - ${variant}`, product: varId, variantName: variant, variant, price: 100, quantity });
    const refund = (order, ref, quantity = 1) => api('POST', `/orders/${order.orderNumber}/refund`, { token: tokA, body: { items: [{ ...ref, quantity }], reason: 'f5 test' } });
    const cancel = (order) => api('POST', `/orders/${order.orderNumber}/cancel`, { token: tokA, body: { reason: 'f5 test' } });
    const ledgerSince = (name, mark) => tdb(A).collection('inventorytransactions').find({ ingredientName: { $regex: `^${name}` }, createdAt: { $gte: mark } }).toArray();
    const signed = (rows) => rows.reduce((s, r) => s + Number(r.quantityChanged), 0);
    const historyOf = async (prodName, orderNumber, type) => ((await prodDoc(prodName)).stockHistory || []).filter((h) => h.orderNumber === orderNumber && (!type || h.type === type));
    const ledgerOf = (orderNumber, type) => tdb(A).collection('inventorytransactions').find({ orderNumber, transactionType: type }).toArray();

    // ============================================================ [1] standard product: sale lands between the restoration's read and write
    console.log('\n[1] A sale lands while a standard-product restoration is between its read and its write...');
    {
      const o1 = await mk([item('f5-P1')]);
      const base = await stock('f5-P1');
      const mark = new Date();
      const r = await race(() => refund(o1, { name: 'f5-P1' }), () => mk([item('f5-P1')]));
      const final = await stock('f5-P1');
      const rows = await ledgerSince('f5-P1', mark);
      console.log(`INFO|standard: before ${base}; refund +1 and a sale -1 racing; final ${final}; signed ledger ${signed(rows)}`);
      assert(r.gateHit && r.result.status === 200, 'Fixture: the restoration was held between its read and its write while the sale completed');
      assert(final === base, `Final stock = starting stock - successful sale + restoration (${base} - 1 + 1 = ${final}); the sale was not overwritten`);
      assert(close(signed(rows), final - base), `The signed ledger total (${signed(rows)}) equals the actual stock change (${final - base})`);
      const [h] = await historyOf('f5-P1', o1.orderNumber, 'Recipe Refund');
      const [l] = await ledgerOf(o1.orderNumber, 'Recipe Refund');
      assert(h && l && close(h.newStock - h.previousStock, 1) && close(h.newStock, final) && close(h.previousStock, final - 1) && close(l.previousStock, h.previousStock) && close(l.remainingStock, h.newStock), `The history entry (${h?.previousStock} -> ${h?.newStock}) and the ledger row (${l?.previousStock} -> ${l?.remainingStock}) record the real quantities and agree with each other`);
    }

    // ============================================================ [2] recipe ingredient restoration vs a sale of a recipe sharing the ingredient
    console.log('\n[2] Recipe ingredient restoration racing a sale of another recipe that shares the ingredient...');
    {
      const r1 = await mk([dishItem('f5-Dish1', dish1, 2)]);
      const f0 = await stock('f5-Flour');
      const s0 = await stock('f5-Sauce');
      const r = await race(() => refund(r1, { name: 'f5-Dish1', recipeId: dish1 }), () => mk([dishItem('f5-Dish2', dish2)]));
      const flour = await stock('f5-Flour');
      const sauce = await stock('f5-Sauce');
      console.log(`INFO|recipe: flour ${f0} -> ${flour}, sauce ${s0} -> ${sauce}`);
      assert(r.gateHit && r.result.status === 200, 'Fixture: the first ingredient restoration was held while the other recipe was sold');
      assert(close(flour, f0 + 200 - 100) && close(sauce, s0 + 50), `Flour = start + restored 200 - sold 100 (${flour}); sauce = start + restored 50 (${sauce})`);
    }

    // ============================================================ [3] variant restoration vs a sale
    console.log('\n[3] Variant restoration racing a sale of the same variant...');
    {
      const v1 = await mk([vItem('Small', 2)]);
      const sb = await variantStock('Small');
      const tb = await stock('f5-Var');
      const r = await race(() => refund(v1, { name: 'f5-Var - Small' }), () => mk([vItem('Small')]));
      const small = await variantStock('Small');
      const large = await variantStock('Large');
      const total = await stock('f5-Var');
      console.log(`INFO|variant: Small ${sb} -> ${small}; total ${tb} -> ${total}`);
      assert(r.gateHit && r.result.status === 200 && small === sb + 1 - 1 && total === tb && total === small + large, `Variant stock = start + 1 restored - 1 sold (${small}); the product total (${total}) still equals the sum of its variants`);
      const [h] = await historyOf('f5-Var', v1.orderNumber, 'Recipe Refund');
      assert(h && close(h.newStock - h.previousStock, 1) && close(h.newStock, small), `The history entry records the variant's real previous and resulting quantity (${h?.previousStock} -> ${h?.newStock})`);
    }

    // ============================================================ [4] two simultaneous legitimate restorations
    console.log('\n[4] Two simultaneous legitimate restorations of one product...');
    {
      const x1 = await mk([item('f5-P2')]);
      const x2 = await mk([item('f5-P2')]);
      const base = await stock('f5-P2');
      const r = await race(() => refund(x1, { name: 'f5-P2' }), () => refund(x2, { name: 'f5-P2' }));
      const final = await stock('f5-P2');
      assert(r.gateHit && r.result.status === 200 && r.during.status === 200 && final === base + 2, `Both restorations count (${base} + 1 + 1 = ${final})`);
    }

    // ============================================================ [5] natural races, no gate
    console.log('\n[5] Partial refunds racing sales without any gate (ten rounds)...');
    {
      let wrong = 0;
      for (let i = 0; i < 10; i += 1) {
        const o = await mk([item('f5-P3')]);
        const base = await stock('f5-P3');
        await Promise.all([refund(o, { name: 'f5-P3' }), mk([item('f5-P3')])]);
        if ((await stock('f5-P3')) !== base) wrong += 1;
      }
      assert(wrong === 0, `After ten unsynchronised refund-versus-sale races the stock is always exact (${wrong} wrong)`);
    }

    // ============================================================ [6] failed-order rollback vs a sale
    console.log('\n[6] A failed order creation rolls back its stock while a sale lands...');
    {
      const base = await stock('f5-P4');
      hook.inject = { match: (m, coll) => m === 'insertOne' && coll === 'orders', seen: 0, nth: 1, fired: false };
      const ordersBefore = await tdb(A).collection('orders').countDocuments({});
      const r = await race(() => api('POST', '/orders', { token: cashier.token, body: { serviceType: 'Takeaway', tableNumber: null, items: [{ category: 'Dessert', name: 'f5-P4', price: 100, quantity: 1, total: 100 }], subtotal: 100, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total: 100, paymentMethod: 'Cash', cashTendered: 100, changeDue: 0 } }), () => mk([item('f5-P4')]));
      const injected = hook.inject.fired;
      hook.inject = null;
      const final = await stock('f5-P4');
      const ordersAfter = await tdb(A).collection('orders').countDocuments({});
      console.log(`INFO|rollback: failed creation HTTP ${r.result.status}; before ${base}; final ${final}`);
      assert(injected && r.gateHit && r.result.status >= 400 && ordersAfter === ordersBefore + 1, 'Fixture: the order creation failed (not counted as a sale) and only the competing sale created an order');
      assert(final === base - 1, `Final stock = start - the one successful sale (${base} - 1 = ${final}); the rollback did not overwrite the sale`);
    }

    // ============================================================ [7] transactional cancellation vs a non-transactional restoration
    console.log('\n[7] A committed cancellation lands while a non-transactional restoration is between its read and its write...');
    {
      const oa = await mk([item('f5-P5')]);
      const ob = await mk([item('f5-P5')]);
      const base = await stock('f5-P5');
      const r = await race(() => refund(ob, { name: 'f5-P5' }), () => cancel(oa));
      const final = await stock('f5-P5');
      console.log(`INFO|cancel vs refund: before ${base}; final ${final}`);
      assert(r.gateHit && r.result.status === 200 && r.during.status === 200 && final === base + 2, `The committed cancellation is not overwritten (${base} + 1 + 1 = ${final})`);
    }

    // ============================================================ [8] shared ingredient
    console.log('\n[8] Two recipes sharing flour: a refund and a cancellation race...');
    {
      const rd1 = await mk([dishItem('f5-Dish1', dish1)]);
      const rd2 = await mk([dishItem('f5-Dish2', dish2)]);
      const fb = await stock('f5-Flour');
      const sb = await stock('f5-Sauce');
      const r = await race(() => refund(rd1, { name: 'f5-Dish1', recipeId: dish1 }), () => cancel(rd2));
      const flour = await stock('f5-Flour');
      const sauce = await stock('f5-Sauce');
      assert(r.gateHit && r.result.status === 200 && r.during.status === 200 && close(flour, fb + 300) && close(sauce, sb + 50), `Flour = ${fb} + 200 + 100 = ${flour}; sauce = ${sb} + 50 = ${sauce}`);
    }

    // ============================================================ [9] repeated partial refunds interleaved with sales
    console.log('\n[9] Repeated legitimate partial refunds between sales...');
    {
      const o = await mk([item('f5-P6', 4)]);
      const start = await stock('f5-P6');
      const mark = new Date();
      for (let i = 0; i < 4; i += 1) {
        await refund(o, { name: 'f5-P6' });
        await mk([item('f5-P6')]);
      }
      const final = await stock('f5-P6');
      const rows = await ledgerSince('f5-P6', mark);
      assert(final === start + 4 - 4 && close(signed(rows), final - start), `Four refunds and four sales leave the stock exact (${start} -> ${final}) and the signed ledger (${signed(rows)}) agrees`);
      assert((await tdb(A).collection('orders').findOne({ orderNumber: o.orderNumber })).items[0].refundedQuantity === 4, 'refundedQuantity advanced by one per refund (4 of 4)');
    }

    // ============================================================ [10] partial refund then full cancellation
    console.log('\n[10] Partial refund followed by a full cancellation...');
    {
      const o = await mk([item('f5-P7', 3)]);
      const start = (await stock('f5-P7')) + 3;
      await refund(o, { name: 'f5-P7' });
      const c = await cancel(o);
      const final = await stock('f5-P7');
      const hist = await historyOf('f5-P7', o.orderNumber);
      const restoration = hist.filter((h) => ['Recipe Refund', 'Order Cancellation'].includes(h.type));
      assert(c.status === 200 && final === start && restoration.length === 2 && close(restoration.reduce((s, h) => s + h.quantity, 0), 3), `Total restored is exactly the 3 sold units: ${restoration.map((h) => `${h.type} ${h.quantity}`).join(' + ')}`);
    }

    // ============================================================ [14] failure during a non-transactional restoration
    console.log('\n[14] A failure during a non-transactional restoration...');
    {
      const o = await mk([item('f5-P8')]);
      const base = await stock('f5-P8');
      hook.inject = { match: (m, coll, args) => isRestorationWrite(m, coll, args), seen: 0, nth: 1, fired: false };
      const failed = await refund(o, { name: 'f5-P8' });
      const fired = hook.inject.fired;
      hook.inject = null;
      assert(fired && failed.status >= 400 && (await stock('f5-P8')) === base && (await historyOf('f5-P8', o.orderNumber, 'Recipe Refund')).length === 0 && (await ledgerOf(o.orderNumber, 'Recipe Refund')).length === 0, 'A failed restoration changes nothing: no stock, no history entry, no ledger row');
      const retry = await refund(o, { name: 'f5-P8' });
      assert(retry.status === 200 && (await stock('f5-P8')) === base + 1 && (await ledgerOf(o.orderNumber, 'Recipe Refund')).length === 1, 'The retry restores the stock once');
      // observation: a failure on the SECOND ingredient of a non-transactional partial refund
      const rr = await mk([dishItem('f5-Dish1', dish1)]);
      const f0 = await stock('f5-Flour');
      const s0 = await stock('f5-Sauce');
      hook.inject = { match: (m, coll, args) => isRestorationWrite(m, coll, args), seen: 0, nth: 2, fired: false };
      const half = await refund(rr, { name: 'f5-Dish1', recipeId: dish1 });
      hook.inject = null;
      const mid = [await stock('f5-Flour') - f0, await stock('f5-Sauce') - s0];
      const again = await refund(rr, { name: 'f5-Dish1', recipeId: dish1 });
      const end = [await stock('f5-Flour') - f0, await stock('f5-Sauce') - s0];
      console.log(`INFO|OBSERVATION (partial-refund route is not transactional): second-ingredient failure HTTP ${half.status}: flour/sauce change ${mid.join('/')}; after retry HTTP ${again.status}: ${end.join('/')} (expected ${200}/${50} for one correct restoration)`);
    }

    // ============================================================ [11][12][13] history, ledger and tenant isolation
    console.log('\n[11-13] Stock history, inventory ledger and tenant isolation after all races...');
    {
      const RESTORE = ['Recipe Refund', 'Stock Restoration', 'Order Cancellation'];
      let historyBad = 0;
      let ledgerBad = 0;
      let unpaired = 0;
      let checked = 0;
      for (const n of ['f5-P1', 'f5-P2', 'f5-P3', 'f5-P4', 'f5-P5', 'f5-P6', 'f5-P7', 'f5-P8', 'f5-Flour', 'f5-Sauce', 'f5-Var']) {
        const hist = ((await prodDoc(n)).stockHistory || []).filter((h) => RESTORE.includes(h.type));
        const rows = (await tdb(A).collection('inventorytransactions').find({ transactionType: { $in: RESTORE }, ingredientName: { $regex: `^${n}` } }).toArray());
        for (const h of hist) if (!close(h.newStock - h.previousStock, h.quantity)) historyBad += 1;
        for (const r of rows) {
          checked += 1;
          if (!close(r.previousStock + r.quantityChanged, r.remainingStock)) ledgerBad += 1;
          if (!hist.some((h) => h.orderNumber === r.orderNumber && h.type === r.transactionType && close(h.quantity, r.quantityChanged) && close(h.previousStock, r.previousStock) && close(h.newStock, r.remainingStock))) unpaired += 1;
        }
      }
      assert(historyBad === 0, `Every restoration history entry satisfies previous + quantity = resulting (${historyBad} violations)`);
      assert(ledgerBad === 0, `Every restoration ledger row satisfies previous + signed change = remaining (${ledgerBad} violations in ${checked} rows)`);
      assert(unpaired === 0, `Every restoration ledger row has a history entry with identical previous/resulting quantities (${unpaired} unpaired of ${checked})`);
      const b = await prodDoc('f5-P1', B);
      assert(b.stockQuantity === bBefore.stock && (b.stockHistory || []).length === bBefore.history && (await tdb(B).collection('inventorytransactions').countDocuments({})) === bBefore.ledger, `Tenant isolation: the same-named product of another tenant was never touched (stock ${bBefore.stock}, ${bBefore.history} history entries and ${bBefore.ledger} ledger rows before and after all races)`);
      const stray = await tdb(A).collection('inventorytransactions').countDocuments({ tenantId: { $ne: A } });
      assert(stray === 0, 'Every ledger row of this tenant carries this tenant\'s id');
    }

    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> INVENTORY RESTORATION RACE CHECKS PASSED <<<' : '>>> SOME INVENTORY RESTORATION RACE CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    hook.gate = null;
    hook.inject = null;
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('F-5 harness error:', err);
  process.exit(1);
});
