/**
 * Test isolation guard.
 *
 * Every suite imports this file FIRST (before any ./src module). It refuses to continue unless the
 * process was started by test/run-tests.mjs, and then installs three layers of protection:
 *
 *   1. Environment: NODE_ENV=test, no production credentials, test-only JWT secret, temp cache/backup dirs.
 *   2. Database: only the exact mongod instance the runner created may be connected to
 *      (loopback, runner port, no SRV, no credentials, and verified by its data directory afterwards).
 *   3. Network: every outbound socket (HTTP, HTTPS, raw TCP, DNS-dependent connects) is blocked unless it
 *      targets the runner's mongod port or the test app port on loopback.
 *
 * Blocked attempts are recorded so suites can assert that nothing tried to leave the sandbox.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

const LEGACY_FALLBACK_SECRETS = [
  'laban_pos_fallback_jwt_secret',
  'laban_dessert_pos_super_secret_jwt_key_2026',
];

const fail = (message) => {
  throw new Error(`[TEST ISOLATION] ${message}\nRun the suites through "npm test" (test/run-tests.mjs); do not execute them directly.`);
};

const realpath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

const isInside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

// ---------------------------------------------------------------------------------------------
// 1. Environment validation
// ---------------------------------------------------------------------------------------------
const env = process.env;

if (env.NODE_ENV !== 'test') fail('NODE_ENV must be "test".');
for (const name of ['POS_TEST_RUN_ID', 'POS_TEST_MONGO_URI', 'POS_TEST_DB_PATH', 'POS_TEST_APP_PORTS', 'POS_DATA_DIR', 'POS_BACKUP_DIR', 'JWT_SECRET']) {
  if (!env[name]) fail(`Missing required variable ${name}.`);
}
if (env.MONGODB_URI) fail('MONGODB_URI must not be present in the test environment.');
if ((env.RESEND_API_KEY || '').trim()) fail('RESEND_API_KEY must be empty in the test environment.');
if (env.JWT_SECRET.length < 32 || LEGACY_FALLBACK_SECRETS.includes(env.JWT_SECRET)) {
  fail('JWT_SECRET must be a generated test secret (>= 32 chars), never a known fallback/example value.');
}

const tmpRoot = realpath(os.tmpdir());
const backendRoot = realpath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const runDir = realpath(path.dirname(env.POS_DATA_DIR));
if (!isInside(runDir, tmpRoot) || isInside(runDir, backendRoot) || !path.basename(runDir).startsWith('pos-test-')) {
  fail('Cache/backup directories must live in a pos-test-* folder inside the OS temp directory.');
}
if (realpath(env.POS_BACKUP_DIR) === realpath(env.POS_DATA_DIR) || path.dirname(realpath(env.POS_BACKUP_DIR)) !== runDir) {
  fail('Backup directory must be a sibling of the cache directory inside the run folder.');
}

// ---------------------------------------------------------------------------------------------
// 2. Database allow-list: exactly one mongod instance, created by the runner
// ---------------------------------------------------------------------------------------------
const allowedUrl = new URL(env.POS_TEST_MONGO_URI);
if (allowedUrl.protocol !== 'mongodb:' || allowedUrl.hostname !== '127.0.0.1' || allowedUrl.username || allowedUrl.password || !allowedUrl.port) {
  fail('POS_TEST_MONGO_URI must be a credential-less mongodb://127.0.0.1:<port> URI.');
}
const mongoPort = Number(allowedUrl.port);
const appPorts = env.POS_TEST_APP_PORTS.split(',').map((p) => Number(p.trim())).filter(Boolean);
const mongoDbPath = realpath(env.POS_TEST_DB_PATH);
if (!isInside(mongoDbPath, runDir)) fail('The mongod data directory must be inside the run folder.');

const describeUri = (uri) => String(uri).replace(/\/\/[^@/]*@/, '//***@');

const assertAllowedMongoUri = (uri) => {
  let parsed;
  try {
    parsed = new URL(String(uri));
  } catch {
    throw new Error(`[TEST ISOLATION] Rejected unparseable MongoDB URI.`);
  }
  const ok =
    parsed.protocol === 'mongodb:' &&
    parsed.hostname === '127.0.0.1' &&
    Number(parsed.port) === mongoPort &&
    !parsed.username &&
    !parsed.password &&
    !String(uri).includes(',');
  if (!ok) {
    throw new Error(`[TEST ISOLATION] Rejected MongoDB connection to ${describeUri(uri)}: only the runner's temporary instance is allowed.`);
  }
};

const isolation = {
  runId: env.POS_TEST_RUN_ID,
  allowedMongoUri: env.POS_TEST_MONGO_URI,
  mongoPort,
  appPorts,
  dataDir: env.POS_DATA_DIR,
  backupDir: env.POS_BACKUP_DIR,
  blocked: [],
  emails: [],
  probing: false,
  rejectedDatabases: [],
  assertAllowedMongoUri,
  describeUri,
  /** Run a deliberate escape attempt; blocked entries are tagged so they are not counted as leaks. */
  async probe(fn) {
    isolation.probing = true;
    try {
      return await fn();
    } finally {
      isolation.probing = false;
    }
  },
  unexpectedBlockedCount() {
    return isolation.blocked.filter((b) => !b.deliberate).length;
  },
};

