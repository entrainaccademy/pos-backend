// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { signAuthToken } from '../src/config/jwtConfig.js';
import { httpServer } from '../src/server.js';
import Product from '../src/models/Product.js';
import { getIO, getTenantRoomName, emitToTenant } from '../src/realtime/socketServer.js';
import { getTenantDb, runInPlatformScope, tenantStorage } from '../src/config/tenantDbManager.js';
import { registrySize, normalizeTenantId } from '../src/config/tenantRegistry.js';

// Step 8.4.1: trusted tenant resolution, database protection, public menu, internal endpoint protection.
const PORT = 5011;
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

// ---- database / collection inventory through the native client (never creates anything, never caches handles)
const client = () => mongoose.connection.getClient();
async function inventory() {
  const names = (await client().db('admin').admin().listDatabases()).databases.map((d) => d.name).sort();
  const collections = {};
  for (const n of names) {
    if (n.startsWith('tenant_') || n === 'platform_master') {
      collections[n] = (await client().db(n).listCollections().toArray()).map((c) => c.name).sort();
    }
  }
  return JSON.stringify({ names, collections });
}
/** Re-reads the inventory over ~2s so asynchronous creation (collection init, lazy writes) would be detected. */
async function inventoryAfterSettling() {
  let last = await inventory();
  for (let i = 0; i < 4; i += 1) {
    await sleep(500);
    last = await inventory();
  }
  return last;
}
const count = (db, coll, filter = {}) => client().db(db).collection(coll).countDocuments(filter);
const dbOf = (shopId) => `tenant_${shopId}`;

