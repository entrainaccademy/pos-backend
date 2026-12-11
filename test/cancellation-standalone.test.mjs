// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// Unsupported database topology: this suite runs against a STANDALONE mongod (no replica set, so no transactions).
// Order cancellation must refuse safely (503), change nothing and never fall back to a non-transactional cancellation.
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5018;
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
const pwd = () => `Sa!${crypto.randomBytes(9).toString('hex')}Zq`;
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
  console.log('\n=== ORDER CANCELLATION ON A DATABASE WITHOUT TRANSACTIONS ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));

  try {
    const topology = await mongoose.connection.getClient().db('admin').command({ hello: 1 });
    assert(!topology.setName && !topology.msg, 'Fixture: the isolated database is a standalone mongod (no replica set name, not a mongos)');

    const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
    const mkStaff = async (role) => {
      const email = `sa_${role}_${crypto.randomBytes(3).toString('hex')}@example.test`;
      const password = pwd();
      const r = await api('POST', '/users', { token: tokA, body: { name: `Sa ${role}`, email, password, role } });
      return { id: r.json?.data?._id, email, token: (await login(email, password)).json.token };
    };
    const manager = await mkStaff('manager');
    const cashier = await mkStaff('cashier');
    await api('POST', '/products', { token: tokA, body: { name: 'sa-Item', category: 'Dessert', price: 100, stockQuantity: 500, trackStock: true, isAvailable: true } });
    await api('POST', '/tables', { token: tokA, body: { name: 'sa-T1', section: 'Main', capacity: 4 } });
    const mk = async (dine) => {
      const r = await api('POST', '/orders', { token: cashier.token, body: { serviceType: dine ? 'Dine in' : 'Takeaway', tableNumber: dine ? 'sa-T1' : null, items: [{ name: 'sa-Item', category: 'Dessert', price: 100, quantity: 1, total: 100 }], subtotal: 100, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total: 100, paymentMethod: dine ? 'Pending' : 'Cash', cashTendered: dine ? null : 100, changeDue: dine ? null : 0 } });
      if (r.status !== 201) throw new Error(`fixture order failed (${r.status})`);
      return r.json.data;
    };
    const cancelVia = (route, token, order) => api('POST', route === 'orders' ? `/orders/${order.orderNumber}/cancel` : `/manager/orders/${order.orderNumber}/cancel`, { token, body: { reason: 'standalone test' } });
    const stateOf = async (order) => {
      const d = await tdb(A).collection('orders').findOne({ orderNumber: order.orderNumber });
      return JSON.stringify({
        order: { s: d.orderStatus, p: d.paymentStatus, r: d.stockRestored || false, n: d.notes || '', k: d.kitchenNotes || '' },
        stock: (await tdb(A).collection('products').findOne({ name: 'sa-Item' })).stockQuantity,
        ledger: await tdb(A).collection('inventorytransactions').countDocuments({ orderNumber: order.orderNumber, transactionType: 'Order Cancellation' }),
        table: JSON.stringify((({ updatedAt, __v, ...rest }) => rest)((await tdb(A).collection('restauranttables').findOne({ name: 'sa-T1' })) || {})),
        audits: await tdb(A).collection('activitylogs').countDocuments({ targetName: order.orderNumber, action: 'ORDER_CANCELLED' }),
      });
    };

    const ws = await wsConnect(tokA);
    assert(ws.connected, 'Fixture: an administrator socket is connected to observe realtime events');
    const takeaway = await mk(false);
    const dine = await mk(true);

    for (const [label, order] of [['takeaway', takeaway], ['dine-in', dine]]) {
      for (const route of ['orders', 'manager']) {
        for (const [who, token] of [['an administrator', tokA], ['a manager', manager.token]]) {
          const before = await stateOf(order);
          const evBefore = ws.events.length;
          const res = await cancelVia(route, token, order);
          await sleep(250);
          const sanitized = !/replica|mongos|Transaction numbers|MongoServerError|stack| at |mongodb/i.test(res.text);
          assert(res.status === 503 && res.json?.code === 'CANCELLATION_UNAVAILABLE' && sanitized, `[${route} route, ${label}] ${who}: cancellation is refused with 503 CANCELLATION_UNAVAILABLE and a sanitized message (${res.status})`);
          assert((await stateOf(order)) === before, `[${route} route, ${label}] ${who}: order, payment, stock, ledger, table and audit records are all unchanged`);
          assert(!ws.events.slice(evBefore).some((e) => String(e[0]).includes('cancelled')), `[${route} route, ${label}] ${who}: no cancellation realtime event was emitted`);
        }
      }
    }
    const roleDenied = await cancelVia('manager', cashier.token, takeaway);
    assert(roleDenied.status === 403, 'A role without the cancel permission is still refused with 403 (before any database transaction)');
    const probe = await api('GET', '/orders', { token: tokA });
    assert(probe.status === 200, 'The rest of the application keeps working on the standalone database (order list answers 200)');

    ws.ws.close();
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> STANDALONE-TOPOLOGY CHECKS PASSED <<<' : '>>> SOME STANDALONE-TOPOLOGY CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Standalone harness error:', err);
  process.exit(1);
});
