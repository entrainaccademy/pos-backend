// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { httpServer } from '../src/server.js';
import { getIO, emitToTenant, getRealtimeSweepStats, resolveRealtimeTiming, REALTIME_TIMING_LIMITS } from '../src/realtime/socketServer.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';
import { JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER, JWT_MAX_LIFETIME_SECONDS, JwtConfigError, assertJwtConfiguration, getJwtSecret, signAuthToken, validateJwtSecret, validateTokenClaims, verifyAuthToken } from '../src/config/jwtConfig.js';

// Step 8.4.3: JWT policy, server-side sessions, session invalidation, realtime user/session authorization, stalled-query protection.
process.env.POS_REALTIME_SWEEP_MS = '1000'; // shortest permitted sweep interval (production default 10 s)
process.env.POS_REALTIME_QUERY_TIMEOUT_MS = '300'; // permitted 100-5000 ms (production default 3 s)

const PORT = 5013;
const ORIGIN = `http://localhost:${PORT}`;
const BASE_URL = `${ORIGIN}/api`;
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
const waitFor = async (fn, ms = 4000, step = 40) => {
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
const dbOf = (id) => `tenant_${id}`;
const S = process.env.JWT_SECRET;
const cmd = (x) => client().db('admin').command(x);

function wsConnect(token) {
  return new Promise((resolve) => {
    const events = [];
    const ws = new WebSocket(`ws://localhost:${PORT}/socket.io/?EIO=4&transport=websocket`);
    const state = { connected: false, error: null, events, ws, closed: false, closedAt: null };
    ws.onclose = () => {
      state.closed = true;
      state.closedAt = Date.now();
    };
    const timer = setTimeout(() => resolve(state), 4000);
    ws.onmessage = (m) => {
      const d = String(m.data);
      if (d.startsWith('0')) ws.send(token === undefined ? '40' : `40${JSON.stringify({ token })}`);
      else if (d === '2') ws.send('3');
      else if (d.startsWith('40')) {
        state.connected = true;
        setTimeout(() => {
          clearTimeout(timer);
          resolve(state);
        }, 200);
      } else if (d.startsWith('44')) {
        state.error = d.slice(2);
        clearTimeout(timer);
        resolve(state);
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
const errCode = (w) => w.events.find((e) => e[0] === 'realtime:error')?.[1]?.code;

/** Engine.IO/Socket.IO handshake over HTTP long-polling (the second transport). */
async function pollingHandshake(token) {
  const q = 'EIO=4&transport=polling';
  const open = JSON.parse((await (await fetch(`${ORIGIN}/socket.io/?${q}`)).text()).slice(1));
  await fetch(`${ORIGIN}/socket.io/?${q}&sid=${open.sid}`, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: `40${JSON.stringify({ token })}` });
  let connected = false;
  let error = null;
  for (let i = 0; i < 4 && !connected && !error; i += 1) {
    const c = new AbortController();
    const timer = setTimeout(() => c.abort(), 2500);
    try {
      const body = await (await fetch(`${ORIGIN}/socket.io/?${q}&sid=${open.sid}`, { signal: c.signal })).text();
      for (const p of body.split('\u001e')) {
        if (p.startsWith('40')) connected = true;
        if (p.startsWith('44')) error = p.slice(2);
      }
    } catch {
      /* aborted */
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    await fetch(`${ORIGIN}/socket.io/?${q}&sid=${open.sid}`, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: '41' });
  } catch {
    /* already closed */
  }
  return { connected, error };
}

const warnings = [];
const realWarn = console.warn;
console.warn = (...a) => {
  warnings.push(a.map(String).join(' '));
  realWarn(...a);
};

async function run() {
  console.log('\n=== JWT, SESSION AND REALTIME AUTHORIZATION VERIFICATION ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  const outbox = [];
  setCustomEmailTransport(async ({ to, subject, html }) => {
    outbox.push({ to, subject, html });
    return { success: true, messageId: 'test-outbox' };
  });

  const pw = { b: 'ShopB#Ss7001', staff: 'Staff#Ss7002' };
  try {
    // ======================================================================================================
    console.log('\n[1] Centralized JWT configuration (no fallback secret)...');
    const cashier0Token = await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD);
    const reasons = {
      'missing': validateJwtSecret(undefined), 'empty': validateJwtSecret(''), 'whitespace-padded': validateJwtSecret(` ${'a1b2c3d4e5f6'.repeat(4)} `),
      'too short (31)': validateJwtSecret('abcdefghijklmnopqrstuvwxyz01234'), 'old fallback value': validateJwtSecret('laban_pos_fallback_jwt_secret'),
      'old .env.example value': validateJwtSecret('laban_dessert_pos_super_secret_jwt_key_2026'), 'repeated character': validateJwtSecret('a'.repeat(64)), 'few distinct characters': validateJwtSecret('abababababababababababababababab'),
    };
    assert(Object.values(reasons).every((r) => typeof r === 'string' && r.length > 0), `Every weak/invalid secret is rejected (${Object.keys(reasons).join(', ')})`);
    assert(Object.values(reasons).every((r) => !/laban_|a1b2c3|abababab/.test(r)), 'Rejection reasons never contain the secret');
    assert(validateJwtSecret(S) === null && validateJwtSecret('x'.repeat(5) + 'abcdefghijklmnopqrstuvwxyz0123456789') === null, 'The generated test secret and a long mixed value are accepted (minimum: 32 chars, 12+ distinct, not a known example)');
    assert(getJwtSecret() === S && assertJwtConfiguration() === true, 'The configured secret is used for signing and verification');
    // The configuration is pinned for the process lifetime, so invalid-configuration behaviour is verified in separate processes
    const childEnv = (extra = {}) => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, NODE_ENV: 'test', ...extra });
    const runChild = (code, env) => spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: BACKEND_ROOT, encoding: 'utf8', timeout: 30000, env: childEnv({ JWTCFG: pathToFileURL(path.join(BACKEND_ROOT, 'src/config/jwtConfig.js')).href, SERVERURL: pathToFileURL(path.join(BACKEND_ROOT, 'src/server.js')).href, ...env }) });
    const invalidCode = `const m = await import(process.env.JWTCFG); const o = {};
      try { m.signAuthToken({ id: '1', email: 'a@b.test', role: 'admin', tenantId: 'shop_x', sessionId: 'sess_abcdefgh01' }); o.sign = 'SIGNED'; } catch (e) { o.sign = e.code || e.name; }
      try { m.verifyAuthToken('a.b.c'); o.verify = 'NOERR'; } catch (e) { o.verify = e.code || e.name; }
      try { m.assertJwtConfiguration(); o.assert = 'OK'; } catch (e) { o.assert = e.code || e.name; }
      console.log(JSON.stringify(o));`;
    let invalidOk = true;
    let invalidLeak = false;
    for (const [label, secret] of [['missing', undefined], ['empty', ''], ['short', 'tooshortsecret'], ['example value', 'laban_dessert_pos_super_secret_jwt_key_2026'], ['old fallback', 'laban_pos_fallback_jwt_secret']]) {
      const r = runChild(invalidCode, secret === undefined ? {} : { JWT_SECRET: secret });
      const o = JSON.parse((r.stdout || '{}').trim().split('\n').pop() || '{}');
      invalidOk &&= o.sign === 'JWT_CONFIGURATION_INVALID' && o.verify === 'JWT_CONFIGURATION_INVALID' && o.assert === 'JWT_CONFIGURATION_INVALID';
      invalidLeak ||= secret ? (r.stdout + r.stderr).includes(secret) : false;
    }
    assert(invalidOk, 'With a missing, empty, short, example or old-fallback JWT_SECRET neither signing nor verification works and no fallback secret is generated (separate processes)');
    assert(!invalidLeak, 'Invalid-configuration output never contains the supplied secret');
    const http503 = runChild(`const { httpServer } = await import(process.env.SERVERURL); await new Promise((r) => httpServer.listen(0, r));
      const r = await fetch('http://127.0.0.1:' + httpServer.address().port + '/api/auth/me', { headers: { Authorization: 'Bearer a.b.c' } });
      console.log(JSON.stringify({ status: r.status, code: (await r.json().catch(() => ({}))).code })); process.exit(0);`, { POS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'pos-test-cfg-')), POS_BACKUP_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'pos-test-cfgb-')) });
    for (const d of [http503.spawnargs]) void d;
    const h = JSON.parse((http503.stdout || '{}').trim().split('\n').pop() || '{}');
    assert(h.status === 503 && h.code === 'AUTH_CONFIGURATION_ERROR', `A process running without a valid JWT_SECRET answers authenticated requests with 503 AUTH_CONFIGURATION_ERROR, never 200 (got ${h.status} ${h.code})`);
    for (const p of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('pos-test-cfg'))) fs.rmSync(path.join(os.tmpdir(), p), { recursive: true, force: true });
    const pinCode = `const m = await import(process.env.JWTCFG); const jwt = (await import('jsonwebtoken')).default;
      m.assertJwtConfiguration(); const A = process.env.JWT_SECRET; const B = 'Q'.repeat(5) + 'qwertyuiopasdfghjklzxcvbnm0123456789';
      const claims = { id: 'u1', email: 'a@b.test', role: 'admin', tenantId: 'shop_x', sessionId: 'sess_abcdefgh01' };
      const t1 = m.signAuthToken(claims);
      process.env.JWT_SECRET = B; process.env.JWT_ISSUER = 'other'; process.env.JWT_AUDIENCE = 'other';
      const t2 = m.signAuthToken(claims); const both = !!m.verifyAuthToken(t1) && !!m.verifyAuthToken(t2);
      delete process.env.JWT_SECRET; const t3 = m.signAuthToken(claims); const afterDelete = !!m.verifyAuthToken(t3);
      let withB = 'verified'; try { jwt.verify(t3, B); } catch { withB = 'rejected'; }
      let withA = 'rejected'; try { jwt.verify(t3, A, { issuer: m.JWT_ISSUER, audience: m.JWT_AUDIENCE }); withA = 'verified'; } catch {}
      console.log(JSON.stringify({ both, afterDelete, withB, withA, iss: m.JWT_ISSUER, aud: m.JWT_AUDIENCE }));`;
    const pin = JSON.parse(runChild(pinCode, { JWT_SECRET: S }).stdout.trim().split('\n').pop() || '{}');
    assert(pin.both && pin.afterDelete && pin.withB === 'rejected' && pin.withA === 'verified' && pin.iss === 'nexpos-api' && pin.aud === 'nexpos-app', 'Runtime configuration consistency: after startup, changing or deleting JWT_SECRET, JWT_ISSUER or JWT_AUDIENCE cannot alter signing or verification (the pinned configuration stays in force until restart)');
    const savedSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'R'.repeat(5) + 'qwertyuiopasdfghjklzxcvbnm0123456789';
    const afterChange = await api('GET', '/auth/me', { token: cashier0Token });
    process.env.JWT_SECRET = savedSecret;
    assert(afterChange.status === 200, 'In the running server an environment change does not invalidate or re-key existing sessions');
    assert((await api('GET', '/health')).status === 200, 'The health endpoint stays reachable');
    // the real startup path
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-test-startup-'));
    fs.mkdirSync(path.join(runDir, 'data'));
    fs.mkdirSync(path.join(runDir, 'backups'));
    const startup = (secret) => spawnSync(process.execPath, ['src/server.js'], { cwd: BACKEND_ROOT, encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, NODE_ENV: 'test', POS_DATA_DIR: path.join(runDir, 'data'), POS_BACKUP_DIR: path.join(runDir, 'backups'), PORT: '0', ...(secret === undefined ? {} : { JWT_SECRET: secret }) } });
    for (const [label, secret] of [['missing', undefined], ['empty', ''], ['short', 'tooshortsecret'], ['example value', 'laban_dessert_pos_super_secret_jwt_key_2026']]) {
      const r = startup(secret);
      assert(r.status === 1 && /\[STARTUP\].*JWT_SECRET/.test(r.stderr + r.stdout), `Server startup refuses a ${label} JWT_SECRET (exit ${r.status})`);
      assert(!(r.stderr + r.stdout).includes('tooshortsecret') && !(r.stderr + r.stdout).includes('laban_dessert'), `Startup output for a ${label} secret does not echo the secret`);
    }
    fs.rmSync(runDir, { recursive: true, force: true });
    const srcFiles = [];
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : srcFiles.push(path.join(d, e.name))));
    walk(path.join(BACKEND_ROOT, 'src'));
    const fallbackUses = srcFiles.filter((f) => f.endsWith('.js') && /process\.env\.JWT_SECRET\s*\|\|/.test(fs.readFileSync(f, 'utf8')));
    const jwtImports = srcFiles.filter((f) => f.endsWith('.js') && /jwt\.(sign|verify)\(/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(BACKEND_ROOT, f).replace(/\\/g, '/'));
    assert(fallbackUses.length === 0, 'No source file contains a runtime JWT secret fallback');
    assert(JSON.stringify(jwtImports) === JSON.stringify(['src/config/jwtConfig.js']), `jwt.sign/verify exist only in the central module (${jwtImports.join(', ')})`);

    // ---------- fixtures
    const superToken = await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD);
    const tokenA = await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD);
    const B = 'shop_ss_b';
    assert((await api('POST', '/superadmin/shops', { token: superToken, body: { shopId: B, name: 'SS Shop B', branch: 'X', phone: '+91 90000 00055', email: 'ss_b@example.test', plan: 'Enterprise', adminName: 'SS B Admin', adminEmail: 'ss_b@example.test', adminPassword: pw.b } })).status === 201, 'Fixture: shop B provisioned');
    const tokenB = await login('ss_b@example.test', pw.b);
    let counter = 0;
    const mkUser = async (adminToken, role, tenantId = A) => {
      counter += 1;
      const email = `ss_${role}_${counter}_${Date.now()}@example.test`;
      const created = await api('POST', '/users', { token: adminToken, body: { name: `SS ${role} ${counter}`, email, password: pw.staff, role } });
      const token = await login(email, pw.staff);
      return { id: created.json?.data?._id, email, password: pw.staff, token, tenantId, claims: jwt.decode(token) };
    };
    const userDoc = (u) => client().db(dbOf(u.tenantId)).collection('users').findOne({ email: u.email });
    const sessionIds = async (u) => ((await userDoc(u))?.activeSessions || []).map((s) => s.sessionId);

    // ======================================================================================================
    console.log('\n[2] Token signing and verification policy...');
    const cashier = await mkUser(tokenA, 'cashier');
    const c = cashier.claims;
    assert(JSON.parse(Buffer.from(cashier.token.split('.')[0], 'base64url').toString()).alg === JWT_ALGORITHM && JWT_ALGORITHM === 'HS256', 'Issued tokens use HS256');
    assert(c.exp - c.iat === JWT_MAX_LIFETIME_SECONDS && JWT_MAX_LIFETIME_SECONDS === 43200, 'Issued tokens expire after exactly 12 hours');
    assert(c.iss === JWT_ISSUER && c.aud === JWT_AUDIENCE && /^sess_[A-Za-z0-9_-]{24}$/.test(c.sessionId) && typeof c.id === 'string', 'Issued tokens carry issuer, audience, a random session id and a string user id');
    assert((await api('GET', '/auth/me', { token: cashier.token })).status === 200, 'A valid token with a live user and session is accepted');
    const { iat: _i, exp: _e, iss: _s, aud: _a, ...base } = c;
    const mint = (claims = base, opts = {}) => jwt.sign(claims, opts.secret || S, { algorithm: 'HS256', expiresIn: '1h', issuer: JWT_ISSUER, audience: JWT_AUDIENCE, ...opts.options });
    const bare = ({ iat, exp, iss, aud, ...rest }) => rest;
    const nowS = Math.floor(Date.now() / 1000);
    const cases = [
      ['wrong signing secret', mint(base, { secret: 'q'.repeat(48) })],
      ['unsigned (alg none)', jwt.sign(base, '', { algorithm: 'none', issuer: JWT_ISSUER, audience: JWT_AUDIENCE, expiresIn: '1h' })],
      ['HS384', mint(base, { options: { algorithm: 'HS384' } })],
      ['HS512', mint(base, { options: { algorithm: 'HS512' } })],
      ['missing expiration', jwt.sign(base, S, { algorithm: 'HS256', issuer: JWT_ISSUER, audience: JWT_AUDIENCE })],
      ['expired', jwt.sign({ ...base, iat: nowS - 7200, exp: nowS - 60 }, S, { algorithm: 'HS256', issuer: JWT_ISSUER, audience: JWT_AUDIENCE })],
      ['13-hour lifetime', jwt.sign({ ...base, iat: nowS, exp: nowS + 13 * 3600 }, S, { algorithm: 'HS256', issuer: JWT_ISSUER, audience: JWT_AUDIENCE })],
      ['7-day lifetime (legacy format)', jwt.sign(base, S, { algorithm: 'HS256', expiresIn: '7d' })],
      ['wrong issuer', mint(base, { options: { issuer: 'someone-else' } })],
      ['wrong audience', mint(base, { options: { audience: 'other-app' } })],
      ['missing issuer', jwt.sign(base, S, { algorithm: 'HS256', expiresIn: '1h', audience: JWT_AUDIENCE })],
      ['missing audience', jwt.sign(base, S, { algorithm: 'HS256', expiresIn: '1h', issuer: JWT_ISSUER })],
      ['missing session id', mint({ ...base, sessionId: undefined })],
      ['malformed session id', mint({ ...base, sessionId: 'not a session' })],
      ['missing user id', mint({ ...base, id: undefined })],
      ['numeric user id', mint({ ...base, id: 12345 })],
      ['object user id', mint({ ...base, id: { $ne: null } })],
      ['unsupported role', mint({ ...base, role: 'root' })],
      ['non-string tenant', mint({ ...base, tenantId: 42 })],
      ['super admin carrying a tenant', mint({ ...base, role: 'superadmin' })],
      ['non-numeric pwdAt', mint({ ...base, pwdAt: 'x' })],
      ['malformed token', 'abc.def.ghi'],
      ['legacy PIN-era token (old claims, 7d, no iss/aud)', jwt.sign({ id: 'manager_counter', email: 'counter@nexpos.pos', role: 'admin', tenantId: A }, S, { expiresIn: '7d' })],
    ];
    const statuses = {};
    for (const [label, t] of cases) statuses[label] = (await api('GET', '/auth/me', { token: t })).status;
    assert(Object.values(statuses).every((s) => s === 401), `All ${cases.length} invalid-token variants are refused with HTTP 401 (${[...new Set(Object.values(statuses))].join(',')})`);
    const socketRefusals = [];
    for (const [label, t] of cases.slice(0, 12)) {
      const w = await wsConnect(t);
      socketRefusals.push(!w.connected);
      w.ws.close();
    }
    assert(socketRefusals.every(Boolean), 'The same invalid tokens are refused at the WebSocket handshake (HTTP and Socket.IO share one policy)');
    assert(!(await pollingHandshake(cases[5][1])).connected && !(await pollingHandshake(cases[8][1])).connected, 'Expired and wrong-issuer tokens are also refused over the polling transport');

    // ======================================================================================================
    console.log('\n[3] Server-side session enforcement...');
    const sess0 = await sessionIds(cashier);
    assert(sess0.length === 1 && sess0[0] === c.sessionId, 'Login created exactly one server-side session matching the token');
    const ghostUser = mint({ ...base, id: '64b7f0c2a1b2c3d4e5f60718', email: 'ghost@example.test', sessionId: 'sess_ghostghost0001' });
    assert((await api('GET', '/products', { token: ghostUser })).status === 401, 'A well-formed token for a nonexistent user is refused');
    assert((await api('GET', '/products', { token: mint({ ...base, sessionId: 'sess_doesnotexist0001' }) })).status === 401, 'A well-formed token whose session does not exist is refused');
    const manager = await mkUser(tokenA, 'manager');
    assert((await api('GET', '/products', { token: mint({ ...base, sessionId: manager.claims.sessionId }) })).status === 401, 'Another user\'s session id never authorizes this user (ownership mismatch)');
    assert((await api('GET', '/products', { token: mint(bare({ ...manager.claims, id: cashier.claims.id, email: cashier.email })) })).status === 401, 'A token mixing one user\'s identity with another user\'s session is refused');
    const cashierB = await mkUser(tokenB, 'cashier', B);
    assert((await api('GET', '/products', { token: mint({ ...base, tenantId: B }) })).status === 401, 'A token claiming another shop\'s tenant for this user is refused (cross-tenant mismatch)');
    assert((await api('GET', '/products', { token: mint(bare({ ...cashierB.claims, sessionId: cashier.claims.sessionId })) })).status === 401, 'A session from shop A can never authorize a user of shop B');
    await client().db(dbOf(A)).collection('users').updateOne({ email: cashier.email }, { $set: { 'activeSessions.0.loginDate': new Date(Date.now() - 13 * 3600 * 1000) } });
    assert((await api('GET', '/products', { token: cashier.token })).status === 401, 'A session older than the 12-hour maximum is refused even though the token has not expired');
    await client().db(dbOf(A)).collection('users').updateOne({ email: cashier.email }, { $set: { 'activeSessions.0.loginDate': new Date() } });
    assert((await api('GET', '/products', { token: cashier.token })).status === 200, 'The same session works again once its age is within bounds (control)');
    // independent devices
    const tabletLogin = await api('POST', '/auth/login', { body: { email: cashier.email, password: cashier.password } });
    const tablet = tabletLogin.json.token;
    assert(tablet !== cashier.token && jwt.decode(tablet).sessionId !== c.sessionId && (await sessionIds(cashier)).length === 2, 'A second device gets its own independent session');
    assert((await api('GET', '/products', { token: cashier.token })).status === 200 && (await api('GET', '/products', { token: tablet })).status === 200, 'Both devices work independently');
    // no write per authenticated request
    const ops = async () => (await client().db('admin').command({ serverStatus: 1 })).opcounters;
    const o1 = await ops();
    for (let i = 0; i < 25; i += 1) await api('GET', '/products', { token: tablet });
    const o2 = await ops();
    assert(o2.update - o1.update === 0 && o2.insert - o1.insert === 0, `25 authenticated requests caused no database writes (updates +${o2.update - o1.update}, inserts +${o2.insert - o1.insert})`);

    // ======================================================================================================
    console.log('\n[4] Logout, logout-all, logout-other...');
    const wsPhone = await wsConnect(cashier.token);
    const wsTablet = await wsConnect(tablet);
    assert(wsPhone.connected && wsTablet.connected, 'Both devices have realtime connections');
    const out1 = await api('POST', '/auth/logout', { token: cashier.token });
    assert(out1.status === 200, 'Normal logout succeeds');
    assert((await api('GET', '/products', { token: cashier.token })).status === 401 && (await api('POST', '/auth/logout', { token: cashier.token })).status === 401, 'The logged-out token cannot be reused');
    assert((await api('GET', '/products', { token: tablet })).status === 200 && (await sessionIds(cashier)).join() === jwt.decode(tablet).sessionId, 'The other device\'s session survives a normal logout');
    assert((await waitFor(() => wsPhone.closed, 2000)) !== null && errCode(wsPhone) === 'SESSION_REVOKED' && !wsTablet.closed, 'Only the logged-out session\'s realtime connection was disconnected');
    const re = await wsConnect(cashier.token);
    assert(!re.connected, 'The logged-out session cannot reconnect');
    re.ws.close();
    const s3 = await login(cashier.email, cashier.password);
    const s4 = await login(cashier.email, cashier.password);
    const ws3 = await wsConnect(s3);
    const ws4 = await wsConnect(s4);
    assert((await api('POST', '/users/sessions/logout-other', { token: s3 })).status === 200, 'Log out of other devices succeeds');
    assert((await api('GET', '/products', { token: s3 })).status === 200 && (await api('GET', '/products', { token: tablet })).status === 401 && (await api('GET', '/products', { token: s4 })).status === 401, 'Only the calling session survives "log out other devices"');
    assert((await waitFor(() => ws4.closed, 2000)) !== null && !ws3.closed, 'Other devices\' realtime connections are dropped; the caller\'s stays');
    const s5 = await login(cashier.email, cashier.password);
    assert((await api('POST', '/users/sessions/logout-all', { token: s5 })).status === 200, 'Logout all devices succeeds');
    assert((await api('GET', '/products', { token: s5 })).status === 401 && (await api('GET', '/products', { token: s3 })).status === 401 && (await sessionIds(cashier)).length === 0, 'Every session of the user is gone and no token works');
    assert((await waitFor(() => ws3.closed, 2000)) !== null, 'All of the user\'s realtime connections are dropped');
    assert((await api('POST', '/auth/login', { body: { email: cashier.email, password: cashier.password } })).status === 200, 'A fresh sign-in works after logout-all');

    // ======================================================================================================
    console.log('\n[5] Password change, reset and administrative changes...');
    const pwUser = await mkUser(tokenA, 'waiter');
    const pwSecond = await login(pwUser.email, pwUser.password);
    const wsPw = await wsConnect(pwUser.token);
    assert((await api('POST', '/auth/change-password', { token: pwUser.token, body: { currentPassword: pwUser.password, newPassword: 'NewPass#Ss7003' } })).status === 200, 'Password change succeeds');
    assert((await api('GET', '/products', { token: pwUser.token })).status === 401 && (await api('GET', '/products', { token: pwSecond })).status === 401, 'Both existing tokens are dead after a password change');
    assert((await sessionIds(pwUser)).length === 0 && (await waitFor(() => wsPw.closed, 2000)) !== null, 'Sessions were cleared and the realtime connection dropped');
    assert((await api('POST', '/auth/login', { body: { email: pwUser.email, password: pwUser.password } })).status === 401 && !!(await login(pwUser.email, 'NewPass#Ss7003')), 'Fresh authentication is required: the old password fails, the new one works');
    // email reset flow
    const rUser = await mkUser(tokenA, 'kitchen');
    const rWs = await wsConnect(rUser.token);
    assert((await api('POST', '/auth/reset-password', { body: { email: rUser.email } })).status === 200, 'Password reset email requested');
    const mail = outbox.filter((m) => m.to === rUser.email && /reset-password\?token=/.test(m.html)).pop();
    const resetToken = decodeURIComponent((mail?.html.match(/reset-password\?token=([^"'&<\s]+)/) || [])[1] || '');
    assert(resetToken.length > 20, 'A reset token was delivered to the (captured) mailbox');
    assert((await api('POST', '/auth/reset-password/confirm', { body: { token: resetToken, password: 'Reset#Ss7004' } })).status === 200, 'The reset is confirmed');
    assert((await api('GET', '/products', { token: rUser.token })).status === 401 && (await sessionIds(rUser)).length === 0, 'A completed reset invalidates the existing token and clears the sessions');
    assert((await waitFor(() => rWs.closed, 2000)) !== null && !!(await login(rUser.email, 'Reset#Ss7004')), 'The realtime connection is dropped and the new password signs in');
    // administrative reset
    const aUser = await mkUser(tokenA, 'cashier');
    const aWs = await wsConnect(aUser.token);
    assert((await api('POST', `/users/${aUser.id}/reset-password`, { token: tokenA, body: { newPassword: 'AdminSet#Ss7005' } })).status === 200, 'An administrator resets another user\'s password');
    assert((await api('GET', '/products', { token: aUser.token })).status === 401 && (await waitFor(() => aWs.closed, 2000)) !== null && (await sessionIds(aUser)).length === 0, 'The user\'s token, sessions and realtime connection are gone');
    // super admin resets a shop admin
    const bAdminWs = await wsConnect(tokenB);
    const shopB = (await api('GET', '/superadmin/shops', { token: superToken })).json.data.find((s) => s.shopId === B);
    assert((await api('POST', `/superadmin/shops/${shopB._id}/reset-admin-password`, { token: superToken, body: { newPassword: 'SuperSet#Ss7006' } })).status === 200, 'The Super Admin resets a shop admin\'s password');
    assert((await api('GET', '/products', { token: tokenB })).status === 401 && (await waitFor(() => bAdminWs.closed, 2000)) !== null, 'The shop admin\'s old token is dead and the realtime connection dropped');
    const tokenB2 = await login('ss_b@example.test', 'SuperSet#Ss7006');
    assert(!!tokenB2, 'The shop admin signs in with the new password');

    // ======================================================================================================
    console.log('\n[6] Deactivation, reactivation and deletion...');
    const dUser = await mkUser(tokenA, 'manager');
    const dWs = await wsConnect(dUser.token);
    assert((await api('PATCH', `/users/${dUser.id}/status`, { token: tokenA, body: { status: 'inactive' } })).status === 200, 'Account deactivated');
    assert([401, 403].includes((await api('GET', '/products', { token: dUser.token })).status) && (await waitFor(() => dWs.closed, 2000)) !== null && (await sessionIds(dUser)).length === 0, 'HTTP access refused, realtime dropped, sessions revoked');
    assert((await api('POST', '/auth/login', { body: { email: dUser.email, password: dUser.password } })).status === 403, 'A deactivated account cannot sign in');
    assert((await api('PATCH', `/users/${dUser.id}/status`, { token: tokenA, body: { status: 'active' } })).status === 200, 'Account reactivated');
    assert((await api('GET', '/products', { token: dUser.token })).status === 401, 'Reactivation does NOT restore the old token');
    assert(!!(await login(dUser.email, dUser.password)), 'A fresh legitimate login works after reactivation');
    const delUser = await mkUser(tokenA, 'cashier');
    const delWs = await wsConnect(delUser.token);
    await client().db(dbOf(A)).collection('users').deleteOne({ email: delUser.email });
    await client().db('platform_master').collection('users').deleteOne({ email: delUser.email });
    assert((await api('GET', '/products', { token: delUser.token })).status === 401, 'A deleted account\'s token is refused immediately over HTTP');
    assert((await waitFor(() => delWs.closed, 4500)) !== null && errCode(delWs) === 'ACCOUNT_REVOKED', 'Its realtime connection is dropped by the sweep (ACCOUNT_REVOKED)');

    // ======================================================================================================
    console.log('\n[7] Realtime sweep: external changes, expiry, overhead, cleanup...');
    const legit = await mkUser(tokenA, 'cashier');
    const wsLegit = await wsConnect(legit.token);
    assert(wsLegit.connected && (await pollingHandshake(legit.token)).connected, 'A legitimate user connects over WebSocket and polling');
    assert(emitToTenant(A, 'menu:itemUpdated', { probe: 'legit-event' }) && (await waitFor(() => wsLegit.events.some((e) => e[1]?.probe === 'legit-event'), 1500)) !== null, 'A legitimate socket receives tenant events');
    const externals = [
      ['session removed from the database', (u) => client().db(dbOf(A)).collection('users').updateOne({ email: u.email }, { $set: { activeSessions: [] } }), 'SESSION_REVOKED'],
      ['user deactivated in the database', (u) => client().db(dbOf(A)).collection('users').updateOne({ email: u.email }, { $set: { status: 'inactive' } }), 'ACCOUNT_REVOKED'],
      ['user deleted from the database', (u) => client().db(dbOf(A)).collection('users').deleteOne({ email: u.email }), 'ACCOUNT_REVOKED'],
      ['password changed in the database', (u) => client().db(dbOf(A)).collection('users').updateOne({ email: u.email }, { $set: { passwordUpdatedAt: new Date(Date.now() + 2000) } }), 'SESSION_REVOKED'],
    ];
    for (const [label, mutate, code] of externals) {
      const u = await mkUser(tokenA, 'cashier');
      const w = await wsConnect(u.token);
      const t0 = Date.now();
      await mutate(u);
      const ms = await waitFor(() => w.closed, 4500);
      assert(ms !== null && errCode(w) === code, `External change "${label}": socket dropped with ${code} in ${Date.now() - t0} ms (sweep interval 1000 ms, query timeout 300 ms)`);
      const retry = await wsConnect(u.token);
      assert(!retry.connected, `External change "${label}": reconnection with the same token is refused`);
      retry.ws.close();
    }
    assert(!wsLegit.closed, 'An unaffected user\'s socket stayed connected through all of those changes');
    // token expiration while connected
    const shortUser = await mkUser(tokenA, 'cashier');
    const shortToken = signAuthToken(bare(shortUser.claims), { expiresInSeconds: 2 });
    const wsShort = await wsConnect(shortToken);
    assert(wsShort.connected, 'A token with 2 seconds left connects');
    const expMs = await waitFor(() => wsShort.closed, 5000);
    assert(expMs !== null && errCode(wsShort) === 'TOKEN_EXPIRED', `The socket is dropped with TOKEN_EXPIRED after the token expires (${expMs} ms)`);
    assert((await api('GET', '/auth/me', { token: shortToken })).status === 401, 'The same expired token is refused over HTTP');
    // tenant isolation of events
    const wsA = await wsConnect((await mkUser(tokenA, 'cashier')).token);
    const wsB = await wsConnect(tokenB2);
    emitToTenant(B, 'menu:itemUpdated', { probe: 'only-b' });
    await sleep(500);
    assert(wsB.events.some((e) => e[1]?.probe === 'only-b') && !wsA.events.some((e) => e[1]?.probe === 'only-b') && !wsLegit.events.some((e) => e[1]?.probe === 'only-b'), 'Events stay inside their own tenant room');
    // query budget does not scale with the number of sockets
    const budget = async () => {
      const s1 = getRealtimeSweepStats();
      await sleep(5000);
      const s2 = getRealtimeSweepStats();
      const ticks = s2.ticks - s1.ticks;
      return { ticks, shop: (s2.shopQueries - s1.shopQueries) / ticks, users: (s2.userQueries - s1.userQueries) / ticks };
    };
    const small = await budget();
    const extra = [];
    for (let i = 0; i < 8; i += 1) extra.push(await wsConnect(i % 2 ? legit.token : tokenB2));
    const large = await budget();
    assert(small.shop <= 1.3 && large.shop <= 1.3 && large.users <= small.users + 0.5, `Query cost per sweep tick is constant when sockets grow ${getIO().of('/').sockets.size - 8} -> ${getIO().of('/').sockets.size} (shop queries/tick ${small.shop.toFixed(2)} -> ${large.shop.toFixed(2)}, user queries/tick ${small.users.toFixed(2)} -> ${large.users.toFixed(2)})`);
    assert(getRealtimeSweepStats().timers === 1, 'Exactly one interval timer serves all sockets');
    for (const w of [...extra, wsA, wsB, wsLegit]) w.ws.close();
    assert((await waitFor(() => getIO().of('/').sockets.size === 0 && getRealtimeSweepStats().timers === 0, 4000)) !== null, 'All sockets closed: zero sockets and zero timers');
    const closeListeners = httpServer.listenerCount('close');
    for (let i = 0; i < 10; i += 1) {
      const w = await wsConnect(legit.token);
      w.ws.close();
    }
    await waitFor(() => getIO().of('/').sockets.size === 0, 3000);
    assert(httpServer.listenerCount('close') === closeListeners && getRealtimeSweepStats().timers === 0, 'No listener or timer accumulates over connect/disconnect cycles');

    // ======================================================================================================
    console.log('\n[8] Stalled and failing authorization checks (database fault injection)...');
    let injectable = true;
    try {
      await cmd({ configureFailPoint: 'failCommand', mode: 'off' });
    } catch {
      injectable = false;
    }
    assert(injectable, 'The isolated database supports fault injection');
    if (injectable) {
      const victim = await mkUser(tokenA, 'cashier');
      const wsV = await wsConnect(victim.token);
      const before = getRealtimeSweepStats();
      await cmd({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: ['find'], blockConnection: true, blockTimeMS: 4000 } });
      const t0 = Date.now();
      const droppedMs = await waitFor(() => wsV.closed, 4000);
      const afterStall = getRealtimeSweepStats();
      assert(droppedMs !== null && droppedMs < 3000, `A stalled authorization query is cut off by the watchdog and the socket is dropped in ${droppedMs} ms (stall injected: 4000 ms; query timeout 300 ms, watchdog 800 ms)`);
      assert(errCode(wsV) === 'AUTHORIZATION_UNAVAILABLE' && afterStall.deadlineExpiries === before.deadlineExpiries + 1 && afterStall.suspended === true, 'The drop reason is AUTHORIZATION_UNAVAILABLE, the deadline expiry is counted and tenant events are suspended');
      assert(afterStall.ticks - before.ticks <= 3, `Overlapping sweeps were prevented while the check was stalled (ticks +${afterStall.ticks - before.ticks})`);
      assert(emitToTenant(A, 'menu:itemUpdated', { probe: 'during-stall' }) === false, 'Protected events are suppressed when authorization cannot be verified');
      await sleep(Math.max(0, 4300 - (Date.now() - t0))); // the blocked query finally answers
      const late = getRealtimeSweepStats();
      assert(late.suspended === true && emitToTenant(A, 'menu:itemUpdated', { probe: 'after-late-result' }) === false, 'The late result of the expired check does not restore authorization');
      await cmd({ configureFailPoint: 'failCommand', mode: 'off' });
      const back = await wsConnect(victim.token);
      assert(back.connected && getRealtimeSweepStats().suspended === false, 'Recovery needs a fresh, successful handshake (which clears the suspension)');
      assert(emitToTenant(A, 'menu:itemUpdated', { probe: 'recovered' }) === true && (await waitFor(() => back.events.some((e) => e[1]?.probe === 'recovered'), 1500)) !== null, 'Events flow again after recovery');
      // failing (not stalled) query
      await cmd({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: ['find'], errorCode: 2 } });
      const failMs = await waitFor(() => back.closed, 4500);
      await cmd({ configureFailPoint: 'failCommand', mode: 'off' });
      assert(failMs !== null && errCode(back) === 'AUTHORIZATION_UNAVAILABLE' && getRealtimeSweepStats().lastError, `A failing authorization query disconnects the socket in ${failMs} ms and fails closed`);
      // production outage
      const outageWs = await wsConnect(victim.token);
      process.env.RENDER = 'true';
      await mongoose.disconnect();
      await sleep(150);
      const rs = [await api('GET', '/products', { token: victim.token }), await api('GET', '/products', { token: tokenA })];
      assert(rs.every((r) => r.status === 503 && r.json?.code === 'DATABASE_UNAVAILABLE'), 'Production outage: valid, well-formed tokens get 503 (claims alone never authenticate)');
      assert((await waitFor(() => outageWs.closed, 4500)) !== null && !(await wsConnect(victim.token)).connected, 'Production outage: existing sockets dropped and new handshakes refused');
      delete process.env.RENDER;
      await mongoose.connect(isolation.allowedMongoUri);
      await sleep(300);
      assert((await api('GET', '/products', { token: victim.token })).status === 200 && outageWs.closed, 'After recovery the legitimate session is re-validated against the database and works; the old socket stays closed');
      const reconnect = await wsConnect(victim.token);
      assert(reconnect.connected, 'A fresh handshake after recovery succeeds');
      reconnect.ws.close();
    }

    // ======================================================================================================
    console.log('\n[9] Realtime timing configuration bounds (sweep 1-15 s, query timeout 0.1-5 s)...');
    {
      const SW = 'POS_REALTIME_SWEEP_MS';
      const QT = 'POS_REALTIME_QUERY_TIMEOUT_MS';
      const warned = [];
      const resolve = (env) => {
        warned.length = 0;
        return resolveRealtimeTiming(env, (name) => warned.push(name));
      };
      const dflt = resolve({});
      assert(dflt.sweepMs === 10000 && dflt.queryTimeoutMs === 3000 && dflt.watchdogMs === 3500 && dflt.freshnessMs === 24000 && warned.length === 0, 'Missing configuration uses the documented defaults (sweep 10 s, query timeout 3 s, watchdog 3.5 s, freshness 24 s) without a warning');
      const explicit = resolve({ [SW]: '10000', [QT]: '3000' });
      assert(explicit.freshnessMs === 24000 && warned.length === 0, 'Explicit default values are accepted');
      const lo = resolve({ [SW]: '1000', [QT]: '100' });
      assert(lo.sweepMs === 1000 && lo.queryTimeoutMs === 100 && lo.watchdogMs === 600 && lo.freshnessMs === 3100 && warned.length === 0, 'The minimum values (1000 ms / 100 ms) are accepted');
      const hi = resolve({ [SW]: '15000', [QT]: '5000' });
      assert(hi.sweepMs === 15000 && hi.queryTimeoutMs === 5000 && hi.watchdogMs === 5500 && hi.freshnessMs === 36000 && hi.freshnessMs === REALTIME_TIMING_LIMITS.maxFreshness && warned.length === 0, 'The maximum values (15000 ms / 5000 ms) are accepted and give exactly the 36 s maximum freshness deadline');
      assert(resolve({ [SW]: '', [QT]: '   ' }).freshnessMs === 24000 && warned.length === 0, 'Empty / blank values count as missing (defaults, no warning)');
      const badSweep = ['0', '-1', '-15000', 'abc', '1.5', '10000.0', '1e4', 'Infinity', '-Infinity', 'NaN', '999', '15001', '999999999', '3600000', '99999999999999999999', '0x2710', '10 000', '+5000'];
      const badQuery = ['0', '-5', 'x', '2.5', '99', '5001', '60000', 'Infinity', '1e3', '100ms'];
      let sweepOk = true;
      let queryOk = true;
      let noClamp = true;
      let namesOnly = true;
      for (const v of badSweep) {
        const r = resolve({ [SW]: v });
        sweepOk &&= r.sweepMs === 10000 && r.queryTimeoutMs === 3000 && r.freshnessMs === 24000;
        noClamp &&= r.sweepMs !== 15000;
        namesOnly &&= warned.length === 1 && warned[0] === SW;
      }
      for (const v of badQuery) {
        const r = resolve({ [QT]: v });
        queryOk &&= r.queryTimeoutMs === 3000 && r.sweepMs === 10000 && r.freshnessMs === 24000;
        noClamp &&= r.queryTimeoutMs !== 5000;
        namesOnly &&= warned.length === 1 && warned[0] === QT;
      }
      assert(sweepOk, `Invalid sweep intervals fall back to the 10 s default (zero, negatives, non-numeric, fractional, exponent, infinite, below minimum, above maximum, huge: ${badSweep.length} cases)`);
      assert(queryOk, `Invalid query timeouts fall back to the 3 s default (${badQuery.length} cases)`);
      assert(noClamp && namesOnly, 'Invalid values are never clamped to a bound, and each invalid variable raises exactly one warning naming only that variable');
      let worst = 0;
      let inBounds = true;
      const alphabet = ['0', '1', '5', '9', '-', '.', 'e', ' ', 'x', 'I'];
      for (let i = 0; i < 3000; i += 1) {
        const rnd = () => Array.from({ length: 1 + Math.floor(Math.random() * 7) }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
        const r = resolve({ [SW]: rnd(), [QT]: rnd() });
        worst = Math.max(worst, r.freshnessMs);
        inBounds &&= r.sweepMs >= 1000 && r.sweepMs <= 15000 && r.queryTimeoutMs >= 100 && r.queryTimeoutMs <= 5000 && r.watchdogMs === r.queryTimeoutMs + 500;
      }
      assert(inBounds && worst <= 36000, `3000 random configurations never leave the approved ranges; largest derived freshness deadline ${worst} ms (limit 36000 ms)`);
      // the real (logging) path: sanitized and not repeated
      const logged0 = warnings.length;
      const secretish = '424242424';
      resolveRealtimeTiming({ [SW]: secretish });
      resolveRealtimeTiming({ [SW]: secretish });
      const fresh = warnings.slice(logged0).filter((w) => w.includes('[REALTIME]'));
      assert(fresh.length === 1 && fresh[0].includes(SW) && !fresh[0].includes(secretish), 'The logged warning names the variable, never prints the supplied value, and is not repeated every read');
    }

    // ======================================================================================================
    console.log('\n[10] Timing boundaries on the live sweep...');
    {
      const SW = 'POS_REALTIME_SWEEP_MS';
      const QT = 'POS_REALTIME_QUERY_TIMEOUT_MS';
      const idle = async () => (await waitFor(() => getIO().of('/').sockets.size === 0 && getRealtimeSweepStats().timers === 0, 8000)) !== null;
      assert(await idle(), 'Precondition: no sockets and no sweep timer (an idle server performs no sweep)');
      const ticks0 = getRealtimeSweepStats().ticks;
      await sleep(2500);
      assert(getRealtimeSweepStats().ticks === ticks0 && getRealtimeSweepStats().timers === 0, 'An idle server performs no sweep ticks and therefore no sweep queries');
      // an invalid configuration cannot stretch the window
      process.env[SW] = '3600000';
      process.env[QT] = '-1';
      const probeUser = await mkUser(tokenA, 'cashier');
      const wsProbe = await wsConnect(probeUser.token);
      const st = getRealtimeSweepStats();
      assert(wsProbe.connected && st.intervalMs === 10000 && st.queryTimeoutMs === 3000 && st.freshnessDeadlineMs === 24000, `Invalid settings (3600000 / -1) leave the live sweep at the secure defaults (interval ${st.intervalMs}, timeout ${st.queryTimeoutMs}, freshness ${st.freshnessDeadlineMs})`);
      wsProbe.ws.close();
      assert(await idle(), 'The default-timing sweep timer is removed when the socket closes');
      const stall = async (label, sweepMs, timeoutMs, blockMs, maxDropMs, minDropMs) => {
        process.env[SW] = String(sweepMs);
        process.env[QT] = String(timeoutMs);
        const u = await mkUser(tokenA, 'cashier');
        const w = await wsConnect(u.token);
        const before = getRealtimeSweepStats();
        // every find is held for the window (not just the next one), so an unrelated background read cannot absorb the fault
        await cmd({ configureFailPoint: 'failCommand', mode: 'alwaysOn', data: { failCommands: ['find'], blockConnection: true, blockTimeMS: blockMs } });
        const t0 = Date.now();
        const ms = await waitFor(() => w.closed, maxDropMs + 3000, 25);
        const after = getRealtimeSweepStats();
        assert(ms !== null && ms <= maxDropMs && ms >= minDropMs && errCode(w) === 'AUTHORIZATION_UNAVAILABLE' && after.deadlineExpiries === before.deadlineExpiries + 1, `${label}: the stalled check is cut off by the watchdog and the socket is dropped after ${ms} ms (watchdog ${timeoutMs + 500} ms, stall ${blockMs} ms, allowed window ${minDropMs}-${maxDropMs} ms)`);
        assert(emitToTenant(A, 'menu:itemUpdated', { probe: 'stalled' }) === false, `${label}: events are suppressed while authorization cannot be verified`);
        await cmd({ configureFailPoint: 'failCommand', mode: 'off' });
        await sleep(Math.max(0, blockMs + 600 - (Date.now() - t0))); // let the held reads drain
        w.ws.close();
        await idle();
      };
      await stall('Minimum timing (1000 ms / 100 ms)', 1000, 100, 4000, 1000 + 600 + 700, 50);
      await stall('Maximum query timeout (1000 ms / 5000 ms)', 1000, 5000, 8000, 1000 + 5500 + 900, 5400);
      // freshness deadline guard: a starved scheduler must not leave events flowing
      process.env[SW] = '1000';
      process.env[QT] = '100';
      const fu = await mkUser(tokenA, 'cashier');
      const wsF = await wsConnect(fu.token);
      await sleep(1500);
      const fresh0 = getRealtimeSweepStats();
      const t0 = Date.now();
      while (Date.now() - t0 < 3400) {
        /* block the event loop longer than the 3100 ms freshness deadline: no sweep can run */
      }
      const guarded = emitToTenant(A, 'menu:itemUpdated', { probe: 'starved' });
      assert(fresh0.freshnessDeadlineMs === 3100 && guarded === false, 'With the event loop starved past the freshness deadline, protected events are suppressed before any sweep can run');
      const resumed = await waitFor(() => wsF.events.some((e) => e[1]?.probe === 'resumed') || (emitToTenant(A, 'menu:itemUpdated', { probe: 'resumed' }) && false), 5000, 100);
      assert(resumed !== null && !wsF.closed, 'After the next successful sweep authorization is fresh again, the socket stayed connected and events resume');
      wsF.ws.close();
      await idle();
      process.env[SW] = '1000';
      process.env[QT] = '300';
      assert(getRealtimeSweepStats().timers === 0, 'Timer and listener cleanup is intact after the boundary tests');
    }

    // ======================================================================================================
    console.log('\n[11] Session concurrency and ordering...');
    {
      const consistent = async (token) => {
        const status = (await api('GET', '/auth/me', { token })).status;
        const sid = jwt.decode(token)?.sessionId;
        return { status, stored: (await sessionIdsByEmail(token)).includes(sid) };
      };
      const sessionIdsByEmail = async (token) => {
        const email = jwt.decode(token)?.email;
        const doc = await client().db(dbOf(A)).collection('users').findOne({ email });
        return (doc?.activeSessions || []).map((s) => s.sessionId);
      };
      // concurrent independent device logins
      const du = await mkUser(tokenA, 'cashier');
      const logins = await Promise.all(Array.from({ length: 5 }, () => api('POST', '/auth/login', { body: { email: du.email, password: du.password } })));
      const toks = logins.map((r) => r.json?.token);
      const statuses = await Promise.all(toks.map((t) => api('GET', '/products', { token: t })));
      assert(toks.every(Boolean) && new Set(toks.map((t) => jwt.decode(t).sessionId)).size === 5 && statuses.every((r) => r.status === 200), 'Five simultaneous logins create five distinct, independently valid sessions');
      // login vs logout-all
      let ok = true;
      for (let i = 0; i < 6; i += 1) {
        const old = await login(du.email, du.password);
        const [l, out] = await Promise.all([api('POST', '/auth/login', { body: { email: du.email, password: du.password } }), api('POST', '/users/sessions/logout-all', { token: old })]);
        const oldDead = (await api('GET', '/auth/me', { token: old })).status === 401;
        const c = await consistent(l.json.token);
        ok &&= out.status === 200 && oldDead && (c.status === 200) === c.stored;
      }
      assert(ok, 'Simultaneous login and logout-all (6 rounds): the older session always dies, and the new token works exactly when its session is stored (never a token for a session the server does not hold)');
      // login vs self-service revoke of one session
      const rv = await login(du.email, du.password);
      const [l2, r2] = await Promise.all([api('POST', '/auth/login', { body: { email: du.email, password: du.password } }), api('POST', `/users/sessions/logout/${jwt.decode(rv).sessionId}`, { token: rv })]);
      assert(r2.status === 200 && (await api('GET', '/auth/me', { token: rv })).status === 401 && (await api('GET', '/auth/me', { token: l2.json.token })).status === 200, 'Simultaneous login and revocation of one session: only the revoked session dies');
      // eviction at the 15-session limit
      const eu = await mkUser(tokenA, 'cashier');
      const first = eu.token;
      const wsFirst = await wsConnect(first);
      for (let i = 0; i < 15; i += 1) await login(eu.email, eu.password);
      const stored = await sessionIds(eu);
      assert(stored.length === 15 && !stored.includes(jwt.decode(first).sessionId), `At the limit the oldest session is evicted (15 sessions kept, oldest gone)`);
      assert((await api('GET', '/auth/me', { token: first })).status === 401, 'The evicted session loses HTTP access immediately');
      assert((await waitFor(() => wsFirst.closed, 4500)) !== null && errCode(wsFirst) === 'SESSION_REVOKED', 'The evicted session loses realtime access within the authorization window (SESSION_REVOKED)');
      // login in flight while the password changes (the login's session write is held back by a database delay)
      const hold = (ms) => cmd({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: ['update'], blockConnection: true, blockTimeMS: ms } });
      const pu = await mkUser(tokenA, 'cashier');
      await hold(1500);
      const inflight = api('POST', '/auth/login', { body: { email: pu.email, password: pu.password } });
      await sleep(500);
      const adminToken = tokenA;
      const reset = await api('POST', `/users/${pu.id}/reset-password`, { token: adminToken, body: { newPassword: 'Changed#Ss7101' } });
      const late = await inflight;
      await cmd({ configureFailPoint: 'failCommand', mode: 'off' });
      assert(reset.status === 200, 'The password change completed while a login was in flight');
      assert(!late.json?.token || (await api('GET', '/auth/me', { token: late.json.token })).status === 401, `A login that started before the password change cannot use its token afterwards (login answered ${late.status})`);
      // login in flight while the account is deactivated, then reactivated
      const au = await mkUser(tokenA, 'cashier');
      await hold(1500);
      const inflight2 = api('POST', '/auth/login', { body: { email: au.email, password: au.password } });
      await sleep(500);
      const deact = await api('PATCH', `/users/${au.id}/status`, { token: tokenA, body: { status: 'inactive' } });
      const late2 = await inflight2;
      await cmd({ configureFailPoint: 'failCommand', mode: 'off' });
      const during = late2.json?.token ? (await api('GET', '/auth/me', { token: late2.json.token })).status : 401;
      const react = await api('PATCH', `/users/${au.id}/status`, { token: tokenA, body: { status: 'active' } });
      const after = late2.json?.token ? (await api('GET', '/auth/me', { token: late2.json.token })).status : 401;
      assert(deact.status === 200 && react.status === 200 && during !== 200, `A login in flight during deactivation gets no access while the account is inactive (login answered ${late2.status})`);
      assert(after === 401, `A login that started before deactivation cannot regain access after reactivation (token status after reactivation: ${after})`);
      // repeated password resets inside the timestamp precision
      const ru = await mkUser(tokenA, 'cashier');
      await api('POST', `/users/${ru.id}/reset-password`, { token: tokenA, body: { newPassword: 'Quick#Ss7102' } });
      const between = await login(ru.email, 'Quick#Ss7102');
      await api('POST', `/users/${ru.id}/reset-password`, { token: tokenA, body: { newPassword: 'Quick#Ss7103' } });
      assert((await api('GET', '/auth/me', { token: between })).status === 401 && !!(await login(ru.email, 'Quick#Ss7103')), 'Back-to-back password resets: the token issued between them is dead and only the last password works');
    }

    // ======================================================================================================
    console.log('\n[12] JWT time-claim policy (deterministic clock + live HTTP/WebSocket)...');
    {
      const N = 1_800_000_000; // fixed server clock for the boundary checks
      const claims = { id: 'u1', email: 'a@b.test', role: 'cashier', tenantId: 'shop_x', sessionId: 'sess_abcdefgh12345678' };
      const sign = (c, opts = {}) => jwt.sign(c, S, { algorithm: 'HS256', issuer: JWT_ISSUER, audience: JWT_AUDIENCE, ...opts });
      const raw = (payload) => {
        const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const head = b64({ alg: 'HS256', typ: 'JWT' });
        const body = b64({ iss: JWT_ISSUER, aud: JWT_AUDIENCE, ...claims, ...payload });
        return `${head}.${body}.${crypto.createHmac('sha256', S).update(`${head}.${body}`).digest('base64url')}`;
      };
      const outcome = (token) => {
        try {
          verifyAuthToken(token, { now: N });
          return 'OK';
        } catch (e) {
          return e.code || e.name;
        }
      };
      const at = (iat, exp) => sign({ ...claims, iat, exp });
      const cases = [
        ['1. valid token issued at the current time', at(N, N + 3600), 'OK'],
        ['   full 12-hour lifetime', at(N, N + 43200), 'OK'],
        ['2. issued 3 s in the future', at(N + 3, N + 3 + 3600), 'OK'],
        ['3. issued exactly 5 s in the future', at(N + 5, N + 5 + 43200), 'OK'],
        ['4. issued 6 s in the future', at(N + 6, N + 6 + 3600), 'TOKEN_ISSUED_IN_FUTURE'],
        ['5. issued 1 hour in the future', at(N + 3600, N + 3600 + 43200), 'TOKEN_ISSUED_IN_FUTURE'],
        ['6. issued 30 days in the future', at(N + 30 * 86400, N + 30 * 86400 + 43200), 'TOKEN_ISSUED_IN_FUTURE'],
        ['7. issued 10 years in the future', at(N + 3650 * 86400, N + 3650 * 86400 + 43200), 'TOKEN_ISSUED_IN_FUTURE'],
        ['8. expiry beyond 12 h + 5 s tolerance', at(N, N + 43206), 'TOKEN_LIFETIME_EXCESSIVE'],
        ['   expiry exactly at the 12 h + 5 s horizon', at(N + 5, N + 43205), 'OK'],
        ['9. lifetime of 12 h + 1 s', at(N - 100, N - 100 + 43201), 'TOKEN_LIFETIME_EXCESSIVE'],
        ['10. expiry equal to issuance', at(N, N), 'ANY'],
        ['11. expiry before issuance', at(N, N - 10), 'ANY'],
        ['12. missing iat', sign({ ...claims, exp: N + 3600 }, { noTimestamp: true }), 'ANY'],
        ['13. fractional iat', raw({ iat: N + 0.5, exp: N + 3600 }), 'TOKEN_TIMES_INVALID'],
        ['13. non-numeric iat', raw({ iat: 'now', exp: N + 3600 }), 'ANY'],
        ['14. fractional exp', raw({ iat: N, exp: N + 3600.5 }), 'TOKEN_TIMES_INVALID'],
        ['14. non-numeric exp', raw({ iat: N, exp: '1h' }), 'ANY'],
        ['14. missing exp', raw({ iat: N }), 'TOKEN_TIMES_INVALID'],
        ['15. expired one second ago', at(N - 100, N - 1), 'TokenExpiredError'],
        ['15. expiring exactly now (no grace period)', at(N - 100, N), 'TokenExpiredError'],
        ['15. expired for days', at(N - 5 * 86400, N - 4 * 86400), 'TokenExpiredError'],
      ];
      let allMatch = true;
      const mismatches = [];
      for (const [label, token, expected] of cases) {
        const got = outcome(token);
        const ok = expected === 'OK' ? got === 'OK' : expected === 'ANY' ? got !== 'OK' : got === expected;
        if (!ok) {
          allMatch = false;
          mismatches.push(`${label.trim()} -> ${got} (expected ${expected})`);
        }
        assert(ok, `${label.trim()}: ${expected === 'OK' ? 'accepted' : 'rejected'} (${got})`);
      }
      assert(allMatch, `All ${cases.length} boundary cases behave as specified${mismatches.length ? ': ' + mismatches.join('; ') : ''}`);
      let direct = 'none';
      try {
        validateTokenClaims({ ...claims, iat: N + 6, exp: N + 3606 }, { now: N });
      } catch (e) {
        direct = e.code;
      }
      const codeOf = (c) => {
        try {
          validateTokenClaims({ ...claims, ...c }, { now: N });
          return 'OK';
        } catch (e) {
          return e.code;
        }
      };
      assert(codeOf({ iat: N, exp: N }) === 'TOKEN_TIMES_INVALID' && codeOf({ iat: N, exp: N - 10 }) === 'TOKEN_TIMES_INVALID', 'The claim validator rejects exp equal to or before iat with TOKEN_TIMES_INVALID (10, 11)');
      assert(codeOf({ iat: N + 0.5, exp: N + 3600 }) === 'TOKEN_TIMES_INVALID' && codeOf({ iat: N, exp: N + 3600.5 }) === 'TOKEN_TIMES_INVALID' && codeOf({ exp: N + 3600 }) === 'TOKEN_TIMES_INVALID' && codeOf({ iat: N }) === 'TOKEN_TIMES_INVALID' && codeOf({ iat: '1', exp: '2' }) === 'TOKEN_TIMES_INVALID' && codeOf({ iat: NaN, exp: N + 5 }) === 'TOKEN_TIMES_INVALID' && codeOf({ iat: N, exp: Infinity }) === 'TOKEN_TIMES_INVALID', 'The claim validator rejects missing, fractional, non-numeric, NaN and infinite iat/exp (12-14)');
      assert(direct === 'TOKEN_ISSUED_IN_FUTURE', 'validateTokenClaims itself enforces the policy (not only the verifier wrapper)');

      // live: HTTP and Socket.IO use the same policy (the live clock is only used with margins far from a boundary)
      const liveUser = await mkUser(tokenA, 'cashier');
      const live = bare(liveUser.claims);
      const nowS = Math.floor(Date.now() / 1000);
      const mintLive = (iat, exp) => jwt.sign({ ...live, iat, exp }, S, { algorithm: 'HS256', issuer: JWT_ISSUER, audience: JWT_AUDIENCE });
      const futureCases = [
        ['3 s in the future', mintLive(nowS + 3, nowS + 3 + 3600), true],
        ['1 hour in the future', mintLive(nowS + 3600, nowS + 3600 + 43200), false],
        ['30 days in the future', mintLive(nowS + 30 * 86400, nowS + 30 * 86400 + 43200), false],
        ['10 years in the future', mintLive(nowS + 3650 * 86400, nowS + 3650 * 86400 + 43200), false],
        ['expiry 13 hours ahead', mintLive(nowS, nowS + 13 * 3600), false],
      ];
      let httpOk = true;
      let wsOk = true;
      for (const [label, token, shouldWork] of futureCases) {
        const status = (await api('GET', '/auth/me', { token })).status;
        httpOk &&= shouldWork ? status === 200 : status === 401;
        const w = await wsConnect(token);
        wsOk &&= shouldWork ? w.connected : !w.connected;
        w.ws.close();
        if (!shouldWork) assert(status === 401 && !w.connected, `Future/over-long token (${label}) is refused over HTTP (${status}) and at the WebSocket handshake`);
      }
      assert(httpOk && wsOk, 'HTTP and Socket.IO agree on every live time-claim case, including the accepted 3 s clock-skew token');
      const liveWs = await wsConnect(liveUser.token);
      assert((await api('GET', '/auth/me', { token: liveUser.token })).status === 200 && liveWs.connected, 'A legitimate session still authenticates over HTTP and Socket.IO');
      liveWs.ws.close();
      await waitFor(() => getIO().of('/').sockets.size === 0, 3000);
    }

    // ======================================================================================================
    console.log('\n[13] Step 8.4.3A: portal/session isolation, logout side effects and failure modes...');
    {
      const attendanceOf = async (u) => client().db(dbOf(A)).collection('attendances').find({ userId: String(u.id) }).toArray();
      const open = async (u) => (await attendanceOf(u)).filter((r) => r.clockOut === null || r.clockOut === undefined);
      const adminB = await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD); // a second, independent admin session
      const mgr = await mkUser(tokenA, 'manager');
      const csh1 = await mkUser(tokenA, 'cashier');
      const csh2 = await mkUser(tokenA, 'cashier');
      assert((await open(csh1)).length === 1 && (await open(csh2)).length === 1, 'Precondition: each cashier login created exactly one open attendance record');
      const [wsAdmin, wsMgr, wsC1, wsC2] = await Promise.all([wsConnect(adminB), wsConnect(mgr.token), wsConnect(csh1.token), wsConnect(csh2.token)]);
      assert([wsAdmin, wsMgr, wsC1, wsC2].every((w) => w.connected), 'Admin, manager and two cashiers each hold their own realtime connection');
      emitToTenant(A, 'menu:itemUpdated', { probe: 'before-logouts' });
      await sleep(400);
      assert([wsAdmin, wsMgr, wsC1, wsC2].every((w) => w.events.some((e) => e[1]?.probe === 'before-logouts')), 'A tenant event reaches every portal\'s socket (tenant room delivery)');

      // admin sign-out affects only the admin session
      assert((await api('POST', '/auth/logout', { token: adminB })).status === 200, 'Admin logout succeeds');
      assert((await api('GET', '/auth/me', { token: adminB })).status === 401 && (await api('GET', '/auth/me', { token: tokenA })).status === 200, 'Admin logout revokes only that admin session (another admin session survives)');
      assert((await waitFor(() => wsAdmin.closed, 2000)) !== null && !wsMgr.closed && !wsC1.closed && !wsC2.closed, 'Only the admin socket was disconnected');
      assert((await open(csh1)).length === 1 && (await open(csh2)).length === 1, 'Admin logout did not check out any cashier');
      assert((await api('GET', '/products', { token: mgr.token })).status === 200 && (await api('GET', '/products', { token: csh1.token })).status === 200, 'Manager and cashier sessions are unaffected by the admin logout');

      // manager sign-out
      assert((await api('POST', '/auth/logout', { token: mgr.token })).status === 200 && (await api('GET', '/auth/me', { token: mgr.token })).status === 401, 'Manager logout revokes the manager session');
      assert((await waitFor(() => wsMgr.closed, 2000)) !== null && !wsC1.closed && !wsC2.closed && (await open(csh1)).length === 1 && (await open(csh2)).length === 1, 'Manager logout leaves the cashiers\' sessions, sockets and attendance untouched');

      // cashier sign-out: that cashier only, attendance checked out once
      const out = await api('POST', '/auth/logout', { token: csh1.token });
      const recs1 = await attendanceOf(csh1);
      assert(out.status === 200 && recs1.length === 1 && recs1[0].clockOut && recs1[0].shiftStatus === 'Checked Out', 'Cashier logout checks out that cashier\'s open attendance record (exactly one record)');
      assert((await open(csh2)).length === 1 && (await api('GET', '/products', { token: csh2.token })).status === 200 && !wsC2.closed, 'The other cashier keeps its open attendance, session and socket');
      assert((await waitFor(() => wsC1.closed, 2000)) !== null && errCode(wsC1) === 'SESSION_REVOKED', 'The signed-out cashier\'s own socket was disconnected');
      const again = await api('POST', '/auth/logout', { token: csh1.token });
      assert(again.status === 401 && (await attendanceOf(csh1)).length === 1, 'Reusing the revoked token fails and does not create a duplicate checkout');
      const reconnect = await wsConnect(csh1.token);
      assert(!reconnect.connected, 'The revoked session cannot reconnect');
      reconnect.ws.close();
      emitToTenant(A, 'menu:itemUpdated', { probe: 'after-logouts' });
      await sleep(400);
      assert(wsC2.events.some((e) => e[1]?.probe === 'after-logouts') && !wsC1.events.some((e) => e[1]?.probe === 'after-logouts'), 'Realtime events still reach the remaining session and not the revoked one');

      // logout-all / logout-other are session operations: scoped to the user, and (existing rule, unchanged) no attendance checkout
      const c2b = await login(csh2.email, csh2.password);
      assert((await api('POST', '/users/sessions/logout-other', { token: c2b })).status === 200 && (await open(csh2)).length === 1, 'Logout-other-devices keeps the current session and does not change attendance');
      assert((await api('GET', '/auth/me', { token: c2b })).status === 200 && (await api('GET', '/auth/me', { token: csh2.token })).status === 401, 'Logout-other-devices preserved only the calling session');
      assert((await api('POST', '/users/sessions/logout-all', { token: c2b })).status === 200 && (await api('GET', '/auth/me', { token: tokenA })).status === 200 && (await open(csh2)).length === 1, 'Logout-all ends only this user\'s sessions (the admin session is unaffected); attendance rules are unchanged');

      // failed logout: the server must not claim a revocation that did not happen
      const flaky = await mkUser(tokenA, 'cashier');
      await cmd({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: ['update'], errorCode: 2 } });
      const failed = await api('POST', '/auth/logout', { token: flaky.token });
      await cmd({ configureFailPoint: 'failCommand', mode: 'off' });
      assert(failed.status >= 500 && failed.json?.success !== true, `A logout whose session update fails is answered with an error (HTTP ${failed.status}), never success`);
      assert((await api('GET', '/auth/me', { token: flaky.token })).status === 200 && (await open(flaky)).length === 1, 'After the failed logout the session really is still valid and attendance untouched (nothing was falsely revoked)');
      assert((await api('POST', '/auth/logout', { token: flaky.token })).status === 200 && (await api('GET', '/auth/me', { token: flaky.token })).status === 401, 'A retried logout succeeds and revokes the session');

      // database outage during logout (production fail-closed)
      const outageUser = await mkUser(tokenA, 'cashier');
      process.env.RENDER = 'true';
      await mongoose.disconnect();
      await sleep(150);
      const during = await api('POST', '/auth/logout', { token: outageUser.token });
      delete process.env.RENDER;
      await mongoose.connect(isolation.allowedMongoUri);
      await sleep(300);
      assert(during.status === 503 && during.json?.success !== true, `Logout during a database outage is answered 503, not success (HTTP ${during.status})`);
      assert((await api('GET', '/auth/me', { token: outageUser.token })).status === 200 && (await open(outageUser)).length === 1, 'After recovery the session is still valid (the outage logout revoked nothing) and can be signed out again');
      assert((await api('POST', '/auth/logout', { token: outageUser.token })).status === 200, 'Logout after recovery succeeds');

      // other sessions of the same user survive a normal logout; sockets are session-owned
      const dev1 = await mkUser(tokenA, 'waiter');
      const dev2 = await login(dev1.email, dev1.password);
      const [w1, w2] = await Promise.all([wsConnect(dev1.token), wsConnect(dev2)]);
      await api('POST', '/auth/logout', { token: dev1.token });
      assert((await waitFor(() => w1.closed, 2000)) !== null && !w2.closed && (await api('GET', '/auth/me', { token: dev2 })).status === 200, 'Two devices of one user: signing out one ends only its session and socket');
      for (const w of [wsC2, w2]) w.ws.close();
      assert((await waitFor(() => getIO().of('/').sockets.size === 0 && getRealtimeSweepStats().timers === 0, 6000)) !== null, 'Timers and listeners are cleaned up after the portal tests (no sockets, no sweep timer)');
    }

    // ======================================================================================================
    console.log('\n[14] Sandbox integrity...');
    assert(!warnings.some((w) => w.includes('AUDIT_LOG_ERROR')), 'No [AUDIT_LOG_ERROR] warning was emitted');
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
    console.log('\n-------------------------------------------------');
    console.log(allPassed ? '>>> SESSION SECURITY CHECKS PASSED <<<' : '>>> SOME SESSION SECURITY CHECKS FAILED <<<');
  } catch (err) {
    console.error('Unexpected test error:', err);
    allPassed = false;
  } finally {
    delete process.env.RENDER;
    process.exit(allPassed ? 0 : 1);
  }
}

run().catch((err) => {
  console.error('Session security harness error:', err);
  process.exit(1);
});