// ---- minimal Socket.IO client over the real WebSocket transport (Node's built-in WebSocket)
function wsConnect(token) {
  return new Promise((resolve) => {
    const events = [];
    const ws = new WebSocket(`ws://localhost:${PORT}/socket.io/?EIO=4&transport=websocket`);
    const state = { connected: false, error: null, events, ws, send: (p) => ws.send(p), close: () => ws.close() };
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
          events.push(JSON.parse(data.slice(2)));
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
const roomsOfUser = (userId) => {
  const io = getIO();
  for (const s of io.of('/').sockets.values()) if (s.data?.user?.id === String(userId)) return [...s.rooms].filter((r) => r !== s.id);
  return null;
};

const warnings = [];
const realWarn = console.warn;
console.warn = (...a) => {
  warnings.push(a.map(String).join(' '));
  realWarn(...a);
};

async function run() {
  console.log('\n=== TRUSTED TENANT CONTEXT & DATABASE PROTECTION VERIFICATION ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));

  const pw = { b: 'ShopB#Tc7001', d: 'ShopD#Tc7002', c: 'ShopC#Tc7003', staff: 'Staff#Tc7004' };
  try {
    // ---------- fixtures: shop A (default), shop B, shop C (to be deactivated); two tenants with distinct records
    const superToken = await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD);
    const tokenA = await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD);
    const mkShop = async (shopId, adminEmail, adminPassword, name) =>
      (await api('POST', '/superadmin/shops', { token: superToken, body: { shopId, name, branch: 'X', phone: '+91 90000 00099', email: adminEmail, plan: 'Enterprise', adminName: `${name} Admin`, adminEmail, adminPassword } })).status;
    const B = 'shop_tc_b';
    const C = 'shop_tc_c';
    const D = 'shop_tc_d';
    assert((await mkShop(B, 'tc_b@example.test', pw.b, 'TC Shop B')) === 201, 'Fixture: shop B provisioned by the Super Admin');
    assert((await mkShop(C, 'tc_c@example.test', pw.c, 'TC Shop C')) === 201, 'Fixture: shop C provisioned by the Super Admin');
    const tokenB = await login('tc_b@example.test', pw.b);
    const tokenC = await login('tc_c@example.test', pw.c);
    assert(!!tokenA && !!tokenB && !!tokenC && !!superToken, 'Fixture: all admins authenticate');

    const item = (name, extra = {}) => ({ name, category: 'Dessert', price: 111, description: `${name} description`, icon: 'i', isAvailable: true, stockQuantity: 20, trackStock: true, cost: 41, sku: `SKU-${name.replace(/\W/g, '')}`, hsn: '1905', ...extra });
    assert((await api('POST', '/products', { token: tokenA, body: item('TC Item A') })).status === 201, 'Fixture: shop A product');
    assert((await api('POST', '/products', { token: tokenB, body: item('TC Item B') })).status === 201, 'Fixture: shop B product');
    assert((await api('POST', '/products', { token: tokenB, body: item('TC Hidden B', { isAvailable: false }) })).status === 201, 'Fixture: shop B unavailable product');
    assert((await api('POST', '/products', { token: tokenC, body: item('TC Item C') })).status === 201, 'Fixture: shop C product');
    const staff = {};
    for (const role of ['cashier', 'waiter', 'kitchen', 'manager', 'inventory']) {
      const email = `tc_${role}_${Date.now()}@example.test`;
      assert((await api('POST', '/users', { token: tokenA, body: { name: `TC ${role}`, email, password: pw.staff, role } })).status === 201, `Fixture: shop A ${role} account`);
      staff[role] = await login(email, pw.staff);
    }
    const cashierB = await (async () => {
      const email = `tc_cashier_b_${Date.now()}@example.test`;
      await api('POST', '/users', { token: tokenB, body: { name: 'TC cashier B', email, password: pw.staff, role: 'cashier' } });
      return login(email, pw.staff);
    })();

    // ---------- 1. Anonymous selectors are ignored (header, query, body) and internal data stays private
    console.log('\n[1] Anonymous tenant selectors never select a tenant; internal endpoints refuse anonymous callers...');
    const internal = ['/products', '/products/inventory', '/products/transactions', '/recipes', '/tables', '/settings', '/master/all', '/master/categories', '/master/units', '/master/brands'];
    const selectors = [{ headers: { 'x-tenant-id': B } }, { query: `?shopId=${B}` }, { headers: { 'x-tenant-id': A } }, {}];
    let allRefused = true;
    let leaked = false;
    for (const route of internal) {
      for (const s of selectors) {
        const r = await api('GET', `${route}${s.query || ''}`, { headers: s.headers });
        if (r.status !== 401) allRefused = false;
        if (/TC Item|TC Hidden|businessName/.test(r.text)) leaked = true;
      }
    }
    assert(allRefused, `All ${internal.length} formerly anonymous internal endpoints return 401 for every selector style (${internal.length * selectors.length} requests)`);
    assert(!leaked, 'No product, setting or inventory data appears in any anonymous response');
    const anonLogin = await api('POST', '/auth/login', { body: { email: 'nobody@example.test', password: 'x', tenantId: B }, headers: { 'x-tenant-id': B } });
    assert(anonLogin.status === 401, 'Anonymous login with body and header tenant ids behaves exactly like a normal failed login (401)');

    // ---------- 2. Database & collection inventory around anonymous / invalid / unknown tenant traffic
    console.log('\n[2] Unauthorized database and collection creation (inventory before/after, with settle time)...');
    const ghost = `shop_ghost_${Date.now()}`;
    const before = await inventory();
    const cacheBefore = { otherDbs: mongoose.connection.otherDbs.length, registry: registrySize(), modelsA: Object.keys(getTenantDb(A).models).length };
    const storm = [];
    for (let i = 0; i < 25; i += 1) {
      const id = `${ghost}_${i}`;
      storm.push(api('GET', '/products', { headers: { 'x-tenant-id': id } }));
      storm.push(api('GET', `/settings?shopId=${id}`));
      storm.push(api('POST', '/auth/login', { body: { email: `x${i}@example.test`, password: 'y', tenantId: id }, headers: { 'x-tenant-id': id } }));
      storm.push(api('POST', '/auth/reset-password', { body: { email: `x${i}@example.test`, tenantId: id }, headers: { 'x-tenant-id': id } }));
      storm.push(api('GET', `/public/shops/${id}/menu`));
      storm.push(api('POST', '/auth/pin-login', { body: { pin: '0000', tenantId: id }, headers: { 'x-tenant-id': id } }));
    }
    await Promise.all(storm);
    const reserved = ['platform_master', 'platform', 'master', 'admin', 'local', 'config', 'system', 'test', '../etc', 'a', 'x'.repeat(100), 'shop id', 'shop%00', 'SHOP;DROP', '..%2f..'];
    for (const id of reserved) {
      await api('GET', `/public/shops/${encodeURIComponent(id)}/menu`);
      await api('GET', '/products', { headers: { 'x-tenant-id': id } });
    }
    const after = await inventoryAfterSettling();
    assert(after === before, 'Anonymous requests with 150 unknown + 15 reserved/malformed tenant ids created no database and no collection (settled over 2s)');
    assert(mongoose.connection.otherDbs.length === cacheBefore.otherDbs, `Database handle cache did not grow (${cacheBefore.otherDbs} -> ${mongoose.connection.otherDbs.length})`);
    assert(registrySize() === cacheBefore.registry, `Tenant registry size is unchanged by invalid identifiers (${cacheBefore.registry})`);
    assert(Object.keys(getTenantDb(A).models).length === cacheBefore.modelsA, 'Tenant model cache did not grow');

    // ---------- 3. Reserved, malformed and unknown identifiers for a Super Admin
    console.log('\n[3] Super Admin selection: reserved/malformed/unknown identifiers are rejected and create nothing...');
    const beforeSuper = await inventory();
    const bad = ['platform_master', 'master', 'admin', 'local', 'config', '../x', 'a', 'x'.repeat(100), 'shop id', 'shop;drop'];
    let badStatuses = [];
    for (const id of bad) {
      badStatuses.push((await api('GET', `/products?shopId=${encodeURIComponent(id)}`, { token: superToken })).status);
      badStatuses.push((await api('GET', '/settings', { token: superToken, headers: { 'x-tenant-id': id } })).status);
      badStatuses.push((await api('POST', '/products', { token: superToken, body: { ...item('Ghost Item'), tenantId: id } })).status);
    }
    assert(badStatuses.every((s) => s === 400), `Invalid/reserved selectors from a Super Admin are rejected with HTTP 400 (${[...new Set(badStatuses)].join(',')})`);
    const unknownStatuses = [
      (await api('GET', `/products?shopId=${ghost}`, { token: superToken })).status,
      (await api('GET', '/settings', { token: superToken, headers: { 'x-tenant-id': ghost } })).status,
      (await api('POST', '/products', { token: superToken, body: { ...item('Ghost Item'), tenantId: ghost } })).status,
    ];
    assert(unknownStatuses.every((s) => s === 404), `A well-formed but unregistered shop is rejected with HTTP 404 (${unknownStatuses.join(',')})`);
    assert((await api('GET', `/products?shopId=${A}`, { token: superToken, headers: { 'x-tenant-id': B } })).status === 400, 'Conflicting selectors (query vs header) are rejected with HTTP 400');
    assert((await inventoryAfterSettling()) === beforeSuper, 'Rejected Super Admin selections created no database or collection');

    // ---------- 4. Fail-closed data layer (direct)
    console.log('\n[4] The data layer fails closed...');
    let threw = [];
    for (const f of [() => getTenantDb(ghost), () => getTenantDb('platform'), () => getTenantDb('platform_master'), () => getTenantDb('../x'), () => getTenantDb('A')]) {
      try {
        f();
        threw.push(false);
      } catch (e) {
        threw.push(['TENANT_NOT_FOUND', 'INVALID_TENANT_ID'].includes(e.code));
      }
    }
    assert(threw.every(Boolean), 'getTenantDb refuses unregistered, reserved and malformed identifiers');
    assert(getTenantDb(A).name === dbOf(A) && getTenantDb(B).name === dbOf(B), 'getTenantDb still opens registered shops');
    assert(getTenantDb(null).name === 'platform_master', 'No tenant means platform scope');
    let modelThrew = false;
    try {
      await Product.find({});
    } catch (e) {
      modelThrew = e.code === 'TENANT_CONTEXT_REQUIRED';
    }
    assert(modelThrew, 'A tenant business model refuses to run without a verified tenant context');
    let platformModelOk = false;
    await runInPlatformScope(async () => {
      platformModelOk = Array.isArray(await Product.find({}).limit(1)) === true;
    }).catch(() => {});
    assert(platformModelOk, 'An explicit platform scope (internal tasks) can still use models');
    let scopedOk = false;
    await tenantStorage.run({ tenantId: A }, async () => {
      scopedOk = (await Product.countDocuments({})) >= 1;
    });
    assert(scopedOk, 'Inside a verified tenant context models read that tenant');
    assert(normalizeTenantId(` ${A.toUpperCase()} `) === A && normalizeTenantId('platform_master') === null && normalizeTenantId('x') === null, 'Tenant id normalization is strict');

    // ---------- 5. Authenticated cross-tenant isolation (client hints never override the verified tenant)
    console.log('\n[5] Authenticated users cannot cross tenants with headers, query or body...');
    const names = async (token, route, opts = {}) => ((await api('GET', route, { token, ...opts })).json?.data || []).map((p) => p.name);
    const aSpoof = [await names(tokenA, '/products', { headers: { 'x-tenant-id': B } }), await names(tokenA, `/products?shopId=${B}`)];
    assert(aSpoof.every((l) => l.includes('TC Item A') && !l.some((n) => n.includes('TC Item B') || n.includes('TC Item C'))), 'Shop A admin with spoofed header/query still sees only shop A products');
    const cashierSpoof = await names(staff.cashier, '/products', { headers: { 'x-tenant-id': B } });
    assert(cashierSpoof.includes('TC Item A') && !cashierSpoof.includes('TC Item B'), 'Shop A cashier with a spoofed header still sees only shop A products');
    const createSpoof = await api('POST', '/products', { token: tokenA, body: { ...item('TC Spoof Write'), tenantId: B }, headers: { 'x-tenant-id': B } });
    assert(createSpoof.status === 201, 'Shop A admin creating a product with a spoofed body/header tenant succeeds (for its own shop)');
    assert((await count(dbOf(A), 'products', { name: 'TC Spoof Write' })) === 1 && (await count(dbOf(B), 'products', { name: 'TC Spoof Write' })) === 0, 'The spoofed write landed in shop A, never in shop B');
    const bSettings = await api('GET', '/settings', { token: tokenA, headers: { 'x-tenant-id': B } });
    const aSettings = await api('GET', '/settings', { token: tokenA });
    assert(bSettings.status === 200 && JSON.stringify(bSettings.json?.data?.tenantId) === JSON.stringify(aSettings.json?.data?.tenantId), 'Settings read with a spoofed tenant header return shop A settings');
    assert((await names(tokenB, '/products')).every((n) => !n.includes('TC Item A')), 'Shop B sees none of shop A\'s records');

    // ---------- 6. Tokens without a legitimate live user cannot reach tenant data
    console.log('\n[6] Validly signed tokens without a live user cannot authorize tenant access...');
    const S = process.env.JWT_SECRET;
    const adminA = jwt.decode(tokenA);
    const forged = [
      ['non-existent user, valid shop B', { id: '64b7f0c2a1b2c3d4e5f60718', email: 'ghost@example.test', role: 'admin', tenantId: B }],
      ['non-existent user, default shop', { id: '64b7f0c2a1b2c3d4e5f60719', email: 'ghost2@example.test', role: 'admin', tenantId: A }],
      ['non-existent user, unregistered tenant', { id: '64b7f0c2a1b2c3d4e5f6071a', email: 'ghost3@example.test', role: 'manager', tenantId: ghost }],
      ['non-existent super admin', { id: '64b7f0c2a1b2c3d4e5f6071b', email: 'ghost4@example.test', role: 'superadmin', tenantId: null }],
    ];
    for (const [label, claims] of forged) {
      const t = signAuthToken({ sessionId: 'sess_forgedfixture01', ...claims });
      const statuses = [(await api('GET', '/products', { token: t })).status, (await api('GET', '/auth/me', { token: t })).status, (await api('POST', '/products', { token: t, body: item('Forged Item') })).status, (await api('GET', '/superadmin/stats', { token: t })).status];
      assert(statuses.every((s) => s === 401), `Signed token for a ${label} is rejected everywhere (HTTP ${statuses.join(',')})`);
    }
    const { iat: _iat, exp: _exp, ...adminClaims } = adminA;
    const { iss: _iss, aud: _aud, ...mixedClaims } = adminClaims;
    const mixed = signAuthToken({ ...mixedClaims, tenantId: B });
    const mixedNames = await names(mixed, '/products');
    assert(!mixedNames.includes('TC Item B'), 'A real user\'s token carrying another shop\'s tenant claim never reads that shop (identity comes from the user record)');
    // deleted account: token must stop working immediately
    const delEmail = `tc_deleted_${Date.now()}@example.test`;
    await api('POST', '/users', { token: tokenA, body: { name: 'TC Deleted', email: delEmail, password: pw.staff, role: 'cashier' } });
    const delToken = await login(delEmail, pw.staff);
    assert((await api('GET', '/products', { token: delToken })).status === 200, 'Before deletion the account\'s token works');
    await client().db(dbOf(A)).collection('users').deleteOne({ email: delEmail });
    await client().db('platform_master').collection('users').deleteOne({ email: delEmail });
    assert((await api('GET', '/products', { token: delToken })).status === 401, 'After the account is deleted its still-signed token is rejected (HTTP 401)');

    // ---------- 7. ActivityLog isolation
    console.log('\n[7] Audit log injection and platform-level authentication logging...');
    const logsB0 = await count(dbOf(B), 'activitylogs');
    const logsA0 = await count(dbOf(A), 'activitylogs');
    const platformBefore = await count('platform_master', 'activitylogs', { action: 'LOGIN_FAILED' });
    const victimEmail = process.env.ADMIN_EMAIL;
    const dbNamesBefore7 = JSON.parse(await inventory()).names;
    for (let i = 0; i < 3; i += 1) {
      await api('POST', '/auth/login', { body: { email: victimEmail, password: `wrong-${i}` }, headers: { 'x-tenant-id': B } });
      await api('POST', `/auth/login?shopId=${B}`, { body: { email: `nobody${i}@example.test`, password: 'x', tenantId: B } });
      await api('POST', '/auth/login', { body: { email: `nobody${i}@example.test`, password: 'x' }, headers: { 'x-tenant-id': ghost } });
    }
    const loginOk = await api('POST', '/auth/login', { body: { email: victimEmail, password: process.env.ADMIN_INITIAL_PASSWORD }, headers: { 'x-tenant-id': B } });
    assert(loginOk.status === 200, 'A legitimate login that also carries a foreign tenant header still succeeds');
    assert((await count(dbOf(B), 'activitylogs')) === logsB0, 'Failed logins naming shop B (header, query, body) injected nothing into shop B');
    assert((await count(dbOf(A), 'activitylogs')) === logsA0, 'Authentication events did not touch shop A\'s tenant database either');
    assert((await count('platform_master', 'activitylogs', { action: 'LOGIN_FAILED' })) === platformBefore + 9, 'All 9 failed logins were recorded in the platform database');
    assert((await count(dbOf(B), 'activitylogs', { details: new RegExp(victimEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) })) === 0, 'No other shop\'s user e-mail appears in shop B\'s audit log');
    const successRec = await client().db('platform_master').collection('activitylogs').find({ action: 'LOGIN_SUCCESS', details: new RegExp(victimEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).sort({ createdAt: -1 }).limit(1).toArray();
    assert(successRec[0]?.tenantId === A, 'LOGIN_SUCCESS attribution comes from the verified user record (shop A), not the foreign header');
    const dbNamesAfter7 = JSON.parse(await inventoryAfterSettling()).names;
    assert(JSON.stringify(dbNamesAfter7) === JSON.stringify(dbNamesBefore7) && !dbNamesAfter7.some((n) => n.includes('ghost')), 'Login attempts naming unknown tenants created no database');
    // audited Super Admin selection
    const selBefore = await count('platform_master', 'activitylogs', { action: 'SUPERADMIN_TENANT_SELECTED', targetId: B });
    for (let i = 0; i < 4; i += 1) await api('GET', `/products?shopId=${B}`, { token: superToken });
    const selAfter = await count('platform_master', 'activitylogs', { action: 'SUPERADMIN_TENANT_SELECTED', targetId: B });
    assert(selAfter === selBefore + 1, 'Super Admin shop selection is audited once per window in the platform log');
    assert((await count(dbOf(B), 'activitylogs', { action: 'SUPERADMIN_TENANT_SELECTED' })) === 0, 'The selection audit record is not written into the selected shop');
    const selRec = await client().db('platform_master').collection('activitylogs').findOne({ action: 'SUPERADMIN_TENANT_SELECTED', targetId: B });
    assert(!/eyJ|password|token/i.test(JSON.stringify(selRec)), 'The selection audit record contains no credentials');

    // ---------- 8. Super Admin: valid selection, platform operations, fail-closed without a shop
    console.log('\n[8] Super Admin tenant selection and platform operations...');
    const sb = await names(superToken, `/products?shopId=${B}`);
    assert(sb.includes('TC Item B') && !sb.includes('TC Item A'), 'Super Admin selecting shop B (query) reads shop B only');
    const sbh = await names(superToken, '/products', { headers: { 'x-tenant-id': B.toUpperCase() } });
    assert(sbh.includes('TC Item B') && !sbh.includes('TC Item A'), 'Selection by header is accepted case-insensitively and reads shop B only');
    assert((await api('POST', `/products?shopId=${B}`, { token: superToken, body: item('TC Super Created') })).status === 201 && (await count(dbOf(B), 'products', { name: 'TC Super Created' })) === 1, 'Super Admin can write to a selected registered shop');
    assert((await api('GET', '/superadmin/stats', { token: superToken })).status === 200 && (await api('GET', '/users', { token: superToken })).status === 200, 'Platform-level operations work without selecting a shop');
    const noSelect = [await api('GET', '/products', { token: superToken }), await api('GET', '/tables', { token: superToken }), await api('GET', '/settings', { token: superToken }), await api('GET', '/recipes', { token: superToken }), await api('GET', '/master/all', { token: superToken }), await api('POST', '/products', { token: superToken, body: item('TC Orphan') })];
    assert(noSelect.every((r) => [400, 403].includes(r.status) && !/TC Item/.test(r.text)), `Without a selected shop, tenant endpoints fail closed instead of using the default shop (HTTP ${noSelect.map((r) => r.status).join(',')})`);
    assert((await count('platform_master', 'products')) === 0 && (await count(dbOf(A), 'products', { name: 'TC Orphan' })) === 0, 'Nothing was written to the platform database or to the default shop');
    assert((await api('GET', '/products?shopId=all', { token: superToken })).status === 403, 'The legacy "all" sentinel selects no shop (tenant endpoints still fail closed)');

    // ---------- 9. Provisioning
    console.log('\n[9] Legitimate shop provisioning still works and is the only way to create a tenant database...');
    const preD = await inventory();
    assert(!JSON.parse(preD).names.includes(dbOf(D)), 'Shop D has no database before provisioning');
    assert((await mkShop(D, 'tc_d@example.test', pw.d, 'TC Shop D')) === 201, 'The Super Admin provisions shop D');
    const postD = JSON.parse(await inventoryAfterSettling());
    assert(postD.names.includes(dbOf(D)) && postD.collections[dbOf(D)].includes('settings') && postD.collections[dbOf(D)].includes('products'), 'Provisioning created shop D\'s database and collections');
    const tokenD = await login('tc_d@example.test', pw.d);
    assert((await api('GET', '/products', { token: tokenD })).status === 200, 'The new shop\'s admin can use the shop immediately (registry refreshed)');
    assert((await api('POST', '/products', { token: tokenD, body: item('TC Item D') })).status === 201 && (await count(dbOf(D), 'products', { name: 'TC Item D' })) === 1, 'The new shop can write its own data');
    assert((await names(tokenA, '/products')).every((n) => !n.includes('TC Item D')), 'Existing shops do not see the new shop\'s data');

    // ---------- 10. Public menu
    console.log('\n[10] Public menu endpoint...');
    const menu = await api('GET', `/public/shops/${B}/menu`);
    assert(menu.status === 200 && menu.json?.success === true, 'Public menu for an existing active shop returns HTTP 200 without authentication');
    const menuNames = (menu.json?.data || []).map((p) => p.name);
    assert(menuNames.includes('TC Item B') && menuNames.includes('TC Hidden B') && !menuNames.some((n) => /TC Item A|TC Item C|TC Item D/.test(n)), 'The menu contains exactly shop B\'s items');
    const hidden = (menu.json?.data || []).find((p) => p.name === 'TC Hidden B');
    assert(hidden && hidden.isAvailable === false, 'Availability is exposed (unavailable item flagged)');
    const allowedItemKeys = ['id', 'name', 'price', 'category', 'description', 'image', 'isAvailable', 'dietaryTags'];
    assert((menu.json?.data || []).every((p) => Object.keys(p).sort().join() === [...allowedItemKeys].sort().join()), `Every menu item has exactly the allowlisted fields (${allowedItemKeys.join(', ')})`);
    // Step 8.4.1 corrections: receipt settings are not public-disclosure consent, so the public shop block carries no contact details
    const allowedShopKeys = ['id', 'name', 'logoUrl'];
    assert(Object.keys(menu.json?.shop || {}).sort().join() === [...allowedShopKeys].sort().join(), `The shop block has exactly the approved fields (${allowedShopKeys.join(', ')}) and no contact details`);
    const forbiddenKeys = ['cost', 'stockQuantity', 'stockHistory', 'sku', 'hsn', 'supplier', 'tenantId', 'recipe', 'email', 'gstin', 'mrp', 'saleGst', 'purchaseGst', 'reorderPoint', 'lowStockAlert', 'variants', 'modifiers', '__v', '_id', 'address', 'phone', 'showAddress', 'showPhone', 'receiptFooter', 'gstEnabled'];
    const bodyKeys = new Set();
    JSON.stringify(menu.json, (k, v) => (bodyKeys.add(k), v));
    assert(forbiddenKeys.every((k) => !bodyKeys.has(k)), 'No cost, stock, SKU/HSN, tax, supplier, recipe, e-mail, GSTIN, tenant or raw database field is exposed');
    assert(!/SKU-|\b41\b/.test(JSON.stringify(menu.json?.data)), 'Sensitive values (SKU, cost) are absent from the menu payload');
    const uniform = [await api('GET', `/public/shops/${ghost}/menu`), await api('GET', '/public/shops/platform_master/menu'), await api('GET', '/public/shops/a/menu'), await api('GET', `/public/shops/${encodeURIComponent('x'.repeat(90))}/menu`)];
    const bodies = new Set(uniform.map((r) => r.text));
    assert(uniform.every((r) => r.status === 404) && bodies.size === 1, 'Unknown, reserved and malformed shop ids all give the same uniform 404');
    assert((await api('GET', '/public/menu')).status === 404 && (await api('GET', '/public/shops//menu')).status === 404, 'There is no default-shop fallback: a missing shop id is a 404');
    assert((await api('GET', `/public/shops/${B.toUpperCase()}/menu`)).status === 200, 'The public shop identifier is case-insensitive');
    const hdrSpoof = await api('GET', `/public/shops/${B}/menu?shopId=${A}`, { headers: { 'x-tenant-id': A } });
    assert(hdrSpoof.status === 200 && (hdrSpoof.json?.data || []).every((p) => !/TC Item A/.test(p.name)), 'Headers and query on the public endpoint cannot redirect it to another shop');
    assert((await api('PUT', `/public/shops/${B}/menu`, { body: {} })).status === 404 && (await api('POST', `/public/shops/${B}/menu`, { body: item('x') })).status === 404, 'The public endpoint is read-only (no write verbs)');
    // inactive shop
    assert((await api('PATCH', `/superadmin/shops/${(await api('GET', '/superadmin/shops', { token: superToken })).json.data.find((s) => s.shopId === C)._id || C}/status`, { token: superToken, body: { status: 'inactive' } })).status === 200, 'Fixture: shop C is deactivated');
    const inactive = await api('GET', `/public/shops/${C}/menu`);
    assert(inactive.status === 404 && inactive.text === uniform[0].text, 'An inactive shop\'s menu is refused with the same uniform 404');

    // ---------- 11. Public requests are read-only
    console.log('\n[11] Public requests perform no tenant writes...');
    const snap = async () => JSON.stringify({ inv: await inventory(), logsA: await count(dbOf(A), 'activitylogs'), logsB: await count(dbOf(B), 'activitylogs'), logsD: await count(dbOf(D), 'activitylogs'), plat: await count('platform_master', 'activitylogs'), setB: await count(dbOf(B), 'settings'), setD: await count(dbOf(D), 'settings'), prodB: await count(dbOf(B), 'products'), prodD: await count(dbOf(D), 'products') });
    const pubBefore = await snap();
    for (let i = 0; i < 20; i += 1) {
      await api('GET', `/public/shops/${B}/menu`);
      await api('GET', `/public/shops/${D}/menu`);
      await api('GET', `/public/shops/${ghost}/menu`);
    }
    await sleep(1000);
    assert((await snap()) === pubBefore, 'After 60 public requests: no database, collection, settings document, product or audit record changed');

    // ---------- 12. Internal endpoints: matrix of legitimate staff access
    console.log('\n[12] Legitimate staff keep the access their role needs...');
    const status = async (token, route) => (await api('GET', route, { token })).status;
    const matrix = {
      cashier: { '/products': 200, '/tables': 200, '/settings': 200, '/master/all': 200, '/recipes': 200, '/products/inventory': 403, '/products/transactions': 403 },
      waiter: { '/products': 200, '/tables': 200, '/settings': 200, '/master/all': 200, '/products/inventory': 403 },
      kitchen: { '/products': 200, '/tables': 200, '/settings': 200, '/products/inventory': 403 },
      manager: { '/products': 200, '/tables': 200, '/settings': 200, '/products/inventory': 200, '/products/transactions': 200, '/recipes': 200 },
      inventory: { '/products': 200, '/products/inventory': 200, '/products/transactions': 200, '/settings': 200 },
    };
    for (const [role, routes] of Object.entries(matrix)) {
      const got = {};
      for (const route of Object.keys(routes)) got[route] = await status(staff[role], route);
      assert(JSON.stringify(got) === JSON.stringify(routes), `${role}: ${Object.entries(got).map(([r, s]) => `${r}=${s}`).join(' ')}`);
    }
    assert((await status(tokenA, '/products/inventory')) === 200 && (await status(tokenA, '/products/transactions')) === 200, 'Shop admin reads inventory and transactions');

    // ---------- 13. Concurrency
    console.log('\n[13] Concurrent requests from separate tenants do not leak context...');
    const jobs = [];
    const expectations = [];
    for (let i = 0; i < 24; i += 1) {
      jobs.push(api('GET', '/products', { token: tokenA }).then((r) => expectations.push(['A', (r.json?.data || []).map((p) => p.name)])));
      jobs.push(api('GET', '/products', { token: tokenB }).then((r) => expectations.push(['B', (r.json?.data || []).map((p) => p.name)])));
      jobs.push(api('GET', `/products?shopId=${B}`, { token: superToken }).then((r) => expectations.push(['B', (r.json?.data || []).map((p) => p.name)])));
      jobs.push(api('GET', '/products', { token: staff.cashier, headers: { 'x-tenant-id': B } }).then((r) => expectations.push(['A', (r.json?.data || []).map((p) => p.name)])));
      jobs.push(api('GET', `/public/shops/${B}/menu`).then((r) => expectations.push(['B', (r.json?.data || []).map((p) => p.name)])));
      jobs.push(api('POST', '/products', { token: i % 2 ? tokenA : tokenB, body: item(`TC Concurrent ${i % 2 ? 'A' : 'B'} ${i}`) }));
    }
    await Promise.all(jobs);
    const mixedUp = expectations.filter(([shop, list]) => (shop === 'A' ? list.some((n) => /TC Item B|TC Concurrent B/.test(n)) : list.some((n) => /TC Item A|TC Concurrent A/.test(n))));
    assert(expectations.length === 24 * 5 && mixedUp.length === 0, `${expectations.length} interleaved reads across tenants returned only their own tenant's records`);
    assert((await count(dbOf(A), 'products', { name: /^TC Concurrent A/ })) === 12 && (await count(dbOf(B), 'products', { name: /^TC Concurrent B/ })) === 12, 'Interleaved writes landed in the correct tenant databases (12 each)');
    assert((await count(dbOf(A), 'products', { name: /^TC Concurrent B/ })) === 0 && (await count(dbOf(B), 'products', { name: /^TC Concurrent A/ })) === 0, 'No concurrent write crossed tenants');

    // ---------- 14. Socket.IO tenant rooms over the real WebSocket transport
    console.log('\n[14] Socket.IO tenant isolation (WebSocket transport)...');
    const meA = (await api('GET', '/auth/me', { token: tokenA })).json.user;
    const meB = (await api('GET', '/auth/me', { token: tokenB })).json.user;
    const wsA = await wsConnect(tokenA);
    const wsB = await wsConnect(tokenB);
    assert(wsA.connected && wsB.connected, 'Legitimate admins of two shops connect over WebSocket');
    const roomA = getTenantRoomName(meA.tenantId);
    const roomB = getTenantRoomName(meB.tenantId);
    assert(JSON.stringify(roomsOfUser(meA.id)) === JSON.stringify([roomA]) && JSON.stringify(roomsOfUser(meB.id)) === JSON.stringify([roomB]), 'Each socket is placed only in its own shop\'s room');
    wsA.send('42["join","' + roomB + '"]');
    wsA.send('42["tenant:join",{"tenantId":"' + B + '"}]');
    wsA.send('42["subscribe","' + roomB + '"]');
    await sleep(400);
    assert(JSON.stringify(roomsOfUser(meA.id)) === JSON.stringify([roomA]), 'Client attempts to join another shop\'s room are refused (rooms unchanged)');
    assert(wsA.events.some((e) => e[0] === 'realtime:error'), 'The server answered the join attempts with realtime:error');
    emitToTenant(B, 'menu:itemUpdated', { probe: 'for-B-only' });
    await sleep(400);
    assert(wsB.events.some((e) => e[1]?.probe === 'for-B-only') && !wsA.events.some((e) => e[1]?.probe === 'for-B-only'), 'An event emitted for shop B reaches shop B\'s socket and not shop A\'s');
    for (const t of [undefined, 'local_dev_admin_1234', signAuthToken({ id: '64b7f0c2a1b2c3d4e5f60718', email: 'ghost@example.test', role: 'admin', tenantId: B, sessionId: 'sess_forgedfixture02' }), signAuthToken({ id: 'manager_counter', email: 'counter@nexpos.pos', role: 'admin', tenantId: B, sessionId: 'sess_forgedfixture03' })]) {
      const w = await wsConnect(t);
      assert(!w.connected && /Unauthorized/.test(w.error || ''), `WebSocket handshake is refused for ${t === undefined ? 'no token' : t.length < 30 ? 'a demo token' : 'a token without a live user / legacy identity'}`);
      w.close();
    }
    // a deactivated shop's users lose realtime access
    const tokenCLive = tokenC; // shop C was deactivated above
    const wsC = await wsConnect(tokenCLive);
    assert(!wsC.connected && /Unauthorized|Forbidden/.test(wsC.error || ''), 'A user of a deactivated shop is refused at the WebSocket handshake');
    assert((await api('GET', '/products', { token: tokenCLive })).status === 403, 'A user of a deactivated shop is refused over HTTP (403)');
    wsA.close();
    wsB.close();

    // ---------- 15. Sandbox
    console.log('\n[15] Sandbox integrity...');
    assert(!warnings.some((w) => w.includes('AUDIT_LOG_ERROR')), 'No [AUDIT_LOG_ERROR] warning was emitted');
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');

    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> TENANT CONTEXT CHECKS PASSED <<<' : '>>> SOME TENANT CONTEXT CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Tenant context harness error:', err);
  process.exit(1);
});
