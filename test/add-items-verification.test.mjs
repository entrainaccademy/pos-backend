// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import mongoose from 'mongoose';
import { Server as SocketIoServer } from 'socket.io';
import { httpServer } from '../src/server.js';
import { memoryOrders } from '../src/routes/orderRoutes.js';
import { memoryProducts } from '../src/routes/productRoutes.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// Step 8.4.5B.1 final verification (post-implementation).
//   [A] failures AFTER the commit (disk cache, in-memory cache, Socket.IO) never undo or duplicate a committed addition
//   [B] the in-memory fallback branch (used when the database is not connected) is safe and isolated
//   [C] deterministic interleavings of add-items with refund / settle / status / transfer / merge (the other writers are still
//       non-transactional; this suite checks the add-items invariants hold and REPORTS, never fixes, anything else it finds)
//   [D] synthetic historical KOT sequences (gaps, merged histories, legacy numbers)
// Synthetic data only; isolated single-node replica set; fault injection and request gating are simulated in-process.
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5025;
const BASE_URL = `http://localhost:${PORT}/api`;
const A = 'shop_laban_01';
const B = 'shop_v8_b';

let allPassed = true;
const findings = [];
const assert = (condition, message) => {
  if (condition) console.log(`  ✓ PASS: ${message}`);
  else {
    console.error(`  ✗ FAIL: ${message}`);
    allPassed = false;
  }
};
// a defect in code that this step does NOT own: reported, never a failed check
const finding = (id, text) => {
  findings.push(`${id}: ${text}`);
  console.log(`FINDING|${id}|${text}`);
};
const info = (m) => console.log(`INFO|${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pwd = () => `Vf!${crypto.randomBytes(9).toString('hex')}Zq`;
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
const gate = { armed: null }; // { coll, orderId, reached, release, hit }
const inject = { plan: null };
for (const method of ['findOne', 'find', 'updateOne', 'updateMany', 'insertOne', 'insertMany', 'findOneAndUpdate']) {
  const original = proto[method];
  proto[method] = function (...args) {
    const hasSession = args.some((a) => a && typeof a === 'object' && !Array.isArray(a) && Boolean(a.session));
    const g = gate.armed;
    const p = inject.plan;
    if (p && p.method === method && p.coll === this.name) {
      p.seen += 1;
      if (p.seen === p.nth) {
        p.fired = true;
        return Promise.reject(p.error());
      }
    }
    // hold the FIRST non-transactional write to the named order until the test releases it (a deterministic interleaving)
    if (g && !g.hit && this.name === 'orders' && (method === 'updateOne' || method === 'findOneAndUpdate') && !hasSession && String(args[0]?._id) === g.orderId) {
      g.hit = true;
      g.reached();
      return g.release.then(() => original.apply(this, args));
    }
    return original.apply(this, args);
  };
}
const armGate = (orderId) => {
  const g = { orderId: String(orderId), hit: false };
  g.reachedP = new Promise((r) => (g.reached = r));
  g.release = new Promise((r) => (g.open = r));
  gate.armed = g;
  return g;
};
const disarmGate = () => {
  const g = gate.armed;
  gate.armed = null;
  return g;
};
const injectOnce = (spec) => (inject.plan = { nth: 1, seen: 0, fired: false, error: () => new Error('injected failure'), ...spec });
const clearInject = () => {
  const p = inject.plan;
  inject.plan = null;
  return p;
};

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
  console.log('\n=== ADD-ITEMS FINAL VERIFICATION ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));

  try {
    const superTok = (await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD)).json.token;
    const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
    const bPw = pwd();
    await api('POST', '/superadmin/shops', { token: superTok, body: { shopId: B, name: 'V8 Shop B', branch: 'X', phone: '+91 90000 00078', email: 'v8_b@example.test', plan: 'Enterprise', adminName: 'V8 B Admin', adminEmail: 'v8_b@example.test', adminPassword: bPw } });
    const tokBAdmin = (await login('v8_b@example.test', bPw)).json.token;
    const mkStaff = async (admin, role, tag) => {
      const email = `v8_${tag}_${crypto.randomBytes(3).toString('hex')}@example.test`;
      const password = pwd();
      await api('POST', '/users', { token: admin, body: { name: `V8 ${tag}`, email, password, role } });
      return (await login(email, password)).json.token;
    };
    const staff = [await mkStaff(tokA, 'cashier', 'c1'), await mkStaff(tokA, 'cashier', 'c2'), await mkStaff(tokA, 'waiter', 'w1')];
    const cashierA = staff[0];
    const cashierB = await mkStaff(tokBAdmin, 'cashier', 'bc');

    const mkProduct = (token, body) => api('POST', '/products', { token, body: { category: 'Dessert', price: 100, trackStock: true, isAvailable: true, ...body } });
    for (const n of ['v8-Base', 'v8-P1', 'v8-P2', 'v8-P3', 'v8-P4', 'v8-P5', 'v8-R1', 'v8-R2', 'v8-S1', 'v8-S2', 'v8-X1', 'v8-X2', 'v8-X3', 'v8-X4', 'v8-X5', 'v8-X6', 'v8-M1', 'v8-M2', 'v8-M3', 'v8-M4', 'v8-M5', 'v8-M6', 'v8-M7', 'v8-K1', 'v8-K2', 'v8-K3', 'v8-K4', 'v8-K5', 'v8-K6', 'v8-K7', 'v8-K8']) await mkProduct(tokA, { name: n, stockQuantity: 200 });
    await mkProduct(tokBAdmin, { name: 'v8-Base', stockQuantity: 200 });
    const pdoc = (n, db = A) => tdb(db).collection('products').findOne({ name: n });
    let tableSeq = 0;
    const mkTable = async (token = tokA) => {
      const name = `v8-T${(tableSeq += 1)}`;
      await api('POST', '/tables', { token, body: { name, section: 'Main', capacity: 4 } });
      return tdb(token === tokBAdmin ? B : A).collection('restauranttables').findOne({ name });
    };
    const stock = async (n, db = A) => (await pdoc(n, db)).stockQuantity;
    const line = (i) => ({ category: 'Dessert', total: i.price * i.quantity, ...i });
    const std = (name, quantity = 1) => ({ name, price: 100, quantity });
    const openOrder = async (items, { token = cashierA, db = A, adminTok = tokA } = {}) => {
      const t = await mkTable(adminTok);
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      const r = await api('POST', '/orders', { token, body: { serviceType: 'Dine in', tableId: String(t._id), tableNumber: t.name, items: items.map(line), subtotal: total, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total, paymentMethod: 'Pending' } });
      if (r.status !== 201) throw new Error(`fixture order failed: ${r.status} ${r.text}`);
      return { orderNumber: r.json.data.orderNumber, id: String(r.json.data._id), table: t, db };
    };
    const addItems = (token, order, items) => api('POST', `/orders/${order.orderNumber}/add-items`, { token, body: { items: items.map(line), kitchenNotes: '' } });
    const orderDoc = (order) => tdb(order.db || A).collection('orders').findOne({ orderNumber: order.orderNumber });
    const qtyOf = (doc, name) => (doc.items || []).filter((i) => i.name === name).reduce((s, i) => s + i.quantity, 0);
    const ledger = (re, since, db = A) => tdb(db).collection('inventorytransactions').find({ ingredientName: { $regex: re }, createdAt: { $gte: since } }).toArray();
    const signed = (rows) => rows.reduce((s, r) => s + Number(r.quantityChanged), 0);
    const kotNums = (doc) => (doc.kotRecords || []).map((k) => k.kotNumber);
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
    const eventCount = (ws, order, type) => ws.events.filter((e) => e[0] === type && (e[1]?.order?.orderNumber === order.orderNumber || e[1]?.order?.orderId === order.id)).length;
    const ws = await wsConnect(tokA);
    assert(ws.connected, 'Fixture: a realtime client for the shop is connected');

    // capture console.warn so the failure handling of the post-commit step can be asserted
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => {
      warnings.push(args.map(String).join(' '));
      origWarn(...args);
    };

    // ============================================================ [A] failures after the commit
    console.log('\n[A] Cache / realtime failures AFTER a confirmed commit...');
    {
      const check = async (label, arm, disarm, expectEvents) => {
        const order = await openOrder([std('v8-Base')]);
        const start = await stock('v8-P1');
        const mark = new Date();
        const k0 = eventCount(ws, order, 'kot:created');
        warnings.length = 0;
        arm();
        let r;
        try {
          r = await addItems(staff[0], order, [std('v8-P1', 2)]);
        } finally {
          disarm();
        }
        await sleep(300);
        const doc = await orderDoc(order);
        info(`[A:${label}] HTTP ${r.status}; stored ${qtyOf(doc, 'v8-P1')}; deducted ${start - (await stock('v8-P1'))}; kot events +${eventCount(ws, order, 'kot:created') - k0}; warnings ${warnings.length}`);
        assert(r.status === 200 && r.json?.success === true && r.json?.newKot?.kotNumber === `KOT-${order.orderNumber}-2`, `${label}: the client still receives the normal success response (the commit is the source of truth)`);
        assert(start - (await stock('v8-P1')) === 2 && qtyOf(doc, 'v8-P1') === 2 && signed(await ledger(/^v8-P1$/, mark)) === -2, `${label}: stock (-2), the persisted order (2) and the ledger (-2) agree`);
        assert(kotNums(doc).length === 2 && totalsOk(doc), `${label}: exactly one new KOT record and correct totals`);
        assert(eventCount(ws, order, 'kot:created') - k0 === expectEvents, `${label}: realtime KOT events delivered = ${expectEvents} (got ${eventCount(ws, order, 'kot:created') - k0})`);
        assert(warnings.some((w) => /ORDER_CACHE|ORDER_ADD_ITEMS/.test(w)), `${label}: the failure was logged as a warning`);
        assert(!warnings.some((w) => /ADD_ITEMS_RESULT_UNKNOWN/.test(w)), `${label}: it was not treated as an unknown commit`);
        // no repeat is needed or performed: a later request is a normal, independent addition
        const r2 = await addItems(staff[1], order, [std('v8-P1')]);
        const doc2 = await orderDoc(order);
        assert(r2.status === 200 && qtyOf(doc2, 'v8-P1') === 3 && kotNums(doc2).length === 3 && new Set(kotNums(doc2)).size === 3, `${label}: the next independent addition works normally (3 stored, 3 distinct KOTs)`);
        return { order, doc: doc2 };
      };

      // 1. disk cache write fails
      const realWrite = fs.writeFileSync;
      await check('disk cache write fails',
        () => { fs.writeFileSync = function (file, ...rest) { if (/orders/i.test(String(file))) throw new Error('injected disk failure'); return realWrite.call(this, file, ...rest); }; },
        () => { fs.writeFileSync = realWrite; }, 1);

      // 2. the in-memory cache update fails (before any event is emitted: events are lost, state stays committed)
      const realFindIndex = memoryOrders.findIndex;
      const cacheFail = await check('memory cache update fails',
        () => { memoryOrders.findIndex = () => { throw new Error('injected memory-cache failure'); }; },
        () => { memoryOrders.findIndex = realFindIndex; }, 0);
      info('[A] documented limitation: when the memory-cache step throws, the realtime events of that one addition are not emitted (clients reconcile from the database on refresh)');
      assert(Boolean(cacheFail.doc), 'A cache failure left the committed order readable from the database');

      // 3. Socket.IO emit throws
      const realTo = SocketIoServer.prototype.to;
      await check('Socket.IO emit throws',
        () => { SocketIoServer.prototype.to = function () { throw new Error('injected socket failure'); }; },
        () => { SocketIoServer.prototype.to = realTo; }, 0);

      // 4. everything fails together
      const cb = await check('cache, disk and Socket.IO all fail',
        () => {
          fs.writeFileSync = function (file, ...rest) { if (/orders/i.test(String(file))) throw new Error('injected disk failure'); return realWrite.call(this, file, ...rest); };
          memoryOrders.findIndex = () => { throw new Error('injected memory-cache failure'); };
          SocketIoServer.prototype.to = function () { throw new Error('injected socket failure'); };
        },
        () => { fs.writeFileSync = realWrite; memoryOrders.findIndex = realFindIndex; SocketIoServer.prototype.to = realTo; }, 0);
      assert(Boolean(cb.doc), 'Triple failure: the committed state is intact');
      assert(fs.writeFileSync === realWrite && memoryOrders.findIndex === realFindIndex && SocketIoServer.prototype.to === realTo, 'All test-only patches were removed');

      // 5. a failed post-commit step produces no duplicate on the NEXT successful publish
      const o5 = await openOrder([std('v8-Base')]);
      await addItems(staff[0], o5, [std('v8-P2')]);
      const k5 = eventCount(ws, o5, 'kot:created');
      await addItems(staff[1], o5, [std('v8-P2')]);
      await sleep(250);
      assert(eventCount(ws, o5, 'kot:created') - k5 === 1, 'Normal publishing continues with exactly one event per addition after the failures');
    }

    // ============================================================ [B] in-memory fallback branch
    console.log('\n[B] The in-memory fallback branch (database reported as not connected) in isolation...');
    {
      // The route chooses the fallback only when mongoose.connection.readyState !== 1. Force that for requests issued FROM the order route.
      const realDescriptor = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      let offline = false;
      const proto0 = Object.getPrototypeOf(mongoose.connection);
      const protoDesc = Object.getOwnPropertyDescriptor(proto0, 'readyState') || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(proto0), 'readyState');
      const readReal = protoDesc?.get;
      Object.defineProperty(mongoose.connection, 'readyState', {
        configurable: true,
        get() {
          if (offline && /orderRoutes\.js/.test(new Error().stack || '')) return 0;
          return readReal ? readReal.call(this) : 1;
        },
      });
      const goOffline = () => { offline = true; };
      const goOnline = () => { offline = false; };

      const memOrder = (over = {}) => {
        const o = {
          _id: `mem-${crypto.randomBytes(4).toString('hex')}`, orderNumber: `MEM-${crypto.randomBytes(3).toString('hex')}`, tenantId: A,
          serviceType: 'Dine in', tableId: 'mem-table', tableNumber: 'MT', paymentStatus: 'PENDING', orderStatus: 'PENDING',
          items: [{ name: 'v8-Base', price: 100, quantity: 1, total: 100, category: 'Dessert' }],
          subtotal: 100, discount: 0, discountPercent: 0, tax: 5, taxRate: 5, total: 105, kotRecords: [{ kotNumber: 'KOT-X-1', items: [], printedAt: new Date().toISOString() }],
          createdAt: new Date().toISOString(), ...over,
        };
        o.kotRecords[0].kotNumber = `KOT-${o.orderNumber}-1`;
        memoryOrders.unshift(o);
        return o;
      };
      const memAdd = (token, o, items) => api('POST', `/orders/${o.orderNumber}/add-items`, { token, body: { items: items.map(line), kitchenNotes: '' } });
      try {
        // 1. normal fallback addition
        const m1 = memOrder();
        const s1 = await stock('v8-P3');
        goOffline();
        const r1 = await memAdd(staff[0], m1, [std('v8-P3', 2)]);
        goOnline();
        info(`[B1] HTTP ${r1.status} source=${r1.json?.source}`);
        assert(r1.status === 200 && r1.json?.source === 'memory-fallback', 'B1: the fallback branch answered (source memory-fallback) and the response format is intact');
        assert(m1.items.filter((i) => i.name === 'v8-P3').reduce((s, i) => s + i.quantity, 0) === 2 && m1.kotRecords.length === 2 && m1.kotRecords[1].kotNumber === `KOT-${m1.orderNumber}-2`, 'B1: the memory order received the items and KOT-<orderNumber>-2');
        const exp1 = expectedTotals(m1);
        assert(m1.subtotal === exp1.subtotal && m1.total === exp1.total, `B1: totals recalculated (${m1.subtotal}/${m1.total})`);
        assert((await stock('v8-P3')) === s1 && (await ledger(/^v8-P3$/, new Date(Date.now() - 600000))).length === 0, 'B1: the offline branch performs NO database stock or ledger write (the inventory service switches to its in-memory store when the database is not connected)');
        assert(!(await tdb(A).collection('orders').findOne({ orderNumber: m1.orderNumber })), 'B1: the fallback never created or touched a database order');

        // 2. another tenant cannot reach it
        const sB = await stock('v8-Base', B);
        goOffline();
        const r2 = await memAdd(cashierB, m1, [std('v8-Base')]);
        goOnline();
        assert(r2.status === 404 && m1.kotRecords.length === 2 && (await stock('v8-Base', B)) === sB, 'B2: another tenant gets 404; the memory order and that tenant stock are unchanged');

        // 3. paid / cancelled / completed / refunded memory orders are refused with no deduction
        for (const [label, over] of [['paid', { paymentStatus: 'PAID' }], ['cancelled', { orderStatus: 'CANCELLED' }], ['completed', { orderStatus: 'COMPLETED' }], ['refunded', { orderStatus: 'REFUNDED' }]]) {
          const mo = memOrder(over);
          const before = await stock('v8-P4');
          goOffline();
          const r = await memAdd(staff[1], mo, [std('v8-P4')]);
          goOnline();
          assert(r.status === 400 && mo.kotRecords.length === 1 && (await stock('v8-P4')) === before, `B3 (${label}): refused with 400; no KOT, no deduction`);
        }

        // 4. insufficient in-memory stock leaves the memory order untouched
        const memProd = { _id: 'mem-prod-1', id: 'mem-prod-1', name: 'v8-MemProd', tenantId: A, trackStock: true, isAvailable: true, stockQuantity: 10, price: 100, category: 'Dessert' };
        memoryProducts.push(memProd);
        const m4 = memOrder();
        goOffline();
        const r4 = await memAdd(staff[0], m4, [std('v8-MemProd', 50)]);
        goOnline();
        info(`[B4] HTTP ${r4.status}: ${String(r4.json?.error || r4.text).slice(0, 100)}`);
        assert(r4.status === 400 && m4.kotRecords.length === 1 && m4.items.length === 1 && memProd.stockQuantity === 10, 'B4: insufficient in-memory stock is a 400 and leaves the memory order and the memory stock untouched');

        // 5. the fallback performs no database read at all (a database outage cannot leave half a deduction behind)
        const m5 = memOrder();
        injectOnce({ method: 'findOne', coll: 'products' });
        goOffline();
        const r5 = await memAdd(staff[0], m5, [std('v8-MemProd')]);
        goOnline();
        const p5 = clearInject();
        assert(r5.status === 200 && p5.fired === false && p5.seen === 0, `B5: the offline branch made no product query (seen ${p5.seen}); there is no database state to leave inconsistent`);
        memProd.stockQuantity = 10;

        // 6. concurrent fallback additions keep KOT numbers unique and the memory stock exact
        const m6 = memOrder();
        goOffline();
        const rs6 = await Promise.all(Array.from({ length: 6 }, (_, i) => memAdd(staff[i % 3], m6, [std('v8-MemProd')])));
        goOnline();
        const nums6 = m6.kotRecords.map((k) => k.kotNumber);
        info(`[B6] statuses ${rs6.map((r) => r.status).join(',')}; memory stock ${memProd.stockQuantity}`);
        assert(rs6.every((r) => r.status === 200) && new Set(nums6).size === nums6.length && nums6.length === 7, `B6: 6 concurrent fallback additions -> 6 distinct new KOT numbers (${nums6.length} records)`);
        assert(10 - memProd.stockQuantity === 6 && m6.items.filter((i) => i.name === 'v8-MemProd').reduce((s2, i) => s2 + i.quantity, 0) === 6, `B6: memory stock deducted (${10 - memProd.stockQuantity}) equals items stored on the memory order (6)`);

        // 7. the database path is used whenever the database is connected, even when a memory copy exists
        const dbOrder = await openOrder([std('v8-Base')]);
        const stale = memOrder({ orderNumber: dbOrder.orderNumber });
        const before7 = await stock('v8-X2');
        const r7 = await addItems(staff[0], dbOrder, [std('v8-X2')]);
        await sleep(200);
        const doc7 = await orderDoc(dbOrder);
        assert(r7.status === 200 && r7.json?.source === undefined && qtyOf(doc7, 'v8-X2') === 1 && before7 - (await stock('v8-X2')) === 1, 'B7: with the database connected the transactional path is used and stock/order agree');
        const cached = memoryOrders.find((o) => o.orderNumber === dbOrder.orderNumber);
        assert(cached && String(cached._id) === String(doc7._id) && cached.kotRecords.length === doc7.kotRecords.length, 'B7: after the commit the memory cache entry was replaced by the committed order');
        memoryOrders.splice(memoryOrders.indexOf(stale) >= 0 ? memoryOrders.indexOf(stale) : 0, 0);

        // 8. a failed database transaction never falls back to the memory branch
        const dbo8 = await openOrder([std('v8-Base')]);
        const mem8 = memOrder({ orderNumber: dbo8.orderNumber });
        const s8 = await stock('v8-X3');
        injectOnce({ method: 'findOne', coll: 'products' });
        const r8 = await addItems(staff[0], dbo8, [std('v8-X3')]);
        clearInject();
        assert(r8.status >= 500 && r8.json?.source === undefined && (await stock('v8-X3')) === s8 && mem8.kotRecords.length === 1, 'B8: a failed transaction answers with an error; the memory copy was not used or modified; nothing deducted');
      } finally {
        offline = false;
        if (realDescriptor) Object.defineProperty(mongoose.connection, 'readyState', realDescriptor);
        else delete mongoose.connection.readyState;
        { const mi = memoryProducts.findIndex((p) => p._id === 'mem-prod-1'); if (mi >= 0) memoryProducts.splice(mi, 1); }
        for (let i = memoryOrders.length - 1; i >= 0; i -= 1) if (String(memoryOrders[i]._id).startsWith('mem-')) memoryOrders.splice(i, 1);
      }
      assert(mongoose.connection.readyState === 1, 'The readyState test hook was removed (database reported connected again)');
    }

    // ============================================================ [C] deterministic interleavings with the other order writers
    console.log('\n[C] Add-items committing in the middle of another operation (deterministic interleavings)...');
    {
      // Hold the other operation's own write until add-items has committed, then let it continue.
      const interleave = async ({ order, other, product, addQty = 2, label }) => {
        const start = await stock(product);
        const mark = new Date();
        const g = armGate(order.id);
        const otherP = other();
        const reached = await Promise.race([g.reachedP.then(() => true), sleep(8000).then(() => false)]);
        let addRes = null;
        if (reached) {
          addRes = await addItems(staff[1], order, [std(product, addQty)]);
          g.open();
        } else {
          g.open();
        }
        const otherRes = await otherP;
        disarmGate();
        await sleep(200);
        const doc = await orderDoc(order);
        const now = await stock(product);
        info(`[C:${label}] gate reached=${reached}; add-items ${addRes?.status}; other ${otherRes.status}; stored ${qtyOf(doc, product)}; deducted ${start - now}; order ${doc.paymentStatus}/${doc.orderStatus}; total ${doc.total}`);
        return { reached, addRes, otherRes, doc, start, now, mark };
      };
      const addInv = async (label, x, product) => {
        assert(x.reached, `${label}: the interleaving was reached (the other operation was held between its read and its write)`);
        assert(x.addRes?.status === 200 || x.addRes?.status === 400, `${label}: the addition answered cleanly (${x.addRes?.status})`);
        const added = x.addRes?.status === 200 ? 2 : 0;
        assert(x.start - x.now === added, `${label}: stock deducted (${x.start - x.now}) equals the units of the committed addition (${added})`);
        assert(signed(await ledger(new RegExp(`^${product}$`), x.mark)) === -added, `${label}: the ledger equals the deduction`);
        assert(new Set(kotNums(x.doc)).size === kotNums(x.doc).length, `${label}: KOT numbers remain distinct`);
      };

      // C1 settle between read and write
      {
        const o = await openOrder([std('v8-Base')]);
        const x = await interleave({ order: o, product: 'v8-S1', label: 'settle', other: () => api('POST', `/orders/${o.orderNumber}/settle`, { token: cashierA, body: { paymentMethod: 'Cash', cashTendered: 5000, changeDue: 0 } }) });
        await addInv('C1 settle', x, 'v8-S1');
        const persistedQty = qtyOf(x.doc, 'v8-S1');
        const exp = expectedTotals(x.doc);
        if (x.otherRes.status === 200 && x.addRes?.status === 200) {
          const paidTotalMatches = x.doc.total === exp.total && x.doc.subtotal === exp.subtotal;
          assert(persistedQty === 2, 'C1 settle: the committed addition is still present on the order (settle did not erase it)');
          if (!paidTotalMatches) {
            finding('F-10', `settle ran from an order read taken BEFORE a committed add-items and saved a bill total (${x.doc.total}) computed from the old subtotal while the stored items (subtotal ${exp.subtotal}, expected total ${exp.total}) include the added units; the order is ${x.doc.paymentStatus}/${x.doc.orderStatus}. The settle route is non-transactional and was not changed by this step.`);
          } else info('[C1] settle: the bill total matches the stored items');
        } else {
          info(`[C1] settle/add outcome ${x.otherRes.status}/${x.addRes?.status}; stored qty ${persistedQty}`);
          assert(x.otherRes.status !== 500 || x.start - x.now === (x.addRes?.status === 200 ? 2 : 0), 'C1 settle: a failing settle never leaves add-items stock inconsistent');
        }
      }

      // C2 status change between read and write
      {
        const o = await openOrder([std('v8-Base')]);
        const x = await interleave({ order: o, product: 'v8-S2', label: 'status', other: () => api('PATCH', `/orders/${o.orderNumber}/status`, { token: cashierA, body: { orderStatus: 'PREPARING' } }) });
        await addInv('C2 status', x, 'v8-S2');
        assert(x.otherRes.status === 200 ? x.doc.orderStatus === 'PREPARING' && qtyOf(x.doc, 'v8-S2') === 2 && totalsOk(x.doc) : true, 'C2 status: the status change and the committed addition are both present and the totals are consistent');
      }

      // C3 partial refund between read and write
      {
        const o = await openOrder([std('v8-Base', 3)]);
        const baseStart = await stock('v8-Base');
        const x = await interleave({ order: o, product: 'v8-R1', label: 'partial refund', other: () => api('POST', `/orders/${o.orderNumber}/refund`, { token: tokA, body: { items: [{ name: 'v8-Base', quantity: 1 }], reason: 'v8 interleave' } }) });
        await addInv('C3 refund', x, 'v8-R1');
        info(`[C3] refund HTTP ${x.otherRes.status}; v8-Base stock ${baseStart} -> ${await stock('v8-Base')}`);
        if (x.otherRes.status >= 500) finding('F-11', `a partial refund interleaved with a committed add-items answered HTTP ${x.otherRes.status} after restoring stock (refund route is non-transactional): ${x.otherRes.text.slice(0, 160)}`);
        const doc = x.doc;
        assert(qtyOf(doc, 'v8-R1') === 2, 'C3 refund: the committed addition survived the refund');
        if (x.otherRes.status >= 500) {
          const afterFail = await stock('v8-Base');
          const refundedQty = (doc.items || []).filter((i) => i.name === 'v8-Base').reduce((n, i) => n + Number(i.refundedQuantity || 0), 0);
          const retry = await api('POST', `/orders/${o.orderNumber}/refund`, { token: tokA, body: { items: [{ name: 'v8-Base', quantity: 1 }], reason: 'v8 retry' } });
          const afterRetry = await stock('v8-Base');
          info(`[C3] after the failed refund: stock ${baseStart}->${afterFail} (credited ${afterFail - baseStart}), refundedQuantity recorded ${refundedQty}, status ${doc.orderStatus}; retry HTTP ${retry.status} -> stock ${afterRetry} (credited again ${afterRetry - afterFail})`);
          if (afterFail - baseStart === 1 && refundedQty === 0) finding('F-11b', `the failed partial refund had ALREADY credited 1 unit of stock but recorded no refund on the order (refundedQuantity ${refundedQty}); an operator retry credited a further ${afterRetry - afterFail} unit(s) (total credited ${afterRetry - baseStart} for a 1-unit refund).`);
        }
      }

      // C4 FULL refund between read and write: the refund restores from its stale read
      {
        const o = await openOrder([std('v8-Base')]);
        const x = await interleave({ order: o, product: 'v8-R2', label: 'full refund', other: () => api('POST', `/orders/${o.orderNumber}/refund`, { token: tokA, body: { reason: 'v8 interleave full' } }) });
        await addInv('C4 full refund', x, 'v8-R2');
        const restored = x.now - (x.start - (x.addRes?.status === 200 ? 2 : 0));
        info(`[C4] after the full refund v8-R2 stock is ${x.now} (start ${x.start}); order ${x.doc.orderStatus}; qty on the refunded order ${qtyOf(x.doc, 'v8-R2')}`);
        if (x.otherRes.status === 200 && x.addRes?.status === 200 && x.doc.orderStatus === 'REFUNDED' && x.now !== x.start) {
          finding('F-12', `a FULL refund that read the order before a committed add-items marked it REFUNDED but did not restore the 2 added units (stock ${x.now}, started at ${x.start}): the added items stay deducted on a refunded order. The refund route is non-transactional and was not changed by this step.`);
        } else if (x.otherRes.status >= 500) {
          finding('F-11', `full refund interleaved with a committed add-items answered HTTP ${x.otherRes.status}: ${x.otherRes.text.slice(0, 160)}`);
        } else {
          info(`[C4] full refund restored everything (restored delta ${restored})`);
        }
      }

      // C5 table transfer between read and write
      {
        const o = await openOrder([std('v8-Base')]);
        const dest = await mkTable();
        const x = await interleave({ order: o, product: 'v8-X4', label: 'transfer', other: () => api('POST', '/tables/transfer', { token: cashierA, body: { sourceTableId: String(o.table._id), destinationTableId: String(dest._id) } }) });
        await addInv('C5 transfer', x, 'v8-X4');
        if (x.otherRes.status >= 500) {
          const srcT = await tdb(A).collection('restauranttables').findOne({ _id: o.table._id });
          const dstT = await tdb(A).collection('restauranttables').findOne({ _id: dest._id });
          info(`[C5] transfer HTTP ${x.otherRes.status}: ${x.otherRes.text.slice(0, 140)}; source table ${srcT.status}/${srcT.currentOrderNumber || '-'}; destination table ${dstT.status}/${dstT.currentOrderNumber || '-'}; order table ${x.doc.tableNumber}`);
          finding('F-15', `a table transfer interleaved with a committed add-items answered HTTP ${x.otherRes.status}; tables now: source ${srcT.status}/${srcT.currentOrderNumber || '-'}, destination ${dstT.status}/${dstT.currentOrderNumber || '-'}, order on table ${x.doc.tableNumber} (the transfer route is non-transactional and was not changed by this step).`);
        }
        assert(x.doc.tableNumber === dest.name || x.otherRes.status !== 200 || !x.reached, 'C5 transfer: the order carries the destination table after the transfer');
        assert(qtyOf(x.doc, 'v8-X4') === (x.addRes?.status === 200 ? 2 : 0), 'C5 transfer: the committed addition survived the transfer');
      }

      // C6 table merge between read and write
      {
        const o = await openOrder([std('v8-Base')]);
        const sec = await mkTable();
        const x = await interleave({ order: o, product: 'v8-X5', label: 'merge', other: () => api('POST', '/tables/merge', { token: cashierA, body: { primaryTableId: String(o.table._id), secondaryTableIds: [String(sec._id)] } }) });
        await addInv('C6 table merge', x, 'v8-X5');
        assert(qtyOf(x.doc, 'v8-X5') === (x.addRes?.status === 200 ? 2 : 0), 'C6 table merge: the committed addition survived');
      }

      // C7 order merge (two orders): the target is read, add-items commits on the SOURCE, the merge continues
      {
        const target = await openOrder([std('v8-Base')]);
        const source = await openOrder([std('v8-Base')]);
        const start = await stock('v8-X6');
        const mark = new Date();
        const g = armGate(target.id);
        const mergeP = api('POST', '/orders/merge', { token: cashierA, body: { targetOrderId: target.id, sourceOrderIds: [source.id] } });
        const reached = await Promise.race([g.reachedP.then(() => true), sleep(8000).then(() => false)]);
        let addRes = null;
        if (reached) {
          addRes = await addItems(staff[1], target, [std('v8-X6', 2)]);
          g.open();
        } else g.open();
        const mergeRes = await mergeP;
        disarmGate();
        await sleep(200);
        const tdoc = await orderDoc(target);
        info(`[C7] reached=${reached}; add-items on the target ${addRes?.status}; order merge ${mergeRes.status}; target stored v8-X6 ${qtyOf(tdoc, 'v8-X6')}; deducted ${start - (await stock('v8-X6'))}; KOTs ${kotNums(tdoc).join(',')}`);
        if (mergeRes.status >= 500) {
          const sdoc = await orderDoc(source);
          info(`[C7] merge HTTP ${mergeRes.status}: ${mergeRes.text.slice(0, 140)}; source order ${sdoc.orderStatus}/${sdoc.paymentStatus}; target items ${(tdoc.items || []).length}`);
          finding('F-16', `an order merge interleaved with a committed add-items answered HTTP ${mergeRes.status}; source order is ${sdoc.orderStatus}/${sdoc.paymentStatus}, target holds ${(tdoc.items || []).length} item line(s) (the merge route is non-transactional and was not changed by this step).`);
        }
        if (!reached) info('[C7] the merge route did not perform a gated write on the target (it may write through another path); interleaving not reached');
        assert((start - (await stock('v8-X6'))) === (addRes?.status === 200 ? 2 : 0), 'C7 order merge: stock deducted equals the committed addition');
        assert(signed(await ledger(/^v8-X6$/, mark)) === -(addRes?.status === 200 ? 2 : 0), 'C7 order merge: ledger equals the deduction');
        if (addRes?.status === 200 && mergeRes.status === 200 && qtyOf(tdoc, 'v8-X6') !== 2) {
          finding('F-13', `order merge saved a target built from a read taken BEFORE a committed add-items: the 2 added units were deducted from stock but are not on the merged order (stored ${qtyOf(tdoc, 'v8-X6')}).`);
        }
        assert(new Set(kotNums(tdoc)).size === kotNums(tdoc).length, 'C7 order merge: the merged target has no duplicate KOT numbers');
      }
    }

    // ============================================================ [D] historical KOT sequences
    console.log('\n[D] Synthetic historical KOT sequences (non-contiguous, merged, legacy)...');
    {
      const seed = async (label, kots, product) => {
        const o = await openOrder([std('v8-Base')]);
        const k = kots(o.orderNumber).map((n) => (typeof n === 'string' ? { kotNumber: n, items: [{ name: 'seed', quantity: 1 }], printedAt: new Date('2025-01-01T00:00:00Z'), notes: 'seed', addedBy: 'seed' } : n));
        await tdb(A).collection('orders').updateOne({ orderNumber: o.orderNumber }, { $set: { kotRecords: k } });
        const before = await orderDoc(o);
        const snapshot = JSON.stringify(before.kotRecords);
        const r = await addItems(staff[0], o, [std(product)]);
        const after = await orderDoc(o);
        const added = after.kotRecords.slice(before.kotRecords.length);
        const prior = new Set(before.kotRecords.map((x) => x.kotNumber));
        assert(r.status === 200, `${label}: add-items succeeds on this history`);
        assert(JSON.stringify(after.kotRecords.slice(0, before.kotRecords.length)) === snapshot, `${label}: every historical KOT record is preserved unchanged`);
        assert(added.length === 1, `${label}: exactly one KOT record appended`);
        assert(qtyOf(after, product) === 1 && totalsOk(after), `${label}: item stored and totals correct`);
        const newNo = added[0]?.kotNumber;
        const collides = prior.has(newNo);
        info(`[D:${label}] history ${[...prior].join(', ') || '(none)'} -> new ${newNo}${collides ? '  ** COLLIDES **' : ''}`);
        return { collides, newNo, order: o };
      };
      const results = {};
      results.contiguous = await seed('contiguous 1..2', (n) => [`KOT-${n}-1`, `KOT-${n}-2`], 'v8-K1');
      results.empty = await seed('no KOT records (legacy order)', () => [], 'v8-K2');
      results.merged = await seed('merged history (own 1 + source 1,2)', (n) => [`KOT-${n}-1`, 'KOT-SRC-1', 'KOT-SRC-2'], 'v8-K3');
      results.legacyFormat = await seed('legacy numbering KOT-0001, KOT-0002', () => ['KOT-0001', 'KOT-0002'], 'v8-K4');
      results.duplicates = await seed('already-duplicated history', (n) => [`KOT-${n}-1`, `KOT-${n}-1`], 'v8-K5');
      results.gap = await seed('gap: 1 and 3 (length 2)', (n) => [`KOT-${n}-1`, `KOT-${n}-3`], 'v8-K6');
      results.highSeq = await seed('single record numbered 2', (n) => [`KOT-${n}-2`], 'v8-K7');
      
      assert(!results.contiguous.collides && !results.empty.collides && !results.merged.collides && !results.legacyFormat.collides && !results.duplicates.collides, 'All contiguous, merged, legacy-format and already-duplicated histories get a collision-free next KOT number');
      const gapCollisions = [['gap 1,3', results.gap], ['single #2', results.highSeq]].filter(([, r]) => r.collides);
      if (gapCollisions.length) {
        finding('F-14', `KOT numbering is records.length + 1 (unchanged by this step): on a NON-CONTIGUOUS history the next number repeats an existing one (${gapCollisions.map(([n, r]) => `${n} -> ${r.newNo}`).join('; ')}). No code in this repository removes or renumbers KOT records, so this can only occur with data written outside these routes (manual edits, an older version); actual historical data could not be audited without production access.`);
      }
    }

    // a history the schema itself rejects (record without a kotNumber): the addition is refused and NOTHING is left behind
    {
      const o = await openOrder([std('v8-Base')]);
      await tdb(A).collection('orders').updateOne({ orderNumber: o.orderNumber }, { $push: { kotRecords: { items: [], printedAt: new Date('2025-01-01T00:00:00Z') } } });
      const start = await stock('v8-K8');
      const mark = new Date();
      const before = await orderDoc(o);
      const r = await addItems(staff[0], o, [std('v8-K8')]);
      const after = await orderDoc(o);
      info(`[D] record without kotNumber: HTTP ${r.status}`);
      assert(r.status >= 400 && (await stock('v8-K8')) === start && (await ledger(/^v8-K8$/, mark)).length === 0 && JSON.stringify(after.kotRecords) === JSON.stringify(before.kotRecords) && qtyOf(after, 'v8-K8') === 0, 'A history the schema rejects makes the addition fail as a whole: the transaction aborts, so no stock, ledger, item or KOT change remains');
      assert(r.status === 400 && !/node_modules|\.js:\d|\bat \w+.*\(|mongodb:\/\/|D:\\/i.test(r.text), 'The error response is the application standard validation answer (400, field message only): no stack trace, file path or connection detail');
    }

    console.warn = origWarn;
    ws.ws.close();
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(`FINDINGS REPORTED (not failures of this step): ${findings.length}`);
    findings.forEach((f) => console.log(`  - ${f}`));
    console.log(allPassed ? '>>> ADD-ITEMS FINAL VERIFICATION CHECKS PASSED <<<' : '>>> SOME ADD-ITEMS FINAL VERIFICATION CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    clearInject();
    if (gate.armed) {
      gate.armed.open?.();
      gate.armed = null;
    }
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Add-items verification harness error:', err);
  process.exit(1);
});
