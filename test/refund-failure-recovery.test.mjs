// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';
import { evaluateRefundLimit } from '../src/services/refundPolicy.js';

// Step 8.4.5 (final verification of the atomic cancellation claim): fault injection and recovery for order cancellation.
// Faults are injected at the shared Mongoose collection layer (one named database operation fails, or the "process" dies so that
// EVERY later database call of that request fails, including any clean-up in a catch block). Synthetic data only.
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5017;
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
const pwd = () => `Fr!${crypto.randomBytes(9).toString('hex')}Zq`;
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

// ---------------------------------------------------------------------------------------------- fault injection
const fault = { plan: null };
const proto = mongoose.Collection.prototype;
for (const method of ['findOne', 'find', 'updateOne', 'updateMany', 'insertOne', 'insertMany', 'findOneAndUpdate']) {
  const original = proto[method];
  if (typeof original !== 'function') throw new Error(`collection method missing: ${method}`);
  proto[method] = function (...args) {
    const p = fault.plan;
    if (!p) return original.apply(this, args);
    if (p.dead) return Promise.reject(new Error('injected fault: the process was interrupted'));
    if (p.method === method && p.coll === this.name) {
      p.seen += 1;
      if (p.seen === p.nth) {
        p.fired = true;
        if (p.when === 'after') {
          // the operation is applied, then the "process" dies (crash) or just this call result is lost (fail)
          return original.apply(this, args).then((r) => {
            if (p.mode === 'crash') p.dead = true;
            return r;
          });
        }
        if (p.mode === 'crash') p.dead = true;
        return Promise.reject(new Error('injected fault'));
      }
    }
    return original.apply(this, args);
  };
}
// mode 'fail': only that one operation fails (later clean-up still works). mode 'crash': it and EVERY later database call fail.
const arm = (spec) => {
  fault.plan = { when: 'before', mode: 'fail', nth: 1, seen: 0, fired: false, dead: false, ...spec };
  return fault.plan;
};
const disarm = () => {
  const p = fault.plan;
  fault.plan = null;
  return p;
};

