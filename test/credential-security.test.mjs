// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import { httpServer } from '../src/server.js';
import { initPlatformRegistry } from '../src/routes/authRoutes.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';
import { provisionTenantDatabase } from '../src/config/tenantDbManager.js';
import { runMultiTenantMigration } from '../src/scripts/migrateMultiTenant.js';
import { ProvisioningError, provisionSuperAdmin, runProvisioningCommand, validateProvisioningCredentials } from '../src/scripts/provisionSuperAdmin.js';

// Step 8.4.4: default credential removal and secure account provisioning (synthetic credentials only).
const PORT = 5014;
const BASE_URL = `http://localhost:${PORT}/api`;
const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
const login = async (email, password) => api('POST', '/auth/login', { body: { email, password } });
const client = () => mongoose.connection.getClient();
const platformUsers = () => client().db('platform_master').collection('users');
const synthetic = () => `Pv!${crypto.randomBytes(10).toString('hex')}aZ`;

// capture everything the code under test prints
const captured = [];
const real = { log: console.log, warn: console.warn, error: console.error };
const capture = (fn) => async (...a) => {
  captured.push(a.map(String).join(' '));
  return fn(...a);
};
console.log = capture(real.log);
console.warn = capture(real.warn);
console.error = capture(real.error);

const walk = (dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
};

