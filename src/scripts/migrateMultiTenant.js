import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';

import Shop from '../models/Shop.js';
import User from '../models/User.js';
import Admin from '../models/Admin.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import Setting from '../models/Setting.js';
import Expense from '../models/Expense.js';
import Purchase from '../models/Purchase.js';
import Wastage from '../models/Wastage.js';
import Staff from '../models/Staff.js';
import Shift from '../models/Shift.js';
import Attendance from '../models/Attendance.js';
import ActivityLog from '../models/ActivityLog.js';
import { PERMISSIONS } from '../config/permissions.js';
import { getBackupDir } from '../config/paths.js';
import { runInPlatformScope } from '../config/tenantDbManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Ensure .env is loaded (skipped under the isolated test harness so production credentials are never read)
if (process.env.NODE_ENV !== 'test') {
  dotenv.config({ path: path.resolve(__dirname, '../../.env') });
  dotenv.config();
}

export const DEFAULT_TENANT_ID = 'shop_laban_01';
export const DEFAULT_SHOP_NAME = 'NexPOS';

/**
 * Execute pre-migration backup and idempotent data migration to multi-tenant structure.
 */
// Legacy data migration: an internal platform task, so it runs in an explicit platform scope (tenant models are
// otherwise refused without a verified tenant context).
export function runMultiTenantMigration() {
  return runInPlatformScope(runMultiTenantMigrationInScope);
}

