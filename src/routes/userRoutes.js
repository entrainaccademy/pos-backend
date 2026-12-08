import express from 'express';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import User, { MasterUser, memoryUsers } from '../models/User.js';
import Admin from '../models/Admin.js';
import Shop, { memoryShops } from '../models/Shop.js';
import ActivityLog, { memoryActivityLogs, logActivity } from '../models/ActivityLog.js';
import { requirePermission, verifyAdmin, authenticateUser } from '../middleware/authMiddleware.js';
import { PERMISSIONS, ROLE_DEFAULT_PERMISSIONS, resolveUserPermissions } from '../config/permissions.js';
import { getTenantDb, getTenantDbName } from '../config/tenantDbManager.js';
import { parseClientSession } from './authRoutes.js';
import {
  generateActivationToken,
  sendUserWelcomeEmail,
  sendUserActivationEmail,
  sendPasswordChangedNoticeEmail,
} from '../services/emailService.js';

const router = express.Router();

export { memoryUsers };

const EMAIL_RESEND_COOLDOWN_MS = 15 * 1000;

// Helper to safely lookup a user across Mongo and memory store
async function findTargetUser(id) {
  let user = null;
  if (mongoose.connection.readyState === 1) {
    if (mongoose.Types.ObjectId.isValid(id)) {
      user = await User.findById(id);
    }
    if (!user) {
      user = await User.findOne({ email: String(id).toLowerCase().trim() });
    }
  }
  if (!user && Array.isArray(memoryUsers)) {
    user = memoryUsers.find((u) => String(u._id) === String(id) || u.email === String(id).toLowerCase().trim());
  }
  return user;
}

// Helper to resolve shop display name for emails
async function resolveUserShopName(tenantId, fallbackName = 'NexPOS') {
  if (!tenantId) return fallbackName || 'NexPOS';
  try {
    if (mongoose.connection.readyState === 1) {
      const shop = await Shop.findOne({ shopId: tenantId }).select('name').lean();
      if (shop?.name) return shop.name;
    } else {
      const shop = memoryShops.find((s) => s.shopId === tenantId);
      if (shop?.name) return shop.name;
    }
  } catch {}
  return fallbackName || 'NexPOS';
}

// Shared authorization check for modifying a target user account
function validateTargetAccess(reqUser, targetUser) {
  if (reqUser.role !== 'superadmin' && targetUser.tenantId && targetUser.tenantId !== reqUser.tenantId) {
    return { status: 403, error: 'Forbidden. Cross-tenant access denied.' };
  }
  if (targetUser.role === 'superadmin' && reqUser.role !== 'superadmin') {
    return { status: 403, error: 'Forbidden. Only Super Admins can modify Super Admin accounts.' };
  }
  if (
    (targetUser.role === 'admin' && reqUser.role !== 'admin' && reqUser.role !== 'shopadmin' && reqUser.role !== 'superadmin') ||
    (targetUser.role === 'shopadmin' && !['admin', 'shopadmin', 'superadmin'].includes(reqUser.role))
  ) {
    return { status: 403, error: 'Forbidden. Only Admins can modify Admin accounts.' };
  }
  return null;
}

// Helper to sanitize user object before sending in HTTP response
function sanitizeUser(u) {
  const obj = typeof u.toObject === 'function' ? u.toObject() : { ...u };
  delete obj.password;
  delete obj.activationTokenHash;
  delete obj.resetTokenHash;
  obj.effectivePermissions = resolveUserPermissions(obj);
  return obj;
}

// ==========================================
// 0. PROFILE & SESSION MANAGEMENT
// ==========================================

// GET /api/users/profile - Current user profile, organization, and sessions
router.get('/profile', authenticateUser, async (req, res, next) => {
  try {
    const userEmail = req.user.email?.toLowerCase().trim();
    const tenantId = req.user.tenantId;

    let userDoc = null;
    let shop = null;

    if (mongoose.connection.readyState === 1) {
      if (tenantId && tenantId !== 'platform_master') {
        const tenantDb = getTenantDb(tenantId);
        userDoc = await tenantDb.collection('users').findOne({ email: userEmail });
        shop = await Shop.findOne({ shopId: tenantId }).lean();
      }
      if (!userDoc) {
        userDoc = await MasterUser.findOne({ email: userEmail }).lean();
      }
      if (!shop && tenantId) {
        shop = await Shop.findOne({ shopId: tenantId }).lean();
      }
    }

    if (!userDoc && Array.isArray(memoryUsers)) {
      userDoc = memoryUsers.find((u) => u.email === userEmail || String(u._id) === String(req.user.id));
    }

    const currentSessionId = req.user.sessionId || req.headers['x-session-id'] || 'current_session';

    let rawSessions = (userDoc && Array.isArray(userDoc.activeSessions)) ? userDoc.activeSessions : [];
    if (rawSessions.length === 0) {
      const fallbackSession = parseClientSession(req);
      fallbackSession.sessionId = currentSessionId;
      rawSessions = [fallbackSession];
    }

    const sessions = rawSessions.map((s) => ({
      sessionId: s.sessionId,
      device: s.device || 'Desktop',
      browser: s.browser || 'Chrome',
      os: s.os || 'Windows 11 / 10',
      ip: s.ip || '127.0.0.1',
      location: s.location || 'Local Network / Office',
      lastActive: s.lastActive || new Date(),
      loginDate: s.loginDate || new Date(),
      isCurrent: s.sessionId === currentSessionId || rawSessions.length === 1,
    }));

    return res.status(200).json({
      success: true,
      user: {
        id: userDoc?._id || req.user.id,
        name: userDoc?.name || req.user.name || 'Store User',
        email: userDoc?.email || req.user.email,
        avatar: userDoc?.avatar || req.user.avatar || '',
        role: userDoc?.role || req.user.role || 'admin',
        jobRole: userDoc?.jobRole || (userDoc?.role === 'superadmin' ? 'Platform Owner' : 'Store Administrator'),
        phone: userDoc?.phone || '+91 98765 43210',
        branch: userDoc?.branch || req.user.branch || 'Main Branch',
      },
      organization: {
        businessName: shop?.name || userDoc?.shopName || req.user.shopName || 'NexPOS Store',
        role:
          userDoc?.role === 'superadmin'
            ? 'Super Admin'
            : userDoc?.role === 'admin' || userDoc?.role === 'shopadmin'
            ? 'Owner'
            : 'Manager',
        plan: shop?.plan || 'Professional',
        companyId: tenantId || 'NEX-88210',
        gstin: shop?.gstin || '29AAAAA0000A1Z5',
      },
      sessions,
    });
  } catch (error) {
    next(error);
  }
});

