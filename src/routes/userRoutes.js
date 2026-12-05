import express from 'express';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import User, { MasterUser, memoryUsers } from '../models/User.js';
import Admin from '../models/Admin.js';
import Shop from '../models/Shop.js';
import ActivityLog, { memoryActivityLogs, logActivity } from '../models/ActivityLog.js';
import { requirePermission, verifyAdmin, authenticateUser } from '../middleware/authMiddleware.js';
import { PERMISSIONS, ROLE_DEFAULT_PERMISSIONS, resolveUserPermissions } from '../config/permissions.js';
import { getTenantDb, getTenantDbName } from '../config/tenantDbManager.js';
import { parseClientSession } from './authRoutes.js';

const router = express.Router();

export { memoryUsers };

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

// Helper to sanitize user object before sending in HTTP response
function sanitizeUser(u) {
  const obj = typeof u.toObject === 'function' ? u.toObject() : { ...u };
  delete obj.password;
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
// 2. POST /api/users - Create new user account
// ==========================================
router.post('/', requirePermission(PERMISSIONS.USERS_MANAGE), async (req, res, next) => {
  try {
    const {
      name,
      email,
      password,
      role = 'cashier',
      phone = '',
      jobRole = '',
      branch = 'Main Branch - Indiranagar',
      salary = 0,
      permissions = {},
    } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Name, email, and password are required.',
      });
    }

    if (password.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Password must be at least 6 characters long.',
      });
    }

    const normalizedEmail = email.toLowerCase().trim();

    // Hierarchy safeguard: Managers cannot create Admin accounts
    if (req.user.role !== 'admin' && req.user.role !== 'shopadmin' && req.user.role !== 'superadmin' && (role === 'admin' || role === 'shopadmin')) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Super Admins can create Admin accounts.',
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
    if (req.user.role !== 'admin' && req.user.role !== 'shopadmin' && req.user.role !== 'superadmin' && permissions.canEditSettings) {
      permissions.canEditSettings = false;
    }

    const userTenant = req.user?.role === 'superadmin' ? (req.body.tenantId || 'shop_laban_01') : (req.user?.tenantId || 'shop_laban_01');
    const userShopName = req.user?.shopName || 'NexPOS';

    const hashedPassword = await bcrypt.hash(password, 10);

    if (mongoose.connection.readyState === 1) {
      const existingUser = await User.findOne({ email: normalizedEmail });
      if (existingUser) {
        return res.status(400).json({
          success: false,
          error: `An account with email ${normalizedEmail} already exists.`,
        });
      }

      const newUser = await User.create({
        name: name.trim(),
        email: normalizedEmail,
        password: hashedPassword,
        role,
        tenantId: userTenant,
        shopName: userShopName,
        phone: phone.trim(),
        jobRole: jobRole.trim() || (role === 'admin' || role === 'shopadmin' ? 'Administrator' : role === 'manager' ? 'Store Manager' : role === 'storekeeper' ? 'Store Keeper' : 'Cashier'),
        branch: branch.trim(),
        salary: Number(salary) || 0,
        status: 'active',
        permissions,
      });

      await logActivity(req, 'USER_CREATED', 'User', `Created ${role} account: ${newUser.name} (${newUser.email})`, {
        targetId: newUser._id,
        targetName: newUser.name,
        metadata: { role, email: newUser.email, branch, tenantId: userTenant },
      });

      // Centralized multi-tenant login discovery: Sync into platform_master MasterUser
      try {
        await MasterUser.updateOne(
          { email: normalizedEmail },
          {
            $set: {
              name: newUser.name,
              email: normalizedEmail,
              password: hashedPassword,
              role: newUser.role,
              tenantId: userTenant,
              databaseName: getTenantDbName(userTenant),
              shopName: userShopName,
              branch: newUser.branch,
              status: newUser.status || 'active',
              permissions: newUser.permissions || [],
            },
          },
          { upsert: true }
        );
      } catch (masterErr) {
        console.warn('[USER] Could not sync user to MasterUser:', masterErr.message);
      }

      return res.status(201).json({
        success: true,
        message: `Account for ${newUser.name} created successfully.`,
        data: sanitizeUser(newUser),
      });
    }

    // In-memory fallback
    const exists = memoryUsers.some((u) => u.email === normalizedEmail);
    if (exists) {
      return res.status(400).json({
        success: false,
        error: `An account with email ${normalizedEmail} already exists.`,
      });
    }

    const newMemUser = {
      _id: `usr_${Date.now()}`,
      name: name.trim(),
      email: normalizedEmail,
      password: hashedPassword,
      role,
      tenantId: userTenant,
      shopName: userShopName,
      phone: phone.trim(),
      jobRole: jobRole.trim() || (role === 'storekeeper' ? 'Store Keeper' : 'Staff'),
      branch: branch.trim(),
      salary: Number(salary) || 0,
      status: 'active',
      permissions,
      createdAt: new Date(),
      lastLogin: null,
      loginHistory: [],
    };
    memoryUsers.unshift(newMemUser);

    await logActivity(req, 'USER_CREATED', 'User', `Created ${role} account: ${newMemUser.name} (${newMemUser.email})`, {
      targetId: newMemUser._id,
      targetName: newMemUser.name,
      metadata: { role, email: newMemUser.email },
    });

    return res.status(201).json({
      success: true,
      message: `Account for ${newMemUser.name} created successfully.`,
      data: sanitizeUser(newMemUser),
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
              password: hashedPassword,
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
              password: hashedPassword,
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
    const { newPassword } = req.body;

    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'New password must be at least 6 characters long.',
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

    // Non-admins cannot reset an Admin / Shop Admin / Super Admin's password
    if (targetUser.role === 'superadmin' && req.user.role !== 'superadmin') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Super Admins can reset a Super Admin account password.',
      });
    }
    if (
      (targetUser.role === 'admin' && req.user.role !== 'admin' && req.user.role !== 'superadmin') ||
      (targetUser.role === 'shopadmin' && !['admin', 'shopadmin', 'superadmin'].includes(req.user.role))
    ) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Admins can reset an Admin account password.',
      });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    targetUser.password = hashedPassword;

    if (mongoose.connection.readyState === 1) {
      await targetUser.save();
      try {
        await MasterUser.updateOne(
          { email: targetUser.email },
          {
            $set: {
              password: hashedPassword,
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

    return res.status(200).json({
      success: true,
      message: `Password for ${targetUser.name} has been reset successfully.`,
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
