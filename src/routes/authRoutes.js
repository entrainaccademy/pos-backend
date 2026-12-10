import express from 'express';
import crypto from 'node:crypto';
import { signAuthToken } from '../config/jwtConfig.js';
import { revokeUserSessions } from '../services/sessionService.js';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import User, { MasterUser, memoryUsers } from '../models/User.js';
import Shop, { memoryShops } from '../models/Shop.js';
import Attendance, { memoryAttendance } from '../models/Attendance.js';
import { getTenantDb, getTenantDbName, tenantStorage } from '../config/tenantDbManager.js';
import { verifyManager, authenticateUser } from '../middleware/authMiddleware.js';
import { disconnectUserSockets } from '../realtime/socketServer.js';
import { PERMISSIONS, resolveUserPermissions } from '../config/permissions.js';
import { logActivity } from '../models/ActivityLog.js';
import { generateActivationToken, hashActivationToken, sendPasswordResetEmail } from '../services/emailService.js';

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

  const sessionId = 'sess_' + crypto.randomBytes(18).toString('base64url');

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

let adminInitCompleted = false;
let adminInitPromise = null;

/**
 * Initializes Platform Super Admin in platform_master once after MongoDB connects.
 * Preserves existing administrator passwords and accounts.
 */
export const initAdminAccount = async () => {
  if (mongoose.connection.readyState !== 1) return false;
  if (adminInitCompleted) return true;
  if (adminInitPromise) return adminInitPromise;

  const superAdminEmail = (process.env.SUPER_ADMIN_EMAIL || 'superadmin@posplatform.com').toLowerCase().trim();
  const superAdminPassword = process.env.SUPER_ADMIN_INITIAL_PASSWORD || 'PlatformMaster@2026';

  adminInitPromise = (async () => {
    try {
      const existingSuperAdmin = await MasterUser.findOne({ email: superAdminEmail }).select('_id email').lean();
      if (!existingSuperAdmin) {
        const hashedSuperAdminPassword = await bcrypt.hash(superAdminPassword, 10);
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
      }

      // Sync tenant users into platform_master MasterUser registry for fast discovery
      await syncTenantUsersToMaster();
      adminInitCompleted = true;
      return true;
    } catch (err) {
      console.warn('[AUTH] Super Admin account initialization note:', err.message);
      return false;
    } finally {
      adminInitPromise = null;
    }
  })();

  return adminInitPromise;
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

// Note: initAdminAccount() is invoked explicitly by server.js after connectDB() succeeds.

// POST /api/auth/pin-login - TEMPORARILY DISABLED (Step 8.4.2).
// The former global 4-digit PIN issued an unrestricted admin token for a client-chosen tenant. It stays
// disabled until the per-staff, per-shop PIN redesign (Step 8.5). This handler never reads the request body,
// never issues a token and never creates a session.
router.post('/pin-login', (req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.status(503).json({
    success: false,
    code: 'PIN_LOGIN_DISABLED',
    error: 'Manager PIN unlock is temporarily disabled. Please sign in with your email and password.',
  });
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

    if (!isMatch && isSuperAdmin && !userRecord.passwordUpdatedAt && password === defaultSuperAdminPassword) {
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

    if (userRecord.status === 'pending_activation') {
      await logActivity(req, 'LOGIN_BLOCKED', 'Auth', `Pending activation account attempted login: ${normalizedEmail}`, {
        outcome: 'DENIED',
      });
      return res.status(403).json({
        success: false,
        error: 'Your account is awaiting activation. Please open the setup link sent to your email to create your password first.',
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
      console.error('[AUTH] Session could not be stored:', sessErr.message);
      return res.status(500).json({ success: false, error: 'Could not establish a session. Please try again.' });
    }

    // The session must exist server-side before a token for it is issued (read back once, at login only)
    if (mongoose.connection.readyState === 1) {
      let stored = false;
      try {
        const sessionQuery = { email: normalizedEmail, 'activeSessions.sessionId': session.sessionId };
        if (!isSuperAdmin && tenantId) {
          stored = Boolean(await getTenantDb(tenantId).collection('users').findOne(sessionQuery, { projection: { _id: 1 } }));
        }
        if (!stored) stored = Boolean(await MasterUser.exists(sessionQuery));
      } catch {
        stored = false;
      }
      if (!stored) {
        console.error('[AUTH] Session was not found after storing; refusing to issue a token.');
        return res.status(500).json({ success: false, error: 'Could not establish a session. Please try again.' });
      }
    }

    // Generate JWT with resolved permissions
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
      sessionId: session.sessionId,
      pwdAt: userRecord.passwordUpdatedAt ? new Date(userRecord.passwordUpdatedAt).getTime() : 0,
      permissions: resolvedPermissions,
      rawPermissions: userRecord.permissions || {},
    };

    const userResponsePayload = {
      ...tokenPayload,
      avatar: userRecord.avatar || '',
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
  const effectiveTenant = tenantId;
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

    let token;
    try {
      token = signAuthToken(tokenPayload); // HS256, 12h, issuer + audience; throws if JWT_SECRET is missing/weak
    } catch (signErr) {
      console.error('[AUTH] Token could not be issued:', signErr.message);
      return res.status(503).json({ success: false, code: 'AUTH_CONFIGURATION_ERROR', error: 'Authentication is temporarily unavailable.' });
    }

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
      user: userResponsePayload,
      admin: userResponsePayload,
      attendance: attendanceRecord,
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/auth/change-password - Available to all authenticated staff roles
router.post('/change-password', authenticateUser, async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        error: 'Both current password and new password are required.',
      });
    }

    if (String(newPassword).length < 6) {
      return res.status(400).json({
        success: false,
        error: 'New password must be at least 6 characters.',
      });
    }

    const userEmail = req.user.email?.toLowerCase().trim();
    const tenantId = req.user.tenantId;
    const now = new Date();

    let account = null;
    if (mongoose.connection.readyState === 1) {
      if (tenantId) {
        const tenantDb = getTenantDb(tenantId);
        account = await tenantDb.collection('users').findOne({ email: userEmail });
      }
      if (!account) {
        account = await MasterUser.findOne({ email: userEmail });
      }
    } else {
      account = memoryUsers.find(
        (u) => u.email === userEmail || (req.user.id && String(u._id) === String(req.user.id))
      );
    }

    if (!account) {
      return res.status(404).json({ success: false, error: 'User account not found.' });
    }

    const isMatch = await bcrypt.compare(String(currentPassword), account.password);
    if (!isMatch) {
      return res.status(400).json({ success: false, error: 'Current password is incorrect.' });
    }

    const newHash = await bcrypt.hash(String(newPassword), 10);
    if (mongoose.connection.readyState === 1) {
      if (tenantId) {
        const tenantDb = getTenantDb(tenantId);
        await tenantDb
          .collection('users')
          .updateOne({ email: userEmail }, { $set: { password: newHash, passwordUpdatedAt: now, updatedAt: now } });
      }
      await MasterUser.updateOne(
        { email: userEmail },
        { $set: { password: newHash, passwordUpdatedAt: now } }
      );
    } else {
      account.password = newHash;
      account.passwordUpdatedAt = now;
    }
    // A password change ends every session of the account (fresh sign-in required) and drops its realtime connections
    await revokeUserSessions({ userId: req.user.id, email: userEmail, tenantId });

    res.status(200).json({
      success: true,
      message: 'Password changed successfully.',
    });
    disconnectUserSockets(req.user.id);
  } catch (error) {
    next(error);
  }
});

// GET /api/auth/me - Validate active token & return live backend-verified user/role
router.get('/me', authenticateUser, async (req, res) => {
  return res.status(200).json({
    success: true,
    user: {
      id: req.user.id,
      name: req.user.name,
      email: req.user.email,
      role: req.user.role,
      tenantId: req.user.tenantId,
      shopName: req.user.shopName,
      branch: req.user.branch,
      status: req.user.status,
      avatar: req.user.avatar || '',
      permissions: req.user.permissions || [],
      rawPermissions: req.user.rawPermissions || {},
    },
  });
});

// POST /api/auth/logout - Marks active cashier attendance as CHECK OUT only on explicit logout
router.post('/logout', authenticateUser, async (req, res, next) => {
  try {
    const authUser = req.user;
    const tenantId = authUser?.tenantId;
    const role = String(authUser?.role || '').toLowerCase();
    const userIdStr = String(authUser?.id || '');
    const cleanStaffId = userIdStr ? `EMP-${userIdStr.slice(-6).toUpperCase()}` : '';
    const sessionId = authUser?.sessionId || '';
    const now = new Date();

    // Normal logout revokes ONLY the current session (other devices keep their own sessions) and drops its sockets.
    // Done first and failing closed: a logout that could not be recorded must not be reported as successful.
    await revokeUserSessions({ userId: authUser?.id, email: authUser?.email, tenantId, sessionId });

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

// GET /api/auth/activate-account/verify - Verify a single-use 15-minute Shop Admin activation token
router.get('/activate-account/verify', async (req, res, next) => {
  try {
    const rawToken = String(req.query.token || '').trim();
    if (!rawToken) {
      return res.status(400).json({ success: false, error: 'Activation token is required.' });
    }

    const tokenHash = hashActivationToken(rawToken);
    let userDoc = null;

    if (mongoose.connection.readyState === 1) {
      userDoc = await MasterUser.findOne({ activationTokenHash: tokenHash }).select('-password').lean();
    } else {
      userDoc = memoryUsers.find((u) => u.activationTokenHash === tokenHash) || null;
    }

    if (!userDoc) {
      return res.status(404).json({
        success: false,
        error: 'Invalid or already used activation link. Request a new activation email from your administrator if needed.',
      });
    }

    if (userDoc.activationTokenUsedAt) {
      return res.status(410).json({
        success: false,
        error: 'This activation link has already been used.',
      });
    }

    if (!userDoc.activationTokenExpiresAt || new Date(userDoc.activationTokenExpiresAt) <= new Date()) {
      return res.status(410).json({
        success: false,
        error: 'This activation link has expired (15-minute limit). Please ask your administrator to resend the activation email.',
      });
    }

    return res.status(200).json({
      success: true,
      account: {
        name: userDoc.name,
        email: userDoc.email,
        role: userDoc.role || 'staff',
        shopName: userDoc.shopName || 'NexPOS Shop',
        tenantId: userDoc.tenantId || null,
        branch: userDoc.branch || 'Main Branch',
      },
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/auth/activate-account - Complete first-login password setup using single-use token
router.post('/activate-account', async (req, res, next) => {
  try {
    const { token, password } = req.body || {};
    const rawToken = String(token || '').trim();

    if (!rawToken) {
      return res.status(400).json({ success: false, error: 'Activation token is required.' });
    }
    if (!password || String(password).length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Password must be at least 6 characters long.',
      });
    }

    const tokenHash = hashActivationToken(rawToken);
    const now = new Date();
    const hashedPassword = await bcrypt.hash(String(password), 10);

    if (mongoose.connection.readyState === 1) {
      // Atomic single-use token consumption
      const consumedUser = await MasterUser.findOneAndUpdate(
        {
          activationTokenHash: tokenHash,
          activationTokenUsedAt: null,
          activationTokenExpiresAt: { $gt: now },
        },
        {
          $set: {
            password: hashedPassword,
            passwordUpdatedAt: now,
            status: 'active',
            activatedAt: now,
            activationTokenUsedAt: now,
            activationTokenHash: null,
          },
        },
        { new: true }
      ).lean();

      if (!consumedUser) {
        const existing = await MasterUser.findOne({ activationTokenHash: tokenHash }).lean();
        if (existing?.activationTokenUsedAt) {
          return res.status(410).json({ success: false, error: 'This activation link has already been used.' });
        }
        if (existing && (!existing.activationTokenExpiresAt || new Date(existing.activationTokenExpiresAt) <= now)) {
          return res.status(410).json({
            success: false,
            error: 'This activation link has expired (15-minute limit). Please ask your administrator to resend the activation email.',
          });
        }
        return res.status(404).json({
          success: false,
          error: 'Invalid or already used activation link.',
        });
      }

      if (consumedUser.tenantId) {
        const tenantDb = getTenantDb(consumedUser.tenantId);
        await tenantDb.collection('users').updateOne(
          { email: consumedUser.email, tenantId: consumedUser.tenantId },
          {
            $set: {
              password: hashedPassword,
              passwordUpdatedAt: now,
              status: 'active',
              activatedAt: now,
              activationTokenUsedAt: now,
              activationTokenHash: null,
              updatedAt: now,
            },
          }
        );

        if (consumedUser.role === 'shopadmin') {
          await Shop.updateOne(
            { shopId: consumedUser.tenantId },
            { $set: { activationCompletedAt: now } }
          );
        }
      }

      await logActivity(
        req,
        'ACCOUNT_ACTIVATED',
        'Auth',
        `User [${consumedUser.email}] (${consumedUser.role || 'staff'}) activated account and set initial password`,
        {
          userId: consumedUser._id,
          userName: consumedUser.name,
          userRole: consumedUser.role,
          tenantId: consumedUser.tenantId,
        }
      );

      return res.status(200).json({
        success: true,
        message: 'Password set and account activated successfully. You can now sign in.',
        account: {
          email: consumedUser.email,
          role: consumedUser.role || 'staff',
          shopName: consumedUser.shopName,
          tenantId: consumedUser.tenantId,
        },
      });
    } else {
      // In-memory fallback
      const memUser = memoryUsers.find((u) => u.activationTokenHash === tokenHash);
      if (!memUser) {
        return res.status(404).json({
          success: false,
          error: 'Invalid or already used activation link.',
        });
      }
      if (memUser.activationTokenUsedAt) {
        return res.status(410).json({ success: false, error: 'This activation link has already been used.' });
      }
      if (!memUser.activationTokenExpiresAt || new Date(memUser.activationTokenExpiresAt) <= now) {
        return res.status(410).json({
          success: false,
          error: 'This activation link has expired (15-minute limit). Please ask your administrator to resend the activation email.',
        });
      }

      memUser.password = hashedPassword;
      memUser.passwordUpdatedAt = now;
      memUser.status = 'active';
      memUser.activatedAt = now;
      memUser.activationTokenUsedAt = now;
      memUser.activationTokenHash = null;

      if (memUser.tenantId && memUser.role === 'shopadmin') {
        const memShop = memoryShops.find((s) => s.shopId === memUser.tenantId);
        if (memShop) memShop.activationCompletedAt = now;
      }

      return res.status(200).json({
        success: true,
        message: 'Password set and account activated successfully. You can now sign in.',
        account: {
          email: memUser.email,
          role: memUser.role || 'staff',
          shopName: memUser.shopName,
          tenantId: memUser.tenantId,
        },
      });
    }
  } catch (error) {
    next(error);
  }
});

// POST /api/auth/reset-password - Send a single-use 15-minute password reset link for any user role
router.post('/reset-password', async (req, res, next) => {
  try {
    const { email } = req.body || {};
    if (!email || !String(email).includes('@')) {
      return res.status(400).json({ success: false, error: 'A valid email address is required.' });
    }

    const normalizedEmail = String(email).toLowerCase().trim();
    const defaultSuperAdminEmail = (process.env.SUPER_ADMIN_EMAIL || 'superadmin@posplatform.com').toLowerCase().trim();
    const DUPLICATE_RESET_GUARD_MS = 15 * 1000;

    let userRecord = null;
    let resolvedTenantId = null;
    let resolvedShopName = 'NexPOS';

    if (mongoose.connection.readyState === 1) {
      if (normalizedEmail === defaultSuperAdminEmail) {
        userRecord = await MasterUser.findOne({ email: normalizedEmail }).lean();
        resolvedShopName = 'Platform Central';
      } else {
        let masterUser = await MasterUser.findOne({ email: normalizedEmail }).lean();
        if (masterUser) {
          resolvedTenantId = masterUser.tenantId || null;
          resolvedShopName = masterUser.shopName || 'NexPOS';
          if (resolvedTenantId) {
            const tenantDb = getTenantDb(resolvedTenantId);
            const tenantUser = await tenantDb.collection('users').findOne({ email: normalizedEmail });
            userRecord = tenantUser || masterUser;
          } else {
            userRecord = masterUser;
          }
        } else {
          const shop = await Shop.findOne({ shopAdminEmail: normalizedEmail }).lean();
          if (shop) {
            resolvedTenantId = shop.shopId;
            resolvedShopName = shop.name || 'NexPOS';
            const tenantDb = getTenantDb(shop.shopId);
            userRecord = await tenantDb.collection('users').findOne({ email: normalizedEmail });
          }

          if (!userRecord) {
            const allShops = await Shop.find({ status: { $ne: 'inactive' } }).lean();
            for (const s of allShops) {
              try {
                const tDb = getTenantDb(s.shopId);
                const found = await tDb.collection('users').findOne({ email: normalizedEmail });
                if (found) {
                  userRecord = found;
                  resolvedTenantId = s.shopId;
                  resolvedShopName = s.name || 'NexPOS';
                  await MasterUser.updateOne(
                    { email: normalizedEmail },
                    {
                      $set: {
                        name: found.name,
                        email: normalizedEmail,
                        password: found.password,
                        role: found.role || 'cashier',
                        tenantId: s.shopId,
                        databaseName: s.databaseName || getTenantDbName(s.shopId),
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
                console.warn(`[AUTH_RESET] Error scanning tenant [${s.shopId}]:`, scanErr.message);
              }
            }
          }
        }
      }

      // Generic 200 response if account does not exist or is deactivated (prevents enumeration)
      if (!userRecord || userRecord.status === 'inactive') {
        return res.status(200).json({
          success: true,
          message: 'If an active account exists with that email address, a password reset link has been sent.',
        });
      }

      // Check shop status if tenant user
      if (resolvedTenantId) {
        const shopDoc = await Shop.findOne({ shopId: resolvedTenantId }).lean();
        if (shopDoc && shopDoc.status === 'inactive') {
          return res.status(403).json({
            success: false,
            error: `Access Denied. Shop [${shopDoc.name || resolvedTenantId}] is currently deactivated.`,
          });
        }
        if (shopDoc?.name) resolvedShopName = shopDoc.name;
      }

      // Cooldown against duplicate submits
      const lastSentAt = userRecord.lastResetEmailSentAt ? new Date(userRecord.lastResetEmailSentAt).getTime() : 0;
      if (lastSentAt && Date.now() - lastSentAt < DUPLICATE_RESET_GUARD_MS) {
        return res.status(429).json({
          success: false,
          error: 'A password reset link was just sent. Please wait a few seconds before trying again.',
        });
      }

      const {
        rawToken: resetToken,
        tokenHash: resetTokenHash,
        expiresAt: resetTokenExpiresAt,
      } = generateActivationToken();
      const now = new Date();

      await MasterUser.updateOne(
        { email: normalizedEmail },
        {
          $set: {
            resetTokenHash,
            resetTokenExpiresAt,
            resetTokenUsedAt: null,
            lastResetEmailSentAt: now,
          },
        }
      );

      if (resolvedTenantId) {
        const tenantDb = getTenantDb(resolvedTenantId);
        await tenantDb.collection('users').updateOne(
          { email: normalizedEmail },
          {
            $set: {
              resetTokenHash,
              resetTokenExpiresAt,
              resetTokenUsedAt: null,
              lastResetEmailSentAt: now,
            },
          }
        );
      }

      const delivery = await sendPasswordResetEmail({
        user: {
          name: userRecord.name,
          email: normalizedEmail,
          role: userRecord.role || 'cashier',
          shopName: userRecord.shopName || resolvedShopName,
        },
        resetToken,
        idempotencyKey: `pw-reset-${normalizedEmail}-${now.getTime()}`,
      });

      if (!delivery.success) {
        return res.status(502).json({
          success: false,
          error: delivery.error || 'Failed to send password reset email. Please check email configuration.',
        });
      }

      await logActivity(req, 'PASSWORD_RESET_REQUESTED', 'Auth', `Password reset link sent to ${normalizedEmail}`, {
        userId: userRecord._id,
        userName: userRecord.name,
        userRole: userRecord.role,
        tenantId: resolvedTenantId,
      });

      return res.status(200).json({
        success: true,
        message: 'A password reset link has been sent to your registered email address (valid for 15 minutes).',
      });
    } else {
      // In-memory fallback
      userRecord = memoryUsers.find((u) => u.email === normalizedEmail) || null;
      if (!userRecord || userRecord.status === 'inactive') {
        return res.status(200).json({
          success: true,
          message: 'If an active account exists with that email address, a password reset link has been sent.',
        });
      }

      if (userRecord.tenantId) {
        const memShop = memoryShops.find((s) => s.shopId === userRecord.tenantId);
        if (memShop && memShop.status === 'inactive') {
          return res.status(403).json({
            success: false,
            error: `Access Denied. Shop [${memShop.name || userRecord.tenantId}] is currently deactivated.`,
          });
        }
        if (memShop?.name) resolvedShopName = memShop.name;
      }

      const lastSentAt = userRecord.lastResetEmailSentAt ? new Date(userRecord.lastResetEmailSentAt).getTime() : 0;
      if (lastSentAt && Date.now() - lastSentAt < DUPLICATE_RESET_GUARD_MS) {
        return res.status(429).json({
          success: false,
          error: 'A password reset link was just sent. Please wait a few seconds before trying again.',
        });
      }

      const {
        rawToken: resetToken,
        tokenHash: resetTokenHash,
        expiresAt: resetTokenExpiresAt,
      } = generateActivationToken();
      const now = new Date();

      userRecord.resetTokenHash = resetTokenHash;
      userRecord.resetTokenExpiresAt = resetTokenExpiresAt;
      userRecord.resetTokenUsedAt = null;
      userRecord.lastResetEmailSentAt = now;

      const delivery = await sendPasswordResetEmail({
        user: {
          name: userRecord.name,
          email: normalizedEmail,
          role: userRecord.role || 'cashier',
          shopName: userRecord.shopName || resolvedShopName,
        },
        resetToken,
        idempotencyKey: `pw-reset-${normalizedEmail}-${now.getTime()}`,
      });

      if (!delivery.success) {
        return res.status(502).json({
          success: false,
          error: delivery.error || 'Failed to send password reset email.',
        });
      }

      return res.status(200).json({
        success: true,
        message: 'A password reset link has been sent to your registered email address (valid for 15 minutes).',
      });
    }
  } catch (error) {
    next(error);
  }
});

// GET /api/auth/reset-password/verify - Verify single-use 15-minute password reset link
router.get('/reset-password/verify', async (req, res, next) => {
  try {
    const rawToken = String(req.query.token || '').trim();
    if (!rawToken) {
      return res.status(400).json({ success: false, error: 'Password reset token is required.' });
    }

    const tokenHash = hashActivationToken(rawToken);
    let userDoc = null;

    if (mongoose.connection.readyState === 1) {
      userDoc = await MasterUser.findOne({ resetTokenHash: tokenHash }).select('-password').lean();
    } else {
      userDoc = memoryUsers.find((u) => u.resetTokenHash === tokenHash) || null;
    }

    if (!userDoc) {
      return res.status(404).json({
        success: false,
        error: 'Invalid or already used password reset link. Please request a new one.',
      });
    }

    if (userDoc.status === 'inactive') {
      return res.status(403).json({
        success: false,
        error: 'This account is deactivated and cannot reset its password.',
      });
    }

    if (userDoc.resetTokenUsedAt) {
      return res.status(410).json({
        success: false,
        error: 'This password reset link has already been used.',
      });
    }

    if (!userDoc.resetTokenExpiresAt || new Date(userDoc.resetTokenExpiresAt) <= new Date()) {
      return res.status(410).json({
        success: false,
        error: 'This password reset link has expired (15-minute validity). Please request a new reset link.',
      });
    }

    return res.status(200).json({
      success: true,
      account: {
        name: userDoc.name,
        email: userDoc.email,
        role: userDoc.role,
        shopName: userDoc.shopName || (userDoc.role === 'superadmin' ? 'Platform Central' : 'NexPOS'),
        tenantId: userDoc.tenantId || null,
        branch: userDoc.branch || 'Main Branch',
      },
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/auth/reset-password/confirm - Complete password reset using single-use token
router.post('/reset-password/confirm', async (req, res, next) => {
  try {
    const { token, password } = req.body || {};
    const rawToken = String(token || '').trim();

    if (!rawToken) {
      return res.status(400).json({ success: false, error: 'Password reset token is required.' });
    }
    if (!password || String(password).length < 6) {
      return res.status(400).json({
        success: false,
        error: 'New password must be at least 6 characters long.',
      });
    }

    const tokenHash = hashActivationToken(rawToken);
    const now = new Date();
    const hashedPassword = await bcrypt.hash(String(password), 10);

    if (mongoose.connection.readyState === 1) {
      // Atomic single-use token consumption
      const consumedUser = await MasterUser.findOneAndUpdate(
        {
          resetTokenHash: tokenHash,
          resetTokenUsedAt: null,
          resetTokenExpiresAt: { $gt: now },
          status: { $ne: 'inactive' },
        },
        {
          $set: {
            password: hashedPassword,
            status: 'active',
            passwordUpdatedAt: now,
            resetTokenUsedAt: now,
            resetTokenHash: null,
            activationTokenHash: null,
          },
        },
        { new: true }
      ).lean();

      if (!consumedUser) {
        const existing = await MasterUser.findOne({ resetTokenHash: tokenHash }).lean();
        if (existing?.status === 'inactive') {
          return res.status(403).json({ success: false, error: 'This account is deactivated.' });
        }
        if (existing?.resetTokenUsedAt) {
          return res.status(410).json({ success: false, error: 'This password reset link has already been used.' });
        }
        if (existing && (!existing.resetTokenExpiresAt || new Date(existing.resetTokenExpiresAt) <= now)) {
          return res.status(410).json({
            success: false,
            error: 'This password reset link has expired (15-minute validity). Please request a new reset link.',
          });
        }
        return res.status(404).json({
          success: false,
          error: 'Invalid or already used password reset link.',
        });
      }

      if (consumedUser.tenantId) {
        const tenantDb = getTenantDb(consumedUser.tenantId);
        await tenantDb.collection('users').updateOne(
          { email: consumedUser.email, tenantId: consumedUser.tenantId },
          {
            $set: {
              password: hashedPassword,
              status: 'active',
              passwordUpdatedAt: now,
              resetTokenUsedAt: now,
              resetTokenHash: null,
              activationTokenHash: null,
              updatedAt: now,
            },
          }
        );
      }
      // A completed reset ends every existing session of the account and drops its realtime connections
      await revokeUserSessions({ userId: consumedUser._id, email: consumedUser.email, tenantId: consumedUser.tenantId || null });

      await logActivity(
        req,
        'PASSWORD_RESET_COMPLETED',
        'Auth',
        `User [${consumedUser.email}] (${consumedUser.role}) completed password reset via email link`,
        {
          userId: consumedUser._id,
          userName: consumedUser.name,
          userRole: consumedUser.role,
          tenantId: consumedUser.tenantId,
        }
      );

      return res.status(200).json({
        success: true,
        message: 'Your password has been reset successfully. You can now sign in.',
        account: {
          email: consumedUser.email,
          role: consumedUser.role,
          shopName: consumedUser.shopName,
          tenantId: consumedUser.tenantId,
        },
      });
    } else {
      const memUser = memoryUsers.find((u) => u.resetTokenHash === tokenHash);
      if (!memUser) {
        return res.status(404).json({
          success: false,
          error: 'Invalid or already used password reset link.',
        });
      }
      if (memUser.status === 'inactive') {
        return res.status(403).json({ success: false, error: 'This account is deactivated.' });
      }
      if (memUser.resetTokenUsedAt) {
        return res.status(410).json({ success: false, error: 'This password reset link has already been used.' });
      }
      if (!memUser.resetTokenExpiresAt || new Date(memUser.resetTokenExpiresAt) <= now) {
        return res.status(410).json({
          success: false,
          error: 'This password reset link has expired (15-minute validity). Please request a new reset link.',
        });
      }

      memUser.password = hashedPassword;
      memUser.status = 'active';
      memUser.passwordUpdatedAt = now;
      memUser.resetTokenUsedAt = now;
      memUser.resetTokenHash = null;
      memUser.activationTokenHash = null;

      return res.status(200).json({
        success: true,
        message: 'Your password has been reset successfully. You can now sign in.',
        account: {
          email: memUser.email,
          role: memUser.role,
          shopName: memUser.shopName,
          tenantId: memUser.tenantId,
        },
      });
    }
  } catch (error) {
    next(error);
  }
});

export default router;