const record = (kind, target) => {
  isolation.blocked.push({ kind, target, deliberate: isolation.probing, at: Date.now() });
};

// Mongoose layer
const originalOpenUri = mongoose.Connection.prototype.openUri;
mongoose.Connection.prototype.openUri = function guardedOpenUri(uri, ...rest) {
  try {
    assertAllowedMongoUri(uri);
  } catch (err) {
    isolation.rejectedDatabases.push({ target: describeUri(uri), deliberate: isolation.probing });
    record('mongoose', describeUri(uri));
    throw err;
  }
  return originalOpenUri.call(this, uri, ...rest);
};

// Native driver layer (covers anything that builds a MongoClient without going through Mongoose.openUri)
const { MongoClient } = mongoose.mongo;
const originalClientConnect = MongoClient.prototype.connect;
MongoClient.prototype.connect = async function guardedClientConnect(...args) {
  const hosts = this.options?.hosts || [];
  const ok =
    !this.options?.srvHost &&
    hosts.length === 1 &&
    hosts[0].host === '127.0.0.1' &&
    Number(hosts[0].port) === mongoPort &&
    !this.options?.credentials;
  if (!ok) {
    const label = this.options?.srvHost ? `srv:${this.options.srvHost}` : hosts.map((h) => `${h.host}:${h.port}`).join(',') || 'unknown';
    isolation.rejectedDatabases.push({ target: label, deliberate: isolation.probing });
    record('mongo-driver', label);
    throw new Error(`[TEST ISOLATION] Rejected MongoDB client connection to ${label}: only the runner's temporary instance is allowed.`);
  }
  return originalClientConnect.apply(this, args);
};

// ---------------------------------------------------------------------------------------------
// 3. Network allow-list (all outbound sockets, including fetch/http/https/tls)
// ---------------------------------------------------------------------------------------------
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const describeSocketTarget = (args) => {
  let opts = args[0];
  if (Array.isArray(opts)) opts = opts[0];
  if (opts && typeof opts === 'object') {
    return { port: opts.port, host: opts.host || 'localhost', path: opts.path };
  }
  if (typeof opts === 'string' && Number.isNaN(Number(opts))) return { path: opts };
  return { port: Number(opts), host: typeof args[1] === 'string' ? args[1] : 'localhost' };
};

const originalSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedSocketConnect(...args) {
  const target = describeSocketTarget(args);
  const port = Number(target.port);
  const allowed =
    !target.path &&
    LOOPBACK_HOSTS.has(String(target.host).toLowerCase()) &&
    (port === mongoPort || appPorts.includes(port));
  if (!allowed) {
    const label = target.path ? `ipc:${target.path}` : `${target.host}:${target.port}`;
    record('socket', label);
    const err = new Error(`[TEST ISOLATION] Blocked outbound connection to ${label}`);
    err.code = 'ETESTISOLATION';
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return originalSocketConnect.apply(this, args);
};

const realFetch = globalThis.fetch;
globalThis.fetch = function guardedFetch(input, init) {
  let url;
  try {
    url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  } catch {
    return realFetch(input, init);
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    record('fetch', `${url.protocol}//${url.host}`);
    return Promise.reject(Object.assign(new Error(`[TEST ISOLATION] Blocked outbound request to ${url.host}`), { code: 'ETESTISOLATION' }));
  }
  return realFetch(input, init);
};

globalThis.__POS_TEST_ISOLATION__ = isolation;
export default isolation;
