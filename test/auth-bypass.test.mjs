// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { signAuthToken } from '../src/config/jwtConfig.js';
import { httpServer } from '../src/server.js';
import { getTenantDb } from '../src/config/tenantDbManager.js';

// Step 8.4.2: demo-token bypass removal and temporary PIN-login disablement.
const TEST_PORT = 5010;
const ORIGIN = `http://localhost:${TEST_PORT}`;
const BASE_URL = `${ORIGIN}/api`;
const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const DEFAULT_TENANT = 'shop_laban_01';

// Strings the removed bypass accepted (matched case-insensitively by the old code)
const LEGACY_DEMO_TOKENS = ['local_dev_admin_1234', 'local_counter_manager_1234', 'local_counter_cashier_1234', 'pos_counter_token', 'local_manager_token'];
const DEMO_VARIANTS = [
  ...LEGACY_DEMO_TOKENS,
  ...LEGACY_DEMO_TOKENS.map((t) => t.toUpperCase()),
  'Local_Dev_Admin_1234',
  'Pos_Counter_Token',
];

let allPassed = true;
const assert = (condition, message) => {
  if (condition) {
    console.log(`  ✓ PASS: ${message}`);
  } else {
    console.error(`  ✗ FAIL: ${message}`);
    allPassed = false;
  }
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
  return { status: res.status, json, text, headers: res.headers };
};
const login = async (email, password) => (await api('POST', '/auth/login', { body: { email, password } })).json?.token;
const dbs = async () => (await mongoose.connection.db.admin().listDatabases()).databases.map((d) => d.name).sort();

/**
 * Minimal Engine.IO v4 / Socket.IO v4 handshake over HTTP long-polling (no client dependency).
 * Resolves { connected, error, ready } for a CONNECT packet carrying { token }.
 */
async function socketHandshake(token) {
  const q = 'EIO=4&transport=polling';
  const openRes = await fetch(`${ORIGIN}/socket.io/?${q}`);
  const open = JSON.parse((await openRes.text()).slice(1));
  const sid = open.sid;
  const payload = token === undefined ? '40' : `40${JSON.stringify({ token })}`;
  await fetch(`${ORIGIN}/socket.io/?${q}&sid=${sid}`, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: payload });
  let connected = false;
  let error = null;
  let ready = false;
  for (let i = 0; i < 4 && !connected && !error; i += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const pollRes = await fetch(`${ORIGIN}/socket.io/?${q}&sid=${sid}`, { signal: controller.signal });
      const body = await pollRes.text();
      for (const packet of body.split('\u001e')) {
        if (packet.startsWith('40')) connected = true;
        if (packet.startsWith('44')) error = packet.slice(2);
        if (packet.startsWith('42') && packet.includes('realtime:ready')) ready = true;
      }
    } catch {
      /* poll aborted */
    } finally {
      clearTimeout(timer);
    }
  }
  if (connected && !ready) {
    // the ready event may arrive in the next poll
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const body = await (await fetch(`${ORIGIN}/socket.io/?${q}&sid=${sid}`, { signal: controller.signal })).text();
      ready = body.includes('realtime:ready');
    } catch {
      /* none */
    } finally {
      clearTimeout(timer);
    }
  }
  return { connected, error, ready };
}

const warnings = [];
const realWarn = console.warn;
console.warn = (...args) => {
  warnings.push(args.map(String).join(' '));
  realWarn(...args);
};

