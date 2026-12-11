// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { memoryOrders } from '../src/routes/orderRoutes.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// Step 8.4.5B.1A — AUDIT (reproduction only; it changes nothing in the application).
// It runs unchanged against two source trees (the B.1 checkpoint and the previous checkpoint ca797d6) so the results can be compared.
// Each scenario HOLDS the other operation between its read and its write, commits an add-items in the gap, then releases it.
// It reports `RESULT|<id>|<json>` lines instead of failing on defects; it only fails on fixture problems.
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5026;
const BASE_URL = `http://localhost:${PORT}/api`;
const A = 'shop_laban_01';

let fixtureOk = true;
const must = (c, m) => {
  if (c) console.log(`  ✓ PASS: ${m}`);
  else {
    console.error(`  ✗ FAIL: ${m}`);
    fixtureOk = false;
  }
};
const result = (id, obj) => console.log(`RESULT|${id}|${JSON.stringify(obj)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pwd = () => `Fa!${crypto.randomBytes(9).toString('hex')}Zq`;
const client = () => mongoose.connection.getClient();
const tdb = () => client().db(`tenant_${A}`);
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

// ------------------------------------------------------------------------------------ held-write instrumentation (test only)
const gate = { armed: null };
const proto = mongoose.Collection.prototype;
for (const method of ['updateOne', 'findOneAndUpdate']) {
  const original = proto[method];
  proto[method] = function (...args) {
    const g = gate.armed;
    if (g && !g.hit && this.name === 'orders' && !args.some((a) => a && typeof a === 'object' && !Array.isArray(a) && a.session)) {
      const upd = JSON.stringify(args[1] || {});
      if (g.match(upd, args[0])) {
        g.hit = true;
        g.reached();
        return g.release.then(() => original.apply(this, args));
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

async function run() {
  console.log('\n=== B.1A FINANCIAL AND ORDER-STATE CONCURRENCY AUDIT (reproduction) ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));
  const origEnv = process.env.NODE_ENV;

  try {
    const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
    const mkStaff = async (role, tag) => {
      const email = `fa_${tag}_${crypto.randomBytes(3).toString('hex')}@example.test`;
      const password = pwd();
      await api('POST', '/users', { token: tokA, body: { name: `FA ${tag}`, email, password, role } });
      return (await login(email, password)).json.token;
    };
    const cashier = await mkStaff('cashier', 'c1');
    const cashier2 = await mkStaff('cashier', 'c2');
    must(Boolean(tokA && cashier && cashier2), 'Fixture: admin and two cashier sessions');

    const prods = ['Base', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'K1', 'K2', 'K3', 'K4'];
    for (const n of prods) await api('POST', '/products', { token: tokA, body: { name: `fa-${n}`, category: 'Dessert', price: 100, trackStock: true, isAvailable: true, stockQuantity: 500 } });
    const pdoc = (n) => tdb().collection('products').findOne({ name: `fa-${n}` });
    const stock = async (n) => (await pdoc(n)).stockQuantity;
    let tableSeq = 0;
    const mkTable = async () => {
      const name = `fa-T${(tableSeq += 1)}`;
      await api('POST', '/tables', { token: tokA, body: { name, section: 'Main', capacity: 4 } });
      return tdb().collection('restauranttables').findOne({ name });
    };
    const line = (i) => ({ category: 'Dessert', total: i.price * i.quantity, ...i });
    const std = (n, q = 1) => ({ name: `fa-${n}`, price: 100, quantity: q });
    const openOrder = async (items) => {
      const t = await mkTable();
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      const r = await api('POST', '/orders', { token: cashier, body: { serviceType: 'Dine in', tableId: String(t._id), tableNumber: t.name, items: items.map(line), subtotal: total, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total, paymentMethod: 'Pending' } });
      if (r.status !== 201) throw new Error(`fixture order failed: ${r.status} ${r.text}`);
      return { orderNumber: r.json.data.orderNumber, id: String(r.json.data._id), table: t };
    };
    const addItems = (o, items, token = cashier2) => api('POST', `/orders/${o.orderNumber}/add-items`, { token, body: { items: items.map(line), kitchenNotes: '' } });
    const orderDoc = (o) => tdb().collection('orders').findOne({ orderNumber: o.orderNumber });
    const qty = (doc, n) => (doc.items || []).filter((i) => i.name === `fa-${n}`).reduce((s, i) => s + i.quantity, 0);
    const refunded = (doc, n) => (doc.items || []).filter((i) => i.name === `fa-${n}`).reduce((s, i) => s + Number(i.refundedQuantity || 0), 0);
    const expectedTotal = (doc) => {
      const sub = (doc.items || []).reduce((s, i) => s + i.price * i.quantity, 0);
      const tax = round2((sub * 5) / 100);
      return { subtotal: round2(sub), total: Math.round(sub + tax) };
    };
    const ledgerSum = async (n, since) => (await tdb().collection('inventorytransactions').find({ ingredientName: `fa-${n}`, createdAt: { $gte: since } }).toArray()).reduce((s, r) => s + Number(r.quantityChanged), 0);

    // hold `other` at its own write to the order, run `during`, release, return both outcomes
    const interleave = async (match, other, during) => {
      const g = arm(match);
      const otherP = other();
      const reached = await Promise.race([g.reachedP.then(() => true), sleep(8000).then(() => false)]);
      let duringRes = null;
      if (reached) duringRes = await during();
      g.open();
      const otherRes = await otherP;
      gate.armed = null;
      await sleep(250);
      return { reached, duringRes, otherRes };
    };

    // ===================================================================== F-10 settle
    console.log('\n[F-10] settlement racing a committed add-items...');
    for (const [id, body, marker] of [['F10-settle-paid', { paymentMethod: 'Cash', cashTendered: 5000, changeDue: 0 }, '"PAID"'], ['F10-bill-only', { generateBillOnly: true }, '"BILLED"']]) {
      const o = await openOrder([std('Base')]);
      const s0 = await stock('P1');
      const x = await interleave((u) => u.includes(marker), () => api('POST', `/orders/${o.orderNumber}/settle`, { token: cashier, body }), () => addItems(o, [std('P1', 2)]));
      const d = await orderDoc(o);
      const e = expectedTotal(d);
      result(id, { gateReached: x.reached, settle: x.otherRes.status, add: x.duringRes?.status, paymentStatus: d.paymentStatus, orderStatus: d.orderStatus, storedItemsQtyP1: qty(d, 'P1'), stockDeductedP1: s0 - (await stock('P1')), storedSubtotal: d.subtotal, storedTotal: d.total, totalFromStoredItems: e.total, underBilled: e.total - d.total });
    }
    {
      const o = await openOrder([std('Base')]);
      await addItems(o, [std('P1', 2)]);
      const s = await api('POST', `/orders/${o.orderNumber}/settle`, { token: cashier, body: { paymentMethod: 'Cash', cashTendered: 5000, changeDue: 0 } });
      const d = await orderDoc(o);
      result('F10-control-add-then-settle', { settle: s.status, storedTotal: d.total, totalFromStoredItems: expectedTotal(d).total });
      const o2 = await openOrder([std('Base')]);
      await api('POST', `/orders/${o2.orderNumber}/settle`, { token: cashier, body: { paymentMethod: 'Cash', cashTendered: 5000, changeDue: 0 } });
      const late = await addItems(o2, [std('P1')]);
      result('F10-control-settle-then-add', { add: late.status });
    }

    // ===================================================================== F-11 partial refund
    console.log('\n[F-11] partial refund racing a committed add-items...');
    {
      const o = await openOrder([std('Base', 3)]);
      const b0 = await stock('Base');
      const mark = new Date();
      const x = await interleave((u) => u.includes('PARTIALLY_REFUNDED'), () => api('POST', `/orders/${o.orderNumber}/refund`, { token: tokA, body: { items: [{ name: 'fa-Base', quantity: 1 }], reason: 'audit' } }), () => addItems(o, [std('P2', 2)]));
      const d = await orderDoc(o);
      const afterFail = await stock('Base');
      const retry = await api('POST', `/orders/${o.orderNumber}/refund`, { token: tokA, body: { items: [{ name: 'fa-Base', quantity: 1 }], reason: 'audit retry' } });
      const d2 = await orderDoc(o);
      result('F11-partial-refund', { gateReached: x.reached, refund: x.otherRes.status, refundError: String(x.otherRes.json?.error || '').slice(0, 70), add: x.duringRes?.status, stockCreditedByFailedRefund: afterFail - b0, refundRecordedOnOrder: refunded(d, 'Base'), statusAfterFail: `${d.paymentStatus}/${d.orderStatus}`, retry: retry.status, totalStockCreditedAfterRetry: (await stock('Base')) - b0, refundRecordedAfterRetry: refunded(d2, 'Base'), ledgerNetBase: await ledgerSum('Base', mark) });
      const o3 = await openOrder([std('Base', 3)]);
      const c0 = await stock('Base');
      const r1 = await api('POST', `/orders/${o3.orderNumber}/refund`, { token: tokA, body: { items: [{ name: 'fa-Base', quantity: 1 }], reason: 'audit control' } });
      const a1 = await addItems(o3, [std('P2')]);
      result('F11-control-sequential', { refund: r1.status, add: a1.status, stockCredited: (await stock('Base')) - c0, refundRecorded: refunded(await orderDoc(o3), 'Base') });
    }

    // ===================================================================== F-11b full refund
    console.log('\n[F-11b] full refund racing a committed add-items...');
    {
      const o = await openOrder([std('Base')]);
      const b0 = await stock('Base');
      const p0 = await stock('P3');
      const x = await interleave((u) => u.includes('REFUNDED'), () => api('POST', `/orders/${o.orderNumber}/refund`, { token: tokA, body: { reason: 'audit full' } }), () => addItems(o, [std('P3', 2)]));
      const d = await orderDoc(o);
      const afterFail = { base: await stock('Base') - b0, p3: await stock('P3') - p0 };
      const retry = await api('POST', `/orders/${o.orderNumber}/refund`, { token: tokA, body: { reason: 'audit full retry' } });
      const d2 = await orderDoc(o);
      result('F11b-full-refund', { gateReached: x.reached, refund: x.otherRes.status, add: x.duringRes?.status, statusAfterFail: `${d.paymentStatus}/${d.orderStatus}`, stockChangeAfterFailBaseAndP3: afterFail, stockRestoredFlag: d.stockRestored === true, retry: retry.status, finalStatus: `${d2.paymentStatus}/${d2.orderStatus}`, finalStockChangeBaseAndP3_expectedPlus1AndPlus0: { base: (await stock('Base')) - b0, p3: (await stock('P3')) - p0 } });
    }

    // ===================================================================== F-15 table transfer
    console.log('\n[F-15] table transfer racing a committed add-items...');
    {
      const o = await openOrder([std('Base')]);
      const dest = await mkTable();
      const p0 = await stock('P4');
      const x = await interleave((u) => u.includes('transferHistory'), () => api('POST', '/tables/transfer', { token: cashier, body: { sourceTableId: String(o.table._id), destinationTableId: String(dest._id) } }), () => addItems(o, [std('P4', 2)]));
      const d = await orderDoc(o);
      const src = await tdb().collection('restauranttables').findOne({ _id: o.table._id });
      const dst = await tdb().collection('restauranttables').findOne({ _id: dest._id });
      const retry = await api('POST', '/tables/transfer', { token: cashier, body: { sourceTableId: String(o.table._id), destinationTableId: String(dest._id) } });
      const d2 = await orderDoc(o);
      result('F15-transfer', { gateReached: x.reached, transfer: x.otherRes.status, add: x.duringRes?.status, orderTable: d.tableNumber, sourceTable: `${src.status}/${src.currentOrderNumber || '-'}`, destTable: `${dst.status}/${dst.currentOrderNumber || '-'}`, addedItemsKept: qty(d, 'P4') === 2, stockDeductedP4: p0 - (await stock('P4')), retry: retry.status, orderTableAfterRetry: d2.tableNumber, itemsAfterRetry: qty(d2, 'P4') });
    }

    // ===================================================================== F-16 order merge
    console.log('\n[F-16] order merge racing a committed add-items (target, then source)...');
    {
      const t = await openOrder([std('Base')]);
      const s = await openOrder([std('Base')]);
      const p0 = await stock('P5');
      const x = await interleave((u) => u.includes('mergedFromOrders'), () => api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: t.id, sourceOrderIds: [s.id] } }), () => addItems(t, [std('P5', 2)]));
      const td = await orderDoc(t);
      const sd = await orderDoc(s);
      const retry = await api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: t.id, sourceOrderIds: [s.id] } });
      const td2 = await orderDoc(t);
      result('F16-merge-add-to-target', { gateReached: x.reached, merge: x.otherRes.status, add: x.duringRes?.status, targetItemsP5: qty(td, 'P5'), sourceStatus: `${sd.paymentStatus}/${sd.orderStatus}`, stockDeductedP5: p0 - (await stock('P5')), retry: retry.status, targetBaseAfterRetry: qty(td2, 'Base'), targetP5AfterRetry: qty(td2, 'P5') });
    }
    {
      const t = await openOrder([std('Base')]);
      const s = await openOrder([std('Base')]);
      const p0 = await stock('P6');
      const x = await interleave((u) => u.includes('mergedFromOrders'), () => api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: t.id, sourceOrderIds: [s.id] } }), () => addItems(s, [std('P6', 2)]));
      const td = await orderDoc(t);
      const sd = await orderDoc(s);
      const live = [td, sd].filter((d) => !['CANCELLED', 'REFUNDED', 'COMPLETED'].includes(d.orderStatus) && d.paymentStatus !== 'CANCELLED');
      result('F16-merge-add-to-source', { gateReached: x.reached, merge: x.otherRes.status, mergeError: String(x.otherRes.json?.error || '').slice(0, 70), add: x.duringRes?.status, targetBaseQty: qty(td, 'Base'), targetP6Qty: qty(td, 'P6'), sourceStatus: `${sd.paymentStatus}/${sd.orderStatus}`, sourceP6Qty: qty(sd, 'P6'), stockDeductedP6: p0 - (await stock('P6')), liveOrdersHoldingBase: live.filter((d) => qty(d, 'Base') > 0).length, totalBaseQtyAcrossLiveOrders: live.reduce((n, d) => n + qty(d, 'Base'), 0), expectedBaseQtyOnce: 2 });
    }
    // table merge (separate route)
    {
      const o = await openOrder([std('Base')]);
      const sec = await mkTable();
      const p0 = await stock('P7');
      const x = await interleave((u) => !u.includes('kotRecords'), () => api('POST', '/tables/merge', { token: cashier, body: { primaryTableId: String(o.table._id), secondaryTableIds: [String(sec._id)] } }), () => addItems(o, [std('P7', 2)]));
      const d = await orderDoc(o);
      result('F16b-table-merge', { gateReached: x.reached, tableMerge: x.otherRes.status, add: x.duringRes?.status, storedP7: qty(d, 'P7'), stockDeductedP7: p0 - (await stock('P7')), tableNames: d.tableNames });
    }

    // ===================================================================== F-14 historical KOT numbering
    console.log('\n[F-14] KOT numbering on synthetic histories...');
    for (const [id, kots, prod] of [['gap-1-3', (n) => [`KOT-${n}-1`, `KOT-${n}-3`], 'K1'], ['single-2', (n) => [`KOT-${n}-2`], 'K2'], ['merged-source', (n) => [`KOT-${n}-1`, 'KOT-SRC-1', 'KOT-SRC-2'], 'K3'], ['contiguous', (n) => [`KOT-${n}-1`, `KOT-${n}-2`], 'K4']]) {
      const o = await openOrder([std('Base')]);
      await tdb().collection('orders').updateOne({ orderNumber: o.orderNumber }, { $set: { kotRecords: kots(o.orderNumber).map((k) => ({ kotNumber: k, items: [], printedAt: new Date('2025-01-01T00:00:00Z'), notes: 'seed', addedBy: 'seed' })) } });
      const before = (await orderDoc(o)).kotRecords.map((k) => k.kotNumber);
      const r = await addItems(o, [std(prod)]);
      const after = (await orderDoc(o)).kotRecords.map((k) => k.kotNumber);
      const created = after[after.length - 1];
      result(`F14-${id}`, { add: r.status, history: before, newKot: created, collides: before.includes(created) });
    }

    // ===================================================================== production-mode fallback reachability
    console.log('\n[Fallback] production-mode guard and the in-memory branch...');
    {
      const o = await openOrder([std('Base')]);
      const realDesc = (() => {
        let p = Object.getPrototypeOf(mongoose.connection);
        while (p && !Object.getOwnPropertyDescriptor(p, 'readyState')) p = Object.getPrototypeOf(p);
        return Object.getOwnPropertyDescriptor(p, 'readyState');
      })();
      let mode = 'real';
      Object.defineProperty(mongoose.connection, 'readyState', {
        configurable: true,
        get() {
          const stack = new Error().stack || '';
          if (mode === 'allDown') return 0;
          if (mode === 'flap') return /dbSafetyMiddleware/.test(stack) ? 1 : /orderRoutes\.js/.test(stack) ? 0 : realDesc.get.call(this);
          return realDesc.get.call(this);
        },
      });
      const mem = {
        _id: 'mem-fa-1', orderNumber: 'MEM-FA-1', tenantId: A, serviceType: 'Dine in', tableId: 'x', tableNumber: 'x', paymentStatus: 'PENDING', orderStatus: 'PENDING',
        items: [{ name: 'fa-Base', price: 100, quantity: 1, total: 100, category: 'Dessert' }], subtotal: 100, discount: 0, discountPercent: 0, tax: 5, taxRate: 5, total: 105, kotRecords: [{ kotNumber: 'KOT-MEM-FA-1-1', items: [] }], createdAt: new Date().toISOString(),
      };
      try {
        process.env.NODE_ENV = 'production';
        mode = 'allDown';
        const guard = [];
        for (const [name, method, route, body] of [['add-items', 'POST', `/orders/${o.orderNumber}/add-items`, { items: [line(std('P8'))] }], ['settle', 'POST', `/orders/${o.orderNumber}/settle`, { paymentMethod: 'Cash' }], ['refund', 'POST', `/orders/${o.orderNumber}/refund`, {}], ['cancel', 'POST', `/orders/${o.orderNumber}/cancel`, {}], ['transfer', 'POST', '/tables/transfer', {}], ['order-merge', 'POST', '/orders/merge', {}]]) {
          const r = await api(method, route, { token: cashier, body });
          guard.push({ route: name, status: r.status, code: r.json?.code });
        }
        const read = await api('GET', `/orders/${o.orderNumber}`, { token: cashier });
        result('FALLBACK-production-guard-database-down', { mutations: guard, readStatus: read.status });
        // narrow window: the guard sees a connected database, the route (read a moment later) does not
        mode = 'flap';
        memoryOrders.unshift(mem);
        const s0 = await stock('P8');
        const r = await api('POST', `/orders/MEM-FA-1/add-items`, { token: cashier, body: { items: [line(std('P8'))] } });
        result('FALLBACK-production-flap-window', { status: r.status, source: r.json?.source, memoryOrderChanged: mem.kotRecords.length > 1, databaseStockChanged: s0 !== (await stock('P8')) });
      } finally {
        mode = 'real';
        process.env.NODE_ENV = origEnv;
        Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get() { return realDesc.get.call(this); } });
        const i = memoryOrders.findIndex((m) => m._id === 'mem-fa-1');
        if (i >= 0) memoryOrders.splice(i, 1);
      }
    }

    must(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n>>> B.1A AUDIT COMPLETE (results above are reproductions, not pass/fail) <<<');
  } catch (err) {
    console.error('Unexpected audit error:', err);
    fixtureOk = false;
  } finally {
    if (gate.armed) gate.armed.open?.();
    process.env.NODE_ENV = origEnv;
    process.exit(fixtureOk ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Audit harness error:', err);
  process.exit(1);
});
