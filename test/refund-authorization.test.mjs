// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// Step 8.4.5 / finding F-1: order cancellation (refund) must enforce the SAME financial authorization policy on both
// endpoints and leave the SAME audit trail. Synthetic data only.
process.env.POS_REALTIME_SWEEP_MS = '1000';

const PORT = 5016;
const BASE_URL = `http://localhost:${PORT}/api`;
const A = 'shop_laban_01';
const B = 'shop_rf_b';
const LIMIT = 2500;

let allPassed = true;
const assert = (condition, message) => {
  if (condition) console.log(`  ✓ PASS: ${message}`);
  else {
    console.error(`  ✗ FAIL: ${message}`);
    allPassed = false;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pwd = () => `Rf!${crypto.randomBytes(9).toString('hex')}Zq`;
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
  console.log('\n=== REFUND / CANCELLATION AUTHORIZATION (finding F-1) ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));

  try {
    const superTok = (await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD)).json.token;
    const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
    const bAdminPw = pwd();
    await api('POST', '/superadmin/shops', { token: superTok, body: { shopId: B, name: 'Rf Shop B', branch: 'X', phone: '+91 90000 00088', email: 'rf_b@example.test', plan: 'Enterprise', adminName: 'Rf B Admin', adminEmail: 'rf_b@example.test', adminPassword: bAdminPw } });
    const tokB = (await login('rf_b@example.test', bAdminPw)).json.token;
    const mkStaff = async (adminTok, role) => {
      const email = `rf_${role}_${crypto.randomBytes(3).toString('hex')}@example.test`;
      const password = pwd();
      const r = await api('POST', '/users', { token: adminTok, body: { name: `Rf ${role}`, email, password, role } });
      return { id: r.json?.data?._id, email, token: (await login(email, password)).json.token };
    };
    const manager = await mkStaff(tokA, 'manager');
    const managerB = await mkStaff(tokB, 'manager');
    const cashier = await mkStaff(tokA, 'cashier');
    const waiter = await mkStaff(tokA, 'waiter');
    const kitchen = await mkStaff(tokA, 'kitchen');
    await api('POST', '/products', { token: tokA, body: { name: 'rf-Item', category: 'Dessert', price: 100, stockQuantity: 500, trackStock: true, isAvailable: true } });
    await api('POST', '/tables', { token: tokA, body: { name: 'rf-T1', section: 'Main', capacity: 4 } });
    const stock = async () => (await tdb(A).collection('products').findOne({ name: 'rf-Item' }))?.stockQuantity;
    const orderDoc = (n) => tdb(A).collection('orders').findOne({ orderNumber: n });
    const tableDoc = async () => {
      const d = await tdb(A).collection('restauranttables').findOne({ name: 'rf-T1' });
      const { updatedAt, __v, ...rest } = d || {};
      return JSON.stringify(rest);
    };
    const logsFor = (n) => tdb(A).collection('activitylogs').find({ targetName: n }).toArray();
    const mkOrder = async (total, { dine = false } = {}) => {
      const r = await api('POST', '/orders', { token: cashier.token, body: { serviceType: dine ? 'Dine in' : 'Takeaway', tableNumber: dine ? 'rf-T1' : null, items: [{ name: 'rf-Item', category: 'Dessert', price: total, quantity: 1, total }], subtotal: total, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total, paymentMethod: dine ? 'Pending' : 'Cash', cashTendered: dine ? null : total, changeDue: dine ? null : 0 } });
      if (r.status !== 201) throw new Error(`fixture order failed (${r.status} ${r.text.slice(0, 120)})`);
      return r.json.data;
    };
    const cancelVia = (route, token, order, body = { reason: 'f1 test' }) => api('POST', route === 'orders' ? `/orders/${order.orderNumber}/cancel` : `/manager/orders/${order.orderNumber}/cancel`, { token, body });
    const snapshot = async (order) => {
      const d = await orderDoc(order.orderNumber);
      return JSON.stringify({ orderStatus: d.orderStatus, paymentStatus: d.paymentStatus, total: d.total, paymentMethod: d.paymentMethod, stockRestored: d.stockRestored || false, stock: await stock(), table: await tableDoc() });
    };
    const wsAdmin = await wsConnect(tokA);
    assert(wsAdmin.connected, 'Fixture: tenant A administrator socket connected to observe realtime cancellation events');

    // ---------------------------------------------------------------- limit policy on BOTH endpoints
    console.log('\n[1] Manager refund limit is enforced identically on both endpoints...');
    const policy = [
      ['below the limit', 2000, true],
      ['exactly at the limit', LIMIT, true],
      ['one rupee above the limit', LIMIT + 1, false],
      ['the original bypass amount (6300)', 6300, false],
    ];
    for (const route of ['orders', 'manager']) {
      for (const [label, total, allowed] of policy) {
        const order = await mkOrder(total);
        const before = await snapshot(order);
        const stockBefore = await stock();
        const evBefore = wsAdmin.events.length;
        const res = await cancelVia(route, manager.token, order);
        await sleep(250);
        const after = await snapshot(order);
        const logs = await logsFor(order.orderNumber);
        const cancelEvents = wsAdmin.events.slice(evBefore).filter((e) => e[0] === 'order:cancelled' && JSON.stringify(e).includes(order.orderNumber)).length;
        if (allowed) {
          const d = await orderDoc(order.orderNumber);
          const okLogs = logs.filter((l) => l.action === 'ORDER_CANCELLED');
          assert(res.status === 200 && d.orderStatus === 'CANCELLED' && (await stock()) === stockBefore + 1, `[${route} route] manager cancels an order ${label} (₹${total}): 200, cancelled, stock restored once`);
          assert(okLogs.length === 1 && String(okLogs[0].userId) === String(manager.id) && okLogs[0].tenantId === A && okLogs[0].userRole === 'manager' && (okLogs[0].outcome || 'SUCCESS') === 'SUCCESS' && okLogs[0].metadata?.orderTotal === total, `[${route} route] exactly one ORDER_CANCELLED audit record with the right actor, role, tenant, order and amount`);
          if (route === 'orders') assert(cancelEvents === 1, `[${route} route] the authorized cancellation emits exactly one order:cancelled event`);
        } else {
          const denied = logs.filter((l) => l.action === 'REFUND_REJECTED_LIMIT');
          assert(res.status === 403 && /refund approval limit/.test(res.json?.error || ''), `[${route} route] manager cancellation ${label} (₹${total}) is refused with 403`);
          assert(after === before, `[${route} route] after the refusal the order, payment fields, inventory and table are completely unchanged`);
          assert(denied.length === 1 && denied[0].outcome === 'DENIED' && String(denied[0].userId) === String(manager.id) && denied[0].tenantId === A && denied[0].metadata?.orderTotal === total && denied[0].metadata?.maxRefund === LIMIT && !logs.some((l) => l.action === 'ORDER_CANCELLED'), `[${route} route] exactly one REFUND_REJECTED_LIMIT (DENIED) audit record with actor, tenant, amount and limit, and no cancellation record`);
          assert(cancelEvents === 0 && (await stock()) === stockBefore, `[${route} route] no cancellation event is emitted and no stock is restored after the refusal`);
        }
      }
    }

    // ---------------------------------------------------------------- administrators and the original bypass amount
    console.log('\n[2] Administrators, other roles, tenants and sessions...');
    for (const route of ['orders', 'manager']) {
      const order = await mkOrder(6300);
      const stockBefore = await stock();
      const res = await cancelVia(route, tokA, order);
      const logs = (await logsFor(order.orderNumber)).filter((l) => l.action === 'ORDER_CANCELLED');
      assert(res.status === 200 && (await stock()) === stockBefore + 1 && logs.length === 1 && logs[0].userRole === 'shopadmin', `[${route} route] an administrator may cancel a ₹6300 order (not limited); one audit record attributed to the administrator`);
    }
    // a dine-in order releases its table on an authorized cancellation and is untouched by a refused one
    const dineBig = await mkOrder(6300, { dine: true });
    const tableBusy = await tableDoc();
    const refusedDine = await cancelVia('orders', manager.token, dineBig);
    assert(refusedDine.status === 403 && (await tableDoc()) === tableBusy, 'A refused cancellation of a dine-in order leaves its table occupied');
    const okDine = await cancelVia('orders', tokA, dineBig);
    assert(okDine.status === 200 && (await tableDoc()) !== tableBusy, 'An authorized cancellation of the dine-in order releases the table');
    // roles without the right
    const small = await mkOrder(100);
    const denials = {};
    for (const [label, u] of [['cashier', cashier], ['waiter', waiter], ['kitchen', kitchen]]) denials[label] = await cancelVia('orders', u.token, small);
    const smallLogs = await tdb(A).collection('activitylogs').find({ action: 'ORDER_CANCEL_DENIED', targetId: small.orderNumber }).toArray();
    assert(Object.values(denials).every((r) => r.status === 403) && (await orderDoc(small.orderNumber)).orderStatus !== 'CANCELLED', 'Cashier, waiter and kitchen cannot cancel through the orders route (403) and the order is untouched');
    assert(smallLogs.filter((l) => l.outcome === 'DENIED' && l.tenantId === A).length === 3 && new Set(smallLogs.map((l) => l.userRole)).size === 3, 'Each role denial is audited exactly once (ORDER_CANCEL_DENIED, DENIED)');
    // cross-tenant, anonymous, invalid session
    const target = await mkOrder(100);
    const snapA = await snapshot(target);
    const cross = [await cancelVia('orders', managerB.token, target), await cancelVia('manager', managerB.token, target), await cancelVia('orders', tokB, target)];
    assert(cross.every((r) => r.status === 404) && (await snapshot(target)) === snapA, 'A manager or administrator of another tenant cannot cancel this tenant\'s order (404) and nothing changes');
    const anon = [await cancelVia('orders', undefined, target), await cancelVia('manager', undefined, target)];
    assert(anon.every((r) => r.status === 401) && (await snapshot(target)) === snapA, 'Anonymous cancellation attempts are refused (401) on both endpoints');
    const mgr2 = await mkStaff(tokA, 'manager');
    await api('POST', '/auth/logout', { token: mgr2.token });
    const revoked = [await cancelVia('orders', mgr2.token, target), await cancelVia('manager', mgr2.token, target)];
    assert(revoked.every((r) => r.status === 401) && (await snapshot(target)) === snapA, 'A revoked session cannot cancel on either endpoint (401)');

    // ---------------------------------------------------------------- repeats and concurrency
    console.log('\n[3] Already-cancelled, repeated and concurrent cancellation...');
    const rep = await mkOrder(100);
    const stockRep = await stock();
    const first = await cancelVia('orders', manager.token, rep);
    const second = await cancelVia('orders', manager.token, rep);
    const third = await cancelVia('manager', manager.token, rep);
    assert(first.status === 200 && second.status === 400 && third.status === 400 && (await stock()) === stockRep + 1, 'A repeated or already-cancelled order is refused (400) on both endpoints and stock is restored exactly once');
    assert((await logsFor(rep.orderNumber)).filter((l) => l.action === 'ORDER_CANCELLED').length === 1, 'Repeated requests produce exactly one cancellation audit record');
    const race = await mkOrder(100);
    const stockRace = await stock();
    const results = await Promise.all([cancelVia('orders', manager.token, race), cancelVia('manager', manager.token, race), cancelVia('orders', tokA, race), cancelVia('manager', tokA, race)]);
    const ok = results.filter((r) => r.status === 200).length;
    const restored = (await stock()) - stockRace;
    const okAudits = (await logsFor(race.orderNumber)).filter((l) => l.action === 'ORDER_CANCELLED').length;
    console.log(`INFO|concurrent cancellation of one order by four requests: statuses ${results.map((r) => r.status).join(',')}; stock restored ${restored}; cancellation audit records ${okAudits}`);
    assert(ok >= 1 && restored === 1, `Four concurrent cancellations of one order restore its stock exactly once (${ok} succeeded, restored ${restored})`);
    assert(okAudits === ok, `Each successful cancellation has exactly one audit record (${okAudits} records for ${ok} successes)`);

    // ---------------------------------------------------------------- C1: one cancellation permission for both endpoints
    console.log('\n[4] The manager endpoint applies the same cancellation permission as the orders endpoint...');
    for (const role of ['cashier', 'waiter', 'inventory', 'staff']) {
      const user = await mkStaff(tokA, role);
      for (const route of ['orders', 'manager']) {
        const order = await mkOrder(100);
        const before = await snapshot(order);
        const res = await cancelVia(route, user.token, order);
        const denials = (await tdb(A).collection('activitylogs').find({ action: 'ORDER_CANCEL_DENIED', targetId: order.orderNumber }).toArray());
        assert(res.status === 403 && (await snapshot(order)) === before, `[${route} route] a ${role} without the cancel permission is refused (403) and the order, payment, stock and table are untouched`);
        assert(denials.length === 1 && denials[0].outcome === 'DENIED' && denials[0].userRole === role && denials[0].tenantId === A && String(denials[0].userId) === String(user.id), `[${route} route] the ${role} refusal is audited once as ORDER_CANCEL_DENIED with the correct actor and tenant`);
      }
    }
    {
      // an explicit grant is still honoured on both endpoints, and administrators and managers are unaffected
      const granted = await mkStaff(tokA, 'cashier');
      await api('PUT', `/users/${granted.id}`, { token: tokA, body: { permissions: { canApproveRefunds: true } } });
      const results = [];
      for (const route of ['orders', 'manager']) {
        const order = await mkOrder(100);
        results.push(`${route}:${(await cancelVia(route, granted.token, order)).status}`);
      }
      assert(results.join(',') === 'orders:200,manager:200', `A cashier who was explicitly granted the refund permission can cancel on both endpoints (${results.join(', ')})`);
      const adm = await mkOrder(100);
      const mgr = await mkOrder(100);
      assert((await cancelVia('manager', tokA, adm)).status === 200 && (await cancelVia('manager', manager.token, mgr)).status === 200, 'Administrators and managers can still cancel through the manager endpoint');
    }

    // ---------------------------------------------------------------- refund-limit validation on both endpoints
    console.log('\n[5] Configured refund limits: zero and valid values are honoured, invalid values are refused...');
    {
      const setLimit = (user, value) => tdb(A).collection('users').updateOne({ _id: new mongoose.Types.ObjectId(user.id) }, { $set: { 'permissions.maxRefundLimit': value } });
      const limited = await mkStaff(tokA, 'manager');
      const cases = [
        ['an explicit limit of 0', 0, [[1, false]]],
        ['a configured limit of 5000', 5000, [[5000, true], [5001, false]]],
        ['a configured limit of "3000" (numeric string)', '3000', [[3000, true], [3001, false]]],
      ];
      for (const [label, value, orders] of cases) {
        await setLimit(limited, value);
        for (const route of ['orders', 'manager']) {
          for (const [total, allowed] of orders) {
            const order = await mkOrder(total);
            const before = await snapshot(order);
            const res = await cancelVia(route, limited.token, order);
            assert(allowed ? res.status === 200 : res.status === 403 && /refund approval limit of ₹/.test(res.json?.error || '') && (await snapshot(order)) === before, `[${route} route] ${label}: an order of ₹${total} is ${allowed ? 'cancelled' : 'refused, unchanged'}`);
          }
        }
      }
      const invalid = [['a negative limit', -5], ['a non-numeric limit', 'abc'], ['an empty-string limit', ''], ['NaN', NaN], ['Infinity', Infinity], ['a boolean limit', true], ['an object limit', { a: 1 }]];
      for (const [label, value] of invalid) {
        await setLimit(limited, value);
        for (const route of ['orders', 'manager']) {
          const order = await mkOrder(100);
          const before = await snapshot(order);
          const res = await cancelVia(route, limited.token, order);
          const logs = (await logsFor(order.orderNumber)).filter((l) => l.action === 'REFUND_REJECTED_LIMIT');
          assert(res.status === 403 && /not configured correctly/.test(res.json?.error || '') && !/₹2500/.test(res.json?.error || '') && (await snapshot(order)) === before, `[${route} route] ${label} is refused safely (403), is NOT replaced by the 2500 default, and nothing is changed`);
          assert(logs.length === 1 && logs[0].outcome === 'DENIED' && logs[0].metadata?.invalidLimit === true && logs[0].tenantId === A, `[${route} route] ${label}: one REFUND_REJECTED_LIMIT audit record marks the invalid configuration`);
        }
      }
      // missing and null keep the default, and administrators ignore the setting entirely
      for (const [label, op] of [['a missing limit', { $unset: { 'permissions.maxRefundLimit': '' } }], ['a null limit', { $set: { 'permissions.maxRefundLimit': null } }]]) {
        await tdb(A).collection('users').updateOne({ _id: new mongoose.Types.ObjectId(limited.id) }, op);
        const ok = await cancelVia('orders', limited.token, await mkOrder(2500));
        const refused = await cancelVia('manager', limited.token, await mkOrder(2501));
        assert(ok.status === 200 && refused.status === 403, `${label} keeps the ₹2500 default (2500 allowed, 2501 refused)`);
      }
      const admin2 = await mkStaff(tokA, 'admin');
      await setLimit(admin2, 'abc');
      assert((await cancelVia('manager', admin2.token, await mkOrder(6300))).status === 200, 'An administrator is exempt even if a limit value is stored on the account');
      // can an invalid value actually be stored through the API?
      const target = await mkStaff(tokA, 'manager');
      const stored = {};
      for (const value of ['abc', -5, null]) {
        const put = await api('PUT', `/users/${target.id}`, { token: tokA, body: { permissions: { maxRefundLimit: value } } });
        const doc = await tdb(A).collection('users').findOne({ _id: new mongoose.Types.ObjectId(target.id) });
        stored[String(value)] = `${put.status}/${JSON.stringify(doc.permissions?.maxRefundLimit)}`;
      }
      console.log(`INFO|storing invalid maxRefundLimit through PUT /api/users/:id (status/stored value): ${JSON.stringify(stored)}`);
    }

    wsAdmin.ws.close();
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> REFUND AUTHORIZATION CHECKS PASSED <<<' : '>>> SOME REFUND AUTHORIZATION CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Refund authorization harness error:', err);
  process.exit(1);
});
