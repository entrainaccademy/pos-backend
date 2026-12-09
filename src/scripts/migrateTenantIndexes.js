/**
 * Controlled Tenant & Platform Index Migration Script (DRY-RUN by default)
 * -------------------------------------------------------------------------
 * Inspects missing/redundant indexes across platform_master and tenant_* databases
 * without automatically dropping live indexes or mutating business documents.
 *
 * Usage:
 *   node src/scripts/migrateTenantIndexes.js             # Dry-run report only
 *   node src/scripts/migrateTenantIndexes.js --apply     # Create missing additive indexes (NEVER drops live indexes)
 *   node src/scripts/migrateTenantIndexes.js --apply --drop-redundant  # Explicit opt-in to drop duplicate/redundant single-field indexes
 */
import path from 'node:path';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const MASTER_INDEXES = {
  users: [
    { key: { email: 1 }, options: { unique: true, name: 'email_1' } },
    { key: { tenantId: 1, role: 1, status: 1 }, options: { name: 'tenantId_1_role_1_status_1' } },
  ],
  shops: [
    { key: { shopId: 1 }, options: { unique: true, name: 'shopId_1' } },
    { key: { status: 1, createdAt: -1 }, options: { name: 'status_1_createdAt_-1' } },
    { key: { shopAdminEmail: 1 }, options: { name: 'shopAdminEmail_1' } },
  ],
};

const TENANT_INDEXES = {
  orders: [
    { key: { tenantId: 1, orderNumber: 1 }, options: { unique: true, name: 'tenantId_1_orderNumber_1' } },
    { key: { tenantId: 1, createdAt: -1 }, options: { name: 'tenantId_1_createdAt_-1' } },
    { key: { tenantId: 1, paymentStatus: 1 }, options: { name: 'tenantId_1_paymentStatus_1' } },
    { key: { tenantId: 1, serviceType: 1, orderStatus: 1, createdAt: -1 }, options: { name: 'tenantId_1_serviceType_1_orderStatus_1_createdAt_-1' } },
    { key: { tenantId: 1, tableId: 1, orderStatus: 1 }, options: { name: 'tenantId_1_tableId_1_orderStatus_1' } },
    { key: { tenantId: 1, idempotencyKey: 1 }, options: { sparse: true, name: 'tenantId_1_idempotencyKey_1' } },
  ],
  products: [
    { key: { tenantId: 1, category: 1, name: 1 }, options: { name: 'tenantId_1_category_1_name_1' } },
    { key: { tenantId: 1, isAvailable: 1, category: 1, name: 1 }, options: { name: 'tenantId_1_isAvailable_1_category_1_name_1' } },
    { key: { tenantId: 1, category: 1, isAvailable: 1 }, options: { name: 'tenantId_1_category_1_isAvailable_1' } },
    { key: { tenantId: 1, name: 1 }, options: { name: 'tenantId_1_name_1' } },
    { key: { tenantId: 1, sku: 1 }, options: { sparse: true, name: 'tenantId_1_sku_1' } },
  ],
  recipes: [
    { key: { tenantId: 1, normalizedName: 1 }, options: { unique: true, name: 'tenantId_1_normalizedName_1' } },
    { key: { tenantId: 1, status: 1, createdAt: -1 }, options: { name: 'tenantId_1_status_1_createdAt_-1' } },
    { key: { tenantId: 1, createdAt: -1 }, options: { name: 'tenantId_1_createdAt_-1' } },
  ],
  restauranttables: [
    { key: { tenantId: 1, normalizedName: 1 }, options: { unique: true, name: 'tenantId_1_normalizedName_1' } },
    { key: { tenantId: 1, isActive: 1, section: 1, createdAt: 1, name: 1 }, options: { name: 'tenantId_1_isActive_1_section_1_createdAt_1_name_1' } },
    { key: { tenantId: 1, isActive: 1, status: 1 }, options: { name: 'tenantId_1_isActive_1_status_1' } },
    { key: { tenantId: 1, section: 1, isActive: 1 }, options: { name: 'tenantId_1_section_1_isActive_1' } },
    { key: { tenantId: 1, mergedWithTableId: 1 }, options: { sparse: true, name: 'tenantId_1_mergedWithTableId_1' } },
  ],
  inventorytransactions: [
    { key: { tenantId: 1, createdAt: -1 }, options: { name: 'tenantId_1_createdAt_-1' } },
    { key: { tenantId: 1, orderNumber: 1 }, options: { name: 'tenantId_1_orderNumber_1' } },
    { key: { tenantId: 1, orderId: 1 }, options: { sparse: true, name: 'tenantId_1_orderId_1' } },
    { key: { tenantId: 1, productId: 1, createdAt: -1 }, options: { name: 'tenantId_1_productId_1_createdAt_-1' } },
    { key: { tenantId: 1, transactionType: 1, createdAt: -1 }, options: { name: 'tenantId_1_transactionType_1_createdAt_-1' } },
  ],
  expenses: [
    { key: { tenantId: 1, date: -1, category: 1 }, options: { name: 'tenantId_1_date_-1_category_1' } },
    { key: { tenantId: 1, createdAt: -1 }, options: { name: 'tenantId_1_createdAt_-1' } },
  ],
  purchases: [
    { key: { tenantId: 1, invoiceNumber: 1 }, options: { name: 'tenantId_1_invoiceNumber_1' } },
    { key: { tenantId: 1, purchaseDate: -1 }, options: { name: 'tenantId_1_purchaseDate_-1' } },
    { key: { tenantId: 1, createdAt: -1 }, options: { name: 'tenantId_1_createdAt_-1' } },
  ],
  activitylogs: [
    { key: { createdAt: -1 }, options: { name: 'createdAt_-1' } },
    { key: { tenantId: 1, createdAt: -1 }, options: { name: 'tenantId_1_createdAt_-1' } },
    { key: { tenantId: 1, action: 1, createdAt: -1 }, options: { name: 'tenantId_1_action_1_createdAt_-1' } },
    { key: { tenantId: 1, userId: 1, createdAt: -1 }, options: { name: 'tenantId_1_userId_1_createdAt_-1' } },
  ],
};

