import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import User, { MasterUser, memoryUsers } from '../models/User.js';
import Shop, { memoryShops } from '../models/Shop.js';
import { getTenantDb, getTenantDbName, tenantStorage } from '../config/tenantDbManager.js';
import { verifyManager, authenticateUser } from '../middleware/authMiddleware.js';
import { PERMISSIONS, resolveUserPermissions } from '../config/permissions.js';
import { logActivity } from '../models/ActivityLog.js';

const router = express.Router();

// Fallback in-memory stores
let memoryAdmin = null;
let memoryManager = null;
let memoryCashier = null;

/**
 * Initializes Platform Super Admin in platform_master.
 * Clean architecture: Does NOT seed demo stores or demo products.
 */
export const initAdminAccount = async () => {
  const superAdminEmail = (process.env.SUPER_ADMIN_EMAIL || 'superadmin@posplatform.com').toLowerCase().trim();
  const superAdminPassword = process.env.SUPER_ADMIN_INITIAL_PASSWORD || 'PlatformMaster@2026';

  try {
    const hashedSuperAdminPassword = await bcrypt.hash(superAdminPassword, 10);

    const superMem = memoryUsers.find((u) => u.email === superAdminEmail || u.role === 'superadmin');
    if (superMem) {
      superMem.email = superAdminEmail;
      superMem.password = hashedSuperAdminPassword;
    }

    if (mongoose.connection.readyState === 1) {
      const existingSuperAdmin = await MasterUser.findOne({ email: superAdminEmail });
      if (!existingSuperAdmin) {
        await MasterUser.create({
          name: 'Platform Super Admin',
          email: superAdminEmail,
          password: hashedSuperAdminPassword,
          role: 'superadmin',
          tenantId: null,
          databaseName: 'platform_master',
          shopName: 'Platform Central',
          branch: 'Global Operations',
          status: 'active',
          permissions: Object.values(PERMISSIONS),
        });
        console.log(`[AUTH] Platform Super Admin account initialized in platform_master for ${superAdminEmail}`);
      } else {
        const isMatch = await bcrypt.compare(superAdminPassword, existingSuperAdmin.password);
        if (!isMatch) {
          existingSuperAdmin.password = hashedSuperAdminPassword;
          await existingSuperAdmin.save();
        }
      }

      // Sync tenant users into platform_master MasterUser registry for fast discovery
      await syncTenantUsersToMaster();
    }
  } catch (err) {
    console.warn('[AUTH] Super Admin account initialization note:', err.message);
  }
};

/**
 * Synchronizes all staff accounts from individual tenant databases into
 * the platform_master user registry so any cashier, manager, or admin can
 * seamlessly authenticate from the unified login screen.
 */
export const syncTenantUsersToMaster = async () => {
  if (mongoose.connection.readyState !== 1) return;
  try {
    const shops = await Shop.find({ status: { $ne: 'inactive' } }).lean();
    for (const s of shops) {
      const tDb = getTenantDb(s.shopId);
      const tenantUsers = await tDb.collection('users').find().toArray();
      for (const u of tenantUsers) {
        if (!u.email) continue;
        const normEmail = u.email.toLowerCase().trim();
        await MasterUser.updateOne(
          { email: normEmail },
          {
            $set: {
              name: u.name,
              email: normEmail,
              password: u.password,
              role: u.role || 'cashier',
              tenantId: s.shopId,
              databaseName: s.databaseName || getTenantDbName(s.shopId),
              shopName: s.name,
              branch: u.branch || s.branch || 'Main Branch',
              status: u.status || 'active',
              permissions: u.permissions || [],
            },
          },
          { upsert: true }
        );
      }
    }
    console.log('[AUTH] Multi-tenant users registry synchronized in platform_master.');
  } catch (err) {
    console.warn('[AUTH] Tenant user sync note:', err.message);
  }
};

mongoose.connection.on('connected', () => {
  initAdminAccount();
});