async function run() {
  console.log('\n=== AUTH BYPASS REMOVAL & TEMPORARY PIN DISABLEMENT VERIFICATION ===');
  await prepareIsolatedRun();
  httpServer.listen(TEST_PORT);
  await new Promise((resolve) => httpServer.once('listening', resolve));

  try {
    const S = process.env.JWT_SECRET;
    const adminToken = await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD);
    assert(!!adminToken, 'Legitimate shop-admin email/password login works');

    // 1. Legacy demo tokens
    console.log('\n[1] Legacy demo tokens are rejected everywhere (including case variants)...');
    const protectedCalls = [
      ['GET', '/auth/me'],
      ['GET', '/users'],
      ['GET', '/orders'],
      ['GET', '/manager/stats'],
      ['GET', '/admin/stats'],
      ['GET', '/users/activity-logs'],
      ['POST', '/products', { name: 'Demo Created Item', category: 'Dessert', price: 1 }],
      ['PUT', '/settings', { businessName: 'Demo Changed' }],
      ['POST', '/users', { name: 'Demo Admin', email: 'demo_admin@example.test', password: 'DemoAdmin#12345', role: 'admin' }],
      ['POST', '/orders', { serviceType: 'Takeaway', paymentMethod: 'UPI', items: [{ name: 'x', price: 1, quantity: 1 }], total: 1 }],
    ];
    for (const token of DEMO_VARIANTS) {
      const statuses = [];
      for (const [method, route, body] of protectedCalls) statuses.push((await api(method, route, { token, body })).status);
      assert(statuses.every((s) => s === 401), `Demo token "${token}" is rejected on all ${protectedCalls.length} protected endpoints (HTTP 401)`);
    }
    const stray = await getTenantDb(DEFAULT_TENANT).collection('products').countDocuments({ name: 'Demo Created Item' });
    const strayUsers = await getTenantDb(DEFAULT_TENANT).collection('users').countDocuments({ email: 'demo_admin@example.test' });
    const strayLogs = await getTenantDb(DEFAULT_TENANT).collection('activitylogs').countDocuments({ userId: { $in: ['manager_counter', 'cashier_counter', 'admin_counter'] } });
    assert(stray === 0 && strayUsers === 0 && strayLogs === 0, 'Demo-token attempts created no product, no user and no audit record');

    // 2. Previously issued legacy counter / PIN tokens (correctly signed)
    console.log('\n[2] Previously issued legacy counter tokens are rejected...');
    const legacyClaims = [
      { label: 'former PIN token (manager_counter, admin, default shop)', claims: { id: 'manager_counter', email: 'counter@nexpos.pos', role: 'admin', name: 'Counter Manager', branch: 'Main Branch', tenantId: DEFAULT_TENANT, sessionId: 'sess_legacy_1' } },
      { label: 'former PIN token for a client-chosen tenant', claims: { id: 'manager_counter', email: 'counter@nexpos.pos', role: 'admin', name: 'Counter Manager', tenantId: 'shop_chosen_by_client', sessionId: 'sess_legacy_2' } },
      { label: 'admin_counter identity', claims: { id: 'admin_counter', email: 'counter@nexpos.pos', role: 'admin', tenantId: DEFAULT_TENANT } },
      { label: 'cashier_counter identity', claims: { id: 'cashier_counter', email: 'cashier@nexpos.pos', role: 'cashier', tenantId: DEFAULT_TENANT } },
    ];
    for (const { label, claims } of legacyClaims) {
      const token = signAuthToken({ sessionId: 'sess_legacyfixture01', ...claims });
      const statuses = [];
      for (const [method, route, body] of protectedCalls.slice(0, 9)) statuses.push((await api(method, route, { token, body })).status);
      assert(statuses.every((s) => s === 401), `Signed ${label} is rejected (HTTP 401)`);
    }
    assert((await getTenantDb(DEFAULT_TENANT).collection('products').countDocuments({ name: 'Demo Created Item' })) === 0, 'Legacy counter tokens created no data');

    // 3. PIN endpoint disabled
    console.log('\n[3] The disabled PIN endpoint never issues credentials...');
    const dbsBefore = await dbs();
    const logsBefore = (await getTenantDb(DEFAULT_TENANT).collection('activitylogs').countDocuments({})) + (await mongoose.connection.useDb('platform_master').collection('activitylogs').countDocuments({}));
    const pinAttempts = [
      ['wrong PIN', { pin: '0000' }, {}],
      ['configured PIN', { pin: process.env.MANAGER_PIN }, {}],
      ['legacy default PIN', { pin: '1234' }, {}],
      ['empty body', {}, {}],
      ['configured PIN + default-shop tenant header', { pin: process.env.MANAGER_PIN }, { 'x-tenant-id': DEFAULT_TENANT }],
      ['configured PIN + unknown tenant header', { pin: process.env.MANAGER_PIN }, { 'x-tenant-id': 'shop_not_registered_zz' }],
    ];
    for (const [label, body, headers] of pinAttempts) {
      const r = await api('POST', '/auth/pin-login', { body, headers });
      const j = r.json || {};
      assert(r.status === 503 && j.code === 'PIN_LOGIN_DISABLED' && j.success === false, `PIN login (${label}) is refused with HTTP 503 PIN_LOGIN_DISABLED`);
      assert(!j.token && !j.admin && !j.user && !j.sessionId && !r.headers.get('set-cookie') && !/eyJ[A-Za-z0-9_-]{10,}\./.test(r.text), `PIN login (${label}) returns no token, user, session or cookie`);
    }
    const hint = (await api('POST', '/auth/pin-login', { body: { pin: '9999' } })).text;
    assert(!/1234/.test(hint) && /sign in with your email and password/i.test(hint), 'The response gives no PIN hint and points staff to email/password login');
    const logsAfter = (await getTenantDb(DEFAULT_TENANT).collection('activitylogs').countDocuments({})) + (await mongoose.connection.useDb('platform_master').collection('activitylogs').countDocuments({}));
    assert(logsAfter === logsBefore, 'PIN attempts wrote no audit records (no side effects)');
    assert(JSON.stringify(await dbs()) === JSON.stringify(dbsBefore), 'PIN attempts with unknown tenant headers created no database');
    assert((await api('GET', '/auth/me')).status === 401, 'No session exists after PIN attempts (anonymous /auth/me is 401)');

    // 4. Unauthenticated access to protected routes
    console.log('\n[4] Protected endpoints reject unauthenticated requests...');
    const anonCalls = [
      ['GET', '/auth/me'], ['POST', '/auth/logout', {}], ['GET', '/orders'], ['POST', '/orders', { items: [] }], ['GET', '/users'],
      ['POST', '/users', { name: 'x' }], ['GET', '/users/activity-logs'], ['GET', '/manager/stats'], ['GET', '/manager/staff'], ['GET', '/admin/stats'],
      ['GET', '/superadmin/stats'], ['POST', '/products', { name: 'x' }], ['PUT', '/settings', { businessName: 'x' }], ['POST', '/tables', { name: 'x' }],
      ['POST', '/products/64b7f0c2a1b2c3d4e5f60718/adjust-stock', {}],
    ];
    const anonStatuses = [];
    for (const [method, route, body] of anonCalls) anonStatuses.push((await api(method, route, { body })).status);
    assert(anonStatuses.every((s) => s === 401), `All ${anonCalls.length} protected endpoints return 401 without credentials (${anonStatuses.join(',')})`);

    // 5. Legitimate sessions and role permissions unchanged
    console.log('\n[5] Legitimate logins, sessions and role permissions are unchanged...');
    assert((await api('POST', '/auth/login', { body: { email: process.env.ADMIN_EMAIL, password: 'Wrong-Password-1' } })).status === 401, 'Wrong password is still rejected (HTTP 401)');
    assert((await api('POST', '/auth/login', { body: { email: 'nobody@example.test', password: 'x' } })).status === 401, 'Unknown account is still rejected (HTTP 401)');
    const staff = {};
    for (const role of ['manager', 'cashier', 'waiter', 'kitchen']) {
      const email = `auth_${role}_${Date.now()}@example.test`;
      const created = await api('POST', '/users', { token: adminToken, body: { name: `Auth ${role}`, email, password: `Pass#${role}9921`, role } });
      assert(created.status === 201, `Admin creates a ${role} account`);
      staff[role] = await login(email, `Pass#${role}9921`);
      const me = await api('GET', '/auth/me', { token: staff[role] });
      assert(!!staff[role] && me.status === 200 && me.json?.user?.role === role, `${role} logs in and the session verifies as role "${role}"`);
    }
    const adminMe = await api('GET', '/auth/me', { token: adminToken });
    assert(adminMe.status === 200 && adminMe.json?.user?.tenantId === DEFAULT_TENANT, 'Shop admin session verifies with its own tenant');
    assert((await api('GET', '/users', { token: adminToken })).status === 200, 'Shop admin can still list users');
    assert((await api('GET', '/manager/stats', { token: staff.manager })).status === 200, 'Manager can still read manager stats');
    assert((await api('POST', '/users', { token: staff.manager, body: { name: 'R', email: 'rogue_admin@example.test', password: 'Rogue#12345', role: 'admin' } })).status === 403, 'Manager still cannot create an admin (HTTP 403)');
    assert((await api('PUT', '/settings', { token: staff.cashier, body: { businessName: 'x' } })).status === 403, 'Cashier still cannot change settings (HTTP 403)');
    assert((await api('GET', '/manager/stats', { token: staff.cashier })).status === 403, 'Cashier still cannot read manager stats (HTTP 403)');
    assert((await api('GET', '/users', { token: staff.waiter })).status === 403 && (await api('GET', '/users', { token: staff.kitchen })).status === 403, 'Waiter and kitchen still cannot list users (HTTP 403)');
    assert((await api('GET', '/superadmin/stats', { token: adminToken })).status === 403, 'Shop admin is still blocked from platform routes (HTTP 403)');

    // Legacy-identity blocking is by user id only, so it can never lock out a legitimately provisioned account,
    // even one that happens to use an e-mail address the old demo accounts used.
    const lookalikeEmail = 'counter@nexpos.pos';
    const lookalike = await api('POST', '/users', { token: adminToken, body: { name: 'Lookalike Cashier', email: lookalikeEmail, password: 'Lookalike#Pass9921', role: 'cashier' } });
    const lookalikeToken = await login(lookalikeEmail, 'Lookalike#Pass9921');
    const lookalikeMe = await api('GET', '/auth/me', { token: lookalikeToken });
    assert(lookalike.status === 201 && lookalikeMe.status === 200 && lookalikeMe.json?.user?.role === 'cashier', 'A legitimately provisioned account using a legacy demo e-mail address can log in and keep a working session');
    staff.lookalike = lookalikeToken;

    // 6. Business flows still work with a legitimate cashier session
    console.log('\n[6] Order creation, KOT numbering and inventory deduction still work...');
    const product = (await api('POST', '/products', { token: adminToken, body: { name: 'Auth Regression Item', category: 'Dessert', price: 100, description: 'x', icon: 'i', isAvailable: true, stockQuantity: 20, trackStock: true } })).json?.data;
    const order = await api('POST', '/orders', { token: staff.cashier, body: { serviceType: 'Takeaway', paymentMethod: 'UPI', items: [{ name: 'Auth Regression Item', price: 100, quantity: 2 }], subtotal: 200, total: 210 } });
    assert(order.status === 201 && order.json?.data?.stockDeducted === true, 'Cashier creates an order and stock is deducted (HTTP 201)');
    const saved = order.json?.data || {};
    assert(/^LBN-\d+$/.test(String(saved.orderNumber)) && saved.kotRecords?.[0]?.kotNumber === `KOT-${saved.orderNumber}-1`, `Order ${saved.orderNumber} receives KOT ${saved.kotRecords?.[0]?.kotNumber}`);
    const stock = (await getTenantDb(DEFAULT_TENANT).collection('products').findOne({ _id: new mongoose.Types.ObjectId(product._id) }))?.stockQuantity;
    assert(stock === 18, `Inventory deduction is exact (20 -> ${stock})`);

    // 7. Socket.IO
    console.log('\n[7] Socket.IO rejects legacy demo and counter tokens...');
    const none = await socketHandshake(undefined);
    assert(!none.connected && /Unauthorized/.test(none.error || ''), 'Socket without a token is rejected');
    for (const token of DEMO_VARIANTS) {
      const r = await socketHandshake(token);
      assert(!r.connected && /Unauthorized/.test(r.error || '') && !r.ready, `Socket with demo token "${token}" is rejected`);
    }
    for (const { label, claims } of legacyClaims) {
      const r = await socketHandshake(signAuthToken({ sessionId: 'sess_legacyfixture01', ...claims }));
      assert(!r.connected && /Unauthorized/.test(r.error || ''), `Socket with signed ${label} is rejected`);
    }
    const garbage = await socketHandshake('abc.def.ghi');
    assert(!garbage.connected && /Unauthorized/.test(garbage.error || ''), 'Socket with a malformed token is rejected');
    const good = await socketHandshake(adminToken);
    assert(good.connected && good.ready && !good.error, 'Socket with a legitimate user token connects and receives realtime:ready');
    const goodCashier = await socketHandshake(staff.cashier);
    assert(goodCashier.connected && goodCashier.ready, 'Socket with a legitimate cashier token also connects');
    const goodLookalike = await socketHandshake(staff.lookalike);
    assert(goodLookalike.connected && goodLookalike.ready, 'Socket for the legitimately provisioned account with a legacy-style e-mail also connects');

    // 8. Static guards
    console.log('\n[8] No demo-token acceptance or generation path remains in the backend source...');
    const files = [];
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : files.push(path.join(dir, e.name))));
    walk(SRC_ROOT);
    const jsFiles = files.filter((f) => f.endsWith('.js'));
    const offenders = jsFiles.filter((f) => LEGACY_DEMO_TOKENS.some((t) => fs.readFileSync(f, 'utf8').toLowerCase().includes(t)));
    assert(offenders.length === 0, `No source file contains a legacy demo token string (${offenders.map((f) => path.relative(SRC_ROOT, f)).join(', ') || 'none'})`);
    const authSrc = fs.readFileSync(path.join(SRC_ROOT, 'routes/authRoutes.js'), 'utf8');
    const pinHandler = authSrc.slice(authSrc.indexOf("router.post('/pin-login'"), authSrc.indexOf("// POST /api/auth/login"));
    assert(pinHandler.length > 0 && !/jwt\.sign|activeSessions|bcrypt|MANAGER_PIN|req\.body/.test(pinHandler), 'The PIN handler cannot sign tokens, create sessions, or even read the request body');
    assert((authSrc.match(/signAuthToken\(/g) || []).length === 1 && !/jwt\.sign\(/.test(authSrc), 'Exactly one token-issuing site remains in the auth routes (email/password login, through the central signer)');

    // 9. Sandbox
    console.log('\n[9] Sandbox integrity...');
    assert(!warnings.some((w) => w.includes('AUDIT_LOG_ERROR')), 'No [AUDIT_LOG_ERROR] warning was emitted');
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');

    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> AUTH BYPASS REMOVAL CHECKS PASSED <<<' : '>>> SOME AUTH BYPASS REMOVAL CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Auth bypass harness error:', err);
  process.exit(1);
});
