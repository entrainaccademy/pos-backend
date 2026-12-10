// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun, verifyDatabaseIdentity } from './support/harness.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import app from '../src/server.js';
import { sendEmail } from '../src/services/emailService.js';
import { getTenantDb } from '../src/config/tenantDbManager.js';

const TEST_PORT = 5007;
const BASE_URL = `http://localhost:${TEST_PORT}/api`;
const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Values the application used to fall back to / documented as examples; a test run must never use them.
const KNOWN_LEGACY_SECRETS = ['laban_pos_fallback_jwt_secret', 'laban_dessert_pos_super_secret_jwt_key_2026'];

const PROD_LIKE_URI = 'mongodb+srv://prod-user:not-a-real-password@cluster0.example.mongodb.net/platform_master';

let allPassed = true;
const assert = (condition, message) => {
  if (condition) {
    console.log(`  ✓ PASS: ${message}`);
  } else {
    console.error(`  ✗ FAIL: ${message}`);
    allPassed = false;
  }
};

const rejectsWithIsolation = async (label, attempt) => {
  try {
    await isolation.probe(attempt);
    assert(false, `${label} was NOT rejected`);
  } catch (err) {
    const text = `${err?.message || ''} ${err?.cause?.message || ''} ${err?.code || ''} ${err?.cause?.code || ''}`;
    assert(text.includes('TEST ISOLATION') || text.includes('ETESTISOLATION'), `${label} rejected by the sandbox`);
  }
};

const runChild = (args, { cwd = BACKEND_ROOT, env = {} } = {}) =>
  spawnSync(process.execPath, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60000 });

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

