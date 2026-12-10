/**
 * Isolated-run harness: connects the app to the runner's temporary MongoDB, verifies the instance identity,
 * seeds the platform/default tenant, captures outgoing email in memory and seeds the legacy shop fixtures.
 * Must be imported after ./isolation.mjs.
 */
import mongoose from 'mongoose';
import isolation from './isolation.mjs';
import { LEGACY_MENU, LEGACY_STAFF, LEGACY_STOCK_PER_ITEM, LEGACY_TABLES } from './fixtures.mjs';

export { isolation };
export default isolation;

/** Confirms the connected mongod is the runner's instance by checking its data directory. */
export async function verifyDatabaseIdentity() {
  const info = await mongoose.connection.db.admin().command({ getCmdLineOpts: 1 });
  const dbPath = info?.parsed?.storage?.dbPath || '';
  const normalise = (p) => String(p).replace(/\\/g, '/').toLowerCase();
  if (normalise(dbPath) !== normalise(process.env.POS_TEST_DB_PATH)) {
    throw new Error('[TEST ISOLATION] Connected database is not the instance created by the test runner.');
  }
  return { dbPath, port: isolation.mongoPort };
}

export async function prepareIsolatedRun() {
  await mongoose.connect(isolation.allowedMongoUri, { serverSelectionTimeoutMS: 10000 });
  await verifyDatabaseIdentity();

  // Capture every outgoing email in memory: nothing is ever sent to a provider.
  const { setCustomEmailTransport } = await import('../../src/services/emailService.js');
  setCustomEmailTransport(async ({ to, subject, html, text }) => {
    isolation.emails.push({ to, subject, bytes: String(html || text || '').length });
    return { success: true, messageId: 'test-outbox' };
  });

  const { runMultiTenantMigration } = await import('../../src/scripts/migrateMultiTenant.js');
  await runMultiTenantMigration();

  // No Super Admin exists unless provisioned explicitly: do it the way an operator does, with synthetic credentials.
  const { provisionSuperAdmin } = await import('../../src/scripts/provisionSuperAdmin.js');
  await provisionSuperAdmin({ email: process.env.POS_TEST_SUPER_ADMIN_EMAIL, password: process.env.POS_TEST_SUPER_ADMIN_PASSWORD });
}

const jsonPost = (baseUrl, token) => async (route, body) => {
  const res = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return res.status;
};

/** Seeds the legacy menu, tables and staff through the real API of the already-listening test server. */
export async function seedLegacyFixtures(baseUrl) {
  const loginRes = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_INITIAL_PASSWORD }),
  });
  if (loginRes.status !== 200) throw new Error(`Fixture seeding could not log in as the test admin (HTTP ${loginRes.status}).`);
  const post = jsonPost(baseUrl, (await loginRes.json()).token);

  let menuCreated = 0;
  for (const [name, category, price] of LEGACY_MENU) {
    const status = await post('/products', {
      name,
      category,
      price,
      description: name,
      icon: '🍨',
      isAvailable: true,
      stockQuantity: LEGACY_STOCK_PER_ITEM,
      trackStock: true,
    });
    if (status === 201) menuCreated += 1;
  }
  let tablesCreated = 0;
  for (const name of LEGACY_TABLES) {
    if ((await post('/tables', { name, section: 'Main Area', capacity: 4 })) === 201) tablesCreated += 1;
  }
  let staffCreated = 0;
  for (const staff of LEGACY_STAFF) {
    if ((await post('/users', staff)) === 201) staffCreated += 1;
  }

  const summary = { menuCreated, menuExpected: LEGACY_MENU.length, tablesCreated, staffCreated };
  if (menuCreated !== LEGACY_MENU.length || tablesCreated !== LEGACY_TABLES.length || staffCreated !== LEGACY_STAFF.length) {
    throw new Error(`Legacy fixture seeding incomplete: ${JSON.stringify(summary)}`);
  }
  console.log(`  Seeded legacy fixtures: ${menuCreated} menu items, ${tablesCreated} tables, ${staffCreated} staff accounts`);
  return summary;
}
