/**
 * Standard test command (npm test).
 *
 * For every suite the runner:
 *   - creates a throw-away run folder in the OS temp directory (cache dir, backup dir, mongod data dir),
 *   - starts a dedicated temporary MongoDB (mongodb-memory-server) bound to 127.0.0.1,
 *   - spawns the suite in a child process whose environment is built from scratch (the parent environment,
 *     including any MONGODB_URI / RESEND_API_KEY / JWT_SECRET, is NOT inherited and .env is never loaded),
 *   - tears everything down afterwards.
 *
 * It also hashes the real backend/data and backend/backups folders before and after the run and fails
 * if a single byte changed.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Loopback ports the suites may listen on / call (e2e 5005, multi-tenant 5006, isolation 5007, activity log 5008, activity log roles 5009, auth bypass 5010, tenant context 5011, corrections 5012, session security 5013, credential security 5014, integrated security 5015, refund authorization 5016, cancellation failure recovery 5017, cancellation on a standalone database 5018, transactional cancellation 5019, inventory restoration race 5020, order stock reconciliation 5021, order-creation concurrency audit 5022, transactional add-items 5023, add-items on a standalone database 5024, add-items final verification 5025, financial concurrency audit 5026, transactional order merge 5027, order merge on a standalone database 5028, order merge checkpoint validation 5029)
const APP_PORTS = [5005, 5006, 5007, 5008, 5009, 5010, 5011, 5012, 5013, 5014, 5015, 5016, 5017, 5018, 5019, 5020, 5021, 5022, 5023, 5024, 5025, 5026, 5027, 5028, 5029];

// Never download a MongoDB binary during a test run; it must be installed beforehand (see test/README.md).
process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';

const SUITES = [
  { name: 'Isolation & tenant isolation', file: 'test/isolation.test.mjs' },
  { name: 'E2E (Phase 4/5 behaviour)', file: 'test-e2e.mjs' },
  { name: 'Multi-tenant & super admin', file: 'test-multitenant.mjs' },
  { name: 'ActivityLog failure paths', file: 'test/activity-log.test.mjs' },
  { name: 'ActivityLog storekeeper role', file: 'test/activity-log-roles.test.mjs' },
  { name: 'Auth bypass removal & PIN disablement', file: 'test/auth-bypass.test.mjs' },
  { name: 'Trusted tenant context & DB protection', file: 'test/tenant-context.test.mjs' },
  { name: 'Tenant security corrections', file: 'test/tenant-corrections.test.mjs' },
  { name: 'JWT, session & realtime security', file: 'test/session-security.test.mjs' },
  { name: 'Credential removal & provisioning', file: 'test/credential-security.test.mjs' },
  { name: 'Integrated security regression', file: 'test/security-integration.test.mjs' },
  { name: 'Refund authorization (F-1)', file: 'test/refund-authorization.test.mjs' },
  { name: 'Cancellation failure recovery', file: 'test/refund-failure-recovery.test.mjs' },
  { name: 'Transactional cancellation', file: 'test/cancellation-transaction.test.mjs' },
  { name: 'Inventory restoration races (F-5)', file: 'test/inventory-restoration-race.test.mjs' },
  { name: 'Order-creation stock reconciliation (F-7)', file: 'test/order-stock-reconciliation.test.mjs' },
  { name: 'Transactional add-items (F-8)', file: 'test/add-items-transaction.test.mjs' },
  { name: 'Add-items final verification (post-commit, fallback, interleavings, KOT history)', file: 'test/add-items-verification.test.mjs' },
  { name: 'Transactional order merge (F-16/F-17)', file: 'test/order-merge-transaction.test.mjs' },
  { name: 'Order merge checkpoint validation (unknown commit, cache, source protection, financials)', file: 'test/order-merge-verification.test.mjs' },
  // Audit-only (Step 8.4.5B): intentionally reproduces OPEN defects, so it is excluded from the default run and starts only when named.
  { name: 'Order-creation concurrency AUDIT (F-6, intentional reproduction)', file: 'test/order-creation-concurrency-audit.test.mjs', auditOnly: true },
  { name: 'Financial and order-state concurrency AUDIT (B.1A, intentional reproduction)', file: 'test/financial-concurrency-audit.test.mjs', auditOnly: true },
  { name: 'Cancellation without transactions (standalone)', file: 'test/cancellation-standalone.test.mjs', topology: 'standalone' },
  { name: 'Add-items without transactions (standalone)', file: 'test/add-items-standalone.test.mjs', topology: 'standalone' },
  { name: 'Order merge without transactions (standalone)', file: 'test/order-merge-standalone.test.mjs', topology: 'standalone' },
];

const hashTree = (dirName) => {
  const root = path.join(BACKEND_ROOT, dirName);
  const out = new Map();
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.set(path.relative(BACKEND_ROOT, full), crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    }
  };
  walk(root);
  return out;
};

const snapshotReal = () => new Map([...hashTree('data'), ...hashTree('backups')]);

const baseChildEnv = () => {
  // Only what Node needs to start on this OS. Nothing from the parent's application environment.
  const keep = ['PATH', 'Path', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG'];
  const env = {};
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
};

const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex');

// The temporary mongod runs with test commands enabled (loopback only, throw-away data) so suites can inject database
// faults such as stalled or failing queries.
//
// Order cancellation is one MongoDB transaction, which needs a replica set, so every suite runs against a SINGLE-NODE replica
// set on 127.0.0.1 (one mongod, data inside the run folder, same binary, same isolation guards). Only the suite that proves
// cancellation refuses to run without transactions asks for `topology: 'standalone'`.
const startDatabase = async (suite, dbPath) => {
  const args = ['--setParameter', 'enableTestCommands=1'];
  if (suite.topology === 'standalone') {
    const server = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1', dbPath, storageEngine: 'wiredTiger', args } });
    return { getUri: (db) => server.getUri(db), stop: (opts) => server.stop(opts) };
  }
  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, dbName: 'platform_master', ip: '127.0.0.1', storageEngine: 'wiredTiger' },
    instanceOpts: [{ ip: '127.0.0.1', dbPath, args }],
  });
  return { getUri: (db) => replSet.getUri(db), stop: (opts) => replSet.stop(opts) };
};

const runSuite = async (suite) => {
  const runId = randomHex(6);
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), `pos-test-${runId}-`));
  const dataDir = path.join(runDir, 'data');
  const backupDir = path.join(runDir, 'backups');
  const dbPath = path.join(runDir, 'mongo');
  for (const dir of [dataDir, backupDir, dbPath]) fs.mkdirSync(dir, { recursive: true });

  let mongod;
  try {
    mongod = await startDatabase(suite, dbPath);
  } catch (err) {
    // The run folder was created by THIS function (mkdtempSync above), so it is safe to remove it; nothing ever ran in it.
    if (path.basename(runDir).startsWith('pos-test-') && runDir.startsWith(os.tmpdir())) fs.rmSync(runDir, { recursive: true, force: true });
    throw err;
  }
  let pins = String(1000 + (crypto.randomInt(0, 8000)));
  if (pins === '9999' || pins === '1234') pins = '4821';

  const env = {
    ...baseChildEnv(),
    NODE_ENV: 'test',
    POS_TEST_RUN_ID: runId,
    POS_TEST_MONGO_URI: mongod.getUri('platform_master'),
    POS_TEST_DB_PATH: dbPath,
    POS_TEST_APP_PORTS: APP_PORTS.join(','),
    POS_DATA_DIR: dataDir,
    POS_BACKUP_DIR: backupDir,
    JWT_SECRET: randomHex(32),
    ADMIN_EMAIL: 'e2e.admin@example.test',
    ADMIN_INITIAL_PASSWORD: `Adm!${randomHex(8)}`,
    POS_TEST_SUPER_ADMIN_EMAIL: 'e2e.superadmin@example.test',
    POS_TEST_SUPER_ADMIN_PASSWORD: `Sup!${randomHex(8)}`,
    MANAGER_PIN: pins,
    RESEND_API_KEY: '',
    EMAIL_FROM: '',
  };

  console.log(`\n=== ${suite.name} (${suite.file}) ===`);
  console.log(`    isolated MongoDB: 127.0.0.1:${new URL(env.POS_TEST_MONGO_URI).port}   run folder: ${path.basename(runDir)}`);

  const counts = { pass: 0, fail: 0 };
  const exitCode = await new Promise((resolve) => {
    const child = spawn(process.execPath, [suite.file], { cwd: BACKEND_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const onData = (stream) => (chunk) => {
      const text = chunk.toString();
      stream.write(text);
      for (const line of text.split(/\r?\n/)) {
        if (line.includes('✓ PASS')) counts.pass += 1;
        else if (line.includes('✗ FAIL')) counts.fail += 1;
      }
    };
    child.stdout.on('data', onData(process.stdout));
    child.stderr.on('data', onData(process.stderr));
    child.on('close', (code) => resolve(code ?? 1));
  });

  await mongod.stop({ doCleanup: true, force: true }).catch(() => {});
  if (path.basename(runDir).startsWith('pos-test-') && runDir.startsWith(os.tmpdir())) {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
  return { suite: suite.name, file: suite.file, exitCode, ...counts };
};

// Optional: `npm test -- <text>` runs only suites whose file name contains <text>.
const suiteFilter = process.argv[2];

const main = async () => {
  const before = snapshotReal();
  const results = [];
  for (const suite of SUITES.filter((s) => (suiteFilter ? s.file.includes(suiteFilter) : !s.auditOnly))) {
    try {
      results.push(await runSuite(suite));
    } catch (err) {
      console.error(`Suite "${suite.name}" could not start: ${err.message}`);
      results.push({ suite: suite.name, file: suite.file, exitCode: 1, pass: 0, fail: 0, startError: err.message, infrastructure: true });
    }
  }

  const after = snapshotReal();
  const changed = [];
  for (const [file, hash] of after) if (before.get(file) !== hash) changed.push(file);
  for (const file of before.keys()) if (!after.has(file)) changed.push(`${file} (deleted)`);

  // A suite is only PASS when it ran, exited 0, executed at least one check and failed none. A suite that never started (database
  // could not be launched) is an INFRASTRUCTURE failure and one that ran zero checks is NO-CHECKS: both mean the regression is
  // INCOMPLETE and make the run fail; neither is counted as an assertion failure.
  for (const r of results) {
    r.status = r.infrastructure ? 'INFRA' : r.exitCode === 0 && r.fail === 0 && r.pass === 0 ? 'NO-CHECKS' : r.exitCode === 0 && r.fail === 0 ? 'PASS' : 'FAIL';
  }
  const count = (st) => results.filter((r) => r.status === st).length;
  console.log('\n================ TEST SUMMARY ================');
  for (const r of results) {
    console.log(`${r.status.padEnd(9)} ${r.suite}: ${r.pass} checks passed, ${r.fail} failed (exit ${r.exitCode})${r.startError ? ` - ${r.startError}` : ''}`);
  }
  console.log(`${changed.length === 0 ? 'PASS' : 'FAIL'}  Real data/ and backups/ untouched: ${before.size} files hashed, ${changed.length} changed`);
  for (const file of changed) console.log(`      changed: ${file}`);

  const totalPass = results.reduce((n, r) => n + r.pass, 0);
  const totalFail = results.reduce((n, r) => n + r.fail, 0);
  console.log(`SUITES: ${results.length} executed, ${count('PASS')} passed, ${count('FAIL')} failed (assertions or exit code), ${count('INFRA')} infrastructure failures (not started), ${count('NO-CHECKS')} ran no checks`);
  console.log(`TOTAL: ${totalPass} checks passed, ${totalFail} failed`);
  const incomplete = count('INFRA') + count('NO-CHECKS') > 0;
  if (incomplete) console.log('INCOMPLETE REGRESSION: at least one suite did not run or ran no checks; this run is NOT a successful regression.');
  process.exit(results.every((r) => r.status === 'PASS') && changed.length === 0 ? 0 : 1);
};

main();
