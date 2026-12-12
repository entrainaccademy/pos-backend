// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// Step 8.4.5B.1B — findings F-16 and F-17: ORDER MERGE as one database transaction.
// Old route: it read the target and every source, saved the target (version-checked), then saved each source as CANCELLED with scalar
// fields only (NOT version-checked). F-16: an add-items on the target made the merge fail with a 500. F-17: an add-items on a SOURCE
// committed between the read and the source save was silently lost (the source was cancelled holding units that were deducted from
// stock, the target never received them, HTTP 200).
// Every scenario verifies order state, item quantities, totals, stock, the inventory ledger, KOT history and the tables.
// Concurrency is deterministic: the merge transaction is HELD at its own target write (after its reads), the competing add-items is
// committed in the gap, then the merge is released. Synthetic data only; isolated single-node replica set. Fault injection is
// simulated (it is NOT a process-kill test).
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5027;
const BASE_URL = `http://localhost:${PORT}/api`;
const A = 'shop_laban_01';
const B = 'shop_mg_b';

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
const pwd = () => `Mg!${crypto.randomBytes(9).toString('hex')}Zq`;
const client = () => mongoose.connection.getClient();
const tdb = (id) => client().db(`tenant_${id}`);
const round2 = (n) => Math.round(n * 100) / 100;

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