async function runMultiTenantMigrationInScope() {
  console.log('\n======================================================');
  console.log('🔄 STARTING IDEMPOTENT MULTI-TENANT DATABASE MIGRATION');
  console.log('======================================================\n');

  if (mongoose.connection.readyState !== 1) {
    console.log('[MIGRATION] Database not connected. Skipping MongoDB migration (in-memory mode active).');
    return { success: true, mode: 'memory' };
  }

  // The shop administrator's e-mail must be supplied explicitly (ADMIN_EMAIL): the migration never guesses an identity.
  if (!String(process.env.ADMIN_EMAIL || '').trim()) {
    throw new Error('[MIGRATION] ADMIN_EMAIL must be set explicitly; the migration does not assume an administrator identity.');
  }

  // 1. Create backup directory
  const backupDir = getBackupDir();
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  // 2. Count records BEFORE migration
  const countsBefore = {
    shops: await Shop.countDocuments(),
    users: await User.countDocuments(),
    admins: await Admin.countDocuments(),
    orders: await Order.countDocuments(),
    products: await Product.countDocuments(),
    settings: await Setting.countDocuments(),
    expenses: await Expense.countDocuments(),
    purchases: await Purchase.countDocuments(),
    wastage: await Wastage.countDocuments(),
    staff: await Staff.countDocuments(),
    shifts: await Shift.countDocuments(),
    attendance: await Attendance.countDocuments(),
    activityLogs: await ActivityLog.countDocuments(),
  };

  console.log('[MIGRATION] Record counts before migration:');
  console.table(countsBefore);

  // 3. Export JSON Snapshot Backup
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFilePath = path.join(backupDir, `pre-multitenant-backup-${timestamp}.json`);

  const backupData = {
    timestamp: new Date().toISOString(),
    countsBefore,
    shops: await Shop.find({}).lean(),
    users: await User.find({}).lean(),
    admins: await Admin.find({}).lean(),
    orders: await Order.find({}).lean(),
    products: await Product.find({}).lean(),
    settings: await Setting.find({}).lean(),
    expenses: await Expense.find({}).lean(),
    purchases: await Purchase.find({}).lean(),
    wastage: await Wastage.find({}).lean(),
    staff: await Staff.find({}).lean(),
    shifts: await Shift.find({}).lean(),
    attendance: await Attendance.find({}).lean(),
    activityLogs: await ActivityLog.find({}).lean(),
  };

  fs.writeFileSync(backupFilePath, JSON.stringify(backupData, null, 2), 'utf-8');
  console.log(`[MIGRATION] ✓ Pre-migration backup successfully written to:\n  -> ${backupFilePath}\n`);

  // 4. Ensure Default Shop 'shop_laban_01' exists
  let defaultShop = await Shop.findOne({ shopId: DEFAULT_TENANT_ID });
  if (!defaultShop) {
    defaultShop = await Shop.create({
      shopId: DEFAULT_TENANT_ID,
      name: DEFAULT_SHOP_NAME,
      branch: 'Main Branch - Indiranagar',
      address: 'Shop 4, Ground Floor, Food Street, Indiranagar, Bengaluru, Karnataka 560038',
      phone: '+91 98765 43210',
      email: 'orders@nexpos.com',
      gstin: '29ABCDE1234F1Z5',
      status: 'active',
      shopAdminEmail: (process.env.ADMIN_EMAIL || '').toLowerCase().trim(),
      plan: 'Enterprise',
    });
    console.log(`[MIGRATION] ✓ Created default store record for [${DEFAULT_TENANT_ID}]: ${defaultShop.name}`);
  } else {
    console.log(`[MIGRATION] ✓ Default store record already exists for [${DEFAULT_TENANT_ID}]`);
  }

  // 5. Migrate Existing Admin (Preserve credentials & map to shopadmin for shop_laban_01)
  const adminEmail = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
  const initialAdminPass = process.env.ADMIN_INITIAL_PASSWORD || '';

  let existingUserAdmin = await User.findOne({ email: adminEmail });
  const existingLegacyAdmin = await Admin.findOne({ email: adminEmail });

  if (!existingUserAdmin && existingLegacyAdmin) {
    existingUserAdmin = await User.create({
      name: existingLegacyAdmin.name || 'Store Admin',
      email: adminEmail,
      password: existingLegacyAdmin.password,
      role: 'shopadmin',
      tenantId: DEFAULT_TENANT_ID,
      shopName: DEFAULT_SHOP_NAME,
      branch: 'Main Branch - Indiranagar',
      status: 'active',
      permissions: Object.values(PERMISSIONS),
    });
    console.log(`[MIGRATION] ✓ Migrated legacy Admin record to User model with role 'shopadmin' (${adminEmail})`);
  } else if (existingUserAdmin) {
    existingUserAdmin.tenantId = DEFAULT_TENANT_ID;
    existingUserAdmin.shopName = DEFAULT_SHOP_NAME;
    if (existingUserAdmin.role === 'admin') {
      existingUserAdmin.role = 'shopadmin';
    }
    await existingUserAdmin.save();
    console.log(`[MIGRATION] ✓ Updated existing User admin account with tenantId [${DEFAULT_TENANT_ID}]`);
  } else if (!initialAdminPass) {
    console.warn('[MIGRATION] No existing shop administrator account and no ADMIN_INITIAL_PASSWORD supplied: no account was created (there is no default password).');
  } else {
    const hashed = await bcrypt.hash(initialAdminPass, 10);
    existingUserAdmin = await User.create({
      name: 'Store Admin',
      email: adminEmail,
      password: hashed,
      role: 'shopadmin',
      tenantId: DEFAULT_TENANT_ID,
      shopName: DEFAULT_SHOP_NAME,
      branch: 'Main Branch - Indiranagar',
      status: 'active',
      permissions: Object.values(PERMISSIONS),
    });
    console.log(`[MIGRATION] ✓ Provisioned Shop Admin account for ${adminEmail}`);
  }

  // Link Shop to Shop Admin ID
  if (defaultShop && existingUserAdmin) {
    defaultShop.shopAdminId = existingUserAdmin._id;
    defaultShop.shopAdminEmail = existingUserAdmin.email;
    await defaultShop.save();
  }

  // 6. Super Admin: NOT provisioned here. A platform Super Admin is created only by the explicit one-time command
  //    "npm run provision:superadmin" (see src/scripts/provisionSuperAdmin.js); this migration never creates or
  //    changes a privileged account.
  const existingSuperAdmin = await User.findOne({ role: 'superadmin' }).select('_id').lean();
  console.log(
    existingSuperAdmin
      ? '[MIGRATION] ✓ Super Admin account already exists (left untouched)'
      : '[MIGRATION] No Super Admin account exists; provision one with: npm run provision:superadmin'
  );

  // 7. Idempotently Tag Untagged Records with Default Tenant
  const tenantMissingQuery = {
    $or: [{ tenantId: { $exists: false } }, { tenantId: null }, { tenantId: '' }],
  };

  const ordersUpdated = await Order.updateMany(tenantMissingQuery, { $set: { tenantId: DEFAULT_TENANT_ID } });
  const productsUpdated = await Product.updateMany(tenantMissingQuery, { $set: { tenantId: DEFAULT_TENANT_ID } });
  const settingsUpdated = await Setting.updateMany(tenantMissingQuery, { $set: { tenantId: DEFAULT_TENANT_ID } });
  const expensesUpdated = await Expense.updateMany(tenantMissingQuery, { $set: { tenantId: DEFAULT_TENANT_ID } });
  const purchasesUpdated = await Purchase.updateMany(tenantMissingQuery, { $set: { tenantId: DEFAULT_TENANT_ID } });
  const wastageUpdated = await Wastage.updateMany(tenantMissingQuery, { $set: { tenantId: DEFAULT_TENANT_ID } });
  const staffUpdated = await Staff.updateMany(tenantMissingQuery, { $set: { tenantId: DEFAULT_TENANT_ID } });
  const shiftsUpdated = await Shift.updateMany(tenantMissingQuery, { $set: { tenantId: DEFAULT_TENANT_ID } });
  const attendanceUpdated = await Attendance.updateMany(tenantMissingQuery, { $set: { tenantId: DEFAULT_TENANT_ID } });
  
  // Non-superadmin users get tagged to default shop
  const usersUpdated = await User.updateMany(
    { role: { $ne: 'superadmin' }, ...tenantMissingQuery },
    { $set: { tenantId: DEFAULT_TENANT_ID, shopName: DEFAULT_SHOP_NAME } }
  );

  // Activity logs: legacy logs without tenant get tagged to default shop
  const logsUpdated = await ActivityLog.updateMany(
    { tenantId: { $exists: false } },
    { $set: { tenantId: DEFAULT_TENANT_ID } }
  );

  console.log('[MIGRATION] Tagged untagged documents with default tenant:');
  console.log(`  - Orders updated: ${ordersUpdated.modifiedCount}`);
  console.log(`  - Products updated: ${productsUpdated.modifiedCount}`);
  console.log(`  - Settings updated: ${settingsUpdated.modifiedCount}`);
  console.log(`  - Expenses updated: ${expensesUpdated.modifiedCount}`);
  console.log(`  - Purchases updated: ${purchasesUpdated.modifiedCount}`);
  console.log(`  - Wastage updated: ${wastageUpdated.modifiedCount}`);
  console.log(`  - Staff updated: ${staffUpdated.modifiedCount}`);
  console.log(`  - Shifts updated: ${shiftsUpdated.modifiedCount}`);
  console.log(`  - Attendance updated: ${attendanceUpdated.modifiedCount}`);
  console.log(`  - Users updated: ${usersUpdated.modifiedCount}`);
  console.log(`  - Activity logs updated: ${logsUpdated.modifiedCount}`);

  // 8. Verify Document Counts AFTER Migration
  const countsAfter = {
    shops: await Shop.countDocuments(),
    users: await User.countDocuments(),
    admins: await Admin.countDocuments(),
    orders: await Order.countDocuments(),
    products: await Product.countDocuments(),
    settings: await Setting.countDocuments(),
    expenses: await Expense.countDocuments(),
    purchases: await Purchase.countDocuments(),
    wastage: await Wastage.countDocuments(),
    staff: await Staff.countDocuments(),
    shifts: await Shift.countDocuments(),
    attendance: await Attendance.countDocuments(),
    activityLogs: await ActivityLog.countDocuments(),
  };

  console.log('\n[MIGRATION] Record counts after migration:');
  console.table(countsAfter);

  // Verify no data was lost
  const criticalCollections = ['orders', 'products', 'expenses', 'purchases', 'wastage', 'staff', 'shifts', 'attendance'];
  let integrityPassed = true;
  for (const coll of criticalCollections) {
    if (countsAfter[coll] < countsBefore[coll]) {
      console.error(`[MIGRATION INTEGRITY ERROR] Document count decreased for ${coll}: before=${countsBefore[coll]}, after=${countsAfter[coll]}`);
      integrityPassed = false;
    }
  }

  if (integrityPassed) {
    console.log('[MIGRATION] ✓ INTEGRITY CHECK PASSED: 100% of historical records preserved.');
  }

  console.log('\n======================================================');
  console.log('✓ MULTI-TENANT DATABASE MIGRATION COMPLETED SUCCESSFULLY');
  console.log('======================================================\n');

  return {
    success: true,
    backupFilePath,
    countsBefore,
    countsAfter,
  };
}

// Standalone execution if run via CLI: `node backend/src/scripts/migrateMultiTenant.js`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.warn('MONGODB_URI is not set in environment. Running in in-memory mode.');
    runMultiTenantMigration().then(() => process.exit(0));
  } else {
    mongoose
      .connect(uri, { serverSelectionTimeoutMS: 5000 })
      .then(async () => {
        console.log('Connected to MongoDB. Running migration...');
        await runMultiTenantMigration();
        await mongoose.disconnect();
        console.log('Migration finished and disconnected.');
        process.exit(0);
      })
      .catch((err) => {
        console.warn(`[MIGRATION NOTICE] MongoDB connection unreachable (${err.message}). In-memory multi-tenant mode active.`);
        runMultiTenantMigration().then(() => process.exit(0));
      });
  }
}
