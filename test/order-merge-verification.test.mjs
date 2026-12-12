// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { memoryOrders } from '../src/routes/orderRoutes.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// Step 8.4.5B.1B checkpoint validation of the transactional ORDER MERGE.
//  [A] an UNKNOWN commit outcome (the merge really committed, the acknowledgement did not arrive): repeat safety and reconciliation
//  [B] post-commit cache / cache-file failure cannot touch committed database state
//  [C] source-order protection after a merge, and a serial outcome for competing operations
//  [D] financial preservation: the merged result is printed as `RESULT|...` lines (normalised) so the SAME test can be run against the
//      previous merge implementation and the lines compared; it also asserts hand-computed expectations.
// Synthetic data only; isolated single-node replica set. Fault injection is simulated (it is NOT a process-kill test).
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5029;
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
const info = (m) => console.log(`INFO|${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pwd = () => `Mv!${crypto.randomBytes(9).toString('hex')}Zq`;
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
const failPoint = (mode, data) => client().db('admin').command({ configureFailPoint: 'failCommand', mode, ...(data ? { data } : {}) });

// held transactional write (same technique as the main merge suite; only armed in [C])
const gate = { armed: null };
const proto = mongoose.Collection.prototype;
{
  const original = proto.updateOne;
  proto.updateOne = function (...args) {
    const g = gate.armed;
    if (g && !g.hit && this.name === 'orders' && args.some((a) => a && typeof a === 'object' && !Array.isArray(a) && a.session) && g.match(JSON.stringify(args[1] || {}))) {
      g.hit = true;
      g.reached();
      return g.release.then(() => original.apply(this, args));
    }
    return original.apply(this, args);
  };
}
{
  const originalMany = proto.updateMany;
  proto.updateMany = function (...args) {
    const g = gate.armed;
    if (g && g.onTableRelease && !g.hit && this.name === 'restauranttables' && args.some((a) => a && typeof a === 'object' && !Array.isArray(a) && a.session)) {
      g.hit = true;
      g.reached();
      return g.release.then(() => originalMany.apply(this, args));
    }
    return originalMany.apply(this, args);
  };
}
const arm = (match, onTableRelease = false) => {
  const g = { hit: false, match, onTableRelease };
  g.reachedP = new Promise((r) => (g.reached = r));
  g.release = new Promise((r) => (g.open = r));
  gate.armed = g;
  return g;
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
  console.log('\n=== B.1B ORDER MERGE CHECKPOINT VALIDATION ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));

  try {
    const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
    const mkStaff = async (role, tag) => {
      const email = `mv_${tag}_${crypto.randomBytes(3).toString('hex')}@example.test`;
      const password = pwd();
      await api('POST', '/users', { token: tokA, body: { name: `MV ${tag}`, email, password, role } });
      return (await login(email, password)).json.token;
    };
    const cashier = await mkStaff('cashier', 'c1');
    const cashier2 = await mkStaff('cashier', 'c2');
    assert(Boolean(tokA && cashier && cashier2), 'Fixture: admin and two cashiers');

    for (const n of ['Base', 'P1', 'P2', 'P3', 'P4', 'P5']) await api('POST', '/products', { token: tokA, body: { name: `mv-${n}`, category: 'Dessert', price: 100, trackStock: true, isAvailable: true, stockQuantity: 500 } });
    const stock = async (n) => (await tdb().collection('products').findOne({ name: `mv-${n}` })).stockQuantity;
    const ledgerRows = () => tdb().collection('inventorytransactions').countDocuments({});
    let tableSeq = 0;
    const mkTable = async () => {
      const name = `mv-T${(tableSeq += 1)}`;
      await api('POST', '/tables', { token: tokA, body: { name, section: 'Main', capacity: 4 } });
      return tdb().collection('restauranttables').findOne({ name });
    };
    const line = (i) => ({ category: 'Dessert', total: i.price * i.quantity, ...i });
    const std = (n, q = 1, notes = '') => ({ name: `mv-${n}`, price: 100, quantity: q, ...(notes ? { notes } : {}) });
    const openOrder = async (items) => {
      const t = await mkTable();
      const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
      const r = await api('POST', '/orders', { token: cashier, body: { serviceType: 'Dine in', tableId: String(t._id), tableNumber: t.name, items: items.map(line), subtotal: total, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total, paymentMethod: 'Pending' } });
      if (r.status !== 201) throw new Error(`fixture order failed: ${r.status} ${r.text}`);
      return { orderNumber: r.json.data.orderNumber, id: String(r.json.data._id), table: t };
    };
    const addItems = (o, items, token = cashier2) => api('POST', `/orders/${o.orderNumber}/add-items`, { token, body: { items: items.map(line), kitchenNotes: 'k' } });
    const merge = (target, sources) => api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: target.id, sourceOrderIds: sources.map((s) => s.id) } });
    const orderDoc = (o) => tdb().collection('orders').findOne({ orderNumber: o.orderNumber });
    const tableDoc = (t) => tdb().collection('restauranttables').findOne({ _id: t._id });
    const qty = (doc, n) => (doc.items || []).filter((i) => i.name === `mv-${n}`).reduce((s, i) => s + i.quantity, 0);
    const kotNums = (doc) => (doc.kotRecords || []).map((k) => k.kotNumber);
    const ws = await wsConnect(tokA);
    const events = (name, o) => ws.events.filter((e) => e[0] === name && JSON.stringify(e[1] || {}).includes(o.orderNumber)).length;
    const state = async (orders) => JSON.stringify({ docs: await Promise.all(orders.map(async (o) => { const d = await orderDoc(o); return { n: d.orderNumber, st: `${d.paymentStatus}/${d.orderStatus}`, items: d.items.map((i) => [i.name, i.quantity, i.price, i.total, i.notes]), sub: d.subtotal, tax: d.tax, tot: d.total, disc: d.discount, kots: kotNums(d), trail: (d.mergedFromOrders || []).length, v: d.__v, tbl: (await tableDoc(o.table)).status }; })), stock: [await stock('Base'), await stock('P1'), await stock('P2'), await stock('P3'), await stock('P4'), await stock('P5')], ledger: await ledgerRows() });

    // ============================================================ [A] unknown commit outcome
    console.log('\n[A] The commit really happened but its acknowledgement did not arrive...');
    {
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base'), std('P1')]);
      const stock0 = await stock('P1');
      const ledger0 = await ledgerRows();
      const u0 = events('order:updated', target);
      const c0 = events('order:cancelled', source);
      await failPoint('alwaysOn', { failCommands: ['commitTransaction'], writeConcernError: { code: 64, codeName: 'WriteConcernFailed', errmsg: 'injected' } });
      const r = await merge(target, [source]);
      await failPoint('off');
      await sleep(400);
      info(`[A] unknown commit: HTTP ${r.status} ${r.json?.code}`);
      const t = await orderDoc(target);
      const s = await orderDoc(source);
      assert(r.status === 503 && r.json?.code === 'ORDER_MERGE_RESULT_UNKNOWN', 'The client is told the result is UNKNOWN (503), never success');
      assert(!/rolled back|no changes were made/i.test(r.json?.error || ''), 'The 503 text does not claim the merge was rolled back');
      assert(s.orderStatus === 'CANCELLED' && (t.mergedFromOrders || []).length === 1 && qty(t, 'Base') === 2 && qty(t, 'P1') === 1, 'In this run the merge HAD committed: so a 503 does not guarantee a rollback');
      assert(events('order:updated', target) === u0 && events('order:cancelled', source) === c0, 'No realtime event was published for an unconfirmed commit');

      // reconciliation through persisted state only
      const getSrc = await api('GET', `/orders/${source.orderNumber}`, { token: cashier });
      const getTgt = await api('GET', `/orders/${target.orderNumber}`, { token: cashier });
      assert(getSrc.status === 200 && getSrc.json?.source === 'mongodb' && getSrc.json?.data?.orderStatus === 'CANCELLED' && getSrc.json?.data?.mergedIntoOrderNumber === target.orderNumber, 'GET the source order: CANCELLED with mergedIntoOrderNumber (the marker a client reconciles on)');
      assert(getTgt.json?.data?.mergedFromOrders?.some((m) => m.orderNumber === source.orderNumber), 'GET the target order: its mergedFromOrders names the source');

      const before = await state([target, source]);
      const again = await merge(target, [source]);
      const again2 = await merge(target, [source]);
      await sleep(300);
      assert(again.status === 400 && again2.status === 400, `Repeating the same merge is refused (${again.status}/${again2.status}: ${again.json?.error})`);
      assert(before === (await state([target, source])), 'Repeats changed nothing: items, totals, KOT history, trail, document version, tables');
      assert((await stock('P1')) === stock0 && (await ledgerRows()) === ledger0, 'Stock and the ledger are unchanged by the merge and by the repeats');
      assert(events('order:updated', target) === u0 && events('order:cancelled', source) === c0, 'The repeats published no event');
    }

    // ============================================================ [B] post-commit cache failures
    console.log('\n[B] A failing cache update or cache-file write cannot change committed database state...');
    {
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base'), std('P2', 2)]);
      const cacheFile = path.join(process.env.POS_DATA_DIR, 'orders_cache.json');
      // stale cached copies (what the offline-mode cache would hold) in a slot that REJECTS assignment, plus a cache file that cannot be written
      const stale = (o) => ({ _id: o.id, orderNumber: o.orderNumber, tenantId: A, orderStatus: 'CONFIRMED', paymentStatus: 'PENDING', items: [{ name: 'stale', quantity: 99, price: 1 }], total: 1 });
      const idxs = [];
      for (const o of [target, source]) {
        memoryOrders.unshift(stale(o));
        idxs.push(memoryOrders.findIndex((m) => m.orderNumber === o.orderNumber));
      }
      for (const i of idxs) Object.defineProperty(memoryOrders, i, { value: memoryOrders[i], writable: false, configurable: true, enumerable: true });
      const hadFile = fs.existsSync(cacheFile);
      if (hadFile) fs.rmSync(cacheFile);
      fs.mkdirSync(cacheFile); // a directory where the cache file should be: every write fails
      const stock0 = await stock('P2');
      let r;
      try {
        r = await merge(target, [source]);
      } finally {
        fs.rmdirSync(cacheFile);
        for (const o of [target, source]) {
          const i = memoryOrders.findIndex((m) => m.orderNumber === o.orderNumber);
          if (i >= 0) Object.defineProperty(memoryOrders, i, { value: memoryOrders[i], writable: true, configurable: true, enumerable: true });
        }
      }
      await sleep(300);
      const t = await orderDoc(target);
      const s = await orderDoc(source);
      assert(r.status === 200, `The merge is acknowledged: it was committed before the cache was touched (${r.status})`);
      assert(s.orderStatus === 'CANCELLED' && qty(t, 'Base') === 2 && qty(t, 'P2') === 2 && (t.mergedFromOrders || []).length === 1, 'The database holds the full merge although the cache update and the cache-file write both failed');
      const dbGet = await api('GET', `/orders/${target.orderNumber}`, { token: cashier });
      const dbSrc = await api('GET', `/orders/${source.orderNumber}`, { token: cashier });
      assert(dbGet.json?.source === 'mongodb' && dbGet.json.data.items.some((i) => i.name === 'mv-P2' && i.quantity === 2) && dbSrc.json?.data?.orderStatus === 'CANCELLED', 'Database-backed reads return the merged order and the cancelled source');
      const list = await api('GET', '/orders', { token: cashier });
      const listed = (list.json?.data || []).find((o) => o.orderNumber === target.orderNumber);
      assert(list.json?.source === 'mongodb' && listed && listed.items.some((i) => i.name === 'mv-P2'), 'The order list (database-backed) also shows the merged target');
      assert((await stock('P2')) === stock0, 'Stock is unchanged');
      const staleLeft = memoryOrders.find((m) => m.orderNumber === target.orderNumber);
      info(`[B] stale in-memory copy of the target after the failed cache update: ${staleLeft?.items?.[0]?.name}`);
      assert(staleLeft?.items?.[0]?.name === 'stale', 'RISK DOCUMENTED: the in-memory copy stayed stale because its update failed; it is only served in offline mode and is never written back to the database');
      // clean the synthetic stale entries
      for (const o of [target, source]) {
        const i = memoryOrders.findIndex((m) => m.orderNumber === o.orderNumber);
        if (i >= 0) memoryOrders.splice(i, 1);
      }
      assert(!fs.existsSync(cacheFile) || fs.statSync(cacheFile).isFile(), 'Fixture: the cache file path is restored');
    }

    // ============================================================ [C] source-order protection
    console.log('\n[C] After a merge the source order is closed to add-items; competing operations give a serial outcome...');
    {
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base')]);
      await merge(target, [source]);
      const s0 = await stock('P3');
      const l0 = await ledgerRows();
      const sBefore = JSON.stringify(await orderDoc(source));
      const add = await addItems(source, [std('P3', 2)]);
      await sleep(200);
      assert(add.status === 400 && /already cancelled/i.test(add.json?.error || ''), `Add-items to a merged (cancelled) source is refused (${add.status}: ${add.json?.error})`);
      assert((await stock('P3')) === s0 && (await ledgerRows()) === l0 && sBefore === JSON.stringify(await orderDoc(source)), 'No stock deduction, no ledger row, and the source document is untouched');
    }
    {
      // the merge already holds its uncommitted writes (target + source cancellation) when an add-items to the SOURCE arrives
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base')]);
      const s0 = await stock('P4');
      const l0 = await ledgerRows();
      const g = arm((u) => u.includes('"CANCELLED"'));
      const mergeP = merge(target, [source]);
      await Promise.race([g.reachedP, sleep(8000)]);
      const addP = addItems(source, [std('P4', 2)]);
      await addP;
      g.open();
      const r0 = await mergeP;
      gate.armed = null;
      await sleep(300);
      const t0 = await orderDoc(target);
      assert(r0.status === 200 && qty(t0, 'P4') === 2 && s0 - (await stock('P4')) === 2, 'Add-items committed before the source cancellation was written: the merge retries and carries the 2 units (serial order: add, then merge)');
    }
    {
      // the merge already holds ALL its uncommitted writes (target, source cancellation, table release) when add-items to the SOURCE arrives
      const target = await openOrder([std('Base')]);
      const source = await openOrder([std('Base')]);
      const s0 = await stock('P4');
      const l0 = await ledgerRows();
      const g = arm(() => false, true);
      const mergeP = merge(target, [source]);
      await Promise.race([g.reachedP, sleep(8000)]);
      const addP = addItems(source, [std('P4', 2)]);
      await sleep(1500);
      g.open();
      const [r, add] = await Promise.all([mergeP, addP]);
      gate.armed = null;
      await sleep(300);
      const t = await orderDoc(target);
      const s = await orderDoc(source);
      info(`[C] merge ${r.status}, competing add-items to the source ${add.status}`);
      assert(g.hit, 'Fixture: the merge was held after writing the target and the source cancellation');
      assert(r.status === 200, `The merge succeeds (${r.status})`);
      assert(add.status === 400 && qty(s, 'P4') === 0 && qty(t, 'P4') === 0, `The competing add-items is refused (${add.status}); no units land on a cancelled order`);
      assert((await stock('P4')) === s0 && (await ledgerRows()) === l0, 'Its stock deduction was rolled back with it (stock and ledger unchanged)');
      // and the other serial order: add-items first, then the merge carries it
      const t2 = await openOrder([std('Base')]);
      const s2 = await openOrder([std('Base')]);
      const a2 = await addItems(s2, [std('P4', 1)]);
      const m2 = await merge(t2, [s2]);
      assert(a2.status === 200 && m2.status === 200 && qty(await orderDoc(t2), 'P4') === 1, 'The other serial order (add-items, then merge) carries the units to the target');
    }

    // ============================================================ [D] financial preservation (compare with the previous implementation)
    console.log('\n[D] Financial preservation: quantities, notes, prices, discounts, tax, totals, KOT history, stock, ledger...');
    const norm = (v) => JSON.parse(JSON.stringify(v).replace(/LBN-\d+/g, 'ORD').replace(/mv-T\d+/g, 'TBL'));
    const resultFor = async (id, target, sources, setup) => {
      for (const [o, set] of setup || []) await tdb().collection('orders').updateOne({ orderNumber: o.orderNumber }, { $set: set });
      const stocks0 = [await stock('Base'), await stock('P1'), await stock('P2'), await stock('P5')];
      const l0 = await ledgerRows();
      const r = await merge(target, sources);
      const t = await orderDoc(target);
      const out = {
        http: r.status,
        items: t.items.map((i) => [i.name, i.quantity, i.price, i.total, i.notes || '']),
        subtotal: t.subtotal, tax: t.tax, total: t.total, discount: t.discount, discountPercent: t.discountPercent, taxRate: t.taxRate, taxPricingType: t.taxPricingType,
        kots: (t.kotRecords || []).map((k) => [k.kotNumber, k.notes, (k.items || []).length]),
        kitchenNotes: t.kitchenNotes, deductedMovements: (t.deductedMovements || []).length,
        trail: (t.mergedFromOrders || []).map((m) => [m.orderNumber, m.total]),
        sources: await Promise.all(sources.map(async (s) => { const d = await orderDoc(s); return [d.paymentStatus, d.orderStatus, d.mergedIntoOrderNumber, d.kitchenNotes, (await tableDoc(s.table)).status]; })),
        targetTable: (await tableDoc(target.table)).status,
        stockDelta: [(await stock('Base')) - stocks0[0], (await stock('P1')) - stocks0[1], (await stock('P2')) - stocks0[2], (await stock('P5')) - stocks0[3]],
        ledgerDelta: (await ledgerRows()) - l0,
      };
      console.log(`RESULT|${id}|${JSON.stringify(norm(out))}`);
      return out;
    };
    {
      const t = await openOrder([std('Base')]);
      const s = await openOrder([std('Base', 2), std('P1', 1, 'no ice'), std('P1', 1, 'extra shot')]);
      const o = await resultFor('D1-notes-and-flat-discount', t, [s], [[s, { discount: 15, kitchenNotes: 'table note' }]]);
      assert(o.http === 200 && o.items.length === 3 && o.items[0][1] === 3 && o.items[1][4] === 'no ice' && o.items[2][4] === 'extra shot', 'Same item with different notes stays on separate lines; identical lines add their quantities');
      assert(o.subtotal === 500 && o.discount === 15 && o.tax === round2(485 * 0.05) && o.total === Math.round(485 + 485 * 0.05), `Subtotal ${o.subtotal}, discount ${o.discount}, tax ${o.tax}, total ${o.total} as the existing rules compute`);
      assert(o.stockDelta.every((d) => d === 0) && o.ledgerDelta === 0, 'No stock or ledger change');
    }
    {
      const t = await openOrder([std('Base', 2)]);
      const s = await openOrder([std('P2', 3)]);
      const o = await resultFor('D2-percent-discount', t, [s], [[t, { discountPercent: 10 }]]);
      assert(o.subtotal === 500 && o.discount === 50 && o.discountPercent === 10 && o.tax === 22.5 && o.total === 473, `A percent discount applies to the merged subtotal (${o.discount}/${o.tax}/${o.total})`);
    }
    {
      const t = await openOrder([std('Base')]);
      const s1 = await openOrder([std('P1', 2)]);
      const s2 = await openOrder([std('P1', 1), std('P5', 4)]);
      await addItems(s2, [std('P5', 1)]);
      const o = await resultFor('D3-two-sources-two-discounts', t, [s1, s2], [[s1, { discount: 5 }], [s2, { discount: 7 }]]);
      assert(o.items.find((i) => i[0] === 'mv-P1')?.[1] === 3 && o.items.find((i) => i[0] === 'mv-P5')?.[1] === 5 && o.discount === 12, 'Two sources: quantities summed, discounts summed');
      assert(o.kots.length === 4 && o.kots.every((k) => typeof k[0] === 'string'), `KOT history: the target's and each source's records are kept (${o.kots.length})`);
    }

    ws.ws.close();
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> ORDER MERGE VALIDATION CHECKS PASSED <<<' : '>>> SOME ORDER MERGE VALIDATION CHECKS FAILED <<<');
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
  console.error('Order merge validation harness error:', err);
  process.exit(1);
});
