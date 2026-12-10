import { AsyncLocalStorage } from 'node:async_hooks';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import { PERMISSIONS } from './permissions.js';
import { TenantAccessError, normalizeTenantId, isRegisteredTenantSync } from './tenantRegistry.js';

export { TenantAccessError };

export const tenantStorage = new AsyncLocalStorage();

/**
 * Normalizes a shop ID into the official tenant database name.
 * Example: 'labanwala' -> 'tenant_labanwala'
 *          'Cobolt' -> 'tenant_cobolt'
 *          'tenant_shop_003' -> 'tenant_shop_003'
 */
export function getTenantDbName(shopId) {
  if (!shopId) return 'platform_master';
  const clean = String(shopId).toLowerCase().trim().replace(/[^a-z0-9_-]/g, '_');
  return clean.startsWith('tenant_') ? clean : `tenant_${clean}`;
}

/**
 * Gets a Mongoose Connection for a specific tenant database.
 * Reuses the existing cluster TCP connection pool via useDb().
 */
export function getTenantDb(tenantId) {
  // No tenant at all means platform scope (platform_master); explicit platform names are never accepted as tenants
  if (!tenantId) {
    return mongoose.connection.useDb('platform_master', { useCache: true });
  }
  const id = normalizeTenantId(tenantId);
  if (!id) {
    throw new TenantAccessError('Invalid tenant identifier.', { statusCode: 400, code: 'INVALID_TENANT_ID' });
  }
  // Fail closed: a database handle (and therefore any collection or model) is only ever created for a registered shop
  if (!isRegisteredTenantSync(id)) {
    throw new TenantAccessError('Unknown tenant.', { statusCode: 404, code: 'TENANT_NOT_FOUND' });
  }
  return mongoose.connection.useDb(getTenantDbName(id), { useCache: true });
}

/**
 * Gets the primary platform_master database connection.
 */
export function getMasterDb() {
  return mongoose.connection.useDb('platform_master', { useCache: true });
}

/**
 * Gets or compiles a Mongoose model bound to a specific tenant's database.
 */
export function getTenantModel(tenantId, modelName, schema) {
  const db = getTenantDb(tenantId);
  if (db.models[modelName]) {
    return db.models[modelName];
  }
  if (!schema) {
    throw new Error(`Schema must be provided to compile model [${modelName}] on tenant database [${db.name}]`);
  }
  return db.model(modelName, schema);
}

/**
 * Gets or compiles a Mongoose model bound to the platform_master database.
 */
export function getMasterModel(modelName, schema) {
  const db = getMasterDb();
  if (db.models[modelName]) {
    return db.models[modelName];
  }
  if (!schema) {
    throw new Error(`Schema must be provided to compile model [${modelName}] on platform_master`);
  }
  return db.model(modelName, schema);
}

/**
 * Creates a dynamic tenant-aware Proxy for a Mongoose Model.
 * Automatically resolves the active tenant database from AsyncLocalStorage,
 * fallback request context, or platform_master.
 */
export function createTenantModelProxy(modelName, schema, options = {}) {
  const resolveContext = () => {
    const store = tenantStorage.getStore();
    const tenantId = store?.tenantId || null;
    // Without a verified tenant the model may only run in an explicit platform scope (platform-level models or
    // internal platform tasks); tenant business models never fall back to the platform database.
    const allowed = Boolean(tenantId) || Boolean(options.allowPlatformScope) || Boolean(store?.platformScope);
    return { tenantId, allowed };
  };
  const denied = () =>
    new TenantAccessError('A verified tenant context is required for this operation.', {
      statusCode: 403,
      code: 'TENANT_CONTEXT_REQUIRED',
    });

  return new Proxy(function () {}, {
    get(target, prop, receiver) {
      const { tenantId, allowed } = resolveContext();
      if (!allowed) {
        if (prop === 'modelName') return modelName;
        if (prop === 'schema') return schema;
        return () => {
          throw denied();
        };
      }
      const model = getTenantModel(tenantId, modelName, schema);
      const val = Reflect.get(model, prop, receiver);
      if (typeof val === 'function') {
        return val.bind(model);
      }
      return val;
    },
    construct(target, args) {
      const { tenantId, allowed } = resolveContext();
      if (!allowed) throw denied();
      const model = getTenantModel(tenantId, modelName, schema);
      return new model(...args);
    },
    apply(target, thisArg, args) {
      const { tenantId, allowed } = resolveContext();
      if (!allowed) throw denied();
      const model = getTenantModel(tenantId, modelName, schema);
      return Reflect.apply(model, thisArg, args);
    },
  });
}

/** Runs an internal platform task (for example the legacy data migration) in an explicit platform scope. */
export function runInPlatformScope(fn) {
  return tenantStorage.run({ tenantId: null, user: null, platformScope: true }, fn);
}

/**
 * Fully provisions a brand-new MongoDB database for a new tenant shop.
 * Automatically creates the database, initializes all required collections,
 * applies compound indexes, and sets up default settings and initial shop admin.
 */