// PUT /api/users/profile - Update full name, email, avatar (max 64KB)
router.put('/profile', authenticateUser, async (req, res, next) => {
  try {
    const { name, email, avatar } = req.body;
    const userEmail = req.user.email?.toLowerCase().trim();
    const tenantId = req.user.tenantId;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Full name is required.' });
    }

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ success: false, error: 'A valid email address is required.' });
    }

    // Avatar validation: Max 64 KB limit
    if (avatar && typeof avatar === 'string' && avatar.trim()) {
      try {
        const base64Data = avatar.includes(',') ? avatar.split(',')[1] : avatar;
        const buffer = Buffer.from(base64Data, 'base64');
        if (buffer.length > 65536) {
          return res.status(400).json({
            success: false,
            error: `Avatar file size (${(buffer.length / 1024).toFixed(1)} KB) exceeds the maximum allowed limit of 64 KB. Please choose or crop a smaller image.`,
          });
        }
      } catch (decodeErr) {
        return res.status(400).json({ success: false, error: 'Invalid avatar image data format.' });
      }
    }

    const newEmail = email.toLowerCase().trim();
    const updateFields = {
      name: name.trim(),
      email: newEmail,
    };
    if (avatar !== undefined) {
      updateFields.avatar = avatar;
    }

    if (mongoose.connection.readyState === 1) {
      if (tenantId && tenantId !== 'platform_master') {
        const tenantDb = getTenantDb(tenantId);
        await tenantDb.collection('users').updateOne(
          { email: userEmail },
          { $set: updateFields }
        );
      }
      await MasterUser.updateOne(
        { email: userEmail },
        { $set: updateFields }
      );
    }

    if (Array.isArray(memoryUsers)) {
      const memUser = memoryUsers.find((u) => u.email === userEmail || String(u._id) === String(req.user.id));
      if (memUser) {
        memUser.name = updateFields.name;
        memUser.email = updateFields.email;
        if (updateFields.avatar !== undefined) memUser.avatar = updateFields.avatar;
      }
    }

    await logActivity(req, 'USER_UPDATE', 'User', `User updated profile: ${updateFields.name} (${updateFields.email})`, {
      userId: req.user.id,
      userName: updateFields.name,
      tenantId,
    });

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully.',
      user: {
        id: req.user.id,
        name: updateFields.name,
        email: updateFields.email,
        avatar: updateFields.avatar || '',
        role: req.user.role,
        branch: req.user.branch,
      },
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/users/sessions - List active logged-in devices
router.get('/sessions', authenticateUser, async (req, res, next) => {
  try {
    const userEmail = req.user.email?.toLowerCase().trim();
    const tenantId = req.user.tenantId;
    let userDoc = null;

    if (mongoose.connection.readyState === 1) {
      if (tenantId && tenantId !== 'platform_master') {
        const tenantDb = getTenantDb(tenantId);
        userDoc = await tenantDb.collection('users').findOne({ email: userEmail });
      }
      if (!userDoc) {
        userDoc = await MasterUser.findOne({ email: userEmail }).lean();
      }
    }

    if (!userDoc && Array.isArray(memoryUsers)) {
      userDoc = memoryUsers.find((u) => u.email === userEmail || String(u._id) === String(req.user.id));
    }

    const currentSessionId = req.user.sessionId || req.headers['x-session-id'] || 'current_session';
    let rawSessions = (userDoc && Array.isArray(userDoc.activeSessions)) ? userDoc.activeSessions : [];

    if (rawSessions.length === 0) {
      const fallback = parseClientSession(req);
      fallback.sessionId = currentSessionId;
      rawSessions = [fallback];
    }

    const sessions = rawSessions.map((s) => ({
      sessionId: s.sessionId,
      device: s.device || 'Desktop',
      browser: s.browser || 'Chrome',
      os: s.os || 'Windows 11 / 10',
      ip: s.ip || '127.0.0.1',
      location: s.location || 'Local Network / Office',
      lastActive: s.lastActive || new Date(),
      loginDate: s.loginDate || new Date(),
      isCurrent: s.sessionId === currentSessionId || rawSessions.length === 1,
    }));

    return res.status(200).json({
      success: true,
      count: sessions.length,
      data: sessions,
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/users/sessions/logout/:sessionId - Terminate specific session
router.post('/sessions/logout/:sessionId', authenticateUser, async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const userEmail = req.user.email?.toLowerCase().trim();
    const tenantId = req.user.tenantId;

    if (mongoose.connection.readyState === 1) {
      if (tenantId && tenantId !== 'platform_master') {
        const tenantDb = getTenantDb(tenantId);
        await tenantDb.collection('users').updateOne(
          { email: userEmail },
          { $pull: { activeSessions: { sessionId } } }
        );
      }
      await MasterUser.updateOne(
        { email: userEmail },
        { $pull: { activeSessions: { sessionId } } }
      );
    }

    if (Array.isArray(memoryUsers)) {
      const memUser = memoryUsers.find((u) => u.email === userEmail || String(u._id) === String(req.user.id));
      if (memUser && Array.isArray(memUser.activeSessions)) {
        memUser.activeSessions = memUser.activeSessions.filter((s) => s.sessionId !== sessionId);
      }
    }

    await logActivity(req, 'SESSION_TERMINATED', 'User', `Terminated session [${sessionId}] for user ${userEmail}`);

    return res.status(200).json({
      success: true,
      message: 'Session terminated successfully.',
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/users/sessions/logout-other - Terminate all other sessions
router.post('/sessions/logout-other', authenticateUser, async (req, res, next) => {
  try {
    const userEmail = req.user.email?.toLowerCase().trim();
    const tenantId = req.user.tenantId;
    const currentSessionId = req.user.sessionId || req.headers['x-session-id'];

    if (mongoose.connection.readyState === 1) {
      if (tenantId && tenantId !== 'platform_master') {
        const tenantDb = getTenantDb(tenantId);
        await tenantDb.collection('users').updateOne(
          { email: userEmail },
          { $pull: { activeSessions: { sessionId: { $ne: currentSessionId } } } }
        );
      }
      await MasterUser.updateOne(
        { email: userEmail },
        { $pull: { activeSessions: { sessionId: { $ne: currentSessionId } } } }
      );
    }

    if (Array.isArray(memoryUsers)) {
      const memUser = memoryUsers.find((u) => u.email === userEmail || String(u._id) === String(req.user.id));
      if (memUser && Array.isArray(memUser.activeSessions)) {
        memUser.activeSessions = memUser.activeSessions.filter((s) => s.sessionId === currentSessionId);
      }
    }

    await logActivity(req, 'LOGOUT_OTHER_SESSIONS', 'User', `Logged out of all other devices for ${userEmail}`);

    return res.status(200).json({
      success: true,
      message: 'Successfully logged out of all other sessions.',
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/users/sessions/logout-all - Terminate all sessions
router.post('/sessions/logout-all', authenticateUser, async (req, res, next) => {
  try {
    const userEmail = req.user.email?.toLowerCase().trim();
    const tenantId = req.user.tenantId;

    if (mongoose.connection.readyState === 1) {
      if (tenantId && tenantId !== 'platform_master') {
        const tenantDb = getTenantDb(tenantId);
        await tenantDb.collection('users').updateOne(
          { email: userEmail },
          { $set: { activeSessions: [] } }
        );
      }
      await MasterUser.updateOne(
        { email: userEmail },
        { $set: { activeSessions: [] } }
      );
    }

    if (Array.isArray(memoryUsers)) {
      const memUser = memoryUsers.find((u) => u.email === userEmail || String(u._id) === String(req.user.id));
      if (memUser) {
        memUser.activeSessions = [];
      }
    }

    await logActivity(req, 'LOGOUT_ALL_SESSIONS', 'User', `Logged out of all sessions for ${userEmail}`);

    return res.status(200).json({
      success: true,
      message: 'Successfully logged out of all sessions.',
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 1. GET /api/users - List users with search & filters
// ==========================================
const ROLE_METADATA = {
  superadmin: {
    name: 'Super Admin',
    description: 'Platform-wide multi-tenant administrator with unrestricted system and shop access.',
  },
  admin: {
    name: 'Admin',
    description: 'Full store administration, user & role control, settings, and financial oversight.',
  },
  shopadmin: {
    name: 'Shop Admin',
    description: 'Store owner with complete tenant operations, settings, staff, and user management access.',
  },
  manager: {
    name: 'Store Manager',
    description: 'Daily restaurant operations, POS oversight, inventory, reports, and staff/user visibility.',
  },
  cashier: {
    name: 'Cashier',
    description: 'POS billing, order creation, customer checkout, invoices, and own shift tracking.',
  },
  waiter: {
    name: 'Waiter / Server',
    description: 'Table selection, dine-in ordering, and table order tracking.',
  },
  kitchen: {
    name: 'Kitchen Staff',
    description: 'Kitchen Display System (KDS) order preparation and status updates.',
  },
  accountant: {
    name: 'Accountant',
    description: 'Sales reports, operational analytics, and expense ledger visibility.',
  },
  inventory: {
    name: 'Inventory Keeper',
    description: 'Stock adjustments, purchases, wastage tracking, and product catalog management.',
  },
  staff: {
    name: 'Operational Staff',
    description: 'Standard frontline POS ordering and shift participation.',
  },
};

// ==========================================
// 0. GET /api/users/roles - List system roles & assigned permissions
// ==========================================
router.get('/roles', requirePermission(PERMISSIONS.ROLES_VIEW), async (req, res, next) => {
  try {
    const isSuperAdmin = req.user?.role === 'superadmin';
    const userTenant = isSuperAdmin ? (req.query.shopId || null) : (req.user?.tenantId || 'shop_laban_01');
    const canManageRoles =
      isSuperAdmin ||
      req.user?.role === 'admin' ||
      req.user?.role === 'shopadmin' ||
      (Array.isArray(req.user?.permissions) && req.user.permissions.includes(PERMISSIONS.ROLES_ASSIGN));

    const roleCounts = {};
    if (mongoose.connection.readyState === 1) {
      const countQuery = {};
      if (userTenant) countQuery.tenantId = userTenant;
      if (!isSuperAdmin) countQuery.role = { $ne: 'superadmin' };
      const docs = await User.find(countQuery).select('role').lean();
      for (const d of docs) {
        const key = (d.role || 'cashier').toLowerCase();
        roleCounts[key] = (roleCounts[key] || 0) + 1;
      }
    } else {
      for (const u of memoryUsers) {
        if (userTenant && (u.tenantId || 'shop_laban_01') !== userTenant) continue;
        if (!isSuperAdmin && u.role === 'superadmin') continue;
        const key = (u.role || 'cashier').toLowerCase();
        roleCounts[key] = (roleCounts[key] || 0) + 1;
      }
    }

    const roleKeys = Object.keys(ROLE_DEFAULT_PERMISSIONS).filter(
      (key) => isSuperAdmin || key !== 'superadmin'
    );

    const roles = roleKeys.map((key) => {
      const meta = ROLE_METADATA[key] || { name: key, description: 'Operational role.' };
      return {
        id: key,
        name: meta.name,
        description: meta.description,
        permissions: ROLE_DEFAULT_PERMISSIONS[key] || [],
        userCount: roleCounts[key] || 0,
      };
    });

    return res.status(200).json({
      success: true,
      canManageRoles,
      count: roles.length,
      data: roles,
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 1. GET /api/users - List users for current tenant
// ==========================================
router.get('/', requirePermission(PERMISSIONS.USERS_VIEW), async (req, res, next) => {
  try {
    const { search, role, status } = req.query;
    const isSuperAdmin = req.user?.role === 'superadmin';
    const userTenant = isSuperAdmin ? (req.query.shopId || null) : (req.user?.tenantId || 'shop_laban_01');

    if (mongoose.connection.readyState === 1) {
      const query = {};
      if (userTenant) {
        query.tenantId = userTenant;
      }
      if (role && role !== 'all') {
        if (!isSuperAdmin && role === 'superadmin') {
          return res.status(200).json({ success: true, count: 0, data: [] });
        }
        query.role = role;
      } else if (!isSuperAdmin) {
        query.role = { $ne: 'superadmin' };
      }
      if (status && status !== 'all') {
        query.status = status;
      }
      if (search && search.trim()) {
        const regex = new RegExp(search.trim(), 'i');
        query.$or = [{ name: regex }, { email: regex }, { phone: regex }, { branch: regex }];
      }

      const users = await User.find(query).sort({ createdAt: -1 }).select('-password');
      return res.status(200).json({
        success: true,
        count: users.length,
        data: users.map(sanitizeUser),
      });
    }

    // Offline / memory fallback
    let filtered = [...memoryUsers];
    if (userTenant) {
      filtered = filtered.filter((u) => (u.tenantId || 'shop_laban_01') === userTenant);
    }
    if (!isSuperAdmin) {
      filtered = filtered.filter((u) => u.role !== 'superadmin');
    }
    if (role && role !== 'all') {
      filtered = filtered.filter((u) => u.role === role);
    }
    if (status && status !== 'all') {
      filtered = filtered.filter((u) => u.status === status);
    }
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      filtered = filtered.filter(
        (u) =>
          u.name.toLowerCase().includes(q) ||
          u.email.toLowerCase().includes(q) ||
          (u.phone && u.phone.toLowerCase().includes(q)) ||
          (u.branch && u.branch.toLowerCase().includes(q))
      );
    }

    return res.status(200).json({
      success: true,
      count: filtered.length,
      data: filtered.map(sanitizeUser),
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 2. POST /api/users - Create new user account (Option A: Initial Password + Welcome Email, Option B: Self-Activation Email)
// ==========================================
router.post('/', requirePermission(PERMISSIONS.USERS_MANAGE), async (req, res, next) => {
  try {
    const {
      name,
      email,
      password = '',
      role = 'cashier',
      phone = '',
      jobRole = '',
      branch = 'Main Branch - Indiranagar',
      salary = 0,
      permissions = {},
    } = req.body;

    if (!name || !String(name).trim() || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
      return res.status(400).json({
        success: false,
        error: 'Valid name and email address are required.',
      });
    }

    const trimmedPassword = typeof password === 'string' ? password.trim() : '';
    const hasInitialPassword = trimmedPassword.length > 0;

    if (hasInitialPassword && trimmedPassword.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Password must be at least 6 characters long.',
      });
    }

    const normalizedEmail = String(email).toLowerCase().trim();
    const cleanName = String(name).trim();

    // Hierarchy safeguard: Managers cannot create Admin accounts
    if (
      req.user.role !== 'admin' &&
      req.user.role !== 'shopadmin' &&
      req.user.role !== 'superadmin' &&
      (role === 'admin' || role === 'shopadmin')
    ) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Admins can create Admin accounts.',
      });
    }

    // Non-superadmin cannot create superadmin or shopadmin
    if (req.user.role !== 'superadmin' && (role === 'superadmin' || role === 'shopadmin')) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Super Admin can create Shop Admin accounts.',
      });
    }

    // Hierarchy safeguard: Managers cannot grant permissions they do not possess
    const safePermissions = permissions && typeof permissions === 'object' ? { ...permissions } : {};
    if (req.user.role !== 'admin' && req.user.role !== 'shopadmin' && req.user.role !== 'superadmin' && safePermissions.canEditSettings) {
      safePermissions.canEditSettings = false;
    }

    const userTenant =
      req.user?.role === 'superadmin'
        ? req.body.tenantId || 'shop_laban_01'
        : req.user?.tenantId || 'shop_laban_01';
    const userShopName = await resolveUserShopName(userTenant, req.user?.shopName || 'NexPOS');

    const defaultJobRole =
      role === 'admin' || role === 'shopadmin'
        ? 'Administrator'
        : role === 'manager'
        ? 'Store Manager'
        : role === 'storekeeper'
        ? 'Store Keeper'
        : role === 'waiter'
        ? 'Waiter'
        : role === 'kitchen'
        ? 'Kitchen Staff'
        : role === 'accountant'
        ? 'Accountant'
        : role === 'inventory'
        ? 'Inventory Keeper'
        : 'Cashier';

    const plainToHash = hasInitialPassword ? trimmedPassword : crypto.randomBytes(24).toString('hex');
    const hashedPassword = await bcrypt.hash(plainToHash, 10);
    const initialStatus = hasInitialPassword ? 'active' : 'pending_activation';

    let activationRawToken = null;
    let activationTokenHash = null;
    let activationTokenExpiresAt = null;
    if (!hasInitialPassword) {
      const generated = generateActivationToken();
      activationRawToken = generated.rawToken;
      activationTokenHash = generated.tokenHash;
      activationTokenExpiresAt = generated.expiresAt;
    }

    let createdUser = null;

    if (mongoose.connection.readyState === 1) {
      const [existingTenantUser, existingMasterUser] = await Promise.all([
        User.findOne({ email: normalizedEmail }),
        MasterUser.findOne({ email: normalizedEmail }),
      ]);
      if (existingTenantUser || existingMasterUser) {
        return res.status(400).json({
          success: false,
          error: `An account with email ${normalizedEmail} already exists.`,
        });
      }

      createdUser = await User.create({
        name: cleanName,
        email: normalizedEmail,
        password: hashedPassword,
        role,
        tenantId: userTenant,
        databaseName: getTenantDbName(userTenant),
        shopName: userShopName,
        phone: String(phone || '').trim(),
        jobRole: String(jobRole || '').trim() || defaultJobRole,
        branch: String(branch || 'Main Branch').trim(),
        salary: Number(salary) || 0,
        status: initialStatus,
        activationTokenHash,
        activationTokenExpiresAt,
        activationTokenUsedAt: null,
        welcomeEmailStatus: hasInitialPassword ? 'pending' : 'none',
        activationEmailStatus: hasInitialPassword ? 'none' : 'pending',
        emailAttempts: 0,
        permissions: safePermissions,
      });

      await logActivity(
        req,
        'USER_CREATED',
        'User',
        `Created ${role} account (${initialStatus}): ${createdUser.name} (${createdUser.email})`,
        {
          targetId: createdUser._id,
          targetName: createdUser.name,
          metadata: { role, email: createdUser.email, branch, tenantId: userTenant, status: initialStatus },
        }
      );

      // Centralized multi-tenant login discovery: Sync into platform_master MasterUser
      try {
        await MasterUser.updateOne(
          { email: normalizedEmail },
          {
            $set: {
              name: createdUser.name,
              email: normalizedEmail,
              password: hashedPassword,
              role: createdUser.role,
              tenantId: userTenant,
              databaseName: getTenantDbName(userTenant),
              shopName: userShopName,
              branch: createdUser.branch,
              status: initialStatus,
              activationTokenHash,
              activationTokenExpiresAt,
              activationTokenUsedAt: null,
              permissions: createdUser.permissions || {},
            },
          },
          { upsert: true }
        );
      } catch (masterErr) {
        console.warn('[USER] Could not sync user to MasterUser:', masterErr.message);
      }
    } else {
      const exists = memoryUsers.some((u) => u.email === normalizedEmail);
      if (exists) {
        return res.status(400).json({
          success: false,
          error: `An account with email ${normalizedEmail} already exists.`,
        });
      }

      createdUser = {
        _id: `usr_${Date.now()}`,
        name: cleanName,
        email: normalizedEmail,
        password: hashedPassword,
        role,
        tenantId: userTenant,
        databaseName: getTenantDbName(userTenant),
        shopName: userShopName,
        phone: String(phone || '').trim(),
        jobRole: String(jobRole || '').trim() || defaultJobRole,
        branch: String(branch || 'Main Branch').trim(),
        salary: Number(salary) || 0,
        status: initialStatus,
        activationTokenHash,
        activationTokenExpiresAt,
        activationTokenUsedAt: null,
        welcomeEmailStatus: hasInitialPassword ? 'pending' : 'none',
        welcomeEmailSentAt: null,
        activationEmailStatus: hasInitialPassword ? 'none' : 'pending',
        activationEmailSentAt: null,
        lastEmailError: '',
        emailAttempts: 0,
        lastOnboardingEmailSentAt: null,
        permissions: safePermissions,
        createdAt: new Date(),
        lastLogin: null,
        loginHistory: [],
      };
      memoryUsers.unshift(createdUser);

      await logActivity(
        req,
        'USER_CREATED',
        'User',
        `Created ${role} account (${initialStatus}): ${createdUser.name} (${createdUser.email})`,
        {
          targetId: createdUser._id,
          targetName: createdUser.name,
          metadata: { role, email: createdUser.email, status: initialStatus },
        }
      );
    }

    // Send Welcome (Option A) or Activation (Option B) Email automatically AFTER persistence
    const emailType = hasInitialPassword ? 'welcome' : 'activation';
    let emailDelivery = { status: 'failed', type: emailType, error: 'Unknown email error' };

    try {
      const delivery = hasInitialPassword
        ? await sendUserWelcomeEmail({
            user: createdUser,
            shopName: userShopName,
            idempotencyKey: `user-welcome-${createdUser._id}-1`,
          })
        : await sendUserActivationEmail({
            user: createdUser,
            shopName: userShopName,
            activationToken: activationRawToken,
            idempotencyKey: `user-activate-${createdUser._id}-1`,
          });

      const now = delivery.sentAt || new Date();
      createdUser.emailAttempts = 1;
      createdUser.lastOnboardingEmailSentAt = new Date();

      if (delivery.success) {
        if (hasInitialPassword) {
          createdUser.welcomeEmailStatus = 'sent';
          createdUser.welcomeEmailSentAt = now;
        } else {
          createdUser.activationEmailStatus = 'sent';
          createdUser.activationEmailSentAt = now;
        }
        createdUser.lastEmailError = '';
        emailDelivery = {
          status: 'sent',
          type: emailType,
          sentAt: now,
          messageId: delivery.messageId || '',
        };
        await logActivity(
          req,
          hasInitialPassword ? 'USER_WELCOME_EMAIL_SENT' : 'USER_ACTIVATION_EMAIL_SENT',
          'User',
          `${hasInitialPassword ? 'Welcome' : 'Activation'} email sent to ${createdUser.email}`,
          { targetId: createdUser._id, targetName: createdUser.name }
        );
      } else {
        if (hasInitialPassword) {
          createdUser.welcomeEmailStatus = 'failed';
        } else {
          createdUser.activationEmailStatus = 'failed';
        }
        createdUser.lastEmailError = delivery.error || 'Email delivery failed.';
        emailDelivery = {
          status: 'failed',
          type: emailType,
          error: createdUser.lastEmailError,
        };
        await logActivity(
          req,
          hasInitialPassword ? 'USER_WELCOME_EMAIL_FAILED' : 'USER_ACTIVATION_EMAIL_FAILED',
          'User',
          `${hasInitialPassword ? 'Welcome' : 'Activation'} email failed for ${createdUser.email}: ${createdUser.lastEmailError}`,
          { targetId: createdUser._id, targetName: createdUser.name, outcome: 'FAILED' }
        );
      }

      if (mongoose.connection.readyState === 1) {
        await createdUser.save();
        await MasterUser.updateOne(
          { email: normalizedEmail },
          {
            $set: {
              welcomeEmailStatus: createdUser.welcomeEmailStatus,
              welcomeEmailSentAt: createdUser.welcomeEmailSentAt,
              activationEmailStatus: createdUser.activationEmailStatus,
              activationEmailSentAt: createdUser.activationEmailSentAt,
              lastEmailError: createdUser.lastEmailError,
              emailAttempts: createdUser.emailAttempts,
              lastOnboardingEmailSentAt: createdUser.lastOnboardingEmailSentAt,
            },
          }
        ).catch(() => {});
      }
    } catch (mailErr) {
      console.warn('[USER_EMAIL] Post-create email tracking error:', mailErr.message);
    }

    const successMsg =
      emailDelivery.status === 'sent'
        ? hasInitialPassword
          ? `Account for ${createdUser.name} created and Welcome Email sent to ${createdUser.email}.`
          : `Account for ${createdUser.name} created (Pending Activation) and activation link emailed to ${createdUser.email}.`
        : `Account for ${createdUser.name} was created, but sending the ${emailType} email failed (${emailDelivery.error}). You can resend it from User Management.`;

    return res.status(201).json({
      success: true,
      message: successMsg,
      emailDelivery,
      data: sanitizeUser(createdUser),
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 3. PUT /api/users/:id - Edit user details & permissions
// ==========================================
router.put('/:id', requirePermission(PERMISSIONS.USERS_MANAGE), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, phone, jobRole, branch, salary, role, permissions } = req.body;

    let targetUser = await findTargetUser(id);

    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'User not found.' });
    }

    // Cross-tenant security safeguard
    if (req.user.role !== 'superadmin' && targetUser.tenantId && targetUser.tenantId !== req.user.tenantId) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Cross-tenant access denied.',
      });
    }

    // Hierarchy Safeguard 1: Non-admins cannot modify Admin / Shop Admin / Super Admin accounts
    if (targetUser.role === 'superadmin' && req.user.role !== 'superadmin') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Super Admins can modify Super Admin accounts.',
      });
    }
    if (
      (targetUser.role === 'admin' && req.user.role !== 'admin' && req.user.role !== 'superadmin') ||
      (targetUser.role === 'shopadmin' && !['admin', 'shopadmin', 'superadmin'].includes(req.user.role))
    ) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Admins can modify Admin accounts.',
      });
    }

    // Hierarchy Safeguard 2: Non-admins cannot promote anyone to Admin / Shop Admin / Super Admin
    if (role === 'superadmin' && req.user.role !== 'superadmin') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Super Admins can assign the Super Admin role.',
      });
    }
    if (
      (role === 'admin' && req.user.role !== 'admin' && req.user.role !== 'superadmin') ||
      (role === 'shopadmin' && !['admin', 'shopadmin', 'superadmin'].includes(req.user.role))
    ) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. You do not have permission to assign the Admin role.',
      });
    }

    // Hierarchy Safeguard 3: Prevent self-escalation or self-demotion
    if (String(req.user.id) === String(id) && role && role !== req.user.role) {
      return res.status(400).json({
        success: false,
        error: 'Security restriction: You cannot change your own role.',
      });
    }

    // Safeguard 4: Protect last active Admin account
    if (targetUser.role === 'admin' && role && role !== 'admin') {
      let activeAdminCount = 1;
      if (mongoose.connection.readyState === 1) {
        activeAdminCount = await User.countDocuments({ role: 'admin', status: 'active' });
      } else {
        activeAdminCount = memoryUsers.filter((u) => u.role === 'admin' && u.status === 'active').length;
      }

      if (activeAdminCount <= 1) {
        return res.status(400).json({
          success: false,
          error: 'Cannot demote the last remaining active Admin account.',
        });
      }
    }

    // Apply updates
    if (name) targetUser.name = name.trim();
    if (phone !== undefined) targetUser.phone = String(phone).trim();
    if (jobRole !== undefined) targetUser.jobRole = String(jobRole).trim();
    if (branch !== undefined) targetUser.branch = String(branch).trim();
    if (salary !== undefined) targetUser.salary = Number(salary);
    if (role) targetUser.role = role;
    if (permissions && typeof permissions === 'object') {
      // Non-admins cannot grant canEditSettings
      if (req.user.role !== 'admin') {
        permissions.canEditSettings = false;
      }
      targetUser.permissions = { ...targetUser.permissions, ...permissions };
    }

    if (mongoose.connection.readyState === 1) {
      await targetUser.save();
      try {
        await MasterUser.updateOne(
          { email: targetUser.email },
          {
            $set: {
              name: targetUser.name,
              role: targetUser.role,
              phone: targetUser.phone,
              branch: targetUser.branch,
              status: targetUser.status,
              permissions: targetUser.permissions,
            },
          }
        );
      } catch (masterErr) {}
    }

    await logActivity(req, 'USER_UPDATED', 'User', `Updated details for ${targetUser.name} (${targetUser.role})`, {
      targetId: targetUser._id,
      targetName: targetUser.name,
      metadata: { role: targetUser.role, branch: targetUser.branch },
    });

    return res.status(200).json({
      success: true,
      message: `User ${targetUser.name} updated successfully.`,
      data: sanitizeUser(targetUser),
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 4. PATCH /api/users/:id/status - Toggle Active / Inactive
// ==========================================
router.patch('/:id/status', requirePermission(PERMISSIONS.USERS_MANAGE), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!status || !['active', 'inactive'].includes(status)) {
      return res.status(400).json({
        success: false,
        error: 'Status must be either "active" or "inactive".',
      });
    }

    // Safeguard 1: Cannot deactivate own account
    if (String(req.user.id) === String(id) && status === 'inactive') {
      return res.status(400).json({
        success: false,
        error: 'Security restriction: You cannot deactivate your own account.',
      });
    }

    let targetUser = await findTargetUser(id);

    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'User not found.' });
    }

    // Cross-tenant security safeguard
    if (req.user.role !== 'superadmin' && targetUser.tenantId && targetUser.tenantId !== req.user.tenantId) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Cross-tenant access denied.',
      });
    }

    // Safeguard 2: Non-admins cannot deactivate an Admin / Shop Admin / Super Admin
    if (targetUser.role === 'superadmin' && req.user.role !== 'superadmin') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Super Admins can update Super Admin status.',
      });
    }
    if (
      (targetUser.role === 'admin' && req.user.role !== 'admin' && req.user.role !== 'superadmin') ||
      (targetUser.role === 'shopadmin' && !['admin', 'shopadmin', 'superadmin'].includes(req.user.role))
    ) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Admins can deactivate an Admin account.',
      });
    }

    // Safeguard 3: Cannot deactivate the last remaining active Admin
    if (targetUser.role === 'admin' && status === 'inactive') {
      let activeAdminCount = 1;
      if (mongoose.connection.readyState === 1) {
        activeAdminCount = await User.countDocuments({ role: 'admin', status: 'active' });
      } else {
        activeAdminCount = memoryUsers.filter((u) => u.role === 'admin' && u.status === 'active').length;
      }

      if (activeAdminCount <= 1) {
        return res.status(400).json({
          success: false,
          error: 'Cannot deactivate the last remaining active Admin account.',
        });
      }
    }

    targetUser.status = status;
    if (mongoose.connection.readyState === 1) {
      await targetUser.save();
      try {
        await MasterUser.updateOne(
          { email: targetUser.email },
          {
            $set: {
              name: targetUser.name,
              role: targetUser.role,
              phone: targetUser.phone,
              branch: targetUser.branch,
              status: targetUser.status,
              permissions: targetUser.permissions,
            },
          }
        );
      } catch (masterErr) {}
    }

    await logActivity(
      req,
      'USER_STATUS_CHANGED',
      'User',
      `Changed account status of ${targetUser.name} to ${status.toUpperCase()}`,
      {
        targetId: targetUser._id,
        targetName: targetUser.name,
        metadata: { status },
      }
    );

    return res.status(200).json({
      success: true,
      message: `Account status for ${targetUser.name} changed to ${status}.`,
      data: sanitizeUser(targetUser),
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 5. POST /api/users/:id/reset-password - Admin Password Reset
// ==========================================
router.post('/:id/reset-password', requirePermission(PERMISSIONS.USERS_MANAGE), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { newPassword, confirmPassword, notifyUser = false } = req.body || {};

    if (!newPassword || String(newPassword).length < 6) {
      return res.status(400).json({
        success: false,
        error: 'New password must be at least 6 characters long.',
      });
    }

    if (confirmPassword !== undefined && String(newPassword) !== String(confirmPassword)) {
      return res.status(400).json({
        success: false,
        error: 'New password and confirm password do not match.',
      });
    }

    const targetUser = await findTargetUser(id);
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'User not found.' });
    }

    const accessErr = validateTargetAccess(req.user, targetUser);
    if (accessErr) {
      return res.status(accessErr.status).json({ success: false, error: accessErr.error });
    }

    const hashedPassword = await bcrypt.hash(String(newPassword), 10);
    const now = new Date();
    targetUser.password = hashedPassword;
    targetUser.passwordUpdatedAt = now;

    if (mongoose.connection.readyState === 1) {
      await targetUser.save();
      try {
        await MasterUser.updateOne(
          { email: targetUser.email },
          {
            $set: {
              password: hashedPassword,
              passwordUpdatedAt: now,
              name: targetUser.name,
              role: targetUser.role,
              phone: targetUser.phone,
              branch: targetUser.branch,
              status: targetUser.status,
              permissions: targetUser.permissions,
            },
          }
        );
      } catch (masterErr) {}
    }

    // Strictly ensure password is NEVER recorded in activity log!
    await logActivity(
      req,
      'PASSWORD_RESET',
      'User',
      `Admin reset password for user: ${targetUser.name} (${targetUser.email})`,
      {
        targetId: targetUser._id,
        targetName: targetUser.name,
        metadata: { email: targetUser.email },
      }
    );

    let emailNotification = null;
    if (notifyUser) {
      const shopName = await resolveUserShopName(targetUser.tenantId, targetUser.shopName || req.user?.shopName || 'NexPOS');
      const delivery = await sendPasswordChangedNoticeEmail({
        user: targetUser,
        shopName,
        idempotencyKey: `user-pw-changed-${targetUser._id}-${Date.now()}`,
      });
      emailNotification = delivery.success
        ? { status: 'sent', sentAt: delivery.sentAt || new Date(), messageId: delivery.messageId || '' }
        : { status: 'failed', error: delivery.error || 'Notification email failed.' };
    }

    return res.status(200).json({
      success: true,
      message: `Password for ${targetUser.name} has been reset successfully.`,
      emailNotification,
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 5b. POST /api/users/:id/resend-welcome-email - Resend Welcome Email (Active Users)
// ==========================================
router.post('/:id/resend-welcome-email', requirePermission(PERMISSIONS.USERS_MANAGE), async (req, res, next) => {
  try {
    const targetUser = await findTargetUser(req.params.id);
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'User not found.' });
    }

    const accessErr = validateTargetAccess(req.user, targetUser);
    if (accessErr) {
      return res.status(accessErr.status).json({ success: false, error: accessErr.error });
    }

    if (targetUser.status === 'pending_activation') {
      return res.status(400).json({
        success: false,
        error: 'This user has not activated their account yet. Use Resend Activation Email instead.',
      });
    }
    if (targetUser.status === 'inactive') {
      return res.status(400).json({
        success: false,
        error: 'Cannot send welcome email to an inactive account. Activate the user first.',
      });
    }

    if (
      targetUser.lastOnboardingEmailSentAt &&
      Date.now() - new Date(targetUser.lastOnboardingEmailSentAt).getTime() < EMAIL_RESEND_COOLDOWN_MS
    ) {
      return res.status(429).json({
        success: false,
        error: 'Welcome email was just sent. Please wait 15 seconds before resending.',
      });
    }

    const shopName = await resolveUserShopName(targetUser.tenantId, targetUser.shopName || req.user?.shopName || 'NexPOS');
    const attemptNumber = (targetUser.emailAttempts || 0) + 1;
    const delivery = await sendUserWelcomeEmail({
      user: targetUser,
      shopName,
      idempotencyKey: `user-welcome-${targetUser._id}-${attemptNumber}`,
    });

    targetUser.emailAttempts = attemptNumber;
    targetUser.lastOnboardingEmailSentAt = new Date();

    if (delivery.success) {
      targetUser.welcomeEmailStatus = 'sent';
      targetUser.welcomeEmailSentAt = delivery.sentAt || new Date();
      targetUser.lastEmailError = '';
      if (mongoose.connection.readyState === 1) {
        await targetUser.save();
        await MasterUser.updateOne(
          { email: targetUser.email },
          {
            $set: {
              welcomeEmailStatus: targetUser.welcomeEmailStatus,
              welcomeEmailSentAt: targetUser.welcomeEmailSentAt,
              lastEmailError: '',
              emailAttempts: targetUser.emailAttempts,
              lastOnboardingEmailSentAt: targetUser.lastOnboardingEmailSentAt,
            },
          }
        ).catch(() => {});
      }

      await logActivity(req, 'USER_WELCOME_EMAIL_RESENT', 'User', `Resent welcome email to ${targetUser.email}`, {
        targetId: targetUser._id,
        targetName: targetUser.name,
      });

      return res.status(200).json({
        success: true,
        message: `Welcome email sent to ${targetUser.email}.`,
        emailDelivery: { status: 'sent', sentAt: targetUser.welcomeEmailSentAt, messageId: delivery.messageId || '' },
        data: sanitizeUser(targetUser),
      });
    }

    targetUser.welcomeEmailStatus = 'failed';
    targetUser.lastEmailError = delivery.error || 'Email delivery failed.';
    if (mongoose.connection.readyState === 1) {
      await targetUser.save();
    }

    return res.status(502).json({
      success: false,
      error: `Email delivery failed: ${targetUser.lastEmailError}`,
      emailDelivery: { status: 'failed', error: targetUser.lastEmailError },
      data: sanitizeUser(targetUser),
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 5c. POST /api/users/:id/resend-activation-email - Resend Activation Link (Pending Activation Users)
// ==========================================
router.post('/:id/resend-activation-email', requirePermission(PERMISSIONS.USERS_MANAGE), async (req, res, next) => {
  try {
    const targetUser = await findTargetUser(req.params.id);
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'User not found.' });
    }

    const accessErr = validateTargetAccess(req.user, targetUser);
    if (accessErr) {
      return res.status(accessErr.status).json({ success: false, error: accessErr.error });
    }

    if (targetUser.status !== 'pending_activation') {
      return res.status(400).json({
        success: false,
        error: 'Only accounts with Pending Activation status can receive an activation link.',
      });
    }

    if (
      targetUser.lastOnboardingEmailSentAt &&
      Date.now() - new Date(targetUser.lastOnboardingEmailSentAt).getTime() < EMAIL_RESEND_COOLDOWN_MS
    ) {
      return res.status(429).json({
        success: false,
        error: 'Activation email was just sent. Please wait 15 seconds before resending.',
      });
    }

    const { rawToken, tokenHash, expiresAt } = generateActivationToken();
    targetUser.activationTokenHash = tokenHash;
    targetUser.activationTokenExpiresAt = expiresAt;
    targetUser.activationTokenUsedAt = null;

    const shopName = await resolveUserShopName(targetUser.tenantId, targetUser.shopName || req.user?.shopName || 'NexPOS');
    const attemptNumber = (targetUser.emailAttempts || 0) + 1;

    if (mongoose.connection.readyState === 1) {
      await targetUser.save();
      await MasterUser.updateOne(
        { email: targetUser.email },
        {
          $set: {
            activationTokenHash: tokenHash,
            activationTokenExpiresAt: expiresAt,
            activationTokenUsedAt: null,
          },
        }
      ).catch(() => {});
    }

    const delivery = await sendUserActivationEmail({
      user: targetUser,
      shopName,
      activationToken: rawToken,
      idempotencyKey: `user-activate-${targetUser._id}-${attemptNumber}`,
    });

    targetUser.emailAttempts = attemptNumber;
    targetUser.lastOnboardingEmailSentAt = new Date();

    if (delivery.success) {
      targetUser.activationEmailStatus = 'sent';
      targetUser.activationEmailSentAt = delivery.sentAt || new Date();
      targetUser.lastEmailError = '';
      if (mongoose.connection.readyState === 1) {
        await targetUser.save();
        await MasterUser.updateOne(
          { email: targetUser.email },
          {
            $set: {
              activationEmailStatus: targetUser.activationEmailStatus,
              activationEmailSentAt: targetUser.activationEmailSentAt,
              lastEmailError: '',
              emailAttempts: targetUser.emailAttempts,
              lastOnboardingEmailSentAt: targetUser.lastOnboardingEmailSentAt,
            },
          }
        ).catch(() => {});
      }

      await logActivity(req, 'USER_ACTIVATION_EMAIL_RESENT', 'User', `Resent activation email to ${targetUser.email}`, {
        targetId: targetUser._id,
        targetName: targetUser.name,
      });

      return res.status(200).json({
        success: true,
        message: `New 15-minute activation link sent to ${targetUser.email}.`,
        emailDelivery: { status: 'sent', sentAt: targetUser.activationEmailSentAt, messageId: delivery.messageId || '' },
        data: sanitizeUser(targetUser),
      });
    }

    targetUser.activationEmailStatus = 'failed';
    targetUser.lastEmailError = delivery.error || 'Email delivery failed.';
    if (mongoose.connection.readyState === 1) {
      await targetUser.save();
    }

    return res.status(502).json({
      success: false,
      error: `Email delivery failed: ${targetUser.lastEmailError}`,
      emailDelivery: { status: 'failed', error: targetUser.lastEmailError },
      data: sanitizeUser(targetUser),
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 6. GET /api/users/activity-logs - Query Activity Audit Trail
// ==========================================
router.get('/activity-logs', requirePermission(PERMISSIONS.ACTIVITY_LOGS_VIEW), async (req, res, next) => {
  try {
    const { action, resource, search, limit = 100, page = 1 } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
    const userTenant = req.user?.role === 'superadmin' ? (req.query.shopId || null) : (req.user?.tenantId || 'shop_laban_01');

    if (mongoose.connection.readyState === 1) {
      const query = {};
      if (userTenant) {
        query.tenantId = userTenant;
      }
      if (action && action !== 'all') {
        query.action = action;
      }
      if (resource && resource !== 'all') {
        query.resource = resource;
      }
      if (search && search.trim()) {
        const regex = new RegExp(search.trim(), 'i');
        query.$or = [{ userName: regex }, { details: regex }, { targetName: regex }, { action: regex }];
      }

      const total = await ActivityLog.countDocuments(query);
      const logs = await ActivityLog.find(query)
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum);

      return res.status(200).json({
        success: true,
        count: logs.length,
        total,
        page: pageNum,
        totalPages: Math.ceil(total / limitNum) || 1,
        data: logs,
      });
    }

    // Offline / in-memory logs
    let filtered = [...memoryActivityLogs];
    if (userTenant) {
      filtered = filtered.filter((l) => (l.tenantId || 'shop_laban_01') === userTenant);
    }
    if (action && action !== 'all') {
      filtered = filtered.filter((l) => l.action === action);
    }
    if (resource && resource !== 'all') {
      filtered = filtered.filter((l) => l.resource === resource);
    }
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      filtered = filtered.filter(
        (l) =>
          l.userName.toLowerCase().includes(q) ||
          l.details.toLowerCase().includes(q) ||
          (l.targetName && l.targetName.toLowerCase().includes(q))
      );
    }

    return res.status(200).json({
      success: true,
      count: filtered.length,
      total: filtered.length,
      page: 1,
      totalPages: 1,
      data: filtered.slice(0, limitNum),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
