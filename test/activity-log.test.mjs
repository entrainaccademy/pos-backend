// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import app from '../src/server.js';
import { activityLogSchema } from '../src/models/ActivityLog.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';
import { getTenantDb } from '../src/config/tenantDbManager.js';

const TEST_PORT = 5008;
const BASE_URL = `http://localhost:${TEST_PORT}/api`;
const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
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

const api = async (method, route, { token, body } = {}) => {
  const res = await fetch(`${BASE_URL}${route}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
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

const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

// Capture audit-log write failures (logActivity swallows them and only warns)
const warnings = [];
const realWarn = console.warn;
console.warn = (...args) => {
  warnings.push(args.map(String).join(' '));
  realWarn(...args);
};

const FAILING_TRANSPORT = async () => ({ success: false, error: 'simulated provider failure' });
const OK_TRANSPORT = async () => ({ success: true, messageId: 'test-outbox' });

async function run() {
  console.log('\n=== ACTIVITY LOG FAILURE-PATH VERIFICATION ===');
  await prepareIsolatedRun();
  const server = app.listen(TEST_PORT);
  await new Promise((resolve) => server.once('listening', resolve));

  const secrets = {
    welcomePassword: 'Wlc#Unique7731',
    shopBPassword: 'ShopB#Unique5519',
    shopBUserPassword: 'UserB#Unique2284',
  };

  try {
    // 1. Static guard + schema preserved
    console.log('\n[1] Schema is preserved and every outcome literal in the source is valid...');
    const enumValues = activityLogSchema.path('outcome').enumValues;
    assert(JSON.stringify(enumValues) === JSON.stringify(['SUCCESS', 'FAILURE', 'DENIED']), 'ActivityLog outcome enum is unchanged: SUCCESS, FAILURE, DENIED');
    const literalRe = /\boutcome\s*:\s*'([^']+)'/g;
    const used = [];
    for (const file of walk(SRC_ROOT).filter((f) => f.endsWith('.js'))) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(literalRe)) used.push({ file: path.relative(SRC_ROOT, file), value: m[1] });
    }
    const invalid = used.filter((u) => !enumValues.includes(u.value));
    assert(used.length >= 8, `Found ${used.length} outcome literals in src/`);
    assert(invalid.length === 0, `No invalid outcome literal remains in src/ (${invalid.map((i) => `${i.file}:${i.value}`).join(', ') || 'none'})`);
    const Probe = mongoose.models.ActivityLogSchemaProbe || mongoose.model('ActivityLogSchemaProbe', activityLogSchema);
    const base = { userName: 'x', action: 'A', resource: 'R' };
    assert(!!new Probe({ ...base, outcome: 'FAILED' }).validateSync(), 'Schema still rejects the invalid value "FAILED"');
    assert(!new Probe({ ...base, outcome: 'FAILURE' }).validateSync(), 'Schema accepts "FAILURE"');

    // 2. Failure paths (email delivery fails) -> logs must persist with outcome FAILURE
    console.log('\n[2] Email-delivery failure paths persist valid logs...');
    setCustomEmailTransport(FAILING_TRANSPORT);
    const adminToken = await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD);
    const superToken = await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD);
    assert(!!adminToken && !!superToken, 'Shop admin and super admin authenticate');

    const welcomeEmail = `welcome_fail_${Date.now()}@example.test`;
    const createWelcome = await api('POST', '/users', { token: adminToken, body: { name: 'Welcome Fail User', email: welcomeEmail, password: secrets.welcomePassword, role: 'cashier' } });
    assert(createWelcome.status === 201, 'User creation still succeeds when the welcome email fails (HTTP 201)');
    const welcomeLogs = await logs(tenantDb(DEFAULT_TENANT), { action: 'USER_WELCOME_EMAIL_FAILED' });
    assert(welcomeLogs.length === 1, 'USER_WELCOME_EMAIL_FAILED log was persisted');
    assert(welcomeLogs[0]?.outcome === 'FAILURE', 'Welcome-email failure log has outcome FAILURE');
    assert(welcomeLogs[0]?.tenantId === DEFAULT_TENANT && welcomeLogs[0]?.targetName === 'Welcome Fail User', 'Welcome-email failure log is scoped to the creating shop');

    const activationEmail = `activation_fail_${Date.now()}@example.test`;
    const createActivation = await api('POST', '/users', { token: adminToken, body: { name: 'Activation Fail User', email: activationEmail, role: 'cashier' } });
    assert(createActivation.status === 201, 'User creation without a password still succeeds when the activation email fails (HTTP 201)');
    const activationLogs = await logs(tenantDb(DEFAULT_TENANT), { action: 'USER_ACTIVATION_EMAIL_FAILED' });
    assert(activationLogs.length === 1 && activationLogs[0].outcome === 'FAILURE', 'USER_ACTIVATION_EMAIL_FAILED log persisted with outcome FAILURE');
    assert(activationLogs[0]?.tenantId === DEFAULT_TENANT, 'Activation-email failure log is scoped to the creating shop');

    const shopB = { shopId: `shop_log_b_${Date.now()}`, adminEmail: `log_b_${Date.now()}@example.test` };
    const createShop = await api('POST', '/superadmin/shops', {
      token: superToken,
      body: { shopId: shopB.shopId, name: 'ActivityLog Shop B', branch: 'B', phone: '+91 90000 00001', email: shopB.adminEmail, plan: 'Enterprise', adminName: 'Shop B Admin', adminEmail: shopB.adminEmail, adminPassword: secrets.shopBPassword },
    });
    assert(createShop.status === 201, 'Shop provisioning still succeeds when the registration email fails (HTTP 201)');
    const shopLogs = await logs(platformDb(), { action: 'SHOP_REGISTRATION_EMAIL_FAILED' });
    assert(shopLogs.length === 1 && shopLogs[0].outcome === 'FAILURE', 'SHOP_REGISTRATION_EMAIL_FAILED log persisted with outcome FAILURE');
    assert(shopLogs[0]?.tenantId === null && shopLogs[0]?.targetId === shopB.shopId, 'Shop-registration failure is a platform-scope log (no tenant) targeting the new shop');
    assert((await logs(tenantDb(DEFAULT_TENANT), { action: 'SHOP_REGISTRATION_EMAIL_FAILED' })).length === 0, 'Platform-scope log is not written into the default shop');

    // 3. Tenant isolation of the failure logs
    console.log('\n[3] Failure logs stay inside their own tenant...');
    const tokenB = await login(shopB.adminEmail, secrets.shopBPassword);
    assert(!!tokenB, 'Shop B admin authenticates');
    const userBEmail = `b_user_fail_${Date.now()}@example.test`;
    const createB = await api('POST', '/users', { token: tokenB, body: { name: 'Shop B Fail User', email: userBEmail, password: secrets.shopBUserPassword, role: 'cashier' } });
    assert(createB.status === 201, 'Shop B user creation succeeds with a failing email');
    const bLogs = await logs(tenantDb(shopB.shopId), { action: 'USER_WELCOME_EMAIL_FAILED' });
    assert(bLogs.length === 1 && bLogs[0].tenantId === shopB.shopId && bLogs[0].outcome === 'FAILURE', 'Shop B failure log is stored in Shop B with its own tenantId');
    const aAfter = await logs(tenantDb(DEFAULT_TENANT), { action: 'USER_WELCOME_EMAIL_FAILED' });
    assert(aAfter.length === 1 && aAfter[0].targetName === 'Welcome Fail User', 'Shop A still holds only its own failure log');
    assert((await logs(platformDb(), { action: 'USER_WELCOME_EMAIL_FAILED' })).length === 0, 'No tenant failure log leaked into the platform database');

    // 4. Success and denied paths still log
    console.log('\n[4] Successful and denied activity logging still works...');
    setCustomEmailTransport(OK_TRANSPORT);
    const okEmail = `welcome_ok_${Date.now()}@example.test`;
    assert((await api('POST', '/users', { token: adminToken, body: { name: 'Welcome Ok User', email: okEmail, password: secrets.welcomePassword, role: 'cashier' } })).status === 201, 'User creation with a working email succeeds');
    const sent = await logs(tenantDb(DEFAULT_TENANT), { action: 'USER_WELCOME_EMAIL_SENT' });
    assert(sent.length === 1 && sent[0].outcome === 'SUCCESS', 'USER_WELCOME_EMAIL_SENT is logged with outcome SUCCESS');
    assert((await logs(tenantDb(DEFAULT_TENANT), { action: 'USER_CREATED' })).length >= 3, 'USER_CREATED success logs are still written');

    const badLogin = await api('POST', '/auth/login', { body: { email: process.env.ADMIN_EMAIL, password: 'Definitely-Wrong-Pass-1' } });
    assert(badLogin.status === 401, 'Failed login still returns HTTP 401 with the same response');
    const denied = [
      ...(await logs(tenantDb(DEFAULT_TENANT), { action: 'LOGIN_FAILED' })),
      ...(await logs(platformDb(), { action: 'LOGIN_FAILED' })),
    ];
    assert(denied.length >= 1 && denied.every((d) => d.outcome === 'DENIED'), `Failed-login attempts are logged with outcome DENIED (${denied.length} record(s))`);
    // Login requests are unauthenticated, so they carry no tenant context and are stored in the platform database
    // (existing behaviour, reported separately); the record itself still names the right tenant.
    const successInTenant = await logs(tenantDb(DEFAULT_TENANT), { action: 'LOGIN_SUCCESS' });
    const successInPlatform = await logs(platformDb(), { action: 'LOGIN_SUCCESS' });
    const successAll = [...successInTenant, ...successInPlatform];
    assert(successAll.length >= 1 && successAll.every((d) => d.outcome === 'SUCCESS'), `LOGIN_SUCCESS is still logged with outcome SUCCESS (${successAll.length} record(s))`);
    assert(successAll.filter((d) => d.userName && d.details.includes(process.env.ADMIN_EMAIL)).every((d) => d.tenantId === DEFAULT_TENANT), 'LOGIN_SUCCESS records for the shop admin carry the correct tenantId');
    console.log(`  INFO: login records are stored in the ${successInPlatform.length ? 'platform' : 'tenant'} database (tenant DB: ${successInTenant.length}, platform DB: ${successInPlatform.length})`);

    // 5. No credentials in any log, in any scope
    console.log('\n[5] No sensitive data in activity logs...');
    const everything = [...(await logs(tenantDb(DEFAULT_TENANT))), ...(await logs(tenantDb(shopB.shopId))), ...(await logs(platformDb()))];
    const dump = JSON.stringify(everything);
    assert(everything.length >= 10, `Inspected ${everything.length} activity log records across both shops and the platform`);
    for (const [name, value] of Object.entries({ ...secrets, adminPassword: process.env.ADMIN_INITIAL_PASSWORD, superAdminPassword: process.env.POS_TEST_SUPER_ADMIN_PASSWORD, wrongLoginPassword: 'Definitely-Wrong-Pass-1' })) {
      assert(!dump.includes(value), `Log records never contain the ${name}`);
    }
    assert(!/eyJ[A-Za-z0-9_-]{10,}\./.test(dump), 'Log records contain no JWT-shaped token');
    const sensitiveKey = everything.find((d) => Object.keys(d.metadata || {}).some((k) => /^(password|token|pin|currentPassword|newPassword)$/i.test(k)));
    assert(!sensitiveKey, 'No log record carries a password/token/pin metadata field');

    // 6. No audit-log write errors anywhere in the run
    console.log('\n[6] Audit-log write errors and sandbox integrity...');
    assert(!warnings.some((w) => w.includes('AUDIT_LOG_ERROR')), 'No [AUDIT_LOG_ERROR] warning was emitted during any scenario');
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');

    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> ACTIVITY LOG CHECKS PASSED <<<' : '>>> SOME ACTIVITY LOG CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    server.close();
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('ActivityLog harness error:', err);
  process.exit(1);
});