// ------------------------------------------------------------------------------------------- instrumentation (test only)
const proto = mongoose.Collection.prototype;
const inject = { plan: null };
const gate = { armed: null };
const hasSession = (args) => args.some((a) => a && typeof a === 'object' && !Array.isArray(a) && Boolean(a.session));
for (const method of ['updateOne', 'updateMany', 'findOneAndUpdate', 'insertOne']) {
  const original = proto[method];
  proto[method] = function (...args) {
    // held write: the first TRANSACTIONAL orders write whose update matches
    const g = gate.armed;
    if (g && !g.hit && method === 'updateOne' && this.name === 'orders' && hasSession(args) && g.match(JSON.stringify(args[1] || {}))) {
      g.hit = true;
      g.reached();
      return g.release.then(() => original.apply(this, args));
    }
    const p = inject.plan;
    if (p && p.method === method && p.coll === this.name && hasSession(args)) {
      p.seen += 1;
      if (p.seen === p.nth) {
        p.fired = true;
        return Promise.reject(p.error());
      }
    }
    return original.apply(this, args);
  };
}
const arm = (match) => {
  const g = { hit: false, match };
  g.reachedP = new Promise((r) => (g.reached = r));
  g.release = new Promise((r) => (g.open = r));
  gate.armed = g;
  return g;
};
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
  console.log('\n=== TRANSACTIONAL ORDER MERGE (findings F-16 and F-17) ===');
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
    await api('POST', '/superadmin/shops', { token: superTok, body: { shopId: B, name: 'MG Shop B', branch: 'X', phone: '+91 90000 00069', email: 'mg_b@example.test', plan: 'Enterprise', adminName: 'MG B Admin', adminEmail: 'mg_b@example.test', adminPassword: bPw } });
    const tokBAdmin = (await login('mg_b@example.test', bPw)).json.token;
    const mkStaff = async (admin, role, tag) => {
      const email = `mg_${tag}_${crypto.randomBytes(3).toString('hex')}@example.test`;
      const password = pwd();
      await api('POST', '/users', { token: admin, body: { name: `MG ${tag}`, email, password, role } });
      return (await login(email, password)).json.token;
    };
    const cashier = await mkStaff(tokA, 'cashier', 'c1');
    const cashier2 = await mkStaff(tokA, 'cashier', 'c2');
    const waiter = await mkStaff(tokA, 'waiter', 'w1');
    const cashierB = await mkStaff(tokBAdmin, 'cashier', 'b1');
    assert(Boolean(cashier && cashier2 && waiter && cashierB), 'Fixture: admin, two cashiers, a waiter and a second-tenant cashier');

    const prods = ['Base', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'P10', 'P11'];
    for (const n of prods) {
      await api('POST', '/products', { token: tokA, body: { name: `mg-${n}`, category: 'Dessert', price: 100, trackStock: true, isAvailable: true, stockQuantity: 500 } });
      await api('POST', '/products', { token: tokBAdmin, body: { name: `mg-${n}`, category: 'Dessert', price: 100, trackStock: true, isAvailable: true, stockQuantity: 500 } });
    }
    const stock = async (n, db = A) => (await tdb(db).collection('products').findOne({ name: `mg-${n}` })).stockQuantity;
    const ledgerRows = (db = A) => tdb(db).collection('inventorytransactions').countDocuments({});
    let tableSeq = 0;
    const mkTable = async (db = A, adminTok = tokA) => {
      const name = `mg-T${(tableSeq += 1)}`;
      await api('POST', '/tables', { token: adminTok, body: { name, section: 'Main', capacity: 4 } });
      return tdb(db).collection('restauranttables').findOne({ name });
    };
    const line = (i) => ({ category: 'Dessert', total: i.price * i.quantity, ...i });
    const std = (n, q = 1) => ({ name: `mg-${n}`, price: 100, quantity: q });
    const openOrder = async (items, { token = cashier, db = A, adminTok = tokA } = {}) => {
      const t = await mkTable(db, adminTok);
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      const r = await api('POST', '/orders', { token, body: { serviceType: 'Dine in', tableId: String(t._id), tableNumber: t.name, items: items.map(line), subtotal: total, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total, paymentMethod: 'Pending' } });
      if (r.status !== 201) throw new Error(`fixture order failed: ${r.status} ${r.text}`);
      return { orderNumber: r.json.data.orderNumber, id: String(r.json.data._id), table: t };
    };
    const addItems = (o, items, token = cashier2) => api('POST', `/orders/${o.orderNumber}/add-items`, { token, body: { items: items.map(line), kitchenNotes: '' } });
    const merge = (target, sources, token = cashier) => api('POST', '/orders/merge', { token, body: { targetOrderId: target.id, sourceOrderIds: sources.map((s) => s.id) } });
    const orderDoc = (o, db = A) => tdb(db).collection('orders').findOne({ orderNumber: o.orderNumber });
    const qty = (doc, n) => (doc.items || []).filter((i) => i.name === `mg-${n}`).reduce((s, i) => s + i.quantity, 0);
    const kotNums = (doc) => (doc.kotRecords || []).map((k) => k.kotNumber);
    const isLive = (d) => d.paymentStatus !== 'CANCELLED' && !['CANCELLED', 'REFUNDED', 'COMPLETED'].includes(d.orderStatus);
    const expected = (doc) => {
      const sub = (doc.items || []).reduce((s, i) => s + i.price * i.quantity, 0);
      const disc = Math.min(sub, Number(doc.discount || 0));
      const taxable = Math.max(0, sub - disc);
      const tax = round2((taxable * 5) / 100);
      return { subtotal: round2(sub), tax, total: Math.round(taxable + tax) };
    };
    const totalsOk = (doc) => {
      const e = expected(doc);
      return doc.subtotal === e.subtotal && doc.tax === e.tax && doc.total === e.total;
    };
    const tableDoc = (t) => tdb(A).collection('restauranttables').findOne({ _id: t._id });
    const ws = await wsConnect(tokA);
    const events = (name, o) => ws.events.filter((e) => e[0] === name && JSON.stringify(e[1] || {}).includes(o.orderNumber)).length;

    // the full observable state of a set of orders, their tables and the stock/ledger of some products
    const snap = async (orders, names) => {
      const docs = [];
      for (const o of orders) {
        const d = await orderDoc(o);
        const t = await tableDoc(o.table);
        docs.push({ n: o.orderNumber, st: `${d.paymentStatus}/${d.orderStatus}`, items: (d.items || []).map((i) => `${i.name}:${i.quantity}:${i.price}`), subtotal: d.subtotal, tax: d.tax, total: d.total, discount: d.discount, kots: kotNums(d), merged: (d.mergedFromOrders || []).length, into: d.mergedIntoOrderNumber || '', notes: d.kitchenNotes || '', table: `${t.status}/${t.currentOrderNumber || '-'}`, v: d.__v });
      }
      const stocks = {};
      for (const n of names) stocks[n] = await stock(n);
      return JSON.stringify({ docs, stocks, ledger: await ledgerRows() });
    };

    const mergedOk = async (target, sources, label) => {
      const t = await orderDoc(target);
      assert(t.paymentStatus !== 'CANCELLED' && isLive(t), `${label}: the target is still open (${t.paymentStatus}/${t.orderStatus})`);
      assert(totalsOk(t), `${label}: the target's subtotal, tax and total equal the recalculation from its stored items (total ${t.total})`);
      assert((t.mergedFromOrders || []).length === sources.length && sources.every((s) => (t.mergedFromOrders || []).some((m) => m.orderNumber === s.orderNumber)), `${label}: the merge trail names each source exactly once`);
      for (const s of sources) {
        const sd = await orderDoc(s);
        const st = await tableDoc(s.table);
        assert(sd.paymentStatus === 'CANCELLED' && sd.orderStatus === 'CANCELLED' && sd.mergedIntoOrderNumber === target.orderNumber, `${label}: source ${s.orderNumber} is cancelled and points at the target`);
        assert(st.status === 'Available' && !st.currentOrderNumber, `${label}: source ${s.orderNumber}'s table was released`);
      }
      const tt = await tableDoc(target.table);
      assert(tt.status === 'Occupied' && tt.currentOrderNumber === target.orderNumber, `${label}: the target's table stays occupied by the target`);
    };

    // ============================================================ [1] sequential merge
    console.log('\n[1] Normal sequential merge (and the final-state invariants every later scenario re-checks)...');
    {
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base'), std('P1', 2)]);
      await tdb(A).collection('orders').updateOne({ orderNumber: source.orderNumber }, { $set: { discount: 10, kitchenNotes: 'src note' } });
      const s0 = await stock('P1');
      const l0 = await ledgerRows();
      const sourceKots = kotNums(await orderDoc(source));
      const u0 = events('order:updated', target);
      const c0 = events('order:cancelled', source);
      const r = await merge(target, [source]);
      await sleep(300);
      assert(r.status === 200 && r.json?.success === true, `Sequential merge answers 200 (${r.status})`);
      assert(/^Merged .* into /.test(r.json?.message || '') && r.json?.data?.orderNumber === target.orderNumber, 'The response keeps its contract (message and the merged target in data)');
      await mergedOk(target, [source], 'Sequential');
      const t = await orderDoc(target);
      assert(qty(t, 'Base') === 2 && qty(t, 'P1') === 2, `Quantities folded: Base ${qty(t, 'Base')}, P1 ${qty(t, 'P1')}`);
      assert(t.discount === 10, `The source discount is carried over (${t.discount})`);
      assert(/src note/.test(t.kitchenNotes || ''), 'The source kitchen notes are carried over');
      assert(sourceKots.every((k) => (t.kotRecords || []).some((x) => x.kotNumber === k && /From /.test(x.notes || ''))), `The source KOT history is copied onto the target (${kotNums(t).join(', ')})`);
      assert((await stock('P1')) === s0 && (await ledgerRows()) === l0, 'Merging changes no stock and writes no ledger row');
      assert(events('order:updated', target) - u0 === 1 && events('order:cancelled', source) - c0 === 1, 'One order:updated for the target and one order:cancelled for the source after the commit');
    }

    // ============================================================ [2] [3] add-items committed BEFORE the merge
    console.log('\n[2][3] Add-items committed before the merge is included...');
    for (const where of ['source', 'target']) {
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base')]);
      const p = where === 'source' ? 'P2' : 'P3';
      const s0 = await stock(p);
      const a = await addItems(where === 'source' ? source : target, [std(p, 2)]);
      const r = await merge(target, [source]);
      const t = await orderDoc(target);
      assert(a.status === 200 && r.status === 200, `Add-items to the ${where} then merge: 200/200 (${a.status}/${r.status})`);
      await mergedOk(target, [source], `Added to ${where} first`);
      assert(qty(t, p) === 2 && qty(t, 'Base') === 2, `The added units are on the target (${p} ${qty(t, p)}, Base ${qty(t, 'Base')})`);
      assert(s0 - (await stock(p)) === 2, 'Stock was deducted once, by the add-items only');
      assert(kotNums(t).length === 3, `KOT history has the target's two and the source's one (${kotNums(t).join(', ')})`);
    }

    // ============================================================ [4] F-17 add-items on the SOURCE during the merge
    console.log('\n[4] F-17: add-items committed to the SOURCE while the merge is in flight...');
    {
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base')]);
      const s0 = await stock('P4');
      const g = arm((u) => u.includes('mergedFromOrders'));
      const mergeP = merge(target, [source]);
      const reached = await Promise.race([g.reachedP.then(() => true), sleep(8000).then(() => false)]);
      assert(reached, 'Fixture: the merge transaction was held after its reads, before its first write');
      const add = await addItems(source, [std('P4', 2)]);
      g.open();
      const r = await mergeP;
      gate.armed = null;
      await sleep(300);
      const t = await orderDoc(target);
      const sd = await orderDoc(source);
      info(`[4] merge ${r.status}, add ${add.status}; target P4 ${qty(t, 'P4')}, source ${sd.orderStatus} P4 ${qty(sd, 'P4')}, deducted ${s0 - (await stock('P4'))}`);
      assert(add.status === 200, `The concurrent add-items is acknowledged (${add.status})`);
      assert(r.status === 200, `The merge succeeds after its automatic retry (${r.status}), it does not fail and does not lose the items`);
      assert(qty(t, 'P4') === 2 && qty(t, 'Base') === 2, `The target holds the added units (P4 ${qty(t, 'P4')}) and both Base units (${qty(t, 'Base')})`);
      assert(s0 - (await stock('P4')) === qty(t, 'P4'), 'The units deducted from stock equal the units on the target: nothing is deducted but unbilled');
      await mergedOk(target, [source], 'F-17');
      assert(kotNums(t).some((k) => !k.startsWith(`KOT-${target.orderNumber}`)) || kotNums(t).length >= 3, `The add-items KOT record of the source reached the target (${kotNums(t).join(', ')})`);
    }

    // ============================================================ [5] F-16 add-items on the TARGET during the merge
    console.log('\n[5] F-16: add-items committed to the TARGET while the merge is in flight...');
    {
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base')]);
      const s0 = await stock('P5');
      const g = arm((u) => u.includes('mergedFromOrders'));
      const mergeP = merge(target, [source]);
      await Promise.race([g.reachedP, sleep(8000)]);
      const add = await addItems(target, [std('P5', 2)]);
      g.open();
      const r = await mergeP;
      gate.armed = null;
      await sleep(300);
      const t = await orderDoc(target);
      info(`[5] merge ${r.status}, add ${add.status}; target P5 ${qty(t, 'P5')}, deducted ${s0 - (await stock('P5'))}`);
      assert(add.status === 200 && r.status === 200, `Both succeed (add ${add.status}, merge ${r.status}); the old route answered the merge with a 500`);
      assert(qty(t, 'P5') === 2 && qty(t, 'Base') === 2 && s0 - (await stock('P5')) === 2, `Target: P5 ${qty(t, 'P5')}, Base ${qty(t, 'Base')}; stock deducted ${s0 - (await stock('P5'))}`);
      await mergedOk(target, [source], 'F-16');
      assert(kotNums(t).length === 3, `The target's KOT history keeps the add-items KOT and the source's (${kotNums(t).join(', ')})`);
    }

    // ============================================================ [5b] add-items on the target AFTER the merge's writes, before its commit
    console.log('\n[5b] Add-items on the target while the merge already holds its writes...');
    {
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base')]);
      const s0 = await stock('P6');
      const g = arm((u) => u.includes('"CANCELLED"'));
      const mergeP = merge(target, [source]);
      await Promise.race([g.reachedP, sleep(8000)]);
      const addP = addItems(target, [std('P6', 1)]);
      await sleep(1500);
      g.open();
      const [r, add] = await Promise.all([mergeP, addP]);
      gate.armed = null;
      await sleep(300);
      const t = await orderDoc(target);
      const live = [t, await orderDoc(source)].filter(isLive);
      assert(r.status === 200 && add.status === 200, `Both succeed in a serial order (merge ${r.status}, add ${add.status})`);
      assert(qty(t, 'P6') === 1 && s0 - (await stock('P6')) === 1 && live.reduce((n, d) => n + qty(d, 'P6'), 0) === 1, 'The added unit is stored once on the one live order and deducted once');
      assert(totalsOk(t) && qty(t, 'Base') === 2, 'The target total matches its items and both Base units are there');
    }

    // ============================================================ [6] multiple sources
    console.log('\n[6] Merge of several sources, one of which receives an add-items during the merge...');
    {
      const target = await openOrder([std('Base')]);
      const s1 = await openOrder([std('Base')]);
      const s2 = await openOrder([std('Base'), std('P7')]);
      const s3 = await openOrder([std('P8')]);
      const p0 = { P9: await stock('P9') };
      const g = arm((u) => u.includes('mergedFromOrders'));
      const mergeP = merge(target, [s1, s2, s3]);
      await Promise.race([g.reachedP, sleep(8000)]);
      const add = await addItems(s2, [std('P9', 3)]);
      g.open();
      const r = await mergeP;
      gate.armed = null;
      await sleep(300);
      const t = await orderDoc(target);
      assert(add.status === 200 && r.status === 200, `Three sources merged, concurrent add on the middle one: ${r.status}/${add.status}`);
      await mergedOk(target, [s1, s2, s3], 'Multi-source');
      assert(qty(t, 'Base') === 3 && qty(t, 'P7') === 1 && qty(t, 'P8') === 1 && qty(t, 'P9') === 3, `Every unit is on the target (Base ${qty(t, 'Base')}, P7 ${qty(t, 'P7')}, P8 ${qty(t, 'P8')}, P9 ${qty(t, 'P9')})`);
      assert(p0.P9 - (await stock('P9')) === 3, 'The three added units were deducted exactly once');
      const unique = new Set((t.mergedFromOrders || []).map((m) => m.orderNumber));
      assert(unique.size === 3, 'The merge trail has one entry per source (no duplicates after the retry)');
    }

    // ============================================================ [7] failure after the target write, before the source cancellation
    console.log('\n[7] A failure after the target was modified but before a source is cancelled rolls everything back...');
    {
      const cases = [
        ['the source save fails (after the target save)', { method: 'updateOne', coll: 'orders', nth: 2 }],
        ['the second source save fails (after one source was cancelled)', { method: 'updateOne', coll: 'orders', nth: 3 }, true],
        ['the table release fails (after the target and the source were saved)', { method: 'updateMany', coll: 'restauranttables' }],
      ];
      for (const [label, spec, twoSources] of cases) {
        const target = await openOrder([std('Base')]);
        const s1 = await openOrder([std('Base')]);
        const s2 = twoSources ? await openOrder([std('P10')]) : null;
        const all = [target, s1, ...(s2 ? [s2] : [])];
        const before = await snap(all, ['Base', 'P10']);
        const u0 = events('order:updated', target);
        const c0 = events('order:cancelled', s1);
        injectOnce({ ...spec });
        const r = await merge(target, [s1, ...(s2 ? [s2] : [])]);
        const p = clearInject();
        await sleep(300);
        info(`[7] ${label}: fired=${p?.fired} HTTP ${r.status}`);
        assert(p?.fired === true && r.status >= 400, `Failure — ${label}: the failure was injected and the merge failed (HTTP ${r.status})`);
        assert(before === (await snap(all, ['Base', 'P10'])), `Failure — ${label}: target, sources, totals, KOT history, tables, stock and ledger are exactly as before (the target's version is unchanged too)`);
        assert(events('order:updated', target) === u0 && events('order:cancelled', s1) === c0, `Failure — ${label}: no event was published`);
        const retry = await merge(target, [s1, ...(s2 ? [s2] : [])]);
        assert(retry.status === 200, `Failure — ${label}: the same merge succeeds afterwards (${retry.status})`);
        await mergedOk(target, [s1, ...(s2 ? [s2] : [])], `After "${label}"`);
      }
    }

    // ============================================================ [8] retry after a transaction conflict
    console.log('\n[8] A transaction conflict is retried by the driver; nothing is duplicated...');
    {
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base'), std('P11')]);
      await tdb(A).collection('orders').updateOne({ orderNumber: source.orderNumber }, { $set: { discount: 10 } });
      const s0 = await stock('P11');
      const l0 = await ledgerRows();
      injectOnce({ method: 'updateOne', coll: 'orders', nth: 2, error: transientError });
      const r = await merge(target, [source]);
      const p = clearInject();
      await sleep(300);
      const t = await orderDoc(target);
      assert(p?.fired === true && r.status === 200, `A transient conflict after the target save was injected and the merge still succeeded (${r.status})`);
      assert(qty(t, 'Base') === 2 && qty(t, 'P11') === 1 && t.discount === 10, `Items and the discount were folded exactly once (Base ${qty(t, 'Base')}, P11 ${qty(t, 'P11')}, discount ${t.discount})`);
      assert(kotNums(t).length === 2 && (t.mergedFromOrders || []).length === 1, 'KOT history and the merge trail have no duplicate');
      assert((await stock('P11')) === s0 && (await ledgerRows()) === l0, 'Stock and ledger were not touched by the retry');
      await mergedOk(target, [source], 'Retried');

      // a commit the server rejects before applying anything: confirmed abort, nothing changes
      const t2 = await openOrder([std('Base')]);
      const s2 = await openOrder([std('Base')]);
      const before = await snap([t2, s2], ['Base']);
      await failPoint({ times: 1 }, { failCommands: ['commitTransaction'], errorCode: 2, errmsg: 'injected commit failure' });
      const rc = await merge(t2, [s2]);
      await failPoint('off');
      await sleep(300);
      assert(rc.status >= 400 && before === (await snap([t2, s2], ['Base'])), `A commit that fails before being applied leaves nothing behind (HTTP ${rc.status})`);
      assert((await merge(t2, [s2])).status === 200, 'The same merge succeeds afterwards');

      // a connection that closes before the commit: the driver resolves it by retrying the commit
      const t3 = await openOrder([std('Base')]);
      const s3 = await openOrder([std('Base')]);
      await failPoint({ times: 1 }, { failCommands: ['commitTransaction'], closeConnection: true });
      const rd = await merge(t3, [s3]);
      await failPoint('off');
      await sleep(300);
      const td = await orderDoc(t3);
      assert(rd.status === 200 && qty(td, 'Base') === 2 && (td.mergedFromOrders || []).length === 1, `A closed connection at commit is resolved without duplicating anything (${rd.status}, Base ${qty(td, 'Base')})`);

      // an unconfirmed commit is reported as unknown, never as success
      const t4 = await openOrder([std('Base')]);
      const s4 = await openOrder([std('Base')]);
      await failPoint('alwaysOn', { failCommands: ['commitTransaction'], writeConcernError: { code: 64, codeName: 'WriteConcernFailed', errmsg: 'injected' } });
      const ru = await merge(t4, [s4]);
      await failPoint('off');
      await sleep(300);
      info(`[8] unknown commit: HTTP ${ru.status} ${ru.json?.code}`);
      assert(ru.status === 503 && ru.json?.code === 'ORDER_MERGE_RESULT_UNKNOWN', 'An unconfirmed commit is reported as 503 ORDER_MERGE_RESULT_UNKNOWN, not as success');
      const tu = await orderDoc(t4);
      assert(totalsOk(tu) && qty(tu, 'Base') === (isLive(await orderDoc(s4)) ? 1 : 2), 'The stored state is internally consistent whichever way the commit went');
    }

    // ============================================================ [9] repeated request
    console.log('\n[9] The same merge request repeated...');
    {
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base'), std('P1')]);
      const first = await merge(target, [source]);
      const after1 = await snap([target, source], ['Base', 'P1']);
      const u0 = events('order:updated', target);
      const again = await merge(target, [source]);
      const sameSource = await merge(target, [source, source]);
      await sleep(300);
      assert(first.status === 200, 'First merge succeeds');
      assert(again.status === 400 && /already cancelled and cannot be merged/.test(again.json?.error || ''), `The repeat is refused (${again.status}: ${again.json?.error})`);
      assert(sameSource.status === 400, `A repeat listing the source twice is refused too (${sameSource.status})`);
      assert(after1 === (await snap([target, source], ['Base', 'P1'])), 'Items, totals, KOT history, tables, stock and ledger are unchanged by the repeats (no duplicate items, no inventory change)');
      assert(events('order:updated', target) === u0, 'The repeats published nothing');
      // duplicated ids inside ONE request are folded once
      const t2 = await openOrder([std('Base')]);
      const s2 = await openOrder([std('Base')]);
      const dup = await api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: t2.id, sourceOrderIds: [s2.id, s2.id, t2.id] } });
      const td = await orderDoc(t2);
      assert(dup.status === 200 && qty(td, 'Base') === 2 && (td.mergedFromOrders || []).length === 1, 'A source listed twice (and the target listed as a source) is folded exactly once');
    }

    // ============================================================ [10] validation, roles, tenants, unrelated routes
    console.log('\n[10] Validation, roles, tenant isolation and the table merge are unaffected...');
    {
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base')]);
      const ghost = { id: '000000000000000000000000' };
      const e1 = await api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: ghost.id, sourceOrderIds: [source.id] } });
      const e2 = await api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: target.id, sourceOrderIds: [ghost.id] } });
      const e3 = await api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: target.id, sourceOrderIds: [] } });
      const e4 = await api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: target.id, sourceOrderIds: [target.id] } });
      const e5 = await api('POST', '/orders/merge', { token: waiter, body: { targetOrderId: target.id, sourceOrderIds: [source.id] } });
      assert(e1.status === 404 && /Target order not found/.test(e1.json?.error || ''), `Unknown target: 404 (${e1.status})`);
      assert(e2.status === 404 && /was not found/.test(e2.json?.error || ''), `Unknown source: 404 (${e2.status})`);
      assert(e3.status === 400 && e4.status === 400, `Empty / self-only source list: 400 (${e3.status}/${e4.status})`);
      assert(e5.status === 403, `Only cashiers may merge (${e5.status})`);
      assert(/^Select|Select/.test(e3.json?.error || ''), 'The existing validation messages are unchanged');

      const settled = await openOrder([std('Base')]);
      const paid = await api('POST', `/orders/${settled.orderNumber}/settle`, { token: cashier, body: { paymentMethod: 'Cash', cashTendered: 5000, changeDue: 0 } });
      const before = await snap([target, source], ['Base']);
      const e6 = await merge(target, [settled]);
      const e7 = await merge(settled, [source]);
      assert(paid.status === 200 && e6.status === 400 && /paid/.test(e6.json?.error || '') && e7.status === 400, `A paid order is refused as source and as target (${e6.status}/${e7.status})`);
      assert(before === (await snap([target, source], ['Base'])), 'Refused merges changed nothing');

      // tenant isolation
      const orderB = await openOrder([std('Base')], { token: cashierB, db: B, adminTok: tokBAdmin });
      const orderB2 = await openOrder([std('Base')], { token: cashierB, db: B, adminTok: tokBAdmin });
      const x1 = await api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: target.id, sourceOrderIds: [orderB.id] } });
      const x2 = await api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: orderB.id, sourceOrderIds: [source.id] } });
      assert(x1.status === 404 && x2.status === 404, `A cashier cannot merge another tenant's order, as source or target (${x1.status}/${x2.status})`);
      const bDoc = await orderDoc(orderB, B);
      assert(isLive(bDoc) && qty(bDoc, 'Base') === 1 && (bDoc.mergedFromOrders || []).length === 0, "The other tenant's order is untouched by the refused cross-tenant merges");
      const mb = await merge(orderB, [orderB2], cashierB);
      const bt = await orderDoc(orderB, B);
      assert(mb.status === 200 && qty(bt, 'Base') === 2, `Tenant B merges its own orders independently (${mb.status})`);

      // table merge is a different route and keeps working
      const o = await openOrder([std('Base')]);
      const sec = await mkTable();
      const tm = await api('POST', '/tables/merge', { token: cashier, body: { primaryTableId: String(o.table._id), secondaryTableIds: [String(sec._id)] } });
      const od = await orderDoc(o);
      const secd = await tableDoc(sec);
      assert(tm.status === 200 && qty(od, 'Base') === 1 && isLive(od), `Table merge still works (${tm.status}) and leaves the order intact`);
      assert(secd.mergedWithTableId && String(secd.mergedWithTableId) === String(o.table._id), 'The secondary table is attached to the primary');
    }

    ws.ws.close();
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> TRANSACTIONAL ORDER MERGE CHECKS PASSED <<<' : '>>> SOME TRANSACTIONAL ORDER MERGE CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    if (gate.armed) gate.armed.open?.();
    await failPoint('off').catch(() => {});
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Order merge harness error:', err);
  process.exit(1);
});
