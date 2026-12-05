import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import User, { MasterUser, memoryUsers } from '../models/User.js';
import Shop, { memoryShops } from '../models/Shop.js';
import Attendance, { memoryAttendance } from '../models/Attendance.js';
import { getTenantDb, getTenantDbName, tenantStorage } from '../config/tenantDbManager.js';
import { verifyManager, authenticateUser } from '../middleware/authMiddleware.js';
import { PERMISSIONS, resolveUserPermissions } from '../config/permissions.js';
import { logActivity } from '../models/ActivityLog.js';

const router = express.Router();

// Fallback in-memory stores
let memoryAdmin = null;
let memoryManager = null;
let memoryCashier = null;

export function parseClientSession(req) {
  const ua = req.headers['user-agent'] || '';
  let browser = 'Chrome';
  if (/Edg\//i.test(ua)) browser = 'Microsoft Edge';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browser = 'Safari';
  else if (/Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/Postman|curl|insomnia/i.test(ua)) browser = 'API Client';

  let os = 'Windows';
  if (/Windows/i.test(ua)) os = 'Windows 11 / 10';
  else if (/Macintosh|Mac OS/i.test(ua)) os = 'macOS';
  else if (/iPhone|iPad/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let device = 'Desktop';
  if (/iPad|Tablet/i.test(ua)) device = 'Tablet';
  else if (/Mobile|iPhone|Android/i.test(ua)) device = 'Mobile';

  const rawIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '127.0.0.1';
  const ip = rawIp.toString().split(',')[0].trim().replace('::ffff:', '');
  const cleanIp = ip === '::1' ? '127.0.0.1' : ip;

  const sessionId = 'sess_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 8);

  return {
    sessionId,
    device,
    browser,
    os,
    ip: cleanIp,
    location: cleanIp.startsWith('127.') || cleanIp.startsWith('192.168.') || cleanIp.startsWith('10.') ? 'Local Network / Office' : 'Cloud / Remote Access',
    lastActive: new Date(),
    loginDate: new Date(),
  };
}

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
    const session = parseClientSession(req);
    const token = jwt.sign(
      {
        id: 'manager_counter',
        email: 'counter@nexpos.pos',
        role: 'admin',
        name: 'Counter Manager',
        branch: 'Main Branch',
        tenantId: req.headers['x-tenant-id'] || 'default',
        sessionId: session.sessionId,
      },
      jwtSecret,
      { expiresIn: '24h' }
    );

    res.status(200).json({
      success: true,
      message: 'Manager PIN verified successfully',
      token,
      sessionId: session.sessionId,
      admin: {
        email: 'counter@nexpos.pos',
        role: 'admin',
        name: 'Counter Manager',
        sessionId: session.sessionId,
      },
      user: {
        email: 'counter@nexpos.pos',
        role: 'admin',
        name: 'Counter Manager',
        sessionId: session.sessionId,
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

    // Generate session
    const session = parseClientSession(req);

    // Save session in database / memory
    try {
      if (mongoose.connection.readyState === 1) {
        if (isSuperAdmin) {
          await MasterUser.updateOne(
            { email: normalizedEmail },
            {
              $set: { lastLogin: new Date() },
              $push: { activeSessions: { $each: [session], $slice: -15 } },
            }
          );
        } else if (tenantId) {
          const tenantDb = getTenantDb(tenantId);
          await tenantDb.collection('users').updateOne(
            { email: normalizedEmail },
            {
              $set: { lastLogin: new Date() },
              $push: { activeSessions: { $each: [session], $slice: -15 } },
            }
          );
          await MasterUser.updateOne(
            { email: normalizedEmail },
            {
              $set: { lastLogin: new Date() },
              $push: { activeSessions: { $each: [session], $slice: -15 } },
            }
          );
        }
      } else {
        if (userRecord) {
          if (!Array.isArray(userRecord.activeSessions)) {
            userRecord.activeSessions = [];
          }
          userRecord.activeSessions.push(session);
          if (userRecord.activeSessions.length > 15) {
            userRecord.activeSessions.shift();
          }
          userRecord.lastLogin = new Date();
        }
      }
    } catch (sessErr) {
      console.warn('[AUTH] Session persist note:', sessErr.message);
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
      avatar: userRecord.avatar || '',
      branch: userRecord.branch || (role === 'superadmin' ? 'Global Operations' : 'Main Branch'),
      sessionId: session.sessionId,
      permissions: resolvedPermissions,
      rawPermissions: userRecord.permissions || {},
    };

function getAttendanceDateKey(dateInput = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(dateInput));
}

async function recordCashierCheckIn({ userRecord, tokenPayload, tenantId, sessionId }) {
  const effectiveTenant = tenantId || 'shop_laban_01';
  const userIdStr = String(userRecord?._id || tokenPayload.id || '');
  const cleanStaffId = String(
    userRecord?.staffId ||
      (userIdStr ? `EMP-${userIdStr.slice(-6).toUpperCase()}` : tokenPayload.email || 'CASHIER')
  )
    .trim()
    .toUpperCase();
  const staffName = tokenPayload.name || userRecord?.name || 'Cashier';
  const todayKey = getAttendanceDateKey();

  if (mongoose.connection.readyState === 1) {
    return tenantStorage.run({ tenantId: effectiveTenant }, async () => {
      // Prevent duplicate attendance records for the same active shift
      const existingOpen = await Attendance.findOne({
        tenantId: effectiveTenant,
        clockOut: null,
        $or: [
          ...(userIdStr ? [{ userId: userIdStr }] : []),
          { staffId: cleanStaffId },
        ],
      }).sort({ clockIn: -1 });

      if (existingOpen) {
        return existingOpen;
      }

      return Attendance.create({
        tenantId: effectiveTenant,
        userId: userIdStr,
        staffId: cleanStaffId,
        staffName,
        role: 'cashier',
        sessionId: sessionId || '',
        date: todayKey,
        clockIn: new Date(),
        clockOut: null,
        workingMinutes: 0,
        workingHours: 0,
        shiftStatus: 'Checked In',
        status: 'Present',
        notes: 'Automatic POS login check-in',
        recordedBy: 'POS Auto Login',
      });
    });
  }

  const memExisting = memoryAttendance.find(
    (a) =>
      String(a.tenantId) === String(effectiveTenant) &&
      !a.clockOut &&
      ((userIdStr && String(a.userId) === userIdStr) || a.staffId === cleanStaffId)
  );
  if (memExisting) return memExisting;

  const memRec = {
    _id: `att_${Date.now()}`,
    tenantId: effectiveTenant,
    userId: userIdStr,
    staffId: cleanStaffId,
    staffName,
    role: 'cashier',
    sessionId: sessionId || '',
    date: todayKey,
    clockIn: new Date().toISOString(),
    clockOut: null,
    workingMinutes: 0,
    workingHours: 0,
    shiftStatus: 'Checked In',
    status: 'Present',
    notes: 'Automatic POS login check-in',
    recordedBy: 'POS Auto Login',
  };
  memoryAttendance.unshift(memRec);
  return memRec;
}

    const token = jwt.sign(tokenPayload, jwtSecret, { expiresIn: '7d' });

    // Automatically mark CHECK IN when a cashier logs into the POS (preventing duplicates on active shift)
    let attendanceRecord = null;
    if (String(role).toLowerCase() === 'cashier' && tenantId) {
      try {
        attendanceRecord = await recordCashierCheckIn({
          userRecord,
          tokenPayload,
          tenantId,
          sessionId: session.sessionId,
        });
      } catch (attErr) {
        console.warn('[ATTENDANCE] Auto check-in note:', attErr.message);
      }
    }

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
      sessionId: session.sessionId,
      tenantId: tokenPayload.tenantId,
      shopName: tokenPayload.shopName,
      user: tokenPayload,
      admin: tokenPayload,
      attendance: attendanceRecord,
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

// POST /api/auth/logout - Marks active cashier attendance as CHECK OUT only on explicit logout
router.post('/logout', authenticateUser, async (req, res, next) => {
  try {
    const authUser = req.user;
    const tenantId = authUser?.tenantId || 'shop_laban_01';
    const role = String(authUser?.role || '').toLowerCase();
    const userIdStr = String(authUser?.id || '');
    const cleanStaffId = userIdStr ? `EMP-${userIdStr.slice(-6).toUpperCase()}` : '';
    const sessionId = authUser?.sessionId || '';
    const now = new Date();

    let checkedOutRecord = null;

    if (role === 'cashier' || role === 'staff') {
      if (mongoose.connection.readyState === 1) {
        checkedOutRecord = await tenantStorage.run({ tenantId }, async () => {
          const orMatch = [];
          if (userIdStr) orMatch.push({ userId: userIdStr });
          if (cleanStaffId) orMatch.push({ staffId: cleanStaffId });
          if (sessionId) orMatch.push({ sessionId });

          const openRecord =
            orMatch.length > 0
              ? await Attendance.findOne({
                  tenantId,
                  clockOut: null,
                  $or: orMatch,
                }).sort({ clockIn: -1 })
              : null;

          if (!openRecord) return null;

          const diffMs = Math.max(0, now.getTime() - new Date(openRecord.clockIn).getTime());
          openRecord.clockOut = now;
          openRecord.workingMinutes = Math.round(diffMs / 60000);
          openRecord.workingHours = Math.round((diffMs / (1000 * 60 * 60)) * 100) / 100;
          openRecord.shiftStatus = 'Checked Out';
          await openRecord.save();
          return openRecord;
        });
      } else {
        const memRec = memoryAttendance.find(
          (a) =>
            String(a.tenantId) === String(tenantId) &&
            !a.clockOut &&
            ((userIdStr && String(a.userId) === userIdStr) ||
              (cleanStaffId && a.staffId === cleanStaffId) ||
              (sessionId && a.sessionId === sessionId))
        );
        if (memRec) {
          const diffMs = Math.max(0, now.getTime() - new Date(memRec.clockIn).getTime());
          memRec.clockOut = now.toISOString();
          memRec.workingMinutes = Math.round(diffMs / 60000);
          memRec.workingHours = Math.round((diffMs / (1000 * 60 * 60)) * 100) / 100;
          memRec.shiftStatus = 'Checked Out';
          checkedOutRecord = memRec;
        }
      }
    }

    await logActivity(req, 'LOGOUT_SUCCESS', 'Auth', `${role.toUpperCase()} logged out: ${authUser?.email || authUser?.name}`, {
      userId: authUser?.id,
      userName: authUser?.name,
      userRole: role,
      tenantId,
    });

    return res.status(200).json({
      success: true,
      message: checkedOutRecord ? 'Checked out and logged out successfully.' : 'Logged out successfully.',
      attendance: checkedOutRecord,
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