function keySignature(keyObj) {
  return JSON.stringify(Object.entries(keyObj || {}));
}

async function inspectAndPlan(db, desiredMap, { apply = false, dropRedundant = false } = {}) {
  const report = {};
  const colls = await db.listCollections().toArray();
  const collNames = new Set(colls.map((c) => c.name));

  for (const [collName, desiredList] of Object.entries(desiredMap)) {
    const exists = collNames.has(collName);
    const current = exists ? await db.collection(collName).indexes() : [];
    const currentBySig = new Map(current.map((idx) => [keySignature(idx.key), idx]));

    const missing = desiredList.filter((d) => !currentBySig.has(keySignature(d.key)));
    const redundantCandidates = current.filter(
      (idx) =>
        idx.name !== '_id_' &&
        keySignature(idx.key) === keySignature({ tenantId: 1 })
    );

    if (apply && missing.length > 0) {
      await db.collection(collName).createIndexes(
        missing.map((m) => ({ key: m.key, ...m.options, background: true }))
      );
    }
    if (apply && dropRedundant && redundantCandidates.length > 0) {
      for (const r of redundantCandidates) {
        await db.collection(collName).dropIndex(r.name);
      }
    }

    report[collName] = {
      missing: missing.map((m) => m.options.name),
      redundantSingleTenantId: redundantCandidates.map((r) => r.name),
      applied: apply ? missing.length : 0,
    };
  }
  return report;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('migrateTenantIndexes.js')) {
  const apply = process.argv.includes('--apply');
  const dropRedundant = process.argv.includes('--drop-redundant');

  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is required.');
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  const client = mongoose.connection.getClient();
  const { databases } = await client.db().admin().listDatabases();

  const plan = { mode: apply ? 'APPLY' : 'DRY_RUN', dropRedundant, databases: {} };
  for (const d of databases) {
    if (d.name === 'platform_master') {
      plan.databases[d.name] = await inspectAndPlan(client.db(d.name), MASTER_INDEXES, { apply, dropRedundant });
    } else if (d.name.startsWith('tenant_')) {
      plan.databases[d.name] = await inspectAndPlan(client.db(d.name), TENANT_INDEXES, { apply, dropRedundant });
    }
  }

  console.log(JSON.stringify(plan, null, 2));
  await mongoose.disconnect();
}

export { MASTER_INDEXES, TENANT_INDEXES, inspectAndPlan };