async function run() {
  console.log('\n=== TEST ISOLATION & TENANT ISOLATION VERIFICATION ===');
  await prepareIsolatedRun();
  const server = app.listen(TEST_PORT);
  await new Promise((resolve) => server.once('listening', resolve));

  try {
    // 1. Environment
    console.log('\n[1] Environment isolation...');
    assert(process.env.NODE_ENV === 'test', 'NODE_ENV is "test"');
    assert(!process.env.MONGODB_URI, 'No MONGODB_URI exists in the test process');
    assert(!(process.env.RESEND_API_KEY || '').trim(), 'No email provider key exists in the test process');
    assert(
      process.env.JWT_SECRET.length >= 32 && !KNOWN_LEGACY_SECRETS.includes(process.env.JWT_SECRET),
      'JWT secret is a generated test secret, not a legacy/example value'
    );
    const forged = jwt.sign({ id: 'x', role: 'admin', tenantId: 'shop_laban_01' }, KNOWN_LEGACY_SECRETS[0], { expiresIn: '5m' });
    assert((await api('GET', '/auth/me', { token: forged })).status === 401, 'Token signed with the legacy fallback secret is rejected');

    // 2. Database identity
    console.log('\n[2] Database identity...');
    const identity = await verifyDatabaseIdentity();
    assert(identity.port === isolation.mongoPort, `Connected database is the runner's temporary instance (127.0.0.1:${identity.port})`);
    assert(mongoose.connection.host === '127.0.0.1' && Number(mongoose.connection.port) === isolation.mongoPort, 'Mongoose connection targets exactly that host:port');

    // 3. Database rejections
    console.log('\n[3] Rejecting production and unrelated databases...');
    await rejectsWithIsolation('Production-style Atlas (mongodb+srv) connection via createConnection', () => mongoose.createConnection(PROD_LIKE_URI).asPromise());
    await rejectsWithIsolation('Production-style Atlas connection via a fresh Mongoose instance', () => new mongoose.Mongoose().connect(PROD_LIKE_URI));
    await rejectsWithIsolation('Default localhost MongoDB (27017)', () => mongoose.createConnection('mongodb://127.0.0.1:27017/platform_master').asPromise());
    await rejectsWithIsolation('Another localhost port next to the test instance', () => new mongoose.Mongoose().connect(`mongodb://127.0.0.1:${isolation.mongoPort + 1}/platform_master`));
    await rejectsWithIsolation('Raw MongoClient to a production-style URI', () => new mongoose.mongo.MongoClient(PROD_LIKE_URI).connect());
    await rejectsWithIsolation('Raw MongoClient to an unrelated localhost database', () => new mongoose.mongo.MongoClient(`mongodb://127.0.0.1:${isolation.mongoPort + 2}`).connect());
    assert(isolation.rejectedDatabases.length >= 6, `Sandbox recorded ${isolation.rejectedDatabases.length} rejected database attempts`);

    // 4. Network rejections
    console.log('\n[4] Blocking external and unrelated network access...');
    await rejectsWithIsolation('fetch to the email provider API', () => fetch('https://api.resend.com/emails', { method: 'POST' }));
    await rejectsWithIsolation('fetch to an arbitrary public host', () => fetch('https://example.com/'));
    await rejectsWithIsolation('fetch to an unrelated localhost port', () => fetch('http://127.0.0.1:27017/'));
    await rejectsWithIsolation(
      'raw TCP connection to a public address',
      () =>
        new Promise((resolve, reject) => {
          const socket = net.connect({ host: '93.184.216.34', port: 443 });
          socket.on('connect', () => resolve(socket.destroy()));
          socket.on('error', reject);
        })
    );
    await rejectsWithIsolation(
      'node:http request to a public host',
      () =>
        new Promise((resolve, reject) => {
          const req = http.get('http://example.com/', resolve);
          req.on('error', reject);
        })
    );
    assert(isolation.blocked.some((b) => b.kind === 'socket') && isolation.blocked.some((b) => b.kind === 'fetch'), 'Blocked attempts were recorded at the fetch and socket layers');
    assert(isolation.unexpectedBlockedCount() === 0, 'Only the deliberate probes above were blocked (no application leak)');

    // 5. Email isolation
    console.log('\n[5] Email isolation...');
    const outboxBefore = isolation.emails.length;
    const direct = await sendEmail({ to: 'nobody@example.test', subject: 'Isolation probe', html: '<p>probe</p>' });
    assert(direct.success === true && isolation.emails.length === outboxBefore + 1, 'sendEmail() delivers to the in-memory outbox only');
    const resetRes = await api('POST', '/auth/reset-password', { body: { email: process.env.ADMIN_EMAIL } });
    assert(resetRes.status === 200, 'Password-reset flow completes (HTTP 200)');
    assert(isolation.emails.length === outboxBefore + 2 && isolation.emails[outboxBefore + 1].to === process.env.ADMIN_EMAIL, 'Password-reset email was captured in the outbox');
    assert(isolation.unexpectedBlockedCount() === 0, 'No outbound provider request was attempted by the email flows');

    // 6. Production credentials are never loaded from .env
    console.log('\n[6] Production .env is never loaded...');
    const canaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-test-canary-'));
    fs.writeFileSync(path.join(canaryDir, '.env'), 'POS_CANARY_SHOULD_NOT_LOAD=leaked\nMONGODB_URI=mongodb://canary.invalid/db\n');
    const canary = runChild(
      ['--input-type=module', '-e', "await import(process.env.POS_SERVER_URL); console.log(JSON.stringify({ canary: process.env.POS_CANARY_SHOULD_NOT_LOAD || null, uri: process.env.MONGODB_URI || null })); process.exit(0)"],
      { cwd: canaryDir, env: { POS_SERVER_URL: pathToFileURL(path.join(BACKEND_ROOT, 'src/server.js')).href } }
    );
    fs.rmSync(canaryDir, { recursive: true, force: true });
    const canaryOut = (canary.stdout || '').trim().split('\n').pop();
    assert(canary.status === 0 && canaryOut === '{"canary":null,"uri":null}', 'server.js under NODE_ENV=test ignores a .env in the working directory');

    // 7. Cache and backup path isolation
    console.log('\n[7] Cache and backup path isolation...');
    const pathsUrl = pathToFileURL(path.join(BACKEND_ROOT, 'src/config/paths.js')).href;
    const probePaths = (env) =>
      runChild(['--input-type=module', '-e', `const p = await import(${JSON.stringify(pathsUrl)}); console.log(p.getDataDir() + '|' + p.getBackupDir());`], { env });
    const realData = path.join(BACKEND_ROOT, 'data');
    const realBackups = path.join(BACKEND_ROOT, 'backups');
    const tmp = fs.realpathSync(os.tmpdir());
    assert(fs.realpathSync(isolation.dataDir).startsWith(tmp) && fs.realpathSync(isolation.backupDir).startsWith(tmp), 'Cache and backup directories are inside the OS temp folder');
    assert(path.resolve(isolation.dataDir) !== realData && path.resolve(isolation.backupDir) !== realBackups, 'Cache and backup directories differ from the real backend/data and backend/backups');
    const unset = probePaths({ POS_DATA_DIR: '', POS_BACKUP_DIR: '' });
    assert(unset.status !== 0 && /TEST ISOLATION/.test(unset.stderr), 'Test mode refuses to start without isolated directories (no fallback to real folders)');
    const pointedAtReal = probePaths({ POS_DATA_DIR: realData, POS_BACKUP_DIR: realBackups });
    assert(pointedAtReal.status !== 0 && /TEST ISOLATION/.test(pointedAtReal.stderr), 'Test mode refuses directories pointing at the real data/backups folders');
    const defaults = probePaths({ NODE_ENV: 'development', POS_DATA_DIR: '', POS_BACKUP_DIR: '' });
    assert(defaults.status === 0 && defaults.stdout.trim() === `${realData}|${realBackups}`, 'Outside test mode the production defaults (backend/data, backend/backups) are unchanged');

    // 8. Tenant isolation
    console.log('\n[8] Tenant isolation (two shops, spoofed tenant selectors)...');
    const superToken = await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD);
    const shopB = { shopId: `shop_iso_b_${Date.now()}`, adminEmail: `iso_b_${Date.now()}@example.test`, adminPassword: 'IsoB#Pass2026' };
    const createB = await api('POST', '/superadmin/shops', {
      token: superToken,
      body: { shopId: shopB.shopId, name: 'Isolation Shop B', branch: 'B', phone: '+91 90000 00000', email: shopB.adminEmail, plan: 'Enterprise', adminName: 'Shop B Admin', adminEmail: shopB.adminEmail, adminPassword: shopB.adminPassword },
    });
    assert(createB.status === 201, 'Second tenant shop provisioned');
    const tokenA = await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD);
    const tokenB = await login(shopB.adminEmail, shopB.adminPassword);
    assert(!!tokenA && !!tokenB, 'Both shop admins authenticate');

    const item = (name) => ({ name, category: 'Dessert', price: 111, description: name, icon: '🍨', isAvailable: true });
    assert((await api('POST', '/products', { token: tokenA, body: item('Isolation Item A') })).status === 201, 'Shop A creates its product');
    assert((await api('POST', '/products', { token: tokenB, body: item('Isolation Item B') })).status === 201, 'Shop B creates its product');

    const names = async (token, route, headers) => ((await api('GET', route, { token, headers })).json?.data || []).map((p) => p.name);
    const aList = await names(tokenA, '/products');
    const bList = await names(tokenB, '/products');
    assert(aList.includes('Isolation Item A') && !aList.includes('Isolation Item B'), 'Shop A sees only its own products');
    assert(bList.includes('Isolation Item B') && !bList.includes('Isolation Item A'), 'Shop B sees only its own products');
    const spoofHeader = await names(tokenA, '/products', { 'x-tenant-id': shopB.shopId });
    const spoofQuery = await names(tokenA, `/products?shopId=${shopB.shopId}`);
    assert(!spoofHeader.includes('Isolation Item B') && !spoofQuery.includes('Isolation Item B'), 'Shop A cannot read Shop B products via x-tenant-id header or shopId query');
    const bUsers = JSON.stringify((await api('GET', '/users', { token: tokenB })).json || {});
    const aUsers = JSON.stringify((await api('GET', '/users', { token: tokenA, headers: { 'x-tenant-id': shopB.shopId } })).json || {});
    assert(!bUsers.includes(process.env.ADMIN_EMAIL), 'Shop B user list does not include Shop A accounts');
    assert(!aUsers.includes(shopB.adminEmail), 'Shop A user list (with spoofed header) does not include Shop B accounts');
    const blocked = await api('GET', '/superadmin/stats', { token: tokenA });
    assert(blocked.status === 403, 'Shop admin is blocked from platform (super admin) routes');

    const dbA = await getTenantDb('shop_laban_01').collection('products').countDocuments({ name: 'Isolation Item A' });
    const dbAHasB = await getTenantDb('shop_laban_01').collection('products').countDocuments({ name: 'Isolation Item B' });
    const dbBHasA = await getTenantDb(shopB.shopId).collection('products').countDocuments({ name: 'Isolation Item A' });
    assert(dbA === 1 && dbAHasB === 0 && dbBHasA === 0, 'Records are physically stored in separate tenant databases');

    // Informational (not asserted): how an unauthenticated caller can select a tenant for public routes.
    const anon = await api('GET', '/products', { headers: { 'x-tenant-id': shopB.shopId } });
    console.log(`  INFO: unauthenticated GET /products with x-tenant-id returned HTTP ${anon.status} (${(anon.json?.data || []).length} items) - tracked for Step 8.2 review`);

    assert(isolation.unexpectedBlockedCount() === 0, 'No sandbox violations occurred anywhere in this suite');

    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> ISOLATION & TENANT CHECKS PASSED <<<' : '>>> SOME ISOLATION CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    server.close();
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Isolation harness error:', err);
  process.exit(1);
});
