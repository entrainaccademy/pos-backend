// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// Transactional order cancellation (Step 8.4.5): session propagation, inventory kinds (standard, recipe, variant), partial refunds,
// ownership-safe table release, concurrency with sales, transaction retries, ambiguous commits and post-commit side effects.
// Runs on the isolated single-node replica set. Synthetic data only.
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5019;
const BASE_URL = `http://localhost:${PORT}/api`;
const A = 'shop_laban_01';

let allPassed = true;
const assert = (condition, message) => {
  if (condition) console.log(`  ✓ PASS: ${message}`);
  else {
    console.error(`  ✗ FAIL: ${message}`);
    allPassed = false;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pwd = () => `Tx!${crypto.randomBytes(9).toString('hex')}Zq`;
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
const client = () => mongoose.connection.getClient();
const tdb = (id) => client().db(`tenant_${id}`);
const OID = (s) => new mongoose.Types.ObjectId(String(s));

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
const injectOnce = (spec) => (inject.plan = { nth: 1, seen: 0, fired: false, ...spec });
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
  console.log('\n=== TRANSACTIONAL ORDER CANCELLATION ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));

  try {
    const topology = await client().db('admin').command({ hello: 1 });
    assert(Boolean(topology.setName) && topology.isWritablePrimary === true, `Fixture: the isolated database is a single-node replica set (${topology.setName})`);

    const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
    const mkStaff = async (role) => {
      const email = `tx_${role}_${crypto.randomBytes(3).toString('hex')}@example.test`;
      const password = pwd();
      const r = await api('POST', '/users', { token: tokA, body: { name: `Tx ${role}`, email, password, role } });
      return { id: r.json?.data?._id, email, token: (await login(email, password)).json.token };
    };
    const manager = await mkStaff('manager');
    const cashier = await mkStaff('cashier');

    // ----------------------------------------------------------------------------------------------- fixtures
    const mkProduct = (body) => api('POST', '/products', { token: tokA, body: { category: 'Dessert', price: 100, trackStock: true, isAvailable: true, ...body } });
    for (const n of ['tx-A', 'tx-B', 'tx-C', 'tx-D']) await mkProduct({ name: n, stockQuantity: 500 });
    await mkProduct({ name: 'tx-Flour', stockQuantity: 5000, unit: 'g' });
    await mkProduct({ name: 'tx-Sauce', stockQuantity: 2000, unit: 'g' });
    const flour = await tdb(A).collection('products').findOne({ name: 'tx-Flour' });
    const sauce = await tdb(A).collection('products').findOne({ name: 'tx-Sauce' });
    const mkRecipe = async (dishName, ingredients) => {
      const r = await tdb(A).collection('recipes').insertOne({
        tenantId: A, dishName, normalizedName: dishName.toLowerCase(), category: 'Main Course', sellingPrice: 200, status: 'Active', isAvailable: true,
        ingredients: ingredients.map(([p, qty]) => ({ productId: p._id, ingredientName: p.name, quantity: qty, unit: 'g' })),
        calculatedCost: 0, createdBy: 'test', createdAt: new Date(), updatedAt: new Date(),
      });
      return String(r.insertedId);
    };
    const dish1 = await mkRecipe('tx-Dish1', [[flour, 200], [sauce, 50]]);
    const dish2 = await mkRecipe('tx-Dish2', [[flour, 100]]);
    let varId = null;
    const varRes = await mkProduct({ name: 'tx-Var', itemType: 'variants', stockQuantity: 30, variants: [{ name: 'Small', price: 100, stockQuantity: 10 }, { name: 'Large', price: 150, stockQuantity: 20 }] });
    varId = String((await tdb(A).collection('products').findOne({ name: 'tx-Var' }))._id);
    const vItem = (variant, price, quantity) => ({ name: `tx-Var - ${variant}`, product: varId, variantName: variant, variant, price, quantity });
    for (const n of ['tx-T1', 'tx-T2', 'tx-T3', 'tx-T4']) await api('POST', '/tables', { token: tokA, body: { name: n, section: 'Main', capacity: 4 } });

    const prod = (n) => tdb(A).collection('products').findOne({ name: n });
    const stock = async (n) => (await prod(n)).stockQuantity;
    const varStock = async (n, v) => (await prod(n)).variants.find((x) => x.name === v).stockQuantity;
    const orderDoc = (n) => tdb(A).collection('orders').findOne({ orderNumber: n });
    const ledgerRows = (n, filter = {}) => tdb(A).collection('inventorytransactions').find({ orderNumber: n, ...filter }).toArray();
    const audits = (n) => tdb(A).collection('activitylogs').find({ targetName: n, action: 'ORDER_CANCELLED' }).toArray();
    const table = async (n) => {
      const { updatedAt, __v, ...rest } = (await tdb(A).collection('restauranttables').findOne({ name: n })) || {};
      return rest;
    };
    const setTable = (n, fields) => tdb(A).collection('restauranttables').updateOne({ name: n }, { $set: fields });
    const freeTable = (n) => setTable(n, { status: 'Available', currentOrderId: null, currentOrderNumber: '', occupiedAt: null, isMergedPrimary: false, mergedTableIds: [], mergedTableNames: [], mergedWithTableId: null });
    const mk = async (items, { dine = false, table: tbl = 'tx-T1' } = {}) => {
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      const r = await api('POST', '/orders', {
        token: cashier.token,
        body: { serviceType: dine ? 'Dine in' : 'Takeaway', tableNumber: dine ? tbl : null, items: items.map((i) => ({ category: 'Dessert', total: i.price * i.quantity, ...i })), subtotal: total, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total, paymentMethod: dine ? 'Pending' : 'Cash', cashTendered: dine ? null : total, changeDue: dine ? null : 0 },
      });
      if (r.status !== 201) throw new Error(`fixture order failed (${r.status} ${r.text.slice(0, 160)})`);
      return r.json.data;
    };
    const cancelVia = (route, token, order) => api('POST', route === 'orders' ? `/orders/${order.orderNumber}/cancel` : `/manager/orders/${order.orderNumber}/cancel`, { token, body: { reason: 'tx test' } });
    const ROUTES = ['orders', 'manager'];

    const ws = await wsConnect(tokA);
    assert(ws.connected, 'Fixture: an administrator socket is connected to observe realtime events');
    const cancelEvents = (order) => ws.events.filter((e) => e[0] === 'order:cancelled' && JSON.stringify(e).includes(order.orderNumber)).length;
    const cacheFile = path.join(process.env.POS_DATA_DIR, 'orders_cache.json');
    const cacheStatus = (order) => {
      try {
        return JSON.parse(fs.readFileSync(cacheFile, 'utf8')).find((o) => o.orderNumber === order.orderNumber)?.orderStatus ?? 'absent';
      } catch {
        return 'unreadable';
      }
    };

    // ============================================================ [1] every cancellation write uses the transaction session
    console.log('\n[1] Session propagation: every cancellation-related database operation carries the transaction session...');
    for (const route of ROUTES) {
      await freeTable('tx-T1');
      const order = await mk([{ name: 'tx-A', price: 100, quantity: 3 }, { name: 'tx-Dish1', recipeId: dish1, price: 200, quantity: 1 }, vItem('Small', 100, 1)], { dine: true, table: 'tx-T1' });
      trace.ops = [];
      trace.on = true;
      const res = await cancelVia(route, tokA, order);
      trace.on = false;
      const watched = ['orders', 'products', 'inventorytransactions', 'activitylogs', 'restauranttables', 'recipes'];
      const ops = trace.ops.filter((o) => watched.includes(o.coll));
      const writes = ops.filter((o) => ['updateOne', 'updateMany', 'insertOne', 'insertMany', 'findOneAndUpdate'].includes(o.method));
      const byColl = Object.fromEntries(watched.map((c) => [c, ops.filter((o) => o.coll === c).length]));
      console.log(`INFO|[${route}] operations during one cancellation (collection: count) ${JSON.stringify(byColl)}; writes ${writes.length}`);
      assert(res.status === 200 && ops.length > 0 && ops.every((o) => o.session), `[${route} route] all ${ops.length} reads and ${writes.length} writes on orders, products, ledger, audit, tables and recipes used the session (without a session: ${ops.filter((o) => !o.session).map((o) => `${o.method} ${o.coll}`).join(', ') || 'none'})`);
      assert(['orders', 'products', 'inventorytransactions', 'activitylogs', 'restauranttables'].every((c) => writes.some((w) => w.coll === c)), `[${route} route] the transaction wrote to the order, stock, ledger, audit and table collections`);
    }

    // ============================================================ [2] inventory kinds
    console.log('\n[2] Restoration for standard, recipe, variant and historical orders...');
    for (const route of ROUTES) {
      // recipes sharing an ingredient
      const f0 = await stock('tx-Flour');
      const s0 = await stock('tx-Sauce');
      const order = await mk([{ name: 'tx-Dish1', recipeId: dish1, price: 200, quantity: 2 }, { name: 'tx-Dish2', recipeId: dish2, price: 200, quantity: 1 }]);
      const sold = { flour: f0 - (await stock('tx-Flour')), sauce: s0 - (await stock('tx-Sauce')) };
      const res = await cancelVia(route, manager.token, order);
      const d = await orderDoc(order.orderNumber);
      const rows = await ledgerRows(order.orderNumber, { transactionType: 'Order Cancellation' });
      console.log(`INFO|[${route}] two recipes sharing flour: sold flour ${sold.flour} g, sauce ${sold.sauce} g; ledger rows ${rows.length}`);
      assert(sold.flour === 500 && sold.sauce === 100, `[${route} route] fixture: the sale deducted the shared ingredient for both recipes (flour 500 g, sauce 100 g)`);
      assert(res.status === 200 && (await stock('tx-Flour')) === f0 && (await stock('tx-Sauce')) === s0, `[${route} route] cancelling two recipes that share an ingredient restores flour and sauce to exactly their starting amounts`);
      assert(rows.length >= 3 && rows.every((r) => Math.abs(r.previousStock + r.quantityChanged - r.remainingStock) < 1e-9) && Math.abs(rows.filter((r) => r.ingredientName === 'tx-Flour').reduce((s, r) => s + r.quantityChanged, 0) - 500) < 1e-9, `[${route} route] the ledger has one row per restored movement, each consistent (previous + change = remaining), and the flour rows add up to 500 g`);
      assert((d.deductedMovements || []).length > 0 && d.deductedMovements.every((m) => Math.abs(m.restoredQuantity - m.deductedQuantity) < 1e-9) && d.stockRestored === true && d.items.every((i) => i.refundedQuantity === i.quantity), `[${route} route] every stock movement is fully restored on the order, items are fully refunded and stockRestored is true`);
    }
    for (const route of ROUTES) {
      const sm0 = await varStock('tx-Var', 'Small');
      const lg0 = await varStock('tx-Var', 'Large');
      const total0 = await stock('tx-Var');
      const order = await mk([vItem('Small', 100, 2), vItem('Large', 150, 1)]);
      const afterSale = [await varStock('tx-Var', 'Small'), await varStock('tx-Var', 'Large')];
      const res = await cancelVia(route, tokA, order);
      console.log(`INFO|[${route}] variant order: Small ${sm0} -> ${afterSale[0]} -> ${await varStock('tx-Var', 'Small')}; Large ${lg0} -> ${afterSale[1]} -> ${await varStock('tx-Var', 'Large')}; total ${total0} -> ${await stock('tx-Var')}`);
      assert(afterSale[0] === sm0 - 2 && afterSale[1] === lg0 - 1, `[${route} route] fixture: the variant sale deducted Small x2 and Large x1`);
      assert(res.status === 200 && (await varStock('tx-Var', 'Small')) === sm0 && (await varStock('tx-Var', 'Large')) === lg0 && (await stock('tx-Var')) === total0, `[${route} route] cancelling a variant order restores each variant and the product total exactly`);
    }
    for (const route of ROUTES) {
      const a0 = await stock('tx-A');
      const b0 = await stock('tx-B');
      const order = await mk([{ name: 'tx-A', price: 100, quantity: 3 }, { name: 'tx-B', price: 100, quantity: 2 }]);
      const res = await cancelVia(route, tokA, order);
      assert(res.status === 200 && (await stock('tx-A')) === a0 && (await stock('tx-B')) === b0, `[${route} route] multiple quantities of standard products (3 and 2) are restored exactly`);
    }
    for (const route of ROUTES) {
      const a0 = await stock('tx-A');
      const withMovements = await mk([{ name: 'tx-A', price: 100, quantity: 1 }]);
      await tdb(A).collection('orders').updateOne({ orderNumber: withMovements.orderNumber }, { $unset: { deductedMovements: '' } });
      const r1 = await cancelVia(route, tokA, withMovements);
      assert(r1.status === 200 && (await stock('tx-A')) === a0, `[${route} route] a historical order without recorded stock movements (stock deducted) restores its items by name, once`);
      const noDeduction = await mk([{ name: 'tx-A', price: 100, quantity: 1 }]);
      await tdb(A).collection('orders').updateOne({ orderNumber: noDeduction.orderNumber }, { $unset: { deductedMovements: '' }, $set: { stockDeducted: false } });
      const before = await stock('tx-A');
      const r2 = await cancelVia(route, tokA, noDeduction);
      assert(r2.status === 200 && (await stock('tx-A')) === before && (await orderDoc(noDeduction.orderNumber)).orderStatus === 'CANCELLED', `[${route} route] a historical order whose stock was never deducted cancels without inventing stock`);
    }

    // ============================================================ [3] partial refunds
    console.log('\n[3] Multiple partial refunds, then a full cancellation...');
    for (const route of ROUTES) {
      const a0 = await stock('tx-A');
      const b0 = await stock('tx-B');
      const order = await mk([{ name: 'tx-A', price: 100, quantity: 3 }, { name: 'tx-B', price: 100, quantity: 1 }]);
      const r1 = await api('POST', `/orders/${order.orderNumber}/refund`, { token: tokA, body: { items: [{ name: 'tx-A', quantity: 1 }], reason: 'partial 1' } });
      const r2 = await api('POST', `/orders/${order.orderNumber}/refund`, { token: tokA, body: { items: [{ name: 'tx-A', quantity: 1 }], reason: 'partial 2' } });
      const afterPartials = await stock('tx-A');
      const res = await cancelVia(route, tokA, order);
      const d = await orderDoc(order.orderNumber);
      const restoredRows = await ledgerRows(order.orderNumber, { ingredientName: 'tx-A' });
      const byType = (t) => restoredRows.filter((r) => r.transactionType === t).reduce((s, r) => s + r.quantityChanged, 0);
      console.log(`INFO|[${route}] partial refunds ${r1.status}/${r2.status}; tx-A ${a0} (start) -> after partials ${afterPartials}; ledger restored by type: Recipe Refund ${byType('Recipe Refund')}, Order Cancellation ${byType('Order Cancellation')}`);
      assert(r1.status === 200 && r2.status === 200 && afterPartials === a0 - 3 + 2, `[${route} route] two legitimate partial refunds each restore one unit (stock after both: ${afterPartials})`);
      assert(res.status === 200 && (await stock('tx-A')) === a0 && (await stock('tx-B')) === b0, `[${route} route] the full cancellation restores only what was not yet refunded: every product ends exactly at its starting stock`);
      assert(byType('Recipe Refund') + byType('Order Cancellation') === 3 && byType('Order Cancellation') === 1 && d.items.every((i) => i.refundedQuantity === i.quantity), `[${route} route] ledger: 2 units by partial refunds + 1 unit by the cancellation = 3 restored, no unit twice`);
      const again = await api('POST', `/orders/${order.orderNumber}/refund`, { token: tokA, body: { items: [{ name: 'tx-A', quantity: 1 }], reason: 'after cancel' } });
      assert(again.status === 400 && (await stock('tx-A')) === a0, `[${route} route] a partial refund after the cancellation is refused and restores nothing`);
    }

    // ============================================================ [4] ownership-safe table release
    console.log('\n[4] Ownership-safe table release on both endpoints...');
    const sameTable = async (name, snapshot) => JSON.stringify(await table(name)) === JSON.stringify(snapshot);
    for (const route of ROUTES) {
      for (const n of ['tx-T1', 'tx-T2', 'tx-T3', 'tx-T4']) await freeTable(n);
      // 1. the current dine-in order
      const cur = await mk([{ name: 'tx-A', price: 100, quantity: 1 }], { dine: true, table: 'tx-T1' });
      const busy = (await table('tx-T1')).status;
      const r1 = await cancelVia(route, tokA, cur);
      const t1 = await table('tx-T1');
      assert(busy === 'Occupied' && r1.status === 200 && t1.status === 'Available' && !t1.currentOrderId && t1.currentOrderNumber === '', `[${route} route] cancelling the current dine-in order releases the table it owns`);
      // 2 + 3. a historical order whose table is now held by a different order
      const old = await mk([{ name: 'tx-A', price: 100, quantity: 1 }], { dine: true, table: 'tx-T1' });
      await setTable('tx-T1', { status: 'Occupied', currentOrderId: String(OID(crypto.randomBytes(12).toString('hex'))), currentOrderNumber: 'OTHER-1' });
      const heldByOther = await table('tx-T1');
      const r2 = await cancelVia(route, tokA, old);
      assert(r2.status === 200 && (await sameTable('tx-T1', heldByOther)), `[${route} route] cancelling a historical order does not release a table that is now occupied by a different order`);
      // 4. merged tables belonging to the cancelled order
      for (const n of ['tx-T2', 'tx-T3']) await freeTable(n);
      const merged = await mk([{ name: 'tx-A', price: 100, quantity: 1 }], { dine: true, table: 'tx-T2' });
      const t2 = await tdb(A).collection('restauranttables').findOne({ name: 'tx-T2' });
      const t3 = await tdb(A).collection('restauranttables').findOne({ name: 'tx-T3' });
      await setTable('tx-T2', { isMergedPrimary: true, mergedTableIds: [String(t3._id)], mergedTableNames: ['tx-T3'] });
      await setTable('tx-T3', { status: 'Occupied', mergedWithTableId: String(t2._id) });
      const r4 = await cancelVia(route, tokA, merged);
      const a2 = await table('tx-T2');
      const a3 = await table('tx-T3');
      assert(r4.status === 200 && a2.status === 'Available' && a2.isMergedPrimary === false && a2.mergedTableIds.length === 0 && a3.status === 'Available' && a3.mergedWithTableId === null, `[${route} route] cancelling an order that owns a merged table group releases the primary and its merged child`);
      // 5. merged tables belonging to another order
      const other = String(OID(crypto.randomBytes(12).toString('hex')));
      await setTable('tx-T3', { status: 'Occupied', currentOrderId: other, currentOrderNumber: 'OTHER-2', isMergedPrimary: true, mergedTableIds: [String((await tdb(A).collection('restauranttables').findOne({ name: 'tx-T4' }))._id)], mergedTableNames: ['tx-T4'] });
      await setTable('tx-T4', { status: 'Occupied', mergedWithTableId: String((await tdb(A).collection('restauranttables').findOne({ name: 'tx-T3' }))._id) });
      const snap = [await table('tx-T3'), await table('tx-T4')];
      const mine = await mk([{ name: 'tx-A', price: 100, quantity: 1 }], { dine: true, table: 'tx-T2' });
      const r5 = await cancelVia(route, tokA, mine);
      assert(r5.status === 200 && (await sameTable('tx-T3', snap[0])) && (await sameTable('tx-T4', snap[1])) && (await table('tx-T2')).status === 'Available', `[${route} route] a merged group owned by another order is left untouched while this order's own table is released`);
      // 6. takeaway
      const take = await mk([{ name: 'tx-A', price: 100, quantity: 1 }]);
      const r6 = await cancelVia(route, tokA, take);
      assert(r6.status === 200 && (await sameTable('tx-T3', snap[0])) && (await sameTable('tx-T4', snap[1])) && (await sameTable('tx-T1', heldByOther)), `[${route} route] cancelling a takeaway order changes no table`);
      // 7. concurrent reassignment
      let bad = 0;
      for (let i = 0; i < 8; i += 1) {
        await freeTable('tx-T2');
        const x = await mk([{ name: 'tx-A', price: 100, quantity: 1 }], { dine: true, table: 'tx-T2' });
        const y = String(OID(crypto.randomBytes(12).toString('hex')));
        const [res] = await Promise.all([cancelVia(route, tokA, x), setTable('tx-T2', { status: 'Occupied', currentOrderId: y, currentOrderNumber: 'REASSIGNED' })]);
        const t = await table('tx-T2');
        if (res.status !== 200 || (await orderDoc(x.orderNumber)).orderStatus !== 'CANCELLED' || t.status !== 'Occupied' || t.currentOrderId !== y) bad += 1;
      }
      assert(bad === 0, `[${route} route] eight races between cancelling an order and re-assigning its table: the new owner always keeps the table (${bad} violations)`);
    }

    // ============================================================ [5] concurrency with sales
    console.log('\n[5] Concurrent sales and cancellations of the same inventory item...');
    {
      const start = await stock('tx-C');
      const pre = [];
      for (let i = 0; i < 6; i += 1) pre.push(await mk([{ name: 'tx-C', price: 100, quantity: 1 }]));
      const base = await stock('tx-C');
      const mark = new Date();
      const jobs = [
        ...pre.map((o, i) => cancelVia(ROUTES[i % 2], i % 3 === 0 ? tokA : manager.token, o)),
        // the sales run one after another while the six cancellations race them (simultaneous sales are a separate, pre-existing issue: see the observation below)
        (async () => {
          const made = [];
          for (let i = 0; i < 6; i += 1) made.push(await mk([{ name: 'tx-C', price: 100, quantity: 1 }]));
          return made;
        })(),
      ];
      const settled = await Promise.allSettled(jobs);
      const rejected = settled.filter((s) => s.status === 'rejected').map((s) => String(s.reason?.message).slice(0, 140));
      if (rejected.length) console.log(`INFO|rejected sales during the race: ${JSON.stringify(rejected)}`);
      const final = await stock('tx-C');
      const rows = await tdb(A).collection('inventorytransactions').find({ ingredientName: 'tx-C', createdAt: { $gte: mark } }).toArray();
      const cancelRows = rows.filter((r) => r.transactionType === 'Order Cancellation');
      const net = rows.reduce((s, r) => s + Number(r.quantityChanged), 0);
      const sampleSale = rows.find((r) => r.transactionType !== 'Order Cancellation');
      console.log(`INFO|sample sale ledger row: ${JSON.stringify({ t: sampleSale?.transactionType, q: sampleSale?.quantityChanged, prev: sampleSale?.previousStock, rem: sampleSale?.remainingStock })}`);
      console.log(`INFO|six cancellations racing six sales: start ${start}, before ${base}, final ${final}; ledger rows ${rows.length} (cancellations ${cancelRows.length}); net ledger change ${net}; cancel statuses ${settled.slice(0, 6).map((s) => s.value?.status).join(',')}`);
      const salesOk = settled[6].status === 'fulfilled' ? settled[6].value.length : 0;
      assert(settled.slice(0, 6).every((s) => s.value?.status === 200) && salesOk === 6, `All six cancellations and all six sales succeeded (sales: ${salesOk})`);
      assert(final === base - salesOk + 6, `The final stock equals starting stock - legitimate sales + legitimate restorations (${base} - ${salesOk} + 6 = ${final})`);
      assert(cancelRows.length === 6 && cancelRows.every((r) => Math.abs(r.previousStock + r.quantityChanged - r.remainingStock) < 1e-9) && net === final - base, `The ledger matches the inventory: 6 cancellation rows, each consistent, and the signed ledger total (${net}) equals the stock change (${final - base})`);
    }
    {
      // OBSERVATION of a PRE-EXISTING defect outside the cancellation transaction (no assertion): six SIMULTANEOUS sales on one product.
      // Order creation can fail with a 409 duplicate key and its rollback restores stock through the old non-transactional path.
      const base = await stock('tx-D');
      const mark = new Date();
      const results = await Promise.allSettled(Array.from({ length: 6 }, () => mk([{ name: 'tx-D', price: 100, quantity: 1 }])));
      const created = results.filter((r) => r.status === 'fulfilled').length;
      const rows = await tdb(A).collection('inventorytransactions').find({ ingredientName: 'tx-D', createdAt: { $gte: mark } }).toArray();
      const ledgerNet = rows.reduce((s, r) => s + Number(r.quantityChanged), 0);
      const final = await stock('tx-D');
      const reasons = [...new Set(results.filter((r) => r.status === 'rejected').map((r) => String(r.reason?.message).slice(0, 110)))];
      const byType = {};
      for (const r of rows) {
        byType[r.transactionType] = byType[r.transactionType] || { signed: 0, rows: 0 };
        byType[r.transactionType].signed += Number(r.quantityChanged);
        byType[r.transactionType].rows += 1;
      }
      console.log(`INFO|OBSERVATION (simultaneous sales, pre-existing): ${created} of 6 orders created; rejected: ${JSON.stringify(reasons)}; stock ${base} -> ${final} (change ${final - base}, expected ${-created}); signed ledger total ${ledgerNet}; ledger signed-total/rows by type ${JSON.stringify(byType)}`);
    }
    {
      // Observation only: partial refunds are NOT part of the cancellation transaction (non-cancellation caller, unchanged)
      let lost = 0;
      for (let round = 0; round < 3; round += 1) {
        const orders = [];
        for (let i = 0; i < 6; i += 1) orders.push(await mk([{ name: 'tx-D', price: 100, quantity: 1 }]));
        const base = await stock('tx-D');
        await Promise.allSettled([
          ...orders.map((o) => api('POST', `/orders/${o.orderNumber}/refund`, { token: tokA, body: { items: [{ name: 'tx-D', quantity: 1 }], reason: 'race' } })),
          ...Array.from({ length: 6 }, () => mk([{ name: 'tx-D', price: 100, quantity: 1 }])),
        ]);
        lost += Math.abs((await stock('tx-D')) - base);
      }
      console.log(`INFO|OBSERVATION (partial refund route, not transactional): units lost or gained over 3 rounds of 6 refunds racing 6 sales: ${lost}`);
    }

    // ============================================================ [6] transaction retry, commit uncertainty and post-commit side effects
    console.log('\n[6] Transaction retries, commit handling and post-commit side effects...');
    {
      // a transient transaction error: the driver retries the WHOLE callback, which starts again from the stored order
      for (const route of ROUTES) {
        await freeTable('tx-T1');
        const order = await mk([{ name: 'tx-A', price: 100, quantity: 1 }], { dine: true, table: 'tx-T1' });
        const a0 = await stock('tx-A');
        const ev0 = cancelEvents(order);
        const p = injectOnce({ method: 'findOneAndUpdate', coll: 'products', error: transientError });
        trace.ops = [];
        trace.on = true;
        const res = await cancelVia(route, tokA, order);
        trace.on = false;
        clearInject();
        await sleep(300);
        const attempts = trace.ops.filter((o) => o.coll === 'orders' && o.method === 'findOne').length;
        assert(p.fired && res.status === 200 && attempts === 2, `[${route} route] a transient transaction error is retried by the driver (order re-read ${attempts} times) and the cancellation succeeds`);
        assert((await stock('tx-A')) === a0 + 1 && (await ledgerRows(order.orderNumber, { transactionType: 'Order Cancellation' })).length === 1 && (await audits(order.orderNumber)).length === 1, `[${route} route] after the retry: stock restored once, one ledger row, one success audit record`);
        assert(cancelEvents(order) - ev0 === 1 && cacheStatus(order) === 'CANCELLED', `[${route} route] the retry produced exactly one cancellation event and the cache file shows the committed state`);
      }
      // an aborted attempt publishes nothing
      {
        const order = await mk([{ name: 'tx-A', price: 100, quantity: 1 }]);
        const ev0 = cancelEvents(order);
        injectOnce({ method: 'insertOne', coll: 'activitylogs', error: () => new Error('injected audit failure') });
        const res = await cancelVia('orders', tokA, order);
        clearInject();
        await sleep(300);
        assert(res.status >= 500 && cancelEvents(order) === ev0 && cacheStatus(order) !== 'CANCELLED' && (await orderDoc(order.orderNumber)).orderStatus !== 'CANCELLED', 'An aborted cancellation emits no event, does not touch the cache file and leaves the order uncancelled');
        const retry = await cancelVia('manager', tokA, order);
        await sleep(300);
        assert(retry.status === 200 && cancelEvents(order) - ev0 === 1 && cacheStatus(order) === 'CANCELLED', 'The later successful cancellation then publishes exactly once');
      }
      // an ambiguous commit that the driver resolves by retrying the commit
      for (const [label, data] of [
        ['a write-concern error on the commit (the commit was applied)', { failCommands: ['commitTransaction'], writeConcernError: { code: 64, codeName: 'WriteConcernFailed', errmsg: 'injected' } }],
        ['a connection that closes before the commit (the commit was not applied)', { failCommands: ['commitTransaction'], closeConnection: true }],
      ]) {
        const order = await mk([{ name: 'tx-A', price: 100, quantity: 1 }]);
        const a0 = await stock('tx-A');
        const ev0 = cancelEvents(order);
        await failPoint({ times: 1 }, data);
        const res = await cancelVia('orders', tokA, order);
        await failPoint('off');
        await sleep(300);
        assert(res.status === 200 && (await stock('tx-A')) === a0 + 1 && (await ledgerRows(order.orderNumber, { transactionType: 'Order Cancellation' })).length === 1 && (await audits(order.orderNumber)).length === 1 && cancelEvents(order) - ev0 === 1, `Unknown commit result after ${label}: the driver retries the commit; exactly one cancellation, one ledger row, one audit record, one event`);
      }
    }

    // ============================================================ [7] persistent uncertainty (the driver gives up after its 120 s limit)
    console.log('\n[7] Commit uncertainty that persists (each case takes about two minutes)...');
    {
      const order = await mk([{ name: 'tx-A', price: 100, quantity: 1 }]);
      const a0 = await stock('tx-A');
      const ev0 = cancelEvents(order);
      await failPoint('alwaysOn', { failCommands: ['commitTransaction'], writeConcernError: { code: 64, codeName: 'WriteConcernFailed', errmsg: 'injected' } });
      const res = await cancelVia('orders', tokA, order);
      await failPoint('off');
      await sleep(300);
      const audit = (await audits(order.orderNumber))[0];
      console.log(`INFO|persistent unknown commit, commit WAS applied: HTTP ${res.status}; order ${(await orderDoc(order.orderNumber)).orderStatus}; audit records ${(await audits(order.orderNumber)).length}`);
      assert(res.status === 200 && Boolean(audit?.metadata?.cancellationRequestId) && (await stock('tx-A')) === a0 + 1 && cancelEvents(order) - ev0 === 1, 'An unknown commit that was in fact applied is confirmed through its own audit record (request id) and reported as success exactly once');
    }
    {
      const order = await mk([{ name: 'tx-A', price: 100, quantity: 1 }]);
      const a0 = await stock('tx-A');
      const ev0 = cancelEvents(order);
      // an error that is labelled "unknown commit result" and keeps failing (the commit is never applied); no connection churn
      await failPoint('alwaysOn', { failCommands: ['commitTransaction'], errorCode: 91, errorLabels: ['UnknownTransactionCommitResult'] });
      const res = await cancelVia('manager', tokA, order);
      for (let i = 0; i < 5; i += 1) {
        try {
          await failPoint('off');
          break;
        } catch {
          await sleep(1000);
        }
      }
      await sleep(300);
      const d = await orderDoc(order.orderNumber);
      console.log(`INFO|persistent unknown commit, commit NOT applied: HTTP ${res.status} ${res.json?.code}; order ${d.orderStatus}`);
      assert(res.status === 503 && res.json?.code === 'CANCELLATION_RESULT_UNKNOWN' && !/mongo|replica|stack/i.test(res.text), 'A commit that stays unconfirmed is reported as an unknown result (503), never as success and never as a confirmed rollback');
      assert(d.orderStatus !== 'CANCELLED' && (await stock('tx-A')) === a0 && (await audits(order.orderNumber)).length === 0 && cancelEvents(order) === ev0 && cacheStatus(order) !== 'CANCELLED', 'Nothing was published or changed for the unconfirmed attempt (the open transaction was never committed)');
      let retry = null;
      for (let i = 0; i < 4 && (!retry || retry.status >= 500); i += 1) {
        if (i) await sleep(20000);
        retry = await cancelVia('orders', tokA, order);
      }
      assert(retry.status === 200 && (await stock('tx-A')) === a0 + 1 && (await audits(order.orderNumber)).length === 1, 'After the interruption the order can be cancelled again, once');
    }

    ws.ws.close();
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> TRANSACTIONAL CANCELLATION CHECKS PASSED <<<' : '>>> SOME TRANSACTIONAL CANCELLATION CHECKS FAILED <<<');
    void varRes;
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    clearInject();
    await failPoint('off').catch(() => {});
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Transaction harness error:', err);
  process.exit(1);
});
