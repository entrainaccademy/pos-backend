// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import mongoose from 'mongoose';
import app from '../src/server.js';
import { activityLogSchema } from '../src/models/ActivityLog.js';
import { MasterUser } from '../src/models/User.js';
import { PERMISSIONS, ROLE_DEFAULT_PERMISSIONS, resolveUserPermissions } from '../src/config/permissions.js';
import { getTenantDb } from '../src/config/tenantDbManager.js';

const TEST_PORT = 5009;
const BASE_URL = `http://localhost:${TEST_PORT}/api`;
const DEFAULT_TENANT = 'shop_laban_01';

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
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* no body */
  }
  return { status: res.status, json };
};
const login = async (email, password) => (await api('POST', '/auth/login', { body: { email, password } })).json?.token;

const platformDb = () => mongoose.connection.useDb('platform_master', { useCache: true });
const tenantDb = (id) => getTenantDb(id);
const logs = async (db, filter = {}) => db.collection('activitylogs').find(filter).toArray();

// logActivity swallows write failures and only warns; capture them
const warnings = [];
const realWarn = console.warn;
console.warn = (...args) => {
  warnings.push(args.map(String).join(' '));
  realWarn(...args);
};

async function run() {
  console.log('\n=== ACTIVITY LOG ROLE (STOREKEEPER) VERIFICATION ===');
  await prepareIsolatedRun();
  const server = app.listen(TEST_PORT);
  await new Promise((resolve) => server.once('listening', resolve));

  const pw = { granted: 'Keep#Unique6601', denied: 'KeepDef#Unique6603', shopB: 'ShopB#Unique6604', keepB: 'KeepB#Unique6602' };

  try {
    // 1. Schema vs User model
    console.log('\n[1] ActivityLog userRole enum vs User model roles...');
    const userRoles = MasterUser.schema.path('role').enumValues;
    const logRoles = activityLogSchema.path('userRole').enumValues;
    const missing = userRoles.filter((r) => !logRoles.includes(r));
    assert(missing.length === 0, `Every User role is accepted by ActivityLog (missing: ${missing.join(', ') || 'none'})`);
    assert(logRoles.filter((r) => !userRoles.includes(r)).join(',') === 'system', 'The only extra ActivityLog role is the internal "system" actor');
    const previous = ['superadmin', 'shopadmin', 'admin', 'manager', 'cashier', 'waiter', 'kitchen', 'accountant', 'inventory', 'staff', 'system'];
    assert(previous.every((r) => logRoles.includes(r)), 'All 11 previously valid ActivityLog roles are preserved');
    assert(logRoles.length === previous.length + 1 && logRoles.includes('storekeeper'), 'storekeeper is the one added value');
    const Probe = mongoose.models.ActivityLogRoleProbe || mongoose.model('ActivityLogRoleProbe', activityLogSchema);
    const valid = (userRole) => !new Probe({ userName: 'x', action: 'A', resource: 'R', userRole }).validateSync();
    assert(valid('storekeeper'), 'Schema accepts userRole "storekeeper"');
    assert(logRoles.every(valid), 'Schema accepts every enum role');
    assert(['owner', 'Storekeeper', 'STOREKEEPER', 'root', 'store-keeper', ' '].every((r) => !valid(r)), 'Schema still rejects invalid or differently-cased roles');
    const originalRoles = previous;
    assert(!originalRoles.includes('storekeeper'), 'Negative control: the pre-fix enum (11 roles) would reject "storekeeper"');

    // 2. Permissions of storekeeper are unchanged by this step
    console.log('\n[2] Storekeeper permission model is untouched...');
    assert(ROLE_DEFAULT_PERMISSIONS.storekeeper === undefined, 'No default permission set is defined for storekeeper');
    assert(resolveUserPermissions({ role: 'storekeeper' }).length === 0, 'A storekeeper with no custom grants has zero permissions');
    assert(JSON.stringify(resolveUserPermissions({ role: 'storekeeper', permissions: { permissionList: [PERMISSIONS.STOCK_MANAGE] } })) === JSON.stringify([PERMISSIONS.STOCK_MANAGE]), 'An explicit grant adds only that permission');

    // 3. Storekeeper action persists a log
    console.log('\n[3] Storekeeper action persists an ActivityLog record...');
    const adminToken = await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD);
    const productRes = await api('POST', '/products', { token: adminToken, body: { name: 'Storekeeper Test Item A', category: 'Dessert', price: 100, description: 'x', icon: '🍨', isAvailable: true, stockQuantity: 20, trackStock: true } });
    assert(productRes.status === 201, 'Shop A admin creates a tracked-stock product');
    const productA = productRes.json?.data;

    const grantedEmail = `keeper_granted_${Date.now()}@example.test`;
    const grantedRes = await api('POST', '/users', { token: adminToken, body: { name: 'Keeper Granted', email: grantedEmail, password: pw.granted, role: 'storekeeper', permissions: { permissionList: [PERMISSIONS.STOCK_MANAGE] } } });
    assert(grantedRes.status === 201 && grantedRes.json?.data?.role === 'storekeeper', 'Admin creates a storekeeper with an explicit stock:manage grant (existing mechanism)');
    const keeperId = String(grantedRes.json?.data?._id);
    const keeperToken = await login(grantedEmail, pw.granted);
    assert(!!keeperToken, 'Storekeeper logs in');

    const adjust = await api('POST', `/products/${productA._id}/adjust-stock`, { token: keeperToken, body: { adjustmentType: 'added', quantity: 5, reason: 'storekeeper restock', staff: 'Keeper Granted' } });
    assert(adjust.status === 200 && adjust.json?.data?.stockQuantity === 25, 'Authorized storekeeper adjusts stock (20 -> 25)');
    const stockLogsA = await logs(tenantDb(DEFAULT_TENANT), { action: 'STOCK_ADJUSTED', userRole: 'storekeeper' });
    assert(stockLogsA.length === 1, 'STOCK_ADJUSTED log by the storekeeper was persisted');
    const entry = stockLogsA[0] || {};
    assert(entry.userRole === 'storekeeper' && entry.userName === 'Keeper Granted' && entry.userId === keeperId, 'Log carries the storekeeper role, name and user id');
    assert(entry.tenantId === DEFAULT_TENANT && entry.outcome === 'SUCCESS' && entry.resource === 'Product', 'Log carries the correct tenant, outcome and resource');
    const loginLogs = (await logs(platformDb(), { action: 'LOGIN_SUCCESS', userRole: 'storekeeper' })).filter((d) => d.details.includes(grantedEmail));
    assert(loginLogs.length === 1 && loginLogs[0].tenantId === DEFAULT_TENANT, "The storekeeper's own LOGIN_SUCCESS record is persisted with the correct tenant");

    // 4. Permissions do not expand
    console.log('\n[4] Storekeepers gain no additional permissions...');
    const deniedEmail = `keeper_default_${Date.now()}@example.test`;
    assert((await api('POST', '/users', { token: adminToken, body: { name: 'Keeper Default', email: deniedEmail, password: pw.denied, role: 'storekeeper' } })).status === 201, 'Admin creates a storekeeper with no grants');
    const deniedToken = await login(deniedEmail, pw.denied);
    const adjustDenied = await api('POST', `/products/${productA._id}/adjust-stock`, { token: deniedToken, body: { adjustmentType: 'added', quantity: 1, reason: 'should be refused', staff: 'x' } });
    assert(adjustDenied.status === 403, 'Storekeeper without a grant is refused stock adjustment (HTTP 403)');
    assert((await api('GET', '/users', { token: deniedToken })).status === 403, 'Storekeeper without a grant cannot list users (HTTP 403)');
    assert((await api('POST', '/products', { token: keeperToken, body: { name: 'Nope', category: 'Dessert', price: 1 } })).status === 403, 'Granted storekeeper (stock:manage only) cannot create products (HTTP 403)');
    assert((await api('POST', '/users', { token: keeperToken, body: { name: 'N', email: 'n@example.test', password: 'Nope#123456', role: 'cashier' } })).status === 403, 'Granted storekeeper cannot create users (HTTP 403)');
    assert((await api('PUT', '/settings', { token: keeperToken, body: { businessName: 'Hacked' } })).status === 403, 'Granted storekeeper cannot change settings (HTTP 403)');
    assert((await api('GET', '/superadmin/stats', { token: keeperToken })).status === 403, 'Storekeeper is blocked from platform routes (HTTP 403)');
    const selfGrant = await api('PUT', `/users/${keeperId}`, { token: keeperToken, body: { permissions: { permissionList: [PERMISSIONS.USERS_MANAGE] } } });
    assert(selfGrant.status === 403, 'Storekeeper cannot grant itself permissions (HTTP 403)');
    assert((await logs(tenantDb(DEFAULT_TENANT), { action: 'STOCK_ADJUSTED', userRole: 'storekeeper' })).length === 1, 'Refused actions created no stock-adjustment log');

    // 5. Tenant isolation
    console.log('\n[5] Storekeeper logs and access stay inside their tenant...');
    const superToken = await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD);
    const shopB = { shopId: `shop_keep_b_${Date.now()}`, adminEmail: `keep_b_${Date.now()}@example.test` };
    assert(
      (await api('POST', '/superadmin/shops', { token: superToken, body: { shopId: shopB.shopId, name: 'Storekeeper Shop B', branch: 'B', phone: '+91 90000 00002', email: shopB.adminEmail, plan: 'Enterprise', adminName: 'Shop B Admin', adminEmail: shopB.adminEmail, adminPassword: pw.shopB } })).status === 201,
      'Shop B provisioned'
    );
    const tokenB = await login(shopB.adminEmail, pw.shopB);
    const productB = (await api('POST', '/products', { token: tokenB, body: { name: 'Storekeeper Test Item B', category: 'Dessert', price: 100, description: 'x', icon: '🍨', isAvailable: true, stockQuantity: 30, trackStock: true } })).json?.data;
    const keeperBEmail = `keeper_b_${Date.now()}@example.test`;
    assert((await api('POST', '/users', { token: tokenB, body: { name: 'Keeper B', email: keeperBEmail, password: pw.keepB, role: 'storekeeper', permissions: { permissionList: [PERMISSIONS.STOCK_MANAGE] } } })).status === 201, 'Shop B admin creates its storekeeper');
    const keeperBToken = await login(keeperBEmail, pw.keepB);
    assert((await api('POST', `/products/${productB._id}/adjust-stock`, { token: keeperBToken, body: { adjustmentType: 'added', quantity: 7, reason: 'B restock', staff: 'Keeper B' } })).status === 200, 'Shop B storekeeper adjusts Shop B stock');
    const stockLogsB = await logs(tenantDb(shopB.shopId), { action: 'STOCK_ADJUSTED', userRole: 'storekeeper' });
    assert(stockLogsB.length === 1 && stockLogsB[0].tenantId === shopB.shopId && stockLogsB[0].userName === 'Keeper B', "Shop B's storekeeper log is stored in Shop B with Shop B's tenantId");
    const stockLogsA2 = await logs(tenantDb(DEFAULT_TENANT), { action: 'STOCK_ADJUSTED', userRole: 'storekeeper' });
    assert(stockLogsA2.length === 1 && stockLogsA2[0].userName === 'Keeper Granted', "Shop A still holds only its own storekeeper log");
    assert((await logs(platformDb(), { action: 'STOCK_ADJUSTED' })).length === 0, 'No tenant storekeeper log leaked into the platform database');
    const crossTenant = await api('POST', `/products/${productB._id}/adjust-stock`, { token: keeperToken, headers: { 'x-tenant-id': shopB.shopId }, body: { adjustmentType: 'added', quantity: 99, reason: 'cross-tenant attempt', staff: 'x' } });
    assert(crossTenant.status !== 200, `Shop A storekeeper cannot adjust Shop B stock, even with a spoofed tenant header (HTTP ${crossTenant.status})`);
    const bStock = (await tenantDb(shopB.shopId).collection('products').findOne({ name: 'Storekeeper Test Item B' }))?.stockQuantity;
    assert(bStock === 37, `Shop B stock is exactly its own adjustment (30 + 7 = ${bStock})`);

    // 6. Existing roles still log
    console.log('\n[6] Existing roles still log; no sensitive data...');
    const aLogs = await logs(tenantDb(DEFAULT_TENANT));
    assert(aLogs.some((d) => d.userRole === 'shopadmin' && d.action === 'USER_CREATED' && d.outcome === 'SUCCESS'), 'shopadmin actions still log (USER_CREATED)');
    assert((await logs(platformDb())).some((d) => d.userRole === 'superadmin'), 'superadmin actions still log (platform scope)');
    const everything = [...aLogs, ...(await logs(tenantDb(shopB.shopId))), ...(await logs(platformDb()))];
    const dump = JSON.stringify(everything);
    assert(everything.length >= 10, `Inspected ${everything.length} activity log records`);
    for (const [name, value] of Object.entries({ ...pw, adminPassword: process.env.ADMIN_INITIAL_PASSWORD, superAdminPassword: process.env.POS_TEST_SUPER_ADMIN_PASSWORD })) {
      assert(!dump.includes(value), `Log records never contain the ${name} password`);
    }
    assert(!/eyJ[A-Za-z0-9_-]{10,}\./.test(dump), 'Log records contain no JWT-shaped token');
    assert(!everything.some((d) => Object.keys(d.metadata || {}).some((k) => /^(password|token|pin|currentPassword|newPassword)$/i.test(k))), 'No log record carries a password/token/pin metadata field');

    // 7. No write errors
    console.log('\n[7] Audit-log write errors and sandbox integrity...');
    assert(!warnings.some((w) => w.includes('AUDIT_LOG_ERROR')), 'No [AUDIT_LOG_ERROR] warning was emitted during any scenario');
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');

    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> STOREKEEPER ACTIVITY LOG CHECKS PASSED <<<' : '>>> SOME STOREKEEPER ACTIVITY LOG CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    server.close();
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('ActivityLog role harness error:', err);
  process.exit(1);
});