async function run() {
  console.log('\n=== ORDER CANCELLATION: FAILURE RECOVERY AND ATOMIC CLAIM ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));

  try {
    const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
    const mkStaff = async (role) => {
      const email = `fr_${role}_${crypto.randomBytes(3).toString('hex')}@example.test`;
      const password = pwd();
      const r = await api('POST', '/users', { token: tokA, body: { name: `Fr ${role}`, email, password, role } });
      return { id: r.json?.data?._id, email, role, token: (await login(email, password)).json.token };
    };
    const manager = await mkStaff('manager');
    const cashier = await mkStaff('cashier');
    for (const name of ['fr-ItemA', 'fr-ItemB']) {
      await api('POST', '/products', { token: tokA, body: { name, category: 'Dessert', price: 100, stockQuantity: 500, trackStock: true, isAvailable: true } });
    }
    await api('POST', '/tables', { token: tokA, body: { name: 'fr-T1', section: 'Main', capacity: 4 } });
    await api('POST', '/tables', { token: tokA, body: { name: 'fr-T2', section: 'Main', capacity: 4 } });

    const stockOf = async (name) => (await tdb(A).collection('products').findOne({ name }))?.stockQuantity;
    const orderDoc = (n) => tdb(A).collection('orders').findOne({ orderNumber: n });
    const tableStatus = async (name) => (await tdb(A).collection('restauranttables').findOne({ name }))?.status;
    const logsFor = (n) => tdb(A).collection('activitylogs').find({ targetName: n }).toArray();
    const mkOrder = async (lines, { dine = false, table = 'fr-T1' } = {}) => {
      const items = lines.map(([name, price]) => ({ name, category: 'Dessert', price, quantity: 1, total: price }));
      const total = lines.reduce((s, [, price]) => s + price, 0);
      const r = await api('POST', '/orders', {
        token: cashier.token,
        body: { serviceType: dine ? 'Dine in' : 'Takeaway', tableNumber: dine ? table : null, items, subtotal: total, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total, paymentMethod: dine ? 'Pending' : 'Cash', cashTendered: dine ? null : total, changeDue: dine ? null : 0 },
      });
      if (r.status !== 201) throw new Error(`fixture order failed (${r.status} ${r.text.slice(0, 120)})`);
      return r.json.data;
    };
    const cancelVia = (route, token, order) => api('POST', route === 'orders' ? `/orders/${order.orderNumber}/cancel` : `/manager/orders/${order.orderNumber}/cancel`, { token, body: { reason: 'recovery test' } });
    const state = async (order) => {
      const d = await orderDoc(order.orderNumber);
      return {
        status: d.orderStatus,
        pay: d.paymentStatus,
        claimed: d.stockRestored === true,
        a: await stockOf('fr-ItemA'),
        b: await stockOf('fr-ItemB'),
        ledger: await tdb(A).collection('inventorytransactions').countDocuments({ orderNumber: order.orderNumber, transactionType: 'Order Cancellation' }),
        audits: (await logsFor(order.orderNumber)).filter((l) => l.action === 'ORDER_CANCELLED').length,
      };
    };
    const show = (s) => `status ${s.status}/${s.pay}, claim ${s.claimed}, stockA ${s.a}, stockB ${s.b}, ledger ${s.ledger}, audits ${s.audits}`;
    const faulted = async (spec, route, token, order) => {
      const plan = arm(spec);
      const res = await cancelVia(route, token, order);
      disarm();
      return { res, plan };
    };
    // the safe end state after the failed attempt and one retry by an administrator
    const finishAndJudge = async (label, order, before, { retryRoute = 'manager', items = ['a'] } = {}) => {
      const retry = await cancelVia(retryRoute, tokA, order);
      const end = await state(order);
      const dA = end.a - before.a;
      const dB = end.b - before.b;
      console.log(`INFO|${label}: retry ${retry.status}; final ${show(end)}; stock change A ${dA}, B ${dB}`);
      return { retry, end, dA, dB };
    };

    // ============================================================ [1] unauthorized requests never acquire the claim
    console.log('\n[1] Unauthorized requests never acquire the cancellation claim...');
    {
      const small = await mkOrder([['fr-ItemA', 100]]);
      const big = await mkOrder([['fr-ItemA', 6300]]);
      const stockBefore = await stockOf('fr-ItemA');
      const counter = arm({ method: 'updateOne', coll: 'orders', nth: Number.MAX_SAFE_INTEGER });
      const results = [
        await cancelVia('orders', cashier.token, small),
        await cancelVia('orders', manager.token, big),
        await cancelVia('manager', manager.token, big),
        await cancelVia('orders', undefined, small),
        await cancelVia('manager', undefined, small),
      ];
      disarm();
      console.log(`INFO|statuses of refused attempts: ${results.map((r) => r.status).join(',')}; order writes observed during them: ${counter.seen}`);
      assert(results.map((r) => r.status).join(',') === '403,403,403,401,401', 'Role-denied, limit-denied (both endpoints) and anonymous cancellations are refused');
      const bigDoc = await orderDoc(big.orderNumber);
      const smallDoc = await orderDoc(small.orderNumber);
      assert(bigDoc.stockRestored !== true && bigDoc.orderStatus !== 'CANCELLED' && smallDoc.stockRestored !== true && (await stockOf('fr-ItemA')) === stockBefore, 'Refused orders stay unclaimed and uncancelled and the stock is unchanged');
      assert(counter.seen === 0, `No refused request performed any write to the orders collection, so none acquired the claim (writes observed: ${counter.seen})`);
    }

    // ============================================================ [2] failures before / right after the claim
    console.log('\n[2] Failure before the claim, and a clean failure right after it...');
    {
      const order = await mkOrder([['fr-ItemA', 100]]);
      const before = await state(order);
      const { res, plan } = await faulted({ method: 'findOne', coll: 'orders' }, 'orders', manager.token, order);
      const mid = await state(order);
      assert(plan.fired && res.status >= 500, `(1) a failure while loading the order is reported as an error (${res.status}) and the injection fired`);
      assert(!mid.claimed && mid.status === before.status && mid.a === before.a, `(1) nothing was claimed, cancelled or restored (${show(mid)})`);
      const j = await finishAndJudge('failure before the claim', order, before);
      assert(j.retry.status === 200 && j.end.status === 'CANCELLED' && j.dA === 1 && j.end.audits === 1, '(1) the retry then cancels the order, restores its stock once and writes one audit record');
    }
    {
      const order = await mkOrder([['fr-ItemA', 100]]);
      const before = await state(order);
      const { res, plan } = await faulted({ method: 'findOne', coll: 'products' }, 'orders', manager.token, order);
      const mid = await state(order);
      assert(plan.fired && res.status >= 500, `(2)(3) a failure right after the claim, before any inventory change, is reported as an error (${res.status})`);
      assert(!mid.claimed && mid.status !== 'CANCELLED' && mid.a === before.a && mid.ledger === 0, `(2)(3) the claim is given back and no stock was restored (${show(mid)})`);
      const j = await finishAndJudge('failure after claim, before restoration', order, before);
      assert(j.retry.status === 200 && j.end.status === 'CANCELLED' && j.dA === 1 && j.end.audits === 1, '(2)(3) the retry succeeds and restores the stock exactly once');
    }

    // ============================================================ [3] failures during / after restoration
    console.log('\n[3] Failures during and after inventory restoration (clean errors, clean-up works)...');
    {
      const order = await mkOrder([['fr-ItemA', 50], ['fr-ItemB', 50]]);
      const before = await state(order);
      const { res, plan } = await faulted({ method: 'findOneAndUpdate', coll: 'products', nth: 2 }, 'orders', manager.token, order);
      const mid = await state(order);
      console.log(`INFO|(4) restoration fails on the second ingredient: ${show(mid)} (before: stockA ${before.a}, stockB ${before.b})`);
      assert(plan.fired && res.status >= 500, `(4) a failure while restoring the second of two ingredients is reported as an error (${res.status})`);
      const j = await finishAndJudge('failure during restoration (second ingredient)', order, before);
      assert(j.retry.status === 200 && j.end.status === 'CANCELLED', '(4)(12) the retry completes the cancellation');
      assert(j.dA === 1 && j.dB === 1, `(4) after the retry EACH ingredient was restored exactly once (change A ${j.dA}, B ${j.dB}; a value of 2 means the first ingredient was restored twice)`);
    }
    {
      const order = await mkOrder([['fr-ItemA', 100]]);
      const before = await state(order);
      const { res, plan } = await faulted({ method: 'insertOne', coll: 'inventorytransactions' }, 'orders', manager.token, order);
      const mid = await state(order);
      console.log(`INFO|(4) the stock ledger entry cannot be written after the stock was increased: ${show(mid)}`);
      assert(plan.fired && res.status >= 500, `(4) a failure writing the inventory ledger entry is reported as an error (${res.status})`);
      const j = await finishAndJudge('failure writing the inventory ledger entry', order, before);
      assert(j.retry.status === 200 && j.dA === 1, `(4) after the retry the stock was restored exactly once (change A ${j.dA})`);
    }
    {
      const order = await mkOrder([['fr-ItemA', 100]]);
      const before = await state(order);
      const { res, plan } = await faulted({ method: 'updateOne', coll: 'orders', nth: 1 }, 'orders', manager.token, order);
      const mid = await state(order);
      console.log(`INFO|(5) stock restored, then saving the cancelled order fails: ${show(mid)}`);
      assert(plan.fired && res.status >= 500, `(5) a failure saving the cancelled order is reported as an error (${res.status})`);
      const j = await finishAndJudge('failure saving the cancelled order after restoration', order, before);
      assert(j.retry.status === 200 && j.end.status === 'CANCELLED', '(5)(12) the retry completes the cancellation');
      assert(j.dA === 1, `(5) the stock was restored exactly once across the failed attempt and the retry (change A ${j.dA})`);
    }
    {
      const order = await mkOrder([['fr-ItemA', 100]]);
      const before = await state(order);
      const { res, plan } = await faulted({ method: 'updateOne', coll: 'orders', nth: 1 }, 'manager', manager.token, order);
      const j = await finishAndJudge('manager route: failure saving the cancelled order after restoration', order, before, { retryRoute: 'orders' });
      assert(plan.fired && res.status >= 500 && j.retry.status === 200 && j.dA === 1, `(5) same on the manager route: error, then one retry via the other endpoint, stock restored once (change A ${j.dA})`);
    }

    // ============================================================ [4] table update and audit are part of the transaction
    console.log('\n[4] Failures while releasing the table and while writing the strict audit record...');
    {
      await tdb(A).collection('restauranttables').updateOne({ name: 'fr-T1' }, { $set: { status: 'Available', currentOrderId: null, currentOrderNumber: '' } });
      const order = await mkOrder([['fr-ItemA', 100]], { dine: true, table: 'fr-T1' });
      const before = await state(order);
      const busy = await tableStatus('fr-T1');
      const { res, plan } = await faulted({ method: 'updateMany', coll: 'restauranttables' }, 'orders', manager.token, order);
      const mid = await state(order);
      console.log(`INFO|(6) table release fails inside the transaction: HTTP ${res.status}; ${show(mid)}; table ${busy} -> ${await tableStatus('fr-T1')}`);
      assert(plan.fired && res.status >= 500, `(6) a failure releasing the table is reported as an error (${res.status})`);
      assert(mid.status !== 'CANCELLED' && mid.pay !== 'CANCELLED', `(6) the whole cancellation is rolled back: the order is not cancelled, the stock is unchanged (${mid.a} vs ${before.a}), no ledger entry (${mid.ledger}) and no audit record (${mid.audits})`);
      assert(mid.a === before.a && mid.ledger === 0 && mid.audits === 0 && !mid.claimed && (await tableStatus('fr-T1')) === busy, '(6) stock, ledger, audit, stockRestored flag and the table are exactly as before the attempt');
      const retry = await cancelVia('manager', tokA, order);
      const end = await state(order);
      assert(retry.status === 200 && end.status === 'CANCELLED' && end.a === before.a + 1 && end.audits === 1 && (await tableStatus('fr-T1')) === 'Available', '(6) the retry cancels the order once: stock +1, one audit record, table released');
    }
    {
      const order = await mkOrder([['fr-ItemA', 100]]);
      const before = await state(order);
      const { res, plan } = await faulted({ method: 'insertOne', coll: 'activitylogs' }, 'orders', manager.token, order);
      const mid = await state(order);
      console.log(`INFO|(7) the success audit record cannot be written: HTTP ${res.status}; ${show(mid)}`);
      assert(plan.fired && res.status >= 500, `(7) a failure writing the success audit record fails the cancellation (${res.status})`);
      assert(mid.status !== 'CANCELLED' && mid.a === before.a && mid.ledger === 0 && mid.audits === 0 && !mid.claimed, `(7) nothing was committed without its audit record (${show(mid)})`);
      const retry = await cancelVia('orders', tokA, order);
      const end = await state(order);
      assert(retry.status === 200 && end.status === 'CANCELLED' && end.a === before.a + 1 && end.audits === 1, '(7) the retry then cancels the order once with exactly one success audit record');
    }

    // ============================================================ [5] database interruption and process interruption
    console.log('\n[5] Database interruption and process interruption...');
    {
      const order = await mkOrder([['fr-ItemA', 100]]);
      const before = await state(order);
      await client().db('admin').command({ configureFailPoint: 'failCommand', mode: 'alwaysOn', data: { failCommands: ['update'], errorCode: 6 } });
      const res = await cancelVia('orders', manager.token, order);
      await client().db('admin').command({ configureFailPoint: 'failCommand', mode: 'off' });
      const mid = await state(order);
      assert(res.status >= 500 && !mid.claimed && mid.status !== 'CANCELLED' && mid.a === before.a, `(9) a database that refuses every write cancels nothing, claims nothing and restores nothing (HTTP ${res.status}; ${show(mid)})`);
      const j = await finishAndJudge('database write outage', order, before);
      assert(j.retry.status === 200 && j.dA === 1, '(9)(12) after the database recovers the retry succeeds and restores the stock once');
    }
    for (const route of ['orders', 'manager']) {
      const order = await mkOrder([['fr-ItemA', 100]]);
      const before = await state(order);
      const { res, plan } = await faulted({ method: 'findOneAndUpdate', coll: 'products', nth: 1, when: 'after', mode: 'crash' }, route, manager.token, order);
      const mid = await state(order);
      console.log(`INFO|(10) process dies right after the first write of the transaction (${route} route): HTTP ${res.status}; ${show(mid)}`);
      assert(plan.fired, `(10) [${route}] the crash injection fired right after the first stock write`);
      assert(mid.a === before.a && mid.ledger === 0 && mid.status !== 'CANCELLED' && !mid.claimed, `(10) [${route}] the interrupted transaction left nothing behind: no stock change, no lock (${show(mid)})`);
      const retries = [await cancelVia('orders', tokA, order), await cancelVia('manager', tokA, order)];
      const end = await state(order);
      console.log(`INFO|(10) [${route}] retries by an administrator on both endpoints: ${retries.map((r) => r.status).join(',')}; ${show(end)}`);
      assert(retries.some((r) => r.status === 200) && end.status === 'CANCELLED' && end.a === before.a + 1, `(10) [${route}] an order whose process died during the transaction can still be cancelled by a retry, restoring its stock once (retry statuses ${retries.map((r) => r.status).join(',')}; ${show(end)})`);
    }
    for (const route of ['orders', 'manager']) {
      const order = await mkOrder([['fr-ItemA', 100]]);
      const before = await state(order);
      const { res, plan } = await faulted({ method: 'insertOne', coll: 'inventorytransactions', nth: 1, when: 'after', mode: 'crash' }, route, manager.token, order);
      const mid = await state(order);
      console.log(`INFO|(11) process dies after the stock was restored (${route} route): HTTP ${res.status}; ${show(mid)}`);
      assert(plan.fired, `(11) [${route}] the crash injection fired right after the inventory was restored`);
      assert(mid.a === before.a && mid.ledger === 0 && mid.status !== 'CANCELLED' && !mid.claimed, `(11) [${route}] the restored stock was rolled back with the interrupted transaction (${show(mid)})`);
      const retries = [await cancelVia('orders', tokA, order), await cancelVia('manager', tokA, order)];
      const end = await state(order);
      console.log(`INFO|(11) [${route}] retries by an administrator: ${retries.map((r) => r.status).join(',')}; ${show(end)}`);
      assert(end.a === before.a + 1, `(11) [${route}] the stock is never restored twice (change ${end.a - before.a})`);
      assert(retries.some((r) => r.status === 200) && end.status === 'CANCELLED', `(11) [${route}] the order whose process died after restoration can still be completed (cancelled) by a retry (retry statuses ${retries.map((r) => r.status).join(',')}; ${show(end)})`);
    }

    // ============================================================ [6] concurrency
    console.log('\n[6] Concurrent cancellation through both endpoints and by different authorized users...');
    {
      const order = await mkOrder([['fr-ItemA', 100]]);
      const before = await state(order);
      const manager2 = await mkStaff('manager');
      const results = await Promise.all([
        cancelVia('orders', manager.token, order),
        cancelVia('manager', manager.token, order),
        cancelVia('orders', manager2.token, order),
        cancelVia('manager', manager2.token, order),
        cancelVia('orders', tokA, order),
        cancelVia('manager', tokA, order),
        cancelVia('orders', tokA, order),
        cancelVia('manager', manager2.token, order),
      ]);
      const end = await state(order);
      const wins = results.filter((r) => r.status === 200).length;
      console.log(`INFO|eight concurrent cancellations (2 managers + administrator, both endpoints): ${results.map((r) => r.status).join(',')}; ${show(end)}`);
      assert(wins === 1 && results.every((r) => [200, 400].includes(r.status)), `exactly one of eight concurrent requests wins; the others answer 400 (${results.map((r) => r.status).join(',')})`);
      assert(end.a === before.a + 1 && end.ledger === 1 && end.audits === 1 && end.status === 'CANCELLED', `stock restored once, one ledger entry, one audit record, order cancelled (${show(end)})`);
      const audit = (await logsFor(order.orderNumber)).find((l) => l.action === 'ORDER_CANCELLED');
      const serialized = JSON.stringify(audit);
      assert(audit.tenantId === A && audit.targetName === order.orderNumber && audit.metadata?.orderTotal === 100 && !/password|token|cashTendered|card/i.test(serialized), 'the audit record carries tenant, order reference and amount and no credentials or payment details');
    }

    // ============================================================ [7] historical orders
    console.log('\n[7] Historical orders and the stockRestored flag...');
    {
      const restoredAlready = await mkOrder([['fr-ItemA', 100]]);
      await tdb(A).collection('orders').updateOne({ orderNumber: restoredAlready.orderNumber }, { $set: { stockRestored: true } });
      const stockBefore = await stockOf('fr-ItemA');
      const r1 = await cancelVia('orders', tokA, restoredAlready);
      const r2 = await cancelVia('manager', tokA, restoredAlready);
      const d = await orderDoc(restoredAlready.orderNumber);
      assert(r1.status === 400 && r2.status === 400 && d.orderStatus !== 'CANCELLED' && (await stockOf('fr-ItemA')) === stockBefore, 'A historical order with stockRestored already true is refused on both endpoints and nothing changes');
      for (const [label, mutate] of [['without the stockRestored field', { $unset: { stockRestored: '' } }], ['with stockRestored false', { $set: { stockRestored: false } }]]) {
        for (const route of ['orders', 'manager']) {
          const o = await mkOrder([['fr-ItemA', 100]]);
          await tdb(A).collection('orders').updateOne({ orderNumber: o.orderNumber }, mutate);
          const b = await state(o);
          const r = await cancelVia(route, manager.token, o);
          const e = await state(o);
          assert(r.status === 200 && e.status === 'CANCELLED' && e.a === b.a + 1 && e.audits === 1, `A historical order ${label} cancels normally on the ${route} route (stock +1, one audit record)`);
        }
      }
    }

    // ============================================================ [8] who can actually cancel
    console.log('\n[8] Which roles can really cancel, per endpoint...');
    const matrix = {};
    for (const role of ['manager', 'cashier', 'waiter', 'kitchen', 'accountant', 'inventory', 'storekeeper', 'staff']) {
      const user = await mkStaff(role);
      const row = {};
      for (const route of ['orders', 'manager']) {
        const o = await mkOrder([['fr-ItemA', 100]]);
        const r = await cancelVia(route, user.token, o);
        const d = await orderDoc(o.orderNumber);
        row[route] = { status: r.status, cancelled: d.orderStatus === 'CANCELLED' };
      }
      matrix[role] = row;
      console.log(`ROLECANCEL|${role}|orders route: ${row.orders.status}${row.orders.cancelled ? ' (cancelled)' : ''}|manager route: ${row.manager.status}${row.manager.cancelled ? ' (cancelled)' : ''}`);
    }
    {
      // how far the roles that reach the manager route's handler are bounded, and whether that route releases a dine-in table
      const cashier2 = await mkStaff('cashier');
      const atLimit = await mkOrder([['fr-ItemA', 2500]]);
      const aboveLimit = await mkOrder([['fr-ItemA', 2501]]);
      const r1 = await cancelVia('manager', cashier2.token, atLimit);
      const r2 = await cancelVia('manager', cashier2.token, aboveLimit);
      console.log(`INFO|cashier on the manager route: order of 2500 -> ${r1.status}; order of 2501 -> ${r2.status} (bounded by the shared refund limit)`);
      const dine = await mkOrder([['fr-ItemA', 100]], { dine: true, table: 'fr-T2' });
      const busy = await tableStatus('fr-T2');
      const rd = await cancelVia('manager', tokA, dine);
      console.log(`INFO|dine-in order cancelled through the manager route by an administrator: HTTP ${rd.status}; table ${busy} -> ${await tableStatus('fr-T2')}`);
    }
    {
      // table ownership probes (observations only): can a second order take an occupied table, and does cancelling an order free
      // a table that is now held by a DIFFERENT order?
      await tdb(A).collection('restauranttables').updateOne({ name: 'fr-T1' }, { $set: { status: 'Available', currentOrderId: null, currentOrderNumber: '' } });
      const first = await mkOrder([['fr-ItemA', 100]], { dine: true, table: 'fr-T1' });
      const second = await api('POST', '/orders', { token: cashier.token, body: { serviceType: 'Dine in', tableNumber: 'fr-T1', items: [{ name: 'fr-ItemA', category: 'Dessert', price: 100, quantity: 1, total: 100 }], subtotal: 100, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total: 100, paymentMethod: 'Pending', cashTendered: null, changeDue: null } });
      console.log(`INFO|a second dine-in order on the table already held by an open order: HTTP ${second.status}`);
      const other = new mongoose.Types.ObjectId().toString();
      await tdb(A).collection('restauranttables').updateOne({ name: 'fr-T1' }, { $set: { status: 'Occupied', currentOrderId: other, currentOrderNumber: 'OTHER-ORDER' } });
      await cancelVia('orders', tokA, first);
      const tbl = await tdb(A).collection('restauranttables').findOne({ name: 'fr-T1' });
      console.log(`INFO|cancelling order ${first.orderNumber} (orders route) while the table is held by ANOTHER order: table is now ${tbl.status}, currentOrderId ${tbl.currentOrderId === other ? 'still the other order' : String(tbl.currentOrderId)}`);
      await tdb(A).collection('restauranttables').updateOne({ name: 'fr-T1' }, { $set: { status: 'Available', currentOrderId: null, currentOrderNumber: '' } });
    }
    // the orders route is the one with an explicit permission check; a role it refuses must not be able to do the same through the other endpoint
    const disagree = Object.entries(matrix).filter(([, v]) => v.orders.cancelled !== v.manager.cancelled).map(([k]) => k);
    assert(disagree.length === 0, `Both endpoints authorize the same roles to cancel (roles on which they disagree: ${disagree.join(', ') || 'none'})`);

    // ============================================================ [9] the shared refund policy against the original rule
    console.log('\n[9] refundPolicy.js against the original inline rule...');
    {
      const original = (user, total) => {
        const maxRefund = Number(user?.rawPermissions?.maxRefundLimit || 2500);
        const orderTotal = Number(total || 0);
        return { maxRefund, orderTotal, denied: !['admin', 'shopadmin', 'superadmin'].includes(user?.role) && orderTotal > maxRefund };
      };
      const limits = [undefined, null, 1000, '3000', 2500, '2500.5', 100000]; // valid configurations: the decision must equal the original rule
      const roles = ['manager', 'cashier', 'admin', 'shopadmin', 'superadmin', 'waiter', undefined];
      const totals = [undefined, null, 0, 1, 999.99, 1000, 2500, 2500.01, 3000, 6300];
      let mismatches = 0;
      let cases = 0;
      for (const role of roles) {
        for (const lim of limits) {
          for (const total of totals) {
            const user = { role, rawPermissions: lim === undefined ? {} : { maxRefundLimit: lim } };
            const a = original(user, total);
            const b = evaluateRefundLimit(user, total);
            cases += 1;
            if (a.maxRefund !== b.maxRefund && !(Number.isNaN(a.maxRefund) && Number.isNaN(b.maxRefund))) mismatches += 1;
            else if (a.denied !== b.denied || a.orderTotal !== b.orderTotal) mismatches += 1;
          }
        }
      }
      assert(mismatches === 0, `For every valid configured limit (missing, null, numbers, numeric strings) the shared policy gives exactly the same decision as the original inline rule in all ${cases} role x limit x total combinations`);
      const m = (lim, total, role = 'manager') => evaluateRefundLimit({ role, rawPermissions: lim === undefined ? undefined : { maxRefundLimit: lim } }, total);
      console.log(`INFO|limit edge cases (manager, after the approved correction): missing -> max ${m(undefined, 1).maxRefund}; null -> ${m(null, 1).maxRefund}; explicit 0 -> ${m(0, 1).maxRefund} (order of 1 denied: ${m(0, 1).denied}); negative -5 -> ${m(-5, 1).maxRefund} (denied: ${m(-5, 1).denied}); 'abc' -> ${m('abc', 1).maxRefund}; '3000' -> ${m('3000', 2999).maxRefund}; exactly at limit denied: ${m(2500, 2500).denied}`);
      assert(m(2500, 2500).denied === false && m(2500, 2500.01).denied === true && m(undefined, 2500).denied === false && m(undefined, 2501).denied === true, 'Default 2500: exactly at the limit is allowed, one paisa above is refused');
      assert(['admin', 'shopadmin', 'superadmin'].every((r) => m(100, 99999, r).exempt && !m(100, 99999, r).denied) && ['manager', 'cashier', 'waiter', 'storekeeper', 'accountant'].every((r) => !m(100, 99999, r).exempt), 'Exactly admin, shopadmin and superadmin are exempt');
      assert(m(0, 1).maxRefund === 0 && m(0, 1).denied === true && m(0, 0).denied === false, 'An explicit limit of 0 is honoured as zero (an order of ₹1 is refused), not replaced by 2500');
      assert([-5, 'abc', NaN, Infinity, '', true, {}].every((v) => m(v, 1).denied === true && m(v, 1).invalidLimit === true && m(v, 1).maxRefund === null) && ['admin', 'shopadmin', 'superadmin'].every((r) => m('abc', 99999, r).denied === false), 'Invalid, negative, non-numeric and non-finite limits are refused for non-administrators (never replaced by the default); administrators stay exempt');
    }

    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> CANCELLATION FAILURE-RECOVERY CHECKS PASSED <<<' : '>>> SOME CANCELLATION FAILURE-RECOVERY CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    disarm();
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Failure-recovery harness error:', err);
  process.exit(1);
});
