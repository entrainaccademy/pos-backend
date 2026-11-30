import express from 'express';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import User, { MasterUser, memoryUsers } from '../models/User.js';
import Admin from '../models/Admin.js';
import ActivityLog, { memoryActivityLogs, logActivity } from '../models/ActivityLog.js';
import { requirePermission, verifyAdmin } from '../middleware/authMiddleware.js';
import { PERMISSIONS, resolveUserPermissions } from '../config/permissions.js';
import { getTenantDbName } from '../config/tenantDbManager.js';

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
// 1. GET /api/users - List users with search & filters
// ==========================================
router.get('/', requirePermission(PERMISSIONS.USERS_VIEW), async (req, res, next) => {
  try {
    const { search, role, status } = req.query;
    const userTenant = req.user?.role === 'superadmin' ? (req.query.shopId || null) : (req.user?.tenantId || 'shop_laban_01');

    if (mongoose.connection.readyState === 1) {
      const query = {};
      if (userTenant) {
        query.tenantId = userTenant;
      }
      if (role && role !== 'all') {
        query.role = role;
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

    // Hierarchy Safeguard 1: Non-admins cannot modify Admin accounts
    if (targetUser.role === 'admin' && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Super Admins can modify Admin accounts.',
      });
    }

    // Hierarchy Safeguard 2: Non-admins cannot promote anyone to Admin
    if (role === 'admin' && req.user.role !== 'admin') {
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

    // Safeguard 2: Non-admins cannot deactivate an Admin
    if (targetUser.role === 'admin' && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Super Admins can deactivate an Admin account.',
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

    // Non-admins cannot reset an Admin's password
    if (targetUser.role === 'admin' && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Super Admins can reset an Admin account password.',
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