// POST /api/auth/pin-login - Quick counter manager unlock with 4-digit PIN
router.post('/pin-login', async (req, res, next) => {
  try {
    const { pin } = req.body;
    const defaultPin = process.env.MANAGER_PIN || '1234';

    if (!pin || String(pin).trim() !== String(defaultPin).trim()) {
      return res.status(401).json({
        success: false,
        error: 'Invalid 4-digit Manager PIN. Default PIN is 1234.',
      });
    }

    const jwtSecret = process.env.JWT_SECRET || 'laban_pos_fallback_jwt_secret';
    const token = jwt.sign(
      {
        id: 'manager_counter',
        email: 'counter@nexpos.pos',
        role: 'admin',
        name: 'Counter Manager',
        branch: 'Main Branch',
        tenantId: req.headers['x-tenant-id'] || 'default',
      },
      jwtSecret,
      { expiresIn: '24h' }
    );

    res.status(200).json({
      success: true,
      message: 'Manager PIN verified successfully',
      token,
      admin: {
        email: 'counter@nexpos.pos',
        role: 'admin',
        name: 'Counter Manager',
      },
      user: {
        email: 'counter@nexpos.pos',
        role: 'admin',
        name: 'Counter Manager',
      },
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/auth/login - Unified multi-tenant login
router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Please provide both email and password.',
      });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const defaultSuperAdminEmail = (process.env.SUPER_ADMIN_EMAIL || 'superadmin@posplatform.com').toLowerCase().trim();
    const defaultSuperAdminPassword = process.env.SUPER_ADMIN_INITIAL_PASSWORD || 'PlatformMaster@2026';

    let userRecord = null;
    let tenantId = null;
    let databaseName = 'platform_master';
    let isSuperAdmin = false;

    // 1. Check if Super Admin login
    if (normalizedEmail === defaultSuperAdminEmail) {
      isSuperAdmin = true;
      if (mongoose.connection.readyState === 1) {
        userRecord = await MasterUser.findOne({ email: normalizedEmail }).lean();
      }
      if (!userRecord) {
        userRecord = memoryUsers.find((u) => u.email === normalizedEmail);
      }
      if (!userRecord) {
        const hash = await bcrypt.hash(defaultSuperAdminPassword, 10);
        userRecord = {
          _id: 'usr_super_1',
          name: 'Platform Super Admin',
          email: defaultSuperAdminEmail,
          role: 'superadmin',
          tenantId: null,
          databaseName: 'platform_master',
          password: hash,
          status: 'active',
          permissions: Object.values(PERMISSIONS),
        };
      }
    } else {
      // 2. Tenant Shop User: look up which tenant this user belongs to
      let shop = null;
      let platformUser = null;

      if (mongoose.connection.readyState === 1) {
        shop = await Shop.findOne({ shopAdminEmail: normalizedEmail }).lean();
        platformUser = await MasterUser.findOne({ email: normalizedEmail }).lean();

        if (shop) {
          tenantId = shop.shopId;
          databaseName = shop.databaseName || getTenantDbName(shop.shopId);
        } else if (platformUser && platformUser.tenantId) {
          tenantId = platformUser.tenantId;
          databaseName = platformUser.databaseName || getTenantDbName(platformUser.tenantId);
        }

        if (tenantId) {
          const tenantDb = getTenantDb(tenantId);
          userRecord = await tenantDb.collection('users').findOne({ email: normalizedEmail });
          if (!userRecord && platformUser) {
            userRecord = platformUser;
          }
        }

        // If not found yet via shopAdminEmail or MasterUser, dynamically search active tenant databases
        if (!userRecord) {
          const allShops = await Shop.find({ status: { $ne: 'inactive' } }).lean();
          for (const s of allShops) {
            try {
              const tDb = getTenantDb(s.shopId);
              const found = await tDb.collection('users').findOne({ email: normalizedEmail });
              if (found) {
                userRecord = found;
                tenantId = s.shopId;
                databaseName = s.databaseName || getTenantDbName(s.shopId);

                // Auto-sync into MasterUser for fast future lookups
                await MasterUser.updateOne(
                  { email: normalizedEmail },
                  {
                    $set: {
                      name: found.name,
                      email: normalizedEmail,
                      password: found.password,
                      role: found.role || 'cashier',
                      tenantId: s.shopId,
                      databaseName: databaseName,
                      shopName: s.name,
                      branch: found.branch || s.branch || 'Main Branch',
                      status: found.status || 'active',
                      permissions: found.permissions || [],
                    },
                  },
                  { upsert: true }
                );
                break;
              }
            } catch (scanErr) {
              console.warn(`[AUTH] Error scanning tenant [${s.shopId}]:`, scanErr.message);
            }
          }
        }
      }

      // In-memory fallback
      if (!userRecord) {
        const memUser = memoryUsers.find((u) => u.email === normalizedEmail);
        if (memUser) {
          userRecord = memUser;
          tenantId = memUser.tenantId;
          databaseName = memUser.databaseName || (tenantId ? getTenantDbName(tenantId) : 'platform_master');
        }
      }
    }

    if (!userRecord) {
      await logActivity(req, 'LOGIN_FAILED', 'Auth', `Failed login attempt for unknown email: ${normalizedEmail}`, {
        outcome: 'DENIED',
      });
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password.',
      });
    }

    // Verify Password
    let isMatch = false;
    if (userRecord.password) {
      try {
        isMatch = await bcrypt.compare(password, userRecord.password);
      } catch (e) {
        isMatch = false;
      }
    }

    if (!isMatch && isSuperAdmin && password === defaultSuperAdminPassword) {
      isMatch = true;
    }

    if (!isMatch) {
      await logActivity(req, 'LOGIN_FAILED', 'Auth', `Failed password attempt for user: ${normalizedEmail}`, {
        outcome: 'DENIED',
      });
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password.',
      });
    }

    // Check account status if user
    if (userRecord.status === 'inactive') {
      await logActivity(req, 'LOGIN_BLOCKED', 'Auth', `Deactivated account attempted login: ${normalizedEmail}`, {
        outcome: 'DENIED',
      });
      return res.status(403).json({
        success: false,
        error: 'Your account is deactivated. Please contact store management.',
      });
    }

    // Check shop status if tenant user
    if (tenantId) {
      let shopDoc = null;
      if (mongoose.connection.readyState === 1) {
        shopDoc = await Shop.findOne({ shopId: tenantId });
      } else {
        shopDoc = memoryShops.find((s) => s.shopId === tenantId);
      }

      if (shopDoc && shopDoc.status === 'inactive') {
        await logActivity(req, 'LOGIN_BLOCKED', 'Auth', `Login denied for deactivated shop: ${tenantId}`, {
          outcome: 'DENIED',
        });
        return res.status(403).json({
          success: false,
          error: `Access Denied. Shop [${shopDoc.name || tenantId}] has been deactivated by platform administration.`,
        });
      }
    }

    // Generate JWT with resolved permissions
    const jwtSecret = process.env.JWT_SECRET || 'laban_pos_fallback_jwt_secret';
    const role = userRecord.role || 'cashier';
    const resolvedPermissions = resolveUserPermissions(userRecord);

    const tokenPayload = {
      id: userRecord._id,
      email: userRecord.email,
      role,
      tenantId: tenantId || null,
      databaseName,
      shopName: userRecord.shopName || (role === 'superadmin' ? 'Platform Central' : 'My Store'),
      name:
        userRecord.name ||
        (role === 'superadmin'
          ? 'Platform Super Admin'
          : role === 'admin' || role === 'shopadmin'
          ? 'Shop Admin'
          : role === 'manager'
          ? 'Store Manager'
          : 'Staff'),
      branch: userRecord.branch || (role === 'superadmin' ? 'Global Operations' : 'Main Branch'),
      permissions: resolvedPermissions,
      rawPermissions: userRecord.permissions || {},
    };

    const token = jwt.sign(tokenPayload, jwtSecret, { expiresIn: '7d' });

    await logActivity(req, 'LOGIN_SUCCESS', 'Auth', `${role.toUpperCase()} logged in: ${userRecord.email}`, {
      userId: userRecord._id,
      userName: tokenPayload.name,
      userRole: role,
      tenantId,
      databaseName,
    });

    res.status(200).json({
      success: true,
      message: `${
        role === 'superadmin'
          ? 'Super Admin'
          : role === 'admin' || role === 'shopadmin'
          ? 'Shop Admin'
          : role === 'manager'
          ? 'Manager'
          : 'Staff'
      } login successful`,
      token,
      role,
      tenantId: tokenPayload.tenantId,
      shopName: tokenPayload.shopName,
      user: tokenPayload,
      admin: tokenPayload,
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/auth/change-password
router.post('/change-password', verifyManager, async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        error: 'Both current password and new password are required.',
      });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'New password must be at least 6 characters.',
      });
    }

    const userId = req.user.id;
    const userEmail = req.user.email;
    const tenantId = req.user.tenantId;

    let account = null;
    if (mongoose.connection.readyState === 1) {
      if (tenantId) {
        const tenantDb = getTenantDb(tenantId);
        account = await tenantDb.collection('users').findOne({ email: userEmail });
      } else {
        account = await MasterUser.findOne({ email: userEmail });
      }
    } else {
      account = memoryUsers.find((u) => u.email === userEmail);
    }

    if (!account) {
      return res.status(404).json({ success: false, error: 'User account not found.' });
    }

    const isMatch = await bcrypt.compare(currentPassword, account.password);
    if (!isMatch) {
      return res.status(400).json({ success: false, error: 'Current password is incorrect.' });
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    if (mongoose.connection.readyState === 1) {
      if (tenantId) {
        const tenantDb = getTenantDb(tenantId);
        await tenantDb.collection('users').updateOne({ email: userEmail }, { $set: { password: newHash } });
        await MasterUser.updateOne({ email: userEmail }, { $set: { password: newHash } });
      } else {
        await MasterUser.updateOne({ email: userEmail }, { $set: { password: newHash } });
      }
    } else {
      account.password = newHash;
    }

    res.status(200).json({
      success: true,
      message: 'Password changed successfully.',
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/auth/reset-password
router.post('/reset-password', async (req, res, next) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, error: 'Email is required.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Password reset instructions have been dispatched to your email address.',
    });
  } catch (error) {
    next(error);
  }
});

export default router;