export async function provisionTenantDatabase(shopId, shopData, adminData) {
  const cleanShopId = String(shopId).toLowerCase().trim().replace(/[^a-z0-9_-]/g, '_');
  const tenantDbName = getTenantDbName(cleanShopId);
  const tenantDb = mongoose.connection.useDb(tenantDbName, { useCache: true });

  console.log(`[TENANT_PROVISION] Initializing fresh database [${tenantDbName}] in cluster...`);

  // 1. Ensure required collections exist in the tenant database
  const requiredCollections = [
    'settings',
    'users',
    'products',
    'orders',
    'staff',
    'expenses',
    'purchases',
    'wastage',
    'shifts',
    'attendance',
    'restauranttables',
    'activitylogs',
  ];

  const existingCollectionsCursor = await tenantDb.db.listCollections();
  const existingColls = (await existingCollectionsCursor.toArray()).map((c) => c.name);

  for (const collName of requiredCollections) {
    if (!existingColls.includes(collName)) {
      try {
        await tenantDb.db.createCollection(collName);
        console.log(`[TENANT_PROVISION] Created collection [${collName}] in [${tenantDbName}]`);
      } catch (collErr) {
        // If collection already exists concurrently, continue
        if (!collErr.message.includes('already exists')) {
          console.warn(`[TENANT_PROVISION] Note on createCollection [${collName}]:`, collErr.message);
        }
      }
    }
  }

  // 2. Initialize Indexes in the tenant database (consistent with Mongoose model schemas)
  try {
    await Promise.all([
      tenantDb.db.collection('products').createIndexes([
        { key: { tenantId: 1, category: 1, name: 1 }, name: 'tenantId_1_category_1_name_1' },
        { key: { tenantId: 1, isAvailable: 1, category: 1, name: 1 }, name: 'tenantId_1_isAvailable_1_category_1_name_1' },
        { key: { tenantId: 1, category: 1, isAvailable: 1 }, name: 'tenantId_1_category_1_isAvailable_1' },
        { key: { tenantId: 1, name: 1 }, name: 'tenantId_1_name_1' },
        { key: { tenantId: 1, sku: 1 }, name: 'tenantId_1_sku_1', sparse: true },
      ]),
      tenantDb.db.collection('orders').createIndexes([
        { key: { tenantId: 1, orderNumber: 1 }, name: 'tenantId_1_orderNumber_1', unique: true },
        { key: { tenantId: 1, createdAt: -1 }, name: 'tenantId_1_createdAt_-1' },
        { key: { tenantId: 1, paymentStatus: 1 }, name: 'tenantId_1_paymentStatus_1' },
        { key: { tenantId: 1, serviceType: 1, orderStatus: 1, createdAt: -1 }, name: 'tenantId_1_serviceType_1_orderStatus_1_createdAt_-1' },
        { key: { tenantId: 1, tableId: 1, orderStatus: 1 }, name: 'tenantId_1_tableId_1_orderStatus_1' },
        { key: { tenantId: 1, idempotencyKey: 1 }, name: 'tenantId_1_idempotencyKey_1', sparse: true },
      ]),
      tenantDb.db.collection('recipes').createIndexes([
        { key: { tenantId: 1, normalizedName: 1 }, name: 'tenantId_1_normalizedName_1', unique: true },
        { key: { tenantId: 1, status: 1, createdAt: -1 }, name: 'tenantId_1_status_1_createdAt_-1' },
        { key: { tenantId: 1, createdAt: -1 }, name: 'tenantId_1_createdAt_-1' },
      ]),
      tenantDb.db.collection('restauranttables').createIndexes([
        { key: { tenantId: 1, normalizedName: 1 }, name: 'tenantId_1_normalizedName_1', unique: true },
        { key: { tenantId: 1, isActive: 1, section: 1, createdAt: 1, name: 1 }, name: 'tenantId_1_isActive_1_section_1_createdAt_1_name_1' },
        { key: { tenantId: 1, isActive: 1, status: 1 }, name: 'tenantId_1_isActive_1_status_1' },
        { key: { tenantId: 1, section: 1, isActive: 1 }, name: 'tenantId_1_section_1_isActive_1' },
        { key: { tenantId: 1, mergedWithTableId: 1 }, name: 'tenantId_1_mergedWithTableId_1', sparse: true },
      ]),
      tenantDb.db.collection('inventorytransactions').createIndexes([
        { key: { tenantId: 1, createdAt: -1 }, name: 'tenantId_1_createdAt_-1' },
        { key: { tenantId: 1, orderNumber: 1 }, name: 'tenantId_1_orderNumber_1' },
        { key: { tenantId: 1, orderId: 1 }, name: 'tenantId_1_orderId_1', sparse: true },
        { key: { tenantId: 1, productId: 1, createdAt: -1 }, name: 'tenantId_1_productId_1_createdAt_-1' },
        { key: { tenantId: 1, transactionType: 1, createdAt: -1 }, name: 'tenantId_1_transactionType_1_createdAt_-1' },
      ]),
      tenantDb.db.collection('users').createIndexes([
        { key: { email: 1 }, name: 'email_1', unique: true },
        { key: { tenantId: 1, role: 1, status: 1 }, name: 'tenantId_1_role_1_status_1' },
      ]),
      tenantDb.db.collection('staff').createIndexes([
        { key: { tenantId: 1, staffId: 1 }, name: 'tenantId_1_staffId_1', unique: true },
      ]),
      tenantDb.db.collection('expenses').createIndexes([
        { key: { tenantId: 1, date: -1, category: 1 }, name: 'tenantId_1_date_-1_category_1' },
        { key: { tenantId: 1, createdAt: -1 }, name: 'tenantId_1_createdAt_-1' },
      ]),
      tenantDb.db.collection('purchases').createIndexes([
        { key: { tenantId: 1, invoiceNumber: 1 }, name: 'tenantId_1_invoiceNumber_1' },
        { key: { tenantId: 1, purchaseDate: -1 }, name: 'tenantId_1_purchaseDate_-1' },
        { key: { tenantId: 1, createdAt: -1 }, name: 'tenantId_1_createdAt_-1' },
      ]),
      tenantDb.db.collection('wastages').createIndexes([
        { key: { tenantId: 1, date: -1, productName: 1 }, name: 'tenantId_1_date_-1_productName_1' },
        { key: { tenantId: 1, createdAt: -1 }, name: 'tenantId_1_createdAt_-1' },
      ]),
      tenantDb.db.collection('shifts').createIndexes([
        { key: { tenantId: 1, status: 1, startTime: -1 }, name: 'tenantId_1_status_1_startTime_-1' },
      ]),
      tenantDb.db.collection('attendances').createIndexes([
        { key: { tenantId: 1, date: 1, staffId: 1 }, name: 'tenantId_1_date_1_staffId_1' },
        { key: { tenantId: 1, createdAt: -1 }, name: 'tenantId_1_createdAt_-1' },
      ]),
      tenantDb.db.collection('activitylogs').createIndexes([
        { key: { tenantId: 1, createdAt: -1 }, name: 'tenantId_1_createdAt_-1' },
        { key: { tenantId: 1, action: 1, createdAt: -1 }, name: 'tenantId_1_action_1_createdAt_-1' },
        { key: { tenantId: 1, userId: 1, createdAt: -1 }, name: 'tenantId_1_userId_1_createdAt_-1' },
      ]),
    ]);
  } catch (idxErr) {
    console.warn('[TENANT_PROVISION] Index creation note:', idxErr.message);
  }

  // 3. Create Default Shop Setting in the tenant database
  const defaultSettingDoc = {
    tenantId: cleanShopId,
    businessName: (shopData.name || 'NexPOS').trim(),
    branch: (shopData.branch || 'Main Branch').trim(),
    address: (shopData.address || '').trim(),
    phone: (shopData.phone || '').trim(),
    email: (shopData.email || adminData.email || '').trim().toLowerCase(),
    gstin: (shopData.gstin || '').trim(),
    gstEnabled: Boolean(shopData.gstin && shopData.gstin.trim()),
    gstRate: 5,
    taxPricingType: 'exclusive',
    receiptFooter: `Thank you for visiting ${(shopData.name || 'our shop').trim()}! Please visit again.`,
    paperSize: '88mm',
    currency: 'INR',
    currencySymbol: '₹',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  await tenantDb.db.collection('settings').updateOne(
    { tenantId: cleanShopId },
    { $set: defaultSettingDoc },
    { upsert: true }
  );

  // 4. Create Initial Shop Admin User in the tenant database.
  // The caller must supply the credential (a bcrypt hash, or a plaintext password to hash). There is no default password.
  if (typeof adminData.password !== 'string' || adminData.password.length === 0) {
    throw new Error('Shop administrator credentials are required to provision a shop; no default password exists.');
  }
  const hashedPassword = adminData.password.startsWith('$2') ? adminData.password : await bcrypt.hash(adminData.password, 10);

  const adminUserDoc = {
    name: (adminData.name || 'Shop Administrator').trim(),
    email: adminData.email.trim().toLowerCase(),
    password: hashedPassword,
    role: 'shopadmin',
    tenantId: cleanShopId,
    shopName: (shopData.name || '').trim(),
    branch: (shopData.branch || 'Main Branch').trim(),
    phone: (shopData.phone || adminData.phone || '').trim(),
    status: adminData.status || 'active',
    activationTokenHash: adminData.activationTokenHash || null,
    activationTokenExpiresAt: adminData.activationTokenExpiresAt || null,
    activationTokenUsedAt: adminData.activationTokenUsedAt || null,
    permissions: Object.values(PERMISSIONS).filter(
      (p) => !p.startsWith('platform:') && !p.startsWith('shops:')
    ),
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const userRes = await tenantDb.db.collection('users').updateOne(
    { email: adminUserDoc.email },
    { $set: adminUserDoc },
    { upsert: true }
  );

  console.log(`[TENANT_PROVISION] ✓ Successfully provisioned database [${tenantDbName}] with clean collections and Shop Admin [${adminUserDoc.email}]`);

  return {
    databaseName: tenantDbName,
    shopId: cleanShopId,
    adminUser: adminUserDoc,
    settings: defaultSettingDoc,
  };
}
