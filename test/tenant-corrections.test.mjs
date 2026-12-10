// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import mongoose from 'mongoose';
import { signAuthToken } from '../src/config/jwtConfig.js';
import { httpServer } from '../src/server.js';
import { getIO, emitToTenant, getRealtimeSweepStats } from '../src/realtime/socketServer.js';
import { toPublicImage, PUBLIC_IMAGE_MAX_INLINE_CHARS } from '../src/routes/publicRoutes.js';

// Step 8.4.1 security corrections: production outage fail-closed, shift tenant integrity, public contact exclusion,
// strict shop status, realtime authorization revalidation, bounded public images.
process.env.POS_REALTIME_SWEEP_MS = '1000'; // shortest permitted sweep for the tests (production default: 10s)

const PORT = 5012;
const ORIGIN = `http://localhost:${PORT}`;
const BASE_URL = `${ORIGIN}/api`;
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
const waitFor = async (fn, ms = 4000, step = 50) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return Date.now() - t0;
    await sleep(step);
  }
  return null;
};

const api = async (method, route, { token, body, headers = {} } = {}) => {
  const res = await fetch(`${BASE_URL}${route}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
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
const login = async (email, password) => (await api('POST', '/auth/login', { body: { email, password } })).json?.token;
const client = () => mongoose.connection.getClient();
const dbOf = (shopId) => `tenant_${shopId}`;
const shops = () => client().db('platform_master').collection('shops');

function wsConnect(token) {
  return new Promise((resolve) => {
    const events = [];
    const ws = new WebSocket(`ws://localhost:${PORT}/socket.io/?EIO=4&transport=websocket`);
    const state = { connected: false, error: null, events, ws, closed: false };
    ws.onclose = () => {
      state.closed = true;
    };
    const timer = setTimeout(() => resolve(state), 4000);
    ws.onmessage = (m) => {
      const data = String(m.data);
      if (data.startsWith('0')) ws.send(token === undefined ? '40' : `40${JSON.stringify({ token })}`);
      else if (data === '2') ws.send('3');
      else if (data.startsWith('40')) {
        state.connected = true;
        setTimeout(() => {
          clearTimeout(timer);
          resolve(state);
        }, 250);
      } else if (data.startsWith('44')) {
        state.error = data.slice(2);
        clearTimeout(timer);
        resolve(state);
      } else if (data.startsWith('42')) {
        try {
          state.events.push(JSON.parse(data.slice(2)));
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
const hasEvent = (s, name, pred = () => true) => s.events.some((e) => e[0] === name && pred(e[1]));

const warnings = [];
const realWarn = console.warn;
console.warn = (...a) => {
  warnings.push(a.map(String).join(' '));
  realWarn(...a);
};

async function run() {
  console.log('\n=== TENANT SECURITY CORRECTIONS VERIFICATION ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));

  const pw = { b: 'ShopB#Tcr7001', c: 'ShopC#Tcr7002', staff: 'Staff#Tcr7003' };
  try {
    // ---------- fixtures
    const superToken = await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD);
    const tokenA = await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD);
    const mkShop = async (shopId, adminEmail, adminPassword, name) =>
      (await api('POST', '/superadmin/shops', { token: superToken, body: { shopId, name, branch: 'X', phone: '+91 90000 00088', email: adminEmail, plan: 'Enterprise', adminName: `${name} Admin`, adminEmail, adminPassword } })).status;
    const B = 'shop_tcr_b';
    const C = 'shop_tcr_c';
    assert((await mkShop(B, 'tcr_b@example.test', pw.b, 'TCR Shop B')) === 201 && (await mkShop(C, 'tcr_c@example.test', pw.c, 'TCR Shop C')) === 201, 'Fixture: shops B and C provisioned');
    const tokenB = await login('tcr_b@example.test', pw.b);
    const tokenC = await login('tcr_c@example.test', pw.c);
    const item = (name, extra = {}) => ({ name, category: 'Dessert', price: 100, description: `${name} d`, icon: 'i', isAvailable: true, stockQuantity: 20, trackStock: true, cost: 40, sku: `S-${name.replace(/\W/g, '')}`, ...extra });
    assert((await api('POST', '/products', { token: tokenA, body: item('TCR Item A') })).status === 201 && (await api('POST', '/products', { token: tokenB, body: item('TCR Item B') })).status === 201 && (await api('POST', '/products', { token: tokenC, body: item('TCR Item C') })).status === 201, 'Fixture: one product per shop');
    const mkUser = async (token, role, label) => {
      const email = `tcr_${label}_${role}_${Date.now()}@example.test`;
      await api('POST', '/users', { token, body: { name: `TCR ${label} ${role}`, email, password: pw.staff, role } });
      return { email, token: await login(email, pw.staff) };
    };
    const cashierA = await mkUser(tokenA, 'cashier', 'a');
    const cashierB = await mkUser(tokenB, 'cashier', 'b');
    const managerB = await mkUser(tokenB, 'manager', 'b');
    const shopIdOf = async (id) => (await api('GET', '/superadmin/shops', { token: superToken })).json.data.find((s) => s.shopId === id)._id;

    // ======================================================================================================
    console.log('\n[1] Production database outage: authentication fails closed (production flags simulated, database disconnected)...');
    const deactUser = await mkUser(tokenB, 'manager', 'deact');
    const deactId = (await api('GET', '/auth/me', { token: deactUser.token })).json.user.id;
    assert((await api('PATCH', `/users/${deactId}/status`, { token: tokenB, body: { status: 'inactive' } })).status === 200 && (await api('GET', '/products', { token: deactUser.token })).status === 403, 'Setup: a deactivated user is refused while the database is up (403)');
    const delUser = await mkUser(tokenB, 'cashier', 'del');
    await client().db(dbOf(B)).collection('users').deleteOne({ email: delUser.email });
    await client().db('platform_master').collection('users').deleteOne({ email: delUser.email });
    assert((await api('GET', '/products', { token: delUser.token })).status === 401, 'Setup: a deleted user is refused while the database is up (401)');
    const forged = signAuthToken({ id: '64b7f0c2a1b2c3d4e5f60718', email: 'ghost@example.test', role: 'admin', tenantId: B, sessionId: 'sess_forgedfixture04' });
    const wsBefore = await wsConnect(tokenB);
    assert(wsBefore.connected, 'Setup: a legitimate shop B socket is connected before the outage');

    process.env.RENDER = 'true'; // isProductionEnvironment() is evaluated per request
    await mongoose.disconnect();
    await sleep(200);
    assert(mongoose.connection.readyState === 0, 'The database is disconnected (readyState 0) and production mode is active');
    const readRoutes = ['/auth/me', '/products', '/orders', '/tables', '/settings', '/master/all', '/recipes', '/users', '/manager/stats'];
    const people = { 'valid user': tokenB, 'deactivated user': deactUser.token, 'deleted user': delUser.token, 'non-existent user (valid signature)': forged, 'super admin': superToken };
    for (const [label, token] of Object.entries(people)) {
      const rs = [];
      for (const route of readRoutes) rs.push(await api('GET', route, { token }));
      assert(rs.every((r) => r.status === 503 && r.json?.code === 'DATABASE_UNAVAILABLE'), `${label}: every protected read returns 503 DATABASE_UNAVAILABLE during the outage (${[...new Set(rs.map((r) => r.status))].join(',')})`);
      assert(rs.every((r) => !r.text.includes('TCR Item')), `${label}: no business data is returned during the outage`);
    }
    const writes = [await api('POST', '/products', { token: tokenB, body: item('Outage Write') }), await api('POST', '/orders', { token: cashierB.token, body: { serviceType: 'Takeaway', paymentMethod: 'UPI', items: [{ name: 'TCR Item B', price: 100, quantity: 1 }], total: 105 } }), await api('PUT', '/settings', { token: tokenB, body: { businessName: 'x' } }), await api('POST', '/manager/shifts/open', { token: managerB.token, body: {} })];
    assert(writes.every((r) => r.status === 503), `Protected writes are refused during the outage (HTTP ${writes.map((r) => r.status).join(',')})`);
    const noTok = await api('GET', '/products');
    const badTok = await api('GET', '/products', { token: 'abc.def.ghi' });
    assert(noTok.status === 401 && badTok.status === 401, 'Anonymous and malformed-token requests still get 401 (not 503)');
    const health = await api('GET', '/health');
    assert(health.status === 200 && health.json?.status === 'degraded', `The health endpoint stays reachable and reports the outage (${health.json?.status})`);
    assert((await api('GET', `/public/shops/${B}/menu`)).status === 503, 'The public menu answers 503 during the outage');
    for (const [label, token] of [['valid user', tokenB], ['deactivated user', deactUser.token], ['non-existent user', forged]]) {
      const w = await wsConnect(token);
      assert(!w.connected && /Service unavailable|DATABASE_UNAVAILABLE/.test(w.error || ''), `New WebSocket handshake for a ${label} is refused during the outage`);
      w.ws.close();
    }
    const closedIn = await waitFor(() => wsBefore.closed, 4000);
    assert(closedIn !== null && hasEvent(wsBefore, 'realtime:error', (p) => p.code === 'AUTHORIZATION_UNAVAILABLE'), `The existing socket was disconnected by the sweep with AUTHORIZATION_UNAVAILABLE (${closedIn} ms)`);
    assert(emitToTenant(B, 'menu:itemUpdated', { probe: 'outage' }) === false && getRealtimeSweepStats().suspended === true, 'Tenant events are suppressed while authorization cannot be verified');
    assert((await waitFor(() => getRealtimeSweepStats().timers === 0, 2000)) !== null, 'The sweep timer stopped once no authenticated socket remained');

    delete process.env.RENDER;
    await mongoose.connect(isolation.allowedMongoUri);
    await sleep(300);
    console.log('  … database recovered');
    assert((await api('GET', '/products', { token: tokenB })).status === 200, 'After recovery a legitimate user is served again (live-user re-validated on the first request)');
    assert((await api('GET', '/products', { token: deactUser.token })).status === 403, 'After recovery the deactivated user is still refused (403)');
    assert((await api('GET', '/products', { token: delUser.token })).status === 401 && (await api('GET', '/products', { token: forged })).status === 401, 'After recovery deleted and non-existent users are still refused (401)');
    assert(wsBefore.closed && !(await wsConnect(deactUser.token)).connected, 'The old socket stays closed and a deactivated user cannot reconnect');
    const wsRecovered = await wsConnect(tokenB);
    assert(wsRecovered.connected && getRealtimeSweepStats().suspended === false, 'A legitimate user reconnects after recovery with a fresh handshake (suspension cleared)');
    assert(emitToTenant(B, 'menu:itemUpdated', { probe: 'after-recovery' }) === true, 'Tenant events flow again after recovery');
    wsRecovered.ws.close();

    // ======================================================================================================
    console.log('\n[2] Shift tenant integrity...');
    const shiftA = await api('POST', '/manager/shifts/open', { token: cashierA.token, body: { cashierName: 'A cashier', openingCash: 500 } });
    const shiftB = await api('POST', '/manager/shifts/open', { token: cashierB.token, body: { cashierName: 'B cashier', openingCash: 700 } });
    assert(shiftA.status === 201 && shiftB.status === 201, 'Shop A and shop B can each open a shift (HTTP 201)');
    const docA = await client().db(dbOf(A)).collection('shifts').findOne({ shiftNumber: shiftA.json.data.shiftNumber });
    const docB = await client().db(dbOf(B)).collection('shifts').findOne({ shiftNumber: shiftB.json.data.shiftNumber });
    assert(docA?.tenantId === A, `Shop A's shift is stored with tenantId "${A}"`);
    assert(docB?.tenantId === B, `Shop B's shift is stored with tenantId "${B}" (not the default shop)`);
    assert(shiftB.json.data.tenantId === B, 'The create response also carries shop B\'s tenant');
    const curB = await api('GET', '/manager/shifts/current', { token: cashierB.token });
    const curA = await api('GET', '/manager/shifts/current', { token: cashierA.token });
    assert(String(curB.json?.data?._id) === String(docB._id) && String(curA.json?.data?._id) === String(docA._id), 'Each shop retrieves only its own open shift');
    const crossClose = await api('POST', '/manager/shifts/close', { token: cashierA.token, body: { id: String(docB._id), actualCash: 1 } });
    assert(crossClose.status === 404 || crossClose.json?.success === false || crossClose.status >= 400, `Shop A cannot close shop B's shift by id (HTTP ${crossClose.status})`);
    assert((await client().db(dbOf(B)).collection('shifts').findOne({ _id: docB._id })).status === 'OPEN', 'Shop B\'s shift stayed open after the cross-tenant attempt');
    const closeB = await api('POST', '/manager/shifts/close', { token: cashierB.token, body: { id: String(docB._id), actualCash: 700, notes: 'closing' } });
    assert(closeB.status === 200 && closeB.json?.data?.status === 'CLOSED' && closeB.json?.data?.tenantId === B, 'Shop B closes its shift; the closed record keeps tenantId B');
    assert((await client().db(dbOf(A)).collection('shifts').findOne({ _id: docA._id })).status === 'OPEN', 'Shop A\'s shift is unaffected by shop B closing its own');
    assert((await api('POST', '/manager/shifts/close', { token: cashierA.token, body: { actualCash: 500 } })).status === 200, 'Shop A closes its shift (no id: current open shift)');
    assert((await client().db(dbOf(B)).collection('shifts').countDocuments({ tenantId: A })) === 0 && (await client().db(dbOf(A)).collection('shifts').countDocuments({ tenantId: B })) === 0, 'No shift in either database carries the other shop\'s tenant id');
    assert((await api('POST', '/manager/shifts/open', { token: superToken, body: {} })).status === 403, 'A Super Admin without a selected shop cannot open a shift (no accidental default shop)');

    console.log('\n[3] Tenant identity across other creation paths (shop B)...');
    const tried = {};
    const prod = (await api('GET', '/products', { token: tokenB })).json.data.find((p) => p.name === 'TCR Item B');
    tried.table = (await api('POST', '/tables', { token: tokenB, body: { name: 'TCR-T1', section: 'Main', capacity: 4 } })).status;
    tried.staff = (await api('POST', '/manager/staff', { token: managerB.token, body: { name: 'TCR Staff', role: 'Supervisor', phone: '+91 91234 56789', salary: 1000, assignedShift: 'Full Day' } })).status;
    tried.expense = (await api('POST', '/manager/expenses', { token: managerB.token, body: { title: 'TCR Expense', category: 'Raw Materials', amount: 10, paymentMethod: 'UPI' } })).status;
    tried.category = (await api('POST', '/master/categories', { token: tokenB, body: { name: 'TCR Category' } })).status;
    tried.order = (await api('POST', '/orders', { token: cashierB.token, body: { serviceType: 'Takeaway', paymentMethod: 'UPI', items: [{ name: 'TCR Item B', price: 100, quantity: 1 }], subtotal: 100, total: 105 } })).status;
    tried.stock = (await api('POST', `/products/${prod._id}/adjust-stock`, { token: tokenB, body: { adjustmentType: 'added', quantity: 3, reason: 'tcr', staff: 'x' } })).status;
    tried.settings = (await api('PUT', '/settings', { token: tokenB, body: { businessName: 'TCR Shop B' } })).status;
    const wRes = await api('POST', '/manager/wastages', { token: managerB.token, body: { productName: 'TCR Item B', quantity: 1, reason: 'damaged', estimatedCost: 10 } });
    tried.wastage = wRes.status;
    tried.supplier = (await api('POST', '/manager/suppliers', { token: managerB.token, body: { name: 'TCR Supplier', category: 'Dairy', contactPerson: 'X', contact: '9999999999' } })).status;
    tried.brand = (await api('POST', '/master/brands', { token: tokenB, body: { name: 'TCR Brand' } })).status;
    tried.unit = (await api('POST', '/master/units', { token: tokenB, body: { name: 'TCR Unit', shortName: 'tu' } })).status;
    const pRes = await api('POST', '/manager/purchases', { token: managerB.token, body: { supplierName: 'TCR Supplier', invoiceNumber: 'TCR-1', subtotal: 10, totalAmount: 10, items: [{ productName: 'TCR Item B', name: 'TCR Item B', itemName: 'TCR Item B', quantity: 1, unitPrice: 10, unitCost: 10, price: 10, total: 10, totalCost: 10 }] } });
    tried.purchase = pRes.status;
    const dbB = client().db(dbOf(B));
    const colls = (await dbB.listCollections().toArray()).map((c) => c.name);
    const populated = [];
    let wrongTag = 0;
    for (const c of colls) {
      if ((await dbB.collection(c).countDocuments({})) > 0) populated.push(c);
      wrongTag += await dbB.collection(c).countDocuments({ tenantId: { $exists: true, $nin: [B, null] } });
    }
    console.log(`  INFO: creation routes exercised (HTTP): ${JSON.stringify(tried)}; populated collections: ${populated.join(', ')}`);
    if (tried.wastage >= 400) console.log(`  INFO: wastage response: ${wRes.text.slice(0, 140)}`);
    if (tried.purchase >= 400) console.log(`  INFO: purchase response: ${pRes.text.slice(0, 140)}`);
    assert(populated.length >= 10, `${populated.length} different collections were populated in shop B through the API`);
    assert(wrongTag === 0, 'No document in shop B\'s database carries another tenant id (including the default shop)');
    let wrongTagA = 0;
    for (const c of (await client().db(dbOf(A)).listCollections().toArray()).map((x) => x.name)) wrongTagA += await client().db(dbOf(A)).collection(c).countDocuments({ tenantId: { $exists: true, $nin: [A, null] } });
    assert(wrongTagA === 0, 'No document in the default shop\'s database carries another tenant id');
    const orderB = await client().db(dbOf(B)).collection('orders').findOne({});
    assert(orderB && /^LBN-\d+$/.test(orderB.orderNumber) && orderB.kotRecords?.[0]?.kotNumber === `KOT-${orderB.orderNumber}-1` && orderB.tenantId === B, 'Order, order number and KOT creation still work in shop B with the right tenant');

    // ======================================================================================================
    console.log('\n[4] Public menu: no contact details, receipt settings are not disclosure consent...');
    assert((await api('PUT', '/settings', { token: tokenB, body: { businessName: 'TCR Public Name', logoUrl: 'https://cdn.example.test/logo.png', address: '12 Secret Street, Town', phone: '+91 98765 43210', email: 'private@example.test', gstin: '29ABCDE1234F1Z5', receiptFooter: 'Thanks for visiting', showAddress: true, showPhone: true, showGstin: true } })).status === 200, 'Shop B fills in its receipt header and switches every receipt display toggle on');
    const menu = await api('GET', `/public/shops/${B}/menu`);
    assert(menu.status === 200 && Object.keys(menu.json.shop).sort().join() === 'id,logoUrl,name', `The public shop block contains only id, name and logoUrl (${Object.keys(menu.json.shop).join(',')})`);
    assert(menu.json.shop.name === 'TCR Public Name' && menu.json.shop.logoUrl === 'https://cdn.example.test/logo.png', 'Business name and logo are published');
    for (const secret of ['12 Secret Street', '98765', 'private@example.test', '29ABCDE1234F1Z5', 'Thanks for visiting', 'showAddress', 'showPhone', 'gstin', 'receiptFooter']) {
      assert(!menu.text.includes(secret), `The public response does not contain "${secret}"`);
    }
    await api('PUT', '/settings', { token: tokenB, body: { showAddress: false, showPhone: false, showGstin: false } });
    const menu2 = await api('GET', `/public/shops/${B}/menu`);
    assert(Object.keys(menu2.json.shop).sort().join() === 'id,logoUrl,name', 'Switching the receipt toggles off changes nothing (they never control publication)');
    assert((menu.json.data || []).every((p) => Object.keys(p).sort().join() === 'category,description,dietaryTags,id,image,isAvailable,name,price'), 'The strict product field allowlist is unchanged');
    await api('PUT', '/settings', { token: tokenB, body: { logoUrl: 'javascript:alert(1)' } });
    assert((await api('GET', `/public/shops/${B}/menu`)).json.shop.logoUrl === '', 'An unsafe logo value is omitted');
    await api('PUT', '/settings', { token: tokenB, body: { logoUrl: '' } });

    // ======================================================================================================
    console.log('\n[5] Strict shop status (every status value)...');
    const sid = await shopIdOf(B);
    const statusCases = [['unset', { $unset: { status: '' } }], ['null', { $set: { status: null } }], ['empty string', { $set: { status: '' } }], ['suspended', { $set: { status: 'suspended' } }], ['pending', { $set: { status: 'pending' } }], ['INACTIVE', { $set: { status: 'INACTIVE' } }], ['Active (wrong case)', { $set: { status: 'Active' } }], [' active (padded)', { $set: { status: ' active' } }], ['inactive', { $set: { status: 'inactive' } }], ['a number', { $set: { status: 1 } }]];
    for (const [label, update] of statusCases) {
      await shops().updateOne({ shopId: B }, update);
      const r = { admin: (await api('GET', '/products', { token: tokenB })).status, me: (await api('GET', '/auth/me', { token: cashierB.token })).status, menu: (await api('GET', `/public/shops/${B}/menu`)).status, superSelect: (await api('GET', `/products?shopId=${B}`, { token: superToken })).status };
      const ws = await wsConnect(tokenB);
      assert(r.admin === 403 && r.me === 403 && r.menu === 404 && !ws.connected, `status ${label}: staff refused (403), public menu 404, WebSocket refused`);
      assert(r.superSelect === 200, `status ${label}: the Super Admin can still select and manage the shop`);
      ws.ws.close();
    }
    await shops().updateOne({ shopId: B }, { $set: { status: 'suspended' } });
    const remed = await api('PATCH', `/superadmin/shops/${sid}/status`, { token: superToken, body: { status: 'active' } });
    assert(remed.status === 200 && (await api('GET', '/products', { token: tokenB })).status === 200 && (await api('GET', `/public/shops/${B}/menu`)).status === 200, 'A Super Admin can remediate an invalid-status shop through the normal status API (access restored immediately)');
    assert((await shops().findOne({ shopId: B })).status === 'active', 'Remediation is explicit; nothing modified shop statuses automatically');
    assert((await api('GET', '/products', { token: tokenB })).status === 200 && (await api('GET', `/public/shops/${B}/menu`)).status === 200, 'An explicitly active shop works for staff and the public');

    // ======================================================================================================
    console.log('\n[6] External shop deactivation, public freshness and realtime revalidation...');
    const wsB1 = await wsConnect(tokenB);
    const wsB2 = await wsConnect(cashierB.token);
    const wsA1 = await wsConnect(tokenA);
    assert(wsB1.connected && wsB2.connected && wsA1.connected, 'Three sockets (two in shop B, one in shop A) are connected');
    const stats1 = getRealtimeSweepStats();
    assert(stats1.timers === 1 && stats1.running, 'Exactly one shared sweep timer runs for all sockets');
    await sleep(2300);
    const stats2 = getRealtimeSweepStats();
    assert(stats2.ticks > stats1.ticks && stats2.shopQueries - stats1.shopQueries <= stats2.ticks - stats1.ticks, `At most one batched shop query per sweep tick for all sockets and tenants (${stats2.shopQueries - stats1.shopQueries} queries in ${stats2.ticks - stats1.ticks} ticks)`);
    await shops().updateOne({ shopId: B }, { $set: { status: 'inactive' } }); // external change: no invalidation path used
    const tExt = Date.now();
    assert((await api('GET', `/public/shops/${B}/menu`)).status === 404, 'Public menu refuses the externally deactivated shop immediately (no cache window)');
    assert((await api('GET', '/products', { token: tokenB })).status === 403, 'HTTP access for the shop is refused immediately');
    const dropMs = await waitFor(() => wsB1.closed && wsB2.closed, 4000);
    assert(dropMs !== null, `Both already-connected shop B sockets were disconnected by the sweep (${Date.now() - tExt} ms after the change; sweep interval 1000 ms)`);
    assert(hasEvent(wsB1, 'realtime:error', (p) => p.code === 'SHOP_NOT_ACTIVE'), 'The disconnect carried a SHOP_NOT_ACTIVE reason');
    assert(!wsA1.closed, 'Shop A\'s socket was not affected');
    assert(emitToTenant(B, 'menu:itemUpdated', { probe: 'blocked' }) === false && getRealtimeSweepStats().blockedTenants.includes(B), 'Events for the deactivated shop are no longer delivered');
    const reTry = await wsConnect(tokenB);
    assert(!reTry.connected, 'Reconnection by the deactivated shop is refused at the handshake');
    reTry.ws.close();
    await shops().updateOne({ shopId: B }, { $set: { status: 'active' } });
    const reOk = await wsConnect(tokenB);
    assert(reOk.connected && !getRealtimeSweepStats().blockedTenants.includes(B), 'After reactivation a fresh handshake succeeds and the block is cleared');
    assert(emitToTenant(B, 'menu:itemUpdated', { probe: 'unblocked' }) === true, 'Events flow to the reactivated shop again');
    // unexpected status externally -> existing socket is dropped as well
    await shops().updateOne({ shopId: B }, { $set: { status: 'suspended' } });
    assert((await waitFor(() => reOk.closed, 4000)) !== null, 'An externally set unexpected status also disconnects existing sockets');
    await shops().updateOne({ shopId: B }, { $set: { status: 'active' } });

    // ======================================================================================================
    console.log('\n[7] Timer and listener cleanup...');
    const closeListeners = httpServer.listenerCount('close');
    const io = getIO();
    for (let i = 0; i < 12; i += 1) {
      const w = await wsConnect(i % 2 ? tokenB : tokenA);
      w.ws.close();
    }
    wsA1.ws.close();
    assert((await waitFor(() => io.of('/').sockets.size === 0 && getRealtimeSweepStats().timers === 0, 4000)) !== null, 'After all clients leave: zero sockets and zero sweep timers');
    assert(httpServer.listenerCount('close') === closeListeners, `No listener accumulation across 12 connect/disconnect cycles (close listeners ${closeListeners} -> ${httpServer.listenerCount('close')})`);
    const w1 = await wsConnect(tokenA);
    assert(getRealtimeSweepStats().timers === 1, 'The timer restarts lazily for the next connection');
    w1.ws.close();
    assert((await waitFor(() => getRealtimeSweepStats().timers === 0, 3000)) !== null, 'and stops again when the last socket disconnects');

    // ======================================================================================================
    console.log('\n[8] Public image protection...');
    const b64 = (n) => Buffer.alloc(n, 7).toString('base64');
    const png = `data:image/png;base64,${b64(1200)}`;
    const jpeg = `data:image/jpeg;base64,${b64(900)}`;
    const webp = `data:image/webp;base64,${b64(600)}`;
    const big = `data:image/png;base64,${'A'.repeat(PUBLIC_IMAGE_MAX_INLINE_CHARS + 10)}`;
    const cases = [
      ['png data URL', png, png], ['jpeg data URL', jpeg, jpeg], ['webp data URL', webp, webp], ['oversized data URL', big, ''],
      ['svg data URL', 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', ''], ['html data URL', 'data:text/html;base64,PGgxPng8L2gxPg==', ''], ['non-base64 payload', 'data:image/png;base64,%%%not-base64%%%', ''],
      ['https URL', 'https://cdn.example.test/img/a.png', 'https://cdn.example.test/img/a.png'], ['http URL', 'http://cdn.example.test/a.png', ''], ['https with credentials', 'https://user:pw@cdn.example.test/a.png', ''],
      ['overlong https URL', `https://cdn.example.test/${'a'.repeat(2100)}.png`, ''], ['javascript scheme', 'javascript:alert(1)', ''], ['protocol-relative', '//evil.example.test/a.png', ''],
      ['site-relative path', '/assets/img/a.png', '/assets/img/a.png'], ['relative path with ..', '/assets/../secret.png', ''], ['URL with whitespace', 'https://cdn.example.test/a b.png', ''], ['URL with quote', 'https://cdn.example.test/a".png', ''], ['plain text', 'not an image', ''], ['empty', '', ''],
    ];
    let n = 0;
    const stored = {};
    for (const [label, value] of cases) {
      n += 1;
      const r = await api('POST', '/products', { token: tokenB, body: item(`TCR Image ${n}`, { image: value }) });
      stored[label] = { name: `TCR Image ${n}`, status: r.status };
    }
    const imgMenu = await api('GET', `/public/shops/${B}/menu`);
    const byName = Object.fromEntries((imgMenu.json.data || []).map((p) => [p.name, p.image]));
    let wrong = 0;
    n = 0;
    for (const [label, value, expected] of cases) {
      n += 1;
      const got = byName[`TCR Image ${n}`];
      if (stored[label].status === 201 && got !== expected) {
        wrong += 1;
        console.error(`    mismatch for ${label}: expected ${expected.slice(0, 40)} got ${String(got).slice(0, 40)}`);
      }
    }
    assert(wrong === 0, `All ${cases.length} image cases behave as specified (valid values preserved, unsafe/unsupported/oversized omitted)`);
    const storedBig = await client().db(dbOf(B)).collection('products').findOne({ name: `TCR Image ${cases.findIndex((c) => c[0] === 'oversized data URL') + 1}` });
    assert(storedBig && storedBig.image === big, 'The stored oversized image is untouched (only the public response omits it)');
    assert(toPublicImage(png) === png && toPublicImage(big) === '' && toPublicImage(undefined) === '' && toPublicImage(42) === '', 'toPublicImage handles non-strings and bounds directly');
    assert(JSON.stringify(imgMenu.json).length < 3 * 1024 * 1024, 'The public response stays bounded');

    // ======================================================================================================
    console.log('\n[9] Concurrency, authorized operations and sandbox...');
    const jobs = [];
    const seen = [];
    await shops().updateOne({ shopId: C }, { $set: { status: 'active' } });
    for (let i = 0; i < 20; i += 1) {
      jobs.push(api('GET', '/products', { token: tokenA }).then((r) => seen.push(['A', (r.json?.data || []).map((p) => p.name)])));
      jobs.push(api('GET', '/products', { token: tokenB }).then((r) => seen.push(['B', (r.json?.data || []).map((p) => p.name)])));
      jobs.push(api('GET', `/public/shops/${C}/menu`).then((r) => seen.push(['C', (r.json?.data || []).map((p) => p.name)])));
      if (i === 8) jobs.push(shops().updateOne({ shopId: C }, { $set: { status: 'inactive' } }));
    }
    await Promise.all(jobs);
    const leaks = seen.filter(([shop, list]) => (shop === 'A' && list.some((n2) => /TCR Item B|TCR Item C/.test(n2))) || (shop === 'B' && list.some((n2) => /TCR Item A|TCR Item C/.test(n2))) || (shop === 'C' && list.some((n2) => /TCR Item A|TCR Item B/.test(n2))));
    assert(leaks.length === 0, `${seen.length} concurrent reads (one shop being deactivated mid-run) never crossed tenants`);
    assert((await api('GET', '/products', { token: tokenA })).status === 200 && (await api('GET', '/products', { token: tokenB })).status === 200, 'Other shops keep working while one shop is deactivated');
    const orderA = await api('POST', '/orders', { token: cashierA.token, body: { serviceType: 'Takeaway', paymentMethod: 'UPI', items: [{ name: 'TCR Item A', price: 100, quantity: 2 }], subtotal: 200, total: 210 } });
    assert(orderA.status === 201 && orderA.json.data.stockDeducted === true && orderA.json.data.kotRecords?.[0]?.kotNumber === `KOT-${orderA.json.data.orderNumber}-1`, 'Orders, KOT numbering and inventory deduction work for authorized staff');
    assert(!warnings.some((w) => w.includes('AUDIT_LOG_ERROR')), 'No [AUDIT_LOG_ERROR] warning was emitted');
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');

    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> TENANT SECURITY CORRECTION CHECKS PASSED <<<' : '>>> SOME TENANT SECURITY CORRECTION CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    delete process.env.RENDER;
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Corrections harness error:', err);
  process.exit(1);
});