async function run() {
  console.log('\n=== DEFAULT CREDENTIAL REMOVAL & SECURE PROVISIONING ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  const outbox = [];
  setCustomEmailTransport(async ({ to, subject, html }) => {
    outbox.push({ to, subject, html });
    return { success: true, messageId: 'test-outbox' };
  });
  const SUPER_EMAIL = process.env.POS_TEST_SUPER_ADMIN_EMAIL;
  const SUPER_PW = process.env.POS_TEST_SUPER_ADMIN_PASSWORD;

  try {
    // ======================================================================================================
    console.log('\n[1] Super Admin authentication uses only the stored hash...');
    const stored = await platformUsers().findOne({ role: 'superadmin' });
    assert(!!stored && !stored.passwordUpdatedAt, 'Fixture: the provisioned Super Admin has no passwordUpdatedAt (the metadata the old fallback keyed on)');
    const ok = await login(SUPER_EMAIL, SUPER_PW);
    assert(ok.status === 200 && ok.json?.role === 'superadmin', 'The correct stored Super Admin password succeeds');
    assert((await login(SUPER_EMAIL, `${SUPER_PW}x`)).status === 401 && (await login(SUPER_EMAIL, '')).status === 400 && (await login(SUPER_EMAIL, 'wrong')).status === 401, 'Incorrect and empty Super Admin passwords are rejected');
    // an environment-configured "initial password" must never be accepted in place of the stored hash
    const envGhost = synthetic();
    process.env.SUPER_ADMIN_EMAIL = SUPER_EMAIL;
    process.env.SUPER_ADMIN_INITIAL_PASSWORD = envGhost;
    assert((await login(SUPER_EMAIL, envGhost)).status === 401, 'A password that is not the stored one (even if it is in the environment, with passwordUpdatedAt missing) does not log in: no fallback exists');
    // with NO Super Admin record at all nothing is synthesized from the environment
    const backup = await platformUsers().find({ role: 'superadmin' }).toArray();
    await platformUsers().deleteMany({ role: 'superadmin' });
    assert((await login(SUPER_EMAIL, envGhost)).status === 401 && (await login(SUPER_EMAIL, SUPER_PW)).status === 401, 'With no Super Admin account, no account is synthesized at login (every attempt fails)');
    delete process.env.SUPER_ADMIN_EMAIL;
    delete process.env.SUPER_ADMIN_INITIAL_PASSWORD;
    await platformUsers().insertMany(backup);
    assert((await login(SUPER_EMAIL, SUPER_PW)).status === 200, 'Restoring the stored account restores access with its own password (hash untouched)');

    // ---- existing legitimate accounts keep working
    const adminLogin = await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD);
    const tokenA = adminLogin.json.token;
    const fixtureStaff = {};
    for (const role of ['manager', 'cashier', 'waiter']) {
      fixtureStaff[role] = { email: `existing_${role}_${Date.now()}@example.test`, password: synthetic() };
      await api('POST', '/users', { token: tokenA, body: { name: `Existing ${role}`, email: fixtureStaff[role].email, password: fixtureStaff[role].password, role } });
    }
    const staffLogins = await Promise.all(Object.values(fixtureStaff).map((s) => login(s.email, s.password)));
    assert(adminLogin.status === 200 && staffLogins.every((r) => r.status === 200), 'Existing shop administrator, manager, cashier and waiter accounts authenticate with their own stored passwords');
    assert((await login(fixtureStaff.manager.email, fixtureStaff.cashier.password)).status === 401, "One account's password never works for another");
    const superToken = ok.json.token;

    // ---- missing password never creates a predictable credential
    const pendingEmail = `pending_${Date.now()}@example.test`;
    const pending = await api('POST', '/users', { token: tokenA, body: { name: 'No Password Staff', email: pendingEmail, role: 'cashier' } });
    const pendingDoc = await client().db(`tenant_${A}`).collection('users').findOne({ email: pendingEmail });
    const guesses = ['', 'password', 'Password1!', 'changeme', 'letmein', 'admin', '123456', pendingEmail];
    let guessed = false;
    for (const g of guesses) if (pendingDoc && (await bcrypt.compare(g, pendingDoc.password))) guessed = true;
    const loginGuesses = await Promise.all(guesses.map((g) => login(pendingEmail, g)));
    assert(pending.status === 201 && pendingDoc?.status === 'pending_activation' && !guessed && loginGuesses.every((r) => r.status !== 200), 'An account created without a password is pending activation with a random unusable password: no guessable credential logs in');
    let tenantRefused = false;
    try {
      await provisionTenantDatabase('shop_nopw_test', { name: 'No Pw Shop', branch: 'B' }, { name: 'X', email: 'nopw@example.test' });
    } catch {
      tenantRefused = true;
    }
    assert(tenantRefused, 'Shop provisioning refuses to create an administrator without supplied credentials (no default password)');

    // ---- startup and migration never touch existing passwords or accounts
    const snapshot = async () => {
      const dbs = (await client().db('admin').admin().listDatabases()).databases.map((d) => d.name).filter((n) => n === 'platform_master' || n.startsWith('tenant_'));
      const out = {};
      for (const n of dbs) {
        const rows = await client().db(n).collection('users').find({}, { projection: { email: 1, password: 1, role: 1 } }).toArray();
        for (const r of rows) out[`${n}:${r.email}`] = `${r.role}:${r.password}`;
      }
      return out;
    };
    const before = await snapshot();
    await initPlatformRegistry();
    await initPlatformRegistry();
    await runMultiTenantMigration();
    const after = await snapshot();
    assert(JSON.stringify(before) === JSON.stringify(after) && Object.keys(before).length >= 4, `Ordinary startup initialization and a repeated migration leave every password hash and account unchanged (${Object.keys(before).length} accounts compared)`);

    // ======================================================================================================
    console.log('\n[2] Explicit Super Admin provisioning...');
    const creds = { email: `Founder_${Date.now()}@Example.Test`, password: synthetic() };
    await platformUsers().deleteMany({ role: 'superadmin' });
    captured.length = 0;
    // ordinary startup (a fresh instance of the initializer) does not create an account; it only explains the setup action
    const freshStartup = await import('../src/routes/authRoutes.js?startup=fresh');
    await freshStartup.initPlatformRegistry();
    assert((await platformUsers().countDocuments({ role: 'superadmin' })) === 0, 'Ordinary startup with no Super Admin does not create one');
    const notice = captured.find((l) => l.includes('[SETUP]'));
    assert(!!notice && /provision:superadmin/.test(notice) && /No default account/i.test(notice), 'Startup prints a sanitized setup notice naming the provisioning command (and that no default account is created)');
    const missing = [{}, { email: creds.email }, { password: creds.password }, { email: '', password: '' }, { email: '  ', password: creds.password }];
    let allMissing = true;
    for (const m of missing) {
      try {
        await provisionSuperAdmin(m);
        allMissing = false;
      } catch (e) {
        allMissing &&= e instanceof ProvisioningError && e.code === 'MISSING_CREDENTIALS';
      }
    }
    assert(allMissing && (await platformUsers().countDocuments({ role: 'superadmin' })) === 0, 'Missing or empty provisioning credentials are rejected and nothing is created');
    const invalid = [
      [{ email: 'not-an-email', password: creds.password }, 'INVALID_EMAIL'],
      [{ email: creds.email, password: 'Short1!' }, 'INVALID_PASSWORD'],
      [{ email: creds.email, password: 'alllowercaseletters' }, 'INVALID_PASSWORD'],
      [{ email: creds.email, password: ` ${creds.password} ` }, 'INVALID_PASSWORD'],
      [{ email: creds.email, password: 'Aa1!' + 'a'.repeat(140) }, 'INVALID_PASSWORD'],
      [{ email: creds.email, password: 'Aa1!Aa1!Aa1!Aa1!' }, 'INVALID_PASSWORD'],
    ];
    let allInvalid = true;
    for (const [c, code] of invalid) {
      try {
        await provisionSuperAdmin(c);
        allInvalid = false;
      } catch (e) {
        allInvalid &&= e instanceof ProvisioningError && e.code === code;
      }
    }
    assert(allInvalid && (await platformUsers().countDocuments({ role: 'superadmin' })) === 0, 'Invalid e-mail, short, single-class, padded, over-long and low-variety passwords are rejected');

    captured.length = 0;
    const created = await provisionSuperAdmin(creds);
    const doc = await platformUsers().findOne({ role: 'superadmin' });
    assert(created.created === true && doc && doc.email === creds.email.toLowerCase() && doc.tenantId === null && doc.role === 'superadmin', 'Explicit valid credentials provision the Super Admin (e-mail normalized, platform scope)');
    assert(typeof doc.password === 'string' && doc.password.startsWith('$2') && doc.password !== creds.password && (await bcrypt.compare(creds.password, doc.password)) && !JSON.stringify(doc).includes(creds.password), 'The password is stored only as a bcrypt hash (no plaintext anywhere in the document)');
    const first = await login(creds.email, creds.password);
    assert(first.status === 200 && first.json?.role === 'superadmin', 'The provisioned Super Admin can authenticate');
    const tenantDbs = (await client().db('admin').admin().listDatabases()).databases.map((d) => d.name).filter((n) => n.startsWith('tenant_'));
    let inTenant = 0;
    for (const n of tenantDbs) inTenant += await client().db(n).collection('users').countDocuments({ email: creds.email.toLowerCase() });
    assert(inTenant === 0 && (await client().db('platform_master').collection('users').countDocuments({ email: creds.email.toLowerCase() })) === 1, 'The account lives in the platform database (platform_master) and in no tenant database');

    // repeated provisioning never overwrites
    const other = { email: `second_${Date.now()}@example.test`, password: synthetic() };
    const again = await provisionSuperAdmin(other);
    const docAfter = await platformUsers().findOne({ role: 'superadmin' });
    assert(again.created === false && again.status === 'already-provisioned' && docAfter.password === doc.password && docAfter.email === doc.email, 'Repeating provisioning (even with different credentials) changes nothing: the existing hash and e-mail are untouched');
    assert((await login(creds.email, creds.password)).status === 200 && (await login(other.email, other.password)).status === 401, 'The original password still works and the repeated attempt\'s credentials do not');

    // concurrent provisioning
    await platformUsers().deleteMany({ role: 'superadmin' });
    const racers = Array.from({ length: 8 }, (_, i) => ({ email: `racer${i}_${Date.now()}@example.test`, password: synthetic() }));
    const results = await Promise.allSettled(racers.map((c) => provisionSuperAdmin(c)));
    const createdCount = results.filter((r) => r.status === 'fulfilled' && r.value.created).length;
    assert((await platformUsers().countDocuments({ role: 'superadmin' })) === 1 && createdCount === 1, `Eight simultaneous provisioning attempts create exactly one Super Admin (${createdCount} created)`);

    // command-line entry (parameterized environment and output)
    await platformUsers().deleteMany({ role: 'superadmin' });
    const cmdCreds = { PROVISION_SUPERADMIN_EMAIL: `cli_${Date.now()}@example.test`, PROVISION_SUPERADMIN_PASSWORD: synthetic() };
    const outLines = [];
    const out = { log: (m) => outLines.push(m), error: (m) => outLines.push(m) };
    const envObj = { ...cmdCreds };
    const miss = await runProvisioningCommand({ env: {}, out });
    const bad = await runProvisioningCommand({ env: { PROVISION_SUPERADMIN_EMAIL: 'x@example.test', PROVISION_SUPERADMIN_PASSWORD: 'weak' }, out });
    const good = await runProvisioningCommand({ env: envObj, out });
    const repeat = await runProvisioningCommand({ env: { ...cmdCreds }, out });
    assert(miss.exitCode === 1 && bad.exitCode === 1 && good.exitCode === 0 && good.created === true && repeat.exitCode === 0 && repeat.created === false, 'The provisioning command: missing/invalid credentials fail (exit 1), valid ones succeed, a repeat is a harmless no-op');
    assert(envObj.PROVISION_SUPERADMIN_PASSWORD === undefined && envObj.PROVISION_SUPERADMIN_EMAIL === undefined, 'The provisioning credentials are removed from the environment object after use (not retained)');
    const transcript = [...captured, ...outLines].join('\n');
    const cmdHash = (await platformUsers().findOne({ role: 'superadmin' })).password;
    assert(![creds.password, cmdCreds.PROVISION_SUPERADMIN_PASSWORD, doc.password, cmdHash, cmdHash.slice(0, 20)].some((s) => transcript.includes(s)), 'Neither passwords nor password hashes appear in any log or console output of provisioning');
    assert(outLines.some((l) => /created for c\*\*\*@example\.test/.test(l)), 'The success message masks the e-mail address');

    // ======================================================================================================
    console.log('\n[2b] Provisioning password boundaries (bcrypt 72-byte limit)...');
    {
      const pwCode = (password) => {
        try {
          validateProvisioningCredentials({ email: 'boundary@example.test', password });
          return 'OK';
        } catch (e) {
          return e.code;
        }
      };
      const exact = (n) => 'Aa1!' + crypto.randomBytes(n).toString('hex').slice(0, n - 4); // n ASCII bytes, mixed classes, varied
      const uni = 'Aa1!éüñß中文密码';
      const uniLong = 'Aa1!' + '中文密码安全测试示例'.repeat(4);
      assert(pwCode('Aa1!bcdefghi') === 'OK', '1. a valid 12-character password is accepted');
      assert(pwCode('Aa1!bcdefgh') === 'INVALID_PASSWORD', '2. a password below the 12-character minimum is rejected');
      const p71 = exact(71);
      const p72 = exact(72);
      const p73 = exact(73);
      assert(Buffer.byteLength(p71) === 71 && pwCode(p71) === 'OK', '3. a 71-byte password is accepted');
      assert(Buffer.byteLength(p72) === 72 && pwCode(p72) === 'OK', '4. a 72-byte password is accepted (the limit)');
      assert(Buffer.byteLength(p73) === 73 && pwCode(p73) === 'INVALID_PASSWORD', '5. a 73-byte password is rejected');
      assert(pwCode(exact(92)) === 'INVALID_PASSWORD', '6. a 92-byte ASCII password is rejected');
      assert(pwCode(exact(128)) === 'INVALID_PASSWORD', '7. a 128-character ASCII password is rejected');
      assert(Buffer.byteLength(uni) <= 72 && pwCode(uni) === 'OK', `8. a Unicode password within 72 bytes is accepted (${[...uni].length} characters, ${Buffer.byteLength(uni)} bytes)`);
      assert([...uniLong].length < 72 && Buffer.byteLength(uniLong) > 72 && pwCode(uniLong) === 'INVALID_PASSWORD', `9. a Unicode password over 72 bytes is rejected although it has fewer than 72 characters (${[...uniLong].length} characters, ${Buffer.byteLength(uniLong)} bytes)`);
      assert(['alllowercaseletters', 'ALLUPPERCASELETTERS', 'lowercase12345678', 'UPPERCASE12345678'].every((p) => pwCode(p) === 'INVALID_PASSWORD'), '10. the character-class rule still rejects passwords with fewer than three classes');
      assert(pwCode(` ${exact(30)}`) === 'INVALID_PASSWORD' && pwCode(`${exact(30)} `) === 'INVALID_PASSWORD' && pwCode(`${exact(30)}\n`) === 'INVALID_PASSWORD', '11. leading and trailing whitespace is rejected (never trimmed)');
      let leaked = false;
      for (const bad of [p73, exact(92), uniLong]) {
        try {
          validateProvisioningCredentials({ email: 'boundary@example.test', password: bad });
        } catch (e) {
          leaked ||= e.message.includes(bad);
        }
      }
      assert(!leaked, 'validation errors never contain the supplied password');

      await platformUsers().deleteMany({ role: 'superadmin' });
      const tailA = p72 + crypto.randomBytes(10).toString('hex');
      const tailB = p72 + crypto.randomBytes(10).toString('hex');
      const rejectedA = await provisionSuperAdmin({ email: 'oversized_a@example.test', password: tailA }).then(() => 'created', (e) => e.code);
      const rejectedB = await provisionSuperAdmin({ email: 'oversized_b@example.test', password: tailB }).then(() => 'created', (e) => e.code);
      assert(rejectedA === 'INVALID_PASSWORD' && rejectedB === 'INVALID_PASSWORD' && tailA.slice(0, 72) === tailB.slice(0, 72) && tailA !== tailB, '14. two oversized passwords that share their first 72 bytes are both rejected by provisioning');
      assert((await platformUsers().countDocuments({ role: 'superadmin' })) === 0 && (await platformUsers().countDocuments({ email: { $in: ['oversized_a@example.test', 'oversized_b@example.test'] } })) === 0, '13. no account of any kind is created after an oversized password is rejected');
      const atLimit = await provisionSuperAdmin({ email: 'limit@example.test', password: p72 });
      const exactLogin = await login('limit@example.test', p72);
      const lastCharChanged = p72.slice(0, 71) + (p72[71] === 'a' ? 'b' : 'a');
      assert(atLimit.created === true && exactLogin.status === 200, '12. the exact 72-byte provisioned password authenticates');
      assert((await login('limit@example.test', lastCharChanged)).status === 401 && (await login('limit@example.test', p72.slice(0, 71))).status === 401, 'a password within the limit is used in full: changing or dropping its last byte fails');
      await platformUsers().deleteMany({ role: 'superadmin' });
    }

    // ======================================================================================================
    console.log('\n[2c] Provisioning conflicts, duplicate keys and exit codes...');
    {
      const { MasterUser } = await import('../src/models/User.js');
      const { spawnSync } = await import('node:child_process');
      const FIXED_ID = '535550455241444d494e0001';
      const oid = (s) => new mongoose.Types.ObjectId(s);
      const hashStub = `$2a$10$${'a'.repeat(53)}`;
      const lines = [];
      const run = async (credentials, extra = {}) => {
        lines.length = 0;
        const result = await runProvisioningCommand({ env: { PROVISION_SUPERADMIN_EMAIL: credentials.email, PROVISION_SUPERADMIN_PASSWORD: credentials.password }, out: { log: (m) => lines.push(m), error: (m) => lines.push(m) }, ...extra });
        return { ...result, text: lines.join(' | ') };
      };
      const fresh = () => ({ email: `conf_${crypto.randomBytes(5).toString('hex')}@example.test`, password: synthetic() });
      const state = async () => JSON.stringify(await platformUsers().find({}, { projection: { email: 1, role: 1, password: 1, status: 1, tenantId: 1 } }).sort({ _id: 1 }).toArray());
      const supers = () => platformUsers().countDocuments({ role: 'superadmin' });
      const reset = () => platformUsers().deleteMany({ $or: [{ role: 'superadmin' }, { _id: oid(FIXED_ID) }, { email: /^(conf_|cli_|unrelated_|email_owner|existing_(active|inactive|legacy)|winner@|racer)/ }] });
      const savedUsers = await platformUsers().find({ role: { $ne: 'superadmin' } }).toArray();
      await platformUsers().deleteMany({ role: 'superadmin' });

      // 1. the fixed identifier is held by an unrelated account
      await platformUsers().insertOne({ _id: oid(FIXED_ID), email: 'unrelated_fixed@example.test', password: hashStub, role: 'cashier', tenantId: 'shop_x', status: 'active' });
      let before = await state();
      const c1 = await run(fresh());
      assert(c1.exitCode === 1 && /PROVISIONING_CONFLICT/.test(c1.text) && !/already exists|created for/.test(c1.text) && (await supers()) === 0 && (await state()) === before, 'Fixed identifier held by an unrelated account: PROVISIONING_CONFLICT, exit 1, no false success, the unrelated record is untouched and no Super Admin exists');
      await platformUsers().deleteOne({ _id: oid(FIXED_ID) });

      // 2. a non-Super-Admin already owns the requested e-mail
      const owner = { email: 'email_owner@example.test', password: hashStub, role: 'cashier', tenantId: 'shop_x', status: 'active' };
      await platformUsers().insertOne({ ...owner });
      before = await state();
      const c2 = await run({ email: owner.email, password: synthetic() });
      assert(c2.exitCode === 1 && /EMAIL_IN_USE/.test(c2.text) && (await supers()) === 0 && (await state()) === before, 'An existing non-Super-Admin account owning the e-mail is never promoted or changed (EMAIL_IN_USE, exit 1)');
      await platformUsers().deleteOne({ email: owner.email });

      // 3. an e-mail collision that appears DURING the insert
      const origCreate = MasterUser.create;
      const raced = fresh();
      MasterUser.create = async function (doc, ...rest) {
        await platformUsers().insertOne({ _id: new mongoose.Types.ObjectId(), email: doc.email, password: hashStub, role: 'cashier', tenantId: 'shop_x', status: 'active' });
        return origCreate.call(this, doc, ...rest);
      };
      let c3;
      try {
        c3 = await run(raced);
      } finally {
        MasterUser.create = origCreate;
      }
      const colliding = await platformUsers().findOne({ email: raced.email.toLowerCase() });
      assert(c3.exitCode === 1 && /PROVISIONING_CONFLICT/.test(c3.text) && !/already exists|created for/.test(c3.text) && colliding?.role === 'cashier' && colliding.password === hashStub && (await supers()) === 0, 'A concurrent e-mail collision during the insert is reported as PROVISIONING_CONFLICT (exit 1); the colliding account keeps its role and hash');
      await platformUsers().deleteMany({ email: raced.email.toLowerCase() });

      // 4. a genuine concurrent winner (another run created the Super Admin between our check and our insert)
      MasterUser.create = async function (doc, ...rest) {
        await platformUsers().insertOne({ _id: oid(FIXED_ID), email: 'winner@example.test', password: hashStub, role: 'superadmin', tenantId: null, status: 'active' });
        return origCreate.call(this, doc, ...rest);
      };
      let c4;
      try {
        c4 = await run(fresh());
      } finally {
        MasterUser.create = origCreate;
      }
      const winner = await platformUsers().findOne({ role: 'superadmin' });
      assert(c4.exitCode === 0 && c4.created === false && /already exists/.test(c4.text) && (await supers()) === 1 && winner.email === 'winner@example.test' && winner.password === hashStub, 'A genuine concurrent winner: the loser reports "already exists" (exit 0), exactly one Super Admin exists and it is unchanged');
      await reset();

      // 5. six commands racing with different e-mail addresses
      const racers = Array.from({ length: 6 }, fresh);
      const raceResults = await Promise.all(racers.map((c) => run(c)));
      assert(raceResults.every((r) => r.exitCode === 0) && raceResults.filter((r) => r.created).length === 1 && (await supers()) === 1, 'Six simultaneous commands with different e-mail addresses: all exit 0, exactly one creates the Super Admin, exactly one exists');
      await reset();

      // 6-8. existing Super Admins of every kind are left exactly as they are
      for (const [label, doc] of [
        ['active', { _id: new mongoose.Types.ObjectId(), email: 'existing_active@example.test', password: hashStub, role: 'superadmin', tenantId: null, status: 'active' }],
        ['inactive', { _id: new mongoose.Types.ObjectId(), email: 'existing_inactive@example.test', password: hashStub, role: 'superadmin', tenantId: null, status: 'inactive' }],
        ['legacy identifier, no passwordUpdatedAt', { _id: 'usr_super_1', email: 'existing_legacy@example.test', password: hashStub, role: 'superadmin', tenantId: null, status: 'active' }],
      ]) {
        await platformUsers().insertOne(doc);
        before = await state();
        const r = await run(fresh());
        assert(r.exitCode === 0 && r.created === false && /already exists/.test(r.text) && (await state()) === before && (await supers()) === 1, `Existing ${label} Super Admin: exit 0 "already exists", nothing changed (status, hash and role preserved)`);
        await reset();
      }

      // 9. the database fails while the duplicate key is being re-checked
      await platformUsers().insertOne({ _id: oid(FIXED_ID), email: 'unrelated_fixed2@example.test', password: hashStub, role: 'cashier', tenantId: 'shop_x', status: 'active' });
      before = await state();
      const origFind = MasterUser.findOne;
      let calls = 0;
      MasterUser.findOne = function (...a) {
        calls += 1;
        if (calls === 3) return { select: () => ({ lean: () => Promise.reject(new Error('simulated internal database failure detail')) }) };
        return origFind.apply(this, a);
      };
      let c9;
      try {
        c9 = await run(fresh());
      } finally {
        MasterUser.findOne = origFind;
      }
      assert(c9.exitCode === 1 && /PROVISIONING_FAILED/.test(c9.text) && !/already exists|created for/.test(c9.text) && !/simulated internal/.test(c9.text) && (await state()) === before, 'A database failure during the duplicate-key re-check: PROVISIONING_FAILED, exit 1, no success message, no database detail leaked, nothing changed');
      await reset();

      // 10. repeated attempts report their real outcome
      const first = fresh();
      const r1 = await run(first);
      const r2 = await run(fresh());
      const r3 = await run(first);
      before = await state();
      assert(r1.exitCode === 0 && r1.created === true && r2.exitCode === 0 && r2.created === false && r3.exitCode === 0 && r3.created === false && /created for/.test(r1.text) && /already exists/.test(r2.text) && /already exists/.test(r3.text) && (await supers()) === 1, 'Repeated provisioning: the first run creates (exit 0), every later run honestly reports "already exists" (exit 0), still exactly one Super Admin');
      await reset();

      // the real command in a separate process: exit codes, connection cleanup, no credential in any output
      const cliEnv = (extra) => ({ ...process.env, NODE_ENV: 'test', ...extra });
      const cli = (extra) => spawnSync(process.execPath, ['--import', './test/support/provision-cli-bootstrap.mjs', 'src/scripts/provisionSuperAdmin.js'], { cwd: BACKEND_ROOT, encoding: 'utf8', timeout: 60000, env: cliEnv(extra) });
      const good = fresh();
      const s1 = cli({ PROVISION_SUPERADMIN_EMAIL: good.email, PROVISION_SUPERADMIN_PASSWORD: good.password });
      const s2 = cli({ PROVISION_SUPERADMIN_EMAIL: fresh().email, PROVISION_SUPERADMIN_PASSWORD: synthetic() });
      await reset();
      const s3 = cli({ PROVISION_SUPERADMIN_EMAIL: good.email, PROVISION_SUPERADMIN_PASSWORD: `${good.password}${'x'.repeat(80)}` });
      const s4 = cli({});
      await platformUsers().insertOne({ _id: oid(FIXED_ID), email: 'unrelated_fixed3@example.test', password: hashStub, role: 'cashier', tenantId: 'shop_x', status: 'active' });
      const s5 = cli({ PROVISION_SUPERADMIN_EMAIL: good.email, PROVISION_SUPERADMIN_PASSWORD: good.password });
      const outputs = [s1, s2, s3, s4, s5].map((s) => `${s.stdout}\n${s.stderr}`).join('\n');
      assert(s1.status === 0 && /created for/.test(s1.stdout) && s2.status === 0 && /already exists/.test(s2.stdout), 'Separate process: first run exits 0 "created", a repeat exits 0 "already exists" (the process terminated, so its database connection was closed)');
      assert(s3.status === 1 && s4.status === 1 && s5.status === 1 && /PROVISIONING_CONFLICT/.test(s5.stderr + s5.stdout), 'Separate process: an oversized password, missing credentials and an unresolved conflict all exit with status 1');
      assert(![good.password, `${good.password}${'x'.repeat(80)}`].some((p) => outputs.includes(p)) && !/\$2[aby]\$/.test(outputs), 'No password or hash appears in the stdout/stderr of any run of the real command');
      await reset();

      // static isolation of the command
      const scriptSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src/scripts/provisionSuperAdmin.js'), 'utf8');
      const importers = walk(path.join(BACKEND_ROOT, 'src')).filter((f) => f.endsWith('.js') && /(import|require)[^;\n]*provisionSuperAdmin/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(BACKEND_ROOT, f).replace(/\\/g, '/'));
      const pkg = JSON.parse(fs.readFileSync(path.join(BACKEND_ROOT, 'package.json'), 'utf8'));
      assert(importers.length === 0 && !/provision/i.test(pkg.scripts.start + pkg.scripts.dev) && pkg.scripts['provision:superadmin'] === 'node src/scripts/provisionSuperAdmin.js', 'The command is reachable only through its own npm script: server startup and every other module never import or start it');
      assert(scriptSrc.split('\n').filter((l) => /process\.argv/.test(l)).every((l) => /isDirectRun/.test(l)) && !/node:fs|from 'fs'|writeFile|appendFile|tmpdir/.test(scriptSrc), 'Credentials are never read from command-line arguments and the command writes no files');
    }

    // ======================================================================================================
    console.log('\n[2d] Generated temporary credentials and pending-activation protection...');
    {
      const adminTok = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
      const userSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src/routes/userRoutes.js'), 'utf8');
      const superSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src/routes/superAdminRoutes.js'), 'utf8');
      const generators = [...userSrc.matchAll(/const plainToHash = hasInitialPassword \? trimmedPassword : ([^;]+);/g), ...superSrc.matchAll(/const passwordPlainToHash = hasExplicitPassword\s*\?\s*adminPassword\.trim\(\)\s*:\s*([^;]+);/g)].map((m) => m[1].trim());
      assert(generators.length >= 2 && generators.every((g) => /^crypto\.randomBytes\(\d+\)\.toString\('hex'\)$/.test(g)), `Generated passwords come from crypto.randomBytes only (${generators.join(' | ')})`);
      const sourceFiles = walk(path.join(BACKEND_ROOT, 'src')).filter((f) => f.endsWith('.js'));
      const weakGen = sourceFiles.filter((f) => fs.readFileSync(f, 'utf8').split('\n').some((l) => /password/i.test(l) && /(Math\.random|Date\.now\(\)|new Date\(\)\.get)/.test(l)));
      assert(weakGen.length === 0, 'No password is derived from Math.random or timestamps anywhere in the source');

      const mk = async (name) => {
        const email = `act_${name}_${crypto.randomBytes(4).toString('hex')}@example.test`;
        const res = await api('POST', '/users', { token: adminTok, body: { name: `Act ${name}`, email, role: 'cashier' } });
        return { email, res };
      };
      outbox.length = 0;
      const X = await mk('x');
      const Y = await mk('y');
      const tokenFor = (email) => decodeURIComponent((outbox.filter((m) => m.to === email && /activate-account\?token=/.test(m.html)).pop()?.html.match(/activate-account\?token=([^"'&<\s]+)/) || [])[1] || '');
      for (let i = 0; i < 40 && !(tokenFor(X.email) && tokenFor(Y.email)); i += 1) await sleep(100); // delivery follows the response
      const tX = tokenFor(X.email);
      const tY = tokenFor(Y.email);
      assert(X.res.status === 201 && Y.res.status === 201 && tX.length > 20 && tY.length > 20 && tX !== tY, 'Accounts created without a password each receive their own activation link by e-mail');
      assert(!JSON.stringify(X.res.json).includes('"password"') && !/"password":"/.test(X.res.text), 'The creation response contains no password field');

      // a pending account cannot authenticate, even if a known hash were present: the activation gate is independent of the password
      const known = synthetic();
      await client().db(`tenant_${A}`).collection('users').updateOne({ email: X.email }, { $set: { password: await bcrypt.hash(known, 10) } });
      await platformUsers().updateOne({ email: X.email }, { $set: { password: await bcrypt.hash(known, 10) } });
      const pendingTry = await login(X.email, known);
      assert(pendingTry.status !== 200 && !pendingTry.json?.token, `A pending-activation account cannot sign in before activation, whatever its password (HTTP ${pendingTry.status})`);

      // activation is scoped to the account the link was issued for and works once
      const newPw = synthetic();
      const act = await api('POST', '/auth/activate-account', { body: { token: tX, password: newPw } });
      assert(act.status === 200 && (await login(X.email, newPw)).status === 200, 'The activation link activates its own account, which then signs in with the chosen password');
      assert((await login(Y.email, newPw)).status !== 200, 'The same password does not sign in the OTHER pending account (activation is scoped to the account the link was issued for)');
      assert((await api('POST', '/auth/activate-account', { body: { token: tX, password: synthetic() } })).status !== 200, 'An activation link cannot be used twice');
      assert((await api('POST', '/auth/activate-account', { body: { token: 'not-a-real-token-' + crypto.randomBytes(8).toString('hex'), password: synthetic() } })).status !== 200, 'An invalid activation token activates nothing');

      // an e-mail delivery failure creates no predictable fallback
      setCustomEmailTransport(async () => {
        throw new Error('simulated mail outage');
      });
      const Z = await mk('z');
      const zDoc = await client().db(`tenant_${A}`).collection('users').findOne({ email: Z.email });
      let zGuess = false;
      for (const g of ['', 'password', 'changeme', 'letmein', '123456', Z.email]) if (zDoc && (await bcrypt.compare(g, zDoc.password))) zGuess = true;
      assert(zDoc?.status === 'pending_activation' && !zGuess && (await login(Z.email, 'changeme')).status !== 200, `A mail-delivery failure leaves the account pending with a random unusable password (creation answered ${Z.res.status})`);
      setCustomEmailTransport(async ({ to, subject, html }) => {
        outbox.push({ to, subject, html });
        return { success: true, messageId: 'test-outbox' };
      });
    }

    // restore a known Super Admin for the rest of the suite
    await platformUsers().deleteMany({ role: 'superadmin' });
    await provisionSuperAdmin({ email: SUPER_EMAIL, password: SUPER_PW });
    const superTok = (await login(SUPER_EMAIL, SUPER_PW)).json.token;

    // ---- no public bootstrap route, and the server never reads provisioning/legacy credential variables
    const probes = ['/auth/bootstrap', '/auth/setup', '/auth/init', '/auth/register', '/auth/signup', '/superadmin/bootstrap', '/superadmin/provision', '/superadmin/setup', '/setup', '/bootstrap', '/provision', '/init'];
    let publicRoute = false;
    for (const p of probes) {
      const r = await api('POST', p, { body: { email: 'x@example.test', password: synthetic() } });
      if (r.status < 400 || r.status === 500) publicRoute = true;
    }
    assert(!publicRoute, `No public bootstrap/provisioning/registration route answers (${probes.length} probed)`);
    const srcFiles = walk(path.join(BACKEND_ROOT, 'src')).filter((f) => f.endsWith('.js'));
    const readers = srcFiles.filter((f) => /SUPER_ADMIN_|PROVISION_SUPERADMIN|MANAGER_PIN/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(BACKEND_ROOT, f).replace(/\\/g, '/'));
    assert(JSON.stringify(readers) === JSON.stringify(['src/scripts/provisionSuperAdmin.js']), `Only the provisioning script reads provisioning credentials; the server reads no Super Admin or PIN variable (${readers.join(', ')})`);
    const literalHash = srcFiles.filter((f) => /bcrypt\.(hash|hashSync)\(\s*['"`]/.test(fs.readFileSync(f, 'utf8')));
    const defaultPw = srcFiles.filter((f) => /(password|Password)\s*(\|\||\?\?)\s*['"`]/.test(fs.readFileSync(f, 'utf8')));
    assert(literalHash.length === 0 && defaultPw.length === 0, 'No source file hashes a literal password or falls back to a default password');
    const envExample = fs.readFileSync(path.join(BACKEND_ROOT, '.env.example'), 'utf8').split(/\r?\n/);
    const live = envExample.filter((l) => /^(ADMIN_INITIAL_PASSWORD|ADMIN_EMAIL|PROVISION_SUPERADMIN_PASSWORD|PROVISION_SUPERADMIN_EMAIL|SUPER_ADMIN_[A-Z_]*|MANAGER_PIN)\s*=\s*\S/.test(l));
    assert(live.length === 0 && /^JWT_SECRET=\s*$/m.test(envExample.join('\n')), '.env.example contains no usable credential, PIN or JWT secret values');

    // ======================================================================================================
    console.log('\n[3] Shop and staff provisioning without default passwords...');
    const shopPw = synthetic();
    const shopA = await api('POST', '/superadmin/shops', { token: superTok, body: { shopId: 'shop_cred_a', name: 'Cred Shop A', branch: 'X', phone: '+91 90000 00091', email: 'cred_a@example.test', plan: 'Enterprise', adminName: 'Cred A Admin', adminEmail: 'cred_a@example.test', adminPassword: shopPw } });
    const shopAdminLogin = await login('cred_a@example.test', shopPw);
    assert(shopA.status === 201 && shopAdminLogin.status === 200, 'The Super Admin provisions a shop and its administrator with an explicit password; that administrator can sign in');
    const noPwShop = await api('POST', '/superadmin/shops', { token: superTok, body: { shopId: 'shop_cred_b', name: 'Cred Shop B', branch: 'X', phone: '+91 90000 00092', email: 'cred_b@example.test', plan: 'Enterprise', adminName: 'Cred B Admin', adminEmail: 'cred_b@example.test' } });
    const bDoc = await client().db('tenant_shop_cred_b').collection('users').findOne({ email: 'cred_b@example.test' });
    let bGuess = false;
    for (const g of guesses) if (bDoc && (await bcrypt.compare(g, bDoc.password))) bGuess = true;
    assert(noPwShop.status === 201 && bDoc?.status === 'pending_activation' && !bGuess && (await login('cred_b@example.test', 'changeme')).status !== 200, 'A shop created without an administrator password is pending activation; no guessable password exists');
    assert(outbox.some((m) => m.to === 'cred_b@example.test' && /activate-account\?token=/.test(m.html)), 'The existing e-mail onboarding still sends an activation link (captured in the isolated outbox)');
    const staffPw = synthetic();
    const staffOk = await api('POST', '/users', { token: shopAdminLogin.json.token, body: { name: 'Cred Staff', email: 'cred_staff@example.test', password: staffPw, role: 'cashier' } });
    assert(staffOk.status === 201 && (await login('cred_staff@example.test', staffPw)).status === 200, 'An authorized shop administrator creates staff with an explicit password; the staff member signs in');
    const staffTok = (await login('cred_staff@example.test', staffPw)).json.token;
    assert((await api('POST', '/users', { token: staffTok, body: { name: 'X', email: 'nope@example.test', password: synthetic(), role: 'cashier' } })).status === 403, 'A cashier still cannot create accounts (role permissions unchanged)');
    const crossTenant = await api('POST', '/users', { token: shopAdminLogin.json.token, body: { name: 'Cross', email: 'cross_tenant@example.test', password: synthetic(), role: 'cashier', tenantId: A } });
    const crossDoc = await client().db(`tenant_${A}`).collection('users').findOne({ email: 'cross_tenant@example.test' });
    assert(!crossDoc, 'A shop administrator cannot create an account in another tenant (tenant isolation unchanged)');
    const logs = await client().db('tenant_shop_cred_a').collection('activitylogs').find({}).toArray();
    const createdLog = logs.find((l) => /USER_CREATED/.test(String(l.action)) && JSON.stringify(l).includes('cred_staff@example.test'));
    assert(!!createdLog && !JSON.stringify(logs).includes(staffPw) && !JSON.stringify(logs).includes(shopPw), 'ActivityLog records the staff creation and never contains a password');
    assert(!captured.join('\n').includes(staffPw) && !captured.join('\n').includes(shopPw), 'No password supplied to account creation appears in any log output');

    console.log('\n[4] Sandbox integrity...');
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> CREDENTIAL SECURITY CHECKS PASSED <<<' : '>>> SOME CREDENTIAL SECURITY CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    Object.assign(console, real);
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  real.error('Credential security harness error:', err);
  process.exit(1);
});
