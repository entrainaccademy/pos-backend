// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// Unsupported database topology: this suite runs against a STANDALONE mongod (no replica set, so no transactions).
// Merging orders must refuse safely (503) BEFORE any change, and must never fall back to the old non-transactional path.
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5028;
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
const pwd = () => `Sm!${crypto.randomBytes(9).toString('hex')}Zq`;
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
          state.events.push(JSON.parse(d.slice(2)));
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
  console.log('\n=== ORDER MERGE ON A DATABASE WITHOUT TRANSACTIONS (standalone) ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));

  try {
    const hello = await mongoose.connection.getClient().db('admin').command({ hello: 1 });
    assert(!hello.setName && !hello.msg, `Fixture: the isolated database is a STANDALONE server (no replica set name: ${hello.setName || 'none'})`);

    const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
    const email = `sb_cashier_${crypto.randomBytes(3).toString('hex')}@example.test`;
    const password = pwd();
    await api('POST', '/users', { token: tokA, body: { name: 'Sb cashier', email, password, role: 'cashier' } });
    const cashier = (await login(email, password)).json.token;
    for (const n of ['sb-Base', 'sb-A']) await api('POST', '/products', { token: tokA, body: { name: n, category: 'Dessert', price: 100, trackStock: true, isAvailable: true, stockQuantity: 50 } });
    await api('POST', '/tables', { token: tokA, body: { name: 'sb-T1', section: 'Main', capacity: 4 } });
    const table = await tdb(A).collection('restauranttables').findOne({ name: 'sb-T1' });
    const line = (i) => ({ category: 'Dessert', total: i.price * i.quantity, ...i });
    const created = await api('POST', '/orders', { token: cashier, body: { serviceType: 'Dine in', tableId: String(table._id), tableNumber: 'sb-T1', items: [line({ name: 'sb-Base', price: 100, quantity: 1 })], subtotal: 100, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total: 100, paymentMethod: 'Pending' } });
    assert(created.status === 201, `Fixture: creating an order still works on a standalone database (${created.status})`);
    const orderNumber = created.json.data.orderNumber;

    const ws = await wsConnect(tokA);
    await api('POST', '/tables', { token: tokA, body: { name: 'sb-T2', section: 'Main', capacity: 4 } });
    const table2 = await tdb(A).collection('restauranttables').findOne({ name: 'sb-T2' });
    const created2 = await api('POST', '/orders', { token: cashier, body: { serviceType: 'Dine in', tableId: String(table2._id), tableNumber: 'sb-T2', items: [line({ name: 'sb-A', price: 100, quantity: 1 })], subtotal: 100, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total: 100, paymentMethod: 'Pending' } });
    assert(created2.status === 201, `Fixture: a second order (${created2.status})`);
    const orders = tdb(A).collection('orders');
    const o1 = await orders.findOne({ orderNumber });
    const o2 = await orders.findOne({ orderNumber: created2.json.data.orderNumber });
    const tables0 = JSON.stringify(await tdb(A).collection('restauranttables').find({}).sort({ name: 1 }).toArray());
    const stock0 = (await tdb(A).collection('products').findOne({ name: 'sb-A' })).stockQuantity;
    const ledger0 = await tdb(A).collection('inventorytransactions').countDocuments({});
    const ev0 = ws.events.length;

    const r = await api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: String(o1._id), sourceOrderIds: [String(o2._id)] } });
    await sleep(300);
    console.log(`INFO|standalone merge: HTTP ${r.status} ${r.json?.code}`);
    assert(r.status === 503 && r.json?.code === 'ORDER_MERGE_UNAVAILABLE', 'Merging is refused with a sanitized 503 (ORDER_MERGE_UNAVAILABLE)');
    assert(!/mongo|replica|transaction numbers|stack|\bat\b.*\.js/i.test(r.text), 'The response reveals no database or stack details');
    const o1b = await orders.findOne({ orderNumber });
    const o2b = await orders.findOne({ orderNumber: created2.json.data.orderNumber });
    assert(JSON.stringify(o1) === JSON.stringify(o1b) && JSON.stringify(o2) === JSON.stringify(o2b), 'Neither order was touched (no non-transactional fallback)');
    assert(tables0 === JSON.stringify(await tdb(A).collection('restauranttables').find({}).sort({ name: 1 }).toArray()), 'The tables were not touched');
    assert((await tdb(A).collection('products').findOne({ name: 'sb-A' })).stockQuantity === stock0 && (await tdb(A).collection('inventorytransactions').countDocuments({})) === ledger0, 'Stock and the inventory ledger were not touched');
    assert(ws.events.length === ev0, 'No realtime event was published');
    const bad = await api('POST', '/orders/merge', { token: cashier, body: { targetOrderId: String(o1._id), sourceOrderIds: [] } });
    assert(bad.status === 400, 'Request validation still answers first (400 for an empty source list)');
    ws.ws.close();

    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> STANDALONE ORDER MERGE CHECKS PASSED <<<' : '>>> SOME STANDALONE ORDER MERGE CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Standalone order merge harness error:', err);
  process.exit(1);
});
