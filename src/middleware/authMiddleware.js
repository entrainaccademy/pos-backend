import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import User, { MasterUser, memoryUsers } from '../models/User.js';
import Shop, { memoryShops } from '../models/Shop.js';
import { PERMISSIONS, PLATFORM_ONLY_PERMISSIONS, resolveUserPermissions } from '../config/permissions.js';
import { getTenantDb, tenantStorage } from '../config/tenantDbManager.js';

const DECODED_TOKEN_SYM = Symbol('decodedAuthToken');
const AUTH_CONTEXT_SYM = Symbol('resolvedAuthContext');

const AUTH_USER_PROJECTION = {
  _id: 1,
  email: 1,
  role: 1,
  tenantId: 1,
  databaseName: 1,
  shopName: 1,
  name: 1,
  branch: 1,
  status: 1,
  permissions: 1,
  passwordUpdatedAt: 1,
  'activeSessions.sessionId': 1,
};

function shouldIncludeAvatar(req) {
  const url = String(req?.originalUrl || req?.url || '').toLowerCase();
  return url.includes('/auth/me') || url.includes('/users/profile');
}

/**
 * Universal token extractor and decoder (memoized per request so JWT is verified once)
 */
export const decodeAuthToken = (req) => {
  if (req && DECODED_TOKEN_SYM in req) {
    return req[DECODED_TOKEN_SYM];
  }

  const cacheResult = (val) => {
    if (req && typeof req === 'object') {
      req[DECODED_TOKEN_SYM] = val;
    }
    return val;
  };

  const authHeader = req?.headers?.authorization || req?.headers?.Authorization;
  if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return cacheResult(null);
  }

  const token = authHeader.split(' ')[1]?.trim();
  if (!token || token === 'undefined' || token === 'null') {
    return cacheResult(null);
  }

  const lowerToken = token.toLowerCase();

  // Support explicit local/offline demo tokens only (never match JWTs containing '.')
  if (
    !token.includes('.') &&
    (lowerToken === 'local_dev_admin_1234' ||
      lowerToken === 'local_counter_manager_1234' ||
      lowerToken === 'local_counter_cashier_1234' ||
      lowerToken === 'pos_counter_token' ||
      lowerToken === 'local_manager_token')
  ) {
    const isSuperAdmin = lowerToken.includes('superadmin');
    const isCashier = lowerToken.includes('cashier') || lowerToken === 'pos_counter_token';
    const isManager = lowerToken.includes('manager');
    const role = isSuperAdmin ? 'superadmin' : (isCashier ? 'cashier' : (isManager ? 'manager' : 'admin'));
    return cacheResult({
      id: isCashier ? 'cashier_counter' : (isManager ? 'manager_counter' : 'admin_counter'),
      email: isCashier ? 'cashier@nexpos.pos' : (isManager ? 'manager@nexpos.pos' : 'counter@nexpos.pos'),
      role,
      name: isCashier ? 'Counter Cashier' : (isManager ? 'Store Manager' : 'Counter Manager'),
      tenantId: 'shop_laban_01',
      branch: 'Main Branch - Indiranagar',
      status: 'active',
      permissions: resolveUserPermissions({ role }),
    });
  }

  const secret = process.env.JWT_SECRET || 'laban_pos_fallback_jwt_secret';
  try {
    return cacheResult(jwt.verify(token, secret));
  } catch (err) {
    if (req && typeof req === 'object') {
      req._jwtErrorName = err?.name || 'JsonWebTokenError';
    }
    return cacheResult(null);
  }
};

/**
 * Helper to fetch live user with lean + strict field projection (no password/loginHistory/bloated session metadata)
 */
export async function getLiveUser(decoded, options = {}) {
  if (!decoded) return null;

  // If mock/counter token
  if (['manager_counter', 'cashier_counter', 'admin_counter'].includes(decoded.id)) {
    return {
      ...decoded,
      status: 'active',
      permissions: resolveUserPermissions(decoded),
    };
  }

  const includeAvatar = Boolean(options.includeAvatar);
  const projection = includeAvatar ? { ...AUTH_USER_PROJECTION, avatar: 1 } : AUTH_USER_PROJECTION;

  let dbUser = null;
  if (mongoose.connection.readyState === 1) {
    try {
      if (decoded.role === 'superadmin' || !decoded.tenantId) {
        if (decoded.id && mongoose.Types.ObjectId.isValid(decoded.id)) {
          dbUser = await MasterUser.findById(decoded.id).select(projection).lean();
        }
        if (!dbUser && decoded.email) {
          dbUser = await MasterUser.findOne({ email: decoded.email.toLowerCase().trim() })
            .select(projection)
            .lean();
        }
      } else {
        const tenantDb = getTenantDb(decoded.tenantId);
        if (decoded.id && mongoose.Types.ObjectId.isValid(decoded.id)) {
          dbUser = await tenantDb
            .collection('users')
            .findOne({ _id: new mongoose.Types.ObjectId(decoded.id) }, { projection });
        }
        if (!dbUser && decoded.email) {
          dbUser = await tenantDb
            .collection('users')
            .findOne({ email: decoded.email.toLowerCase().trim() }, { projection });
        }
        if (!dbUser && decoded.email) {
          dbUser = await MasterUser.findOne({ email: decoded.email.toLowerCase().trim() })
            .select(projection)
            .lean();
        }
      }
    } catch (err) {
      console.warn('[AUTH_WARN] Live user lookup error:', err.message);
    }
  }

  if (dbUser) {
    const permissions = resolveUserPermissions(dbUser);
    const activeSessionIds = Array.isArray(dbUser.activeSessions)
      ? dbUser.activeSessions.map((s) => s?.sessionId).filter(Boolean)
      : null;
    return {
      id: dbUser._id,
      email: dbUser.email,
      role: dbUser.role || decoded.role,
      tenantId: dbUser.tenantId || decoded.tenantId || null,
      databaseName: dbUser.databaseName || decoded.databaseName || null,
      shopName: dbUser.shopName || decoded.shopName || null,
      name: dbUser.name || decoded.name,
      avatar: includeAvatar ? (dbUser.avatar || '') : (decoded.avatar || ''),
      branch: dbUser.branch || decoded.branch,
      status: dbUser.status || 'active',
      sessionId: decoded.sessionId || null,
      activeSessionIds,
      passwordUpdatedAt: dbUser.passwordUpdatedAt || null,
      permissions,
      rawPermissions: dbUser.permissions || {},
    };
  }

  // Look up in memoryUsers if not found in db or in offline/memory mode
  if (Array.isArray(memoryUsers)) {
    const memUser = memoryUsers.find(
      (u) => (decoded.id && String(u._id) === String(decoded.id)) || (decoded.email && u.email === decoded.email)
    );
    if (memUser) {
      const permissions = resolveUserPermissions(memUser);
      const activeSessionIds = Array.isArray(memUser.activeSessions)
        ? memUser.activeSessions.map((s) => s?.sessionId).filter(Boolean)
        : null;
      return {
        id: memUser._id,
        email: memUser.email,
        role: memUser.role || decoded.role,
        tenantId: memUser.tenantId || decoded.tenantId || null,
        databaseName: memUser.databaseName || decoded.databaseName || null,
        shopName: memUser.shopName || decoded.shopName || null,
        name: memUser.name || decoded.name,
        avatar: includeAvatar ? (memUser.avatar || '') : (decoded.avatar || ''),
        branch: memUser.branch || decoded.branch,
        status: memUser.status || 'active',
        sessionId: decoded.sessionId || null,
        activeSessionIds,
        passwordUpdatedAt: memUser.passwordUpdatedAt || null,
        permissions,
        rawPermissions: memUser.permissions || {},
      };
    }
  }

  // Fallback to decoded payload only if offline/unseeded test harness
  const permissions = decoded.role === 'admin'
    ? Object.values(PERMISSIONS)
    : resolveUserPermissions(decoded);

  return {
    ...decoded,
    avatar: decoded.avatar || '',
    sessionId: decoded.sessionId || null,
    activeSessionIds: null,
    passwordUpdatedAt: null,
    tenantId: decoded.tenantId || null,
    status: decoded.status || 'active',
    permissions,
  };
}

export async function findShopStatusRecord(shopId) {
  const cleanId = String(shopId || '').trim();
  if (!cleanId) return null;
  if (mongoose.connection.readyState === 1) {
    return Shop.findOne({ shopId: cleanId }).select('shopId name status databaseName').lean();
  }
  return memoryShops.find((s) => s.shopId === cleanId) || null;
}

/**
 * Shared Request-Scoped Auth & Tenant Context Resolver:
 * Verifies JWT once and runs live user + shop lookups concurrently in 1 RTT,
 * then reuses the verified context across tenantMiddleware, authenticateUser, and route handlers.
 */
export async function resolveRequestAuthContext(req) {
  if (req && AUTH_CONTEXT_SYM in req) {
    return req[AUTH_CONTEXT_SYM];
  }

  const decoded = decodeAuthToken(req);
  if (!decoded) {
    const expired = req?._jwtErrorName === 'TokenExpiredError';
    const ctx = {
      verified: false,
      decoded: null,
      liveUser: null,
      shopDoc: null,
      authError: {
        status: 401,
        error: expired ? 'Session expired. Please log in again.' : 'Access denied. Authentication token required.',
      },
    };
    if (req && typeof req === 'object') req[AUTH_CONTEXT_SYM] = ctx;
    return ctx;
  }

  const isSuperAdmin = decoded.role === 'superadmin';
  const expectedTenantId = !isSuperAdmin ? (decoded.tenantId || null) : null;

  // Run user lookup and shop lookup concurrently in one RTT
  const [liveUser, initialShopDoc] = await Promise.all([
    getLiveUser(decoded, { includeAvatar: shouldIncludeAvatar(req) }),
    expectedTenantId ? findShopStatusRecord(expectedTenantId) : Promise.resolve(null),
  ]);

  if (!liveUser) {
    const ctx = {
      verified: false,
      decoded,
      liveUser: null,
      shopDoc: initialShopDoc,
      authError: { status: 401, error: 'User account not found or session invalid.' },
    };
    if (req && typeof req === 'object') req[AUTH_CONTEXT_SYM] = ctx;
    return ctx;
  }

  // Validate live account status
  if (liveUser.status === 'inactive') {
    const ctx = {
      verified: false,
      decoded,
      liveUser,
      shopDoc: initialShopDoc,
      authError: {
        status: 403,
        error: 'Your account has been deactivated. Please contact an administrator.',
      },
    };
    if (req && typeof req === 'object') req[AUTH_CONTEXT_SYM] = ctx;
    return ctx;
  }
  if (liveUser.status === 'pending_activation') {
    const ctx = {
      verified: false,
      decoded,
      liveUser,
      shopDoc: initialShopDoc,
      authError: {
        status: 403,
        error: 'Account activation pending. Please complete password setup via your registration email.',
      },
    };
    if (req && typeof req === 'object') req[AUTH_CONTEXT_SYM] = ctx;
    return ctx;
  }

  // Enforce session revocation if token carries sessionId
  if (decoded.sessionId && Array.isArray(liveUser.activeSessionIds)) {
    if (!liveUser.activeSessionIds.includes(decoded.sessionId)) {
      const ctx = {
        verified: false,
        decoded,
        liveUser,
        shopDoc: initialShopDoc,
        authError: {
          status: 401,
          error: 'Your session has been revoked. Please log in again.',
        },
      };
      if (req && typeof req === 'object') req[AUTH_CONTEXT_SYM] = ctx;
      return ctx;
    }
  }

  // Enforce password-change invalidation
  if (liveUser.passwordUpdatedAt) {
    const pwdUpdatedMs = new Date(liveUser.passwordUpdatedAt).getTime();
    const invalidated =
      decoded.pwdAt !== undefined
        ? pwdUpdatedMs > Number(decoded.pwdAt)
        : Boolean(decoded.iat && Math.floor(pwdUpdatedMs / 1000) > Number(decoded.iat));
    if (invalidated) {
      const ctx = {
        verified: false,
        decoded,
        liveUser,
        shopDoc: initialShopDoc,
        authError: {
          status: 401,
          error: 'Session invalidated after password change. Please log in again.',
        },
      };
      if (req && typeof req === 'object') req[AUTH_CONTEXT_SYM] = ctx;
      return ctx;
    }
  }

  // Verify Shop status without duplicate lookup
  let shopDoc = initialShopDoc;
  if (liveUser.role !== 'superadmin') {
    if (!liveUser.tenantId) {
      const ctx = {
        verified: false,
        decoded,
        liveUser,
        shopDoc: null,
        authError: {
          status: 403,
          error: 'Forbidden. Your user account is not associated with any active tenant shop.',
        },
      };
      if (req && typeof req === 'object') req[AUTH_CONTEXT_SYM] = ctx;
      return ctx;
    }

    if (!shopDoc || shopDoc.shopId !== liveUser.tenantId) {
      shopDoc = await findShopStatusRecord(liveUser.tenantId);
    }

    if (shopDoc && shopDoc.status === 'inactive') {
      const ctx = {
        verified: false,
        decoded,
        liveUser,
        shopDoc,
        authError: {
          status: 403,
          error: `Access Denied. Shop [${shopDoc.name || liveUser.tenantId}] has been deactivated by platform administration.`,
        },
      };
      if (req && typeof req === 'object') req[AUTH_CONTEXT_SYM] = ctx;
      return ctx;
    }
  }

  const ctx = {
    verified: true,
    decoded,
    liveUser,
    shopDoc,
    authError: null,
  };
  if (req && typeof req === 'object') {
    req[AUTH_CONTEXT_SYM] = ctx;
  }
  return ctx;
}

/**
 * Middleware: Universal Authenticate User + Active Status Check (reuses request-scoped auth context)
 */
export const authenticateUser = async (req, res, next) => {
  try {
    const ctx = await resolveRequestAuthContext(req);
    if (!ctx.verified || !ctx.liveUser) {
      const status = ctx.authError?.status || 401;
      const error = ctx.authError?.error || 'Invalid authentication token.';
      return res.status(status).json({ success: false, error });
    }

    req.user = ctx.liveUser;
    req.admin = ctx.liveUser; // backward compatibility
    return tenantStorage.run({ tenantId: ctx.liveUser.tenantId, user: ctx.liveUser }, () => next());
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        error: 'Session expired. Please log in again.',
      });
    }
    return res.status(401).json({
      success: false,
      error: 'Invalid authentication token.',
    });
  }
};

/**
 * Middleware: Require Granular Permission
 * Verifies that the authenticated user possesses the specific permission key.
 * Super Admins automatically bypass all permission checks.
 */
export const requirePermission = (permissionKey) => {
  return async (req, res, next) => {
    // If not already authenticated, authenticate first
    if (!req.user) {
      return authenticateUser(req, res, () => checkPerm(req, res, next));
    }
    return checkPerm(req, res, next);

    function checkPerm(req, res, next) {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      // Check account status
      if (user.status === 'inactive') {
        return res.status(403).json({
          success: false,
          error: 'Your account has been deactivated. Access revoked.',
        });
      }

      // Super Admin and legacy Admin have all permissions; Shop Admin has all non-platform shop permissions
      const normalizedRole = String(user.role || '').toLowerCase();
      if (normalizedRole === 'admin' || normalizedRole === 'superadmin') {
        return next();
      }
      if (normalizedRole === 'shopadmin' && !PLATFORM_ONLY_PERMISSIONS.includes(permissionKey)) {
        return next();
      }

      const userPermissions = Array.isArray(user.permissions)
        ? user.permissions
        : resolveUserPermissions(user);

      if (!userPermissions.includes(permissionKey)) {
        return res.status(403).json({
          success: false,
          error: `Forbidden. You do not have the required permission: [${permissionKey}].`,
        });
      }

      next();
    }
  };
};

/**
 * Middleware: Verify Super Admin only
 */
export const verifyAdmin = async (req, res, next) => {
  if (!req.user) {
    return authenticateUser(req, res, () => {
      if (!['admin', 'shopadmin', 'superadmin'].includes(req.user.role)) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden. Admin privileges required.',
        });
      }
      next();
    });
  }

  if (!['admin', 'shopadmin', 'superadmin'].includes(req.user.role)) {
    return res.status(403).json({
      success: false,
      error: 'Forbidden. Admin privileges required.',
    });
  }
  next();
};

/**
 * Middleware: Verify Manager or Super Admin
 */
export const verifyManager = async (req, res, next) => {
  const allowedRoles = ['manager', 'admin', 'shopadmin', 'superadmin', 'cashier', 'inventory', 'staff', 'waiter'];
  if (!req.user) {
    return authenticateUser(req, res, () => {
      if (!req.user || !allowedRoles.includes(req.user.role)) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden. Manager access privileges required.',
        });
      }
      next();
    });
  }

  if (!allowedRoles.includes(req.user.role)) {
    return res.status(403).json({
      success: false,
      error: 'Forbidden. Manager access privileges required.',
    });
  }
  next();
};

/**
 * Middleware: Verify Specific Roles
 */
export const verifyRoles = (allowedRoles = []) => {
  return async (req, res, next) => {
    if (!req.user) {
      return authenticateUser(req, res, () => {
        if (!allowedRoles.includes(req.user.role)) {
          return res.status(403).json({
            success: false,
            error: `Forbidden. Requires one of: ${allowedRoles.join(', ')}`,
          });
        }
        next();
      });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        error: `Forbidden. Requires one of: ${allowedRoles.join(', ')}`,
      });
    }
    next();
  };
};

/**
 * Middleware: Backward-compatible legacy checkPermission
 */
export const checkPermission = (permissionKey) => {
  return async (req, res, next) => {
    const user = req.user || req.admin;
    if (!user) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const normalizedRole = (user.role || '').toLowerCase();
    if (['admin', 'shopadmin', 'superadmin'].includes(normalizedRole)) return next();

    // Store Managers and Accountants are permitted to manage store expenses
    if (permissionKey === 'canManageExpenses' && ['manager', 'accountant'].includes(normalizedRole)) {
      return next();
    }

    // If permissionKey matches standard PERMISSIONS
    if (Object.values(PERMISSIONS).includes(permissionKey)) {
      return requirePermission(permissionKey)(req, res, next);
    }

    // Check legacy boolean on user.rawPermissions or user.permissions
    const legacy = user.rawPermissions || user.permissions || {};
    if (legacy[permissionKey] === false) {
      return res.status(403).json({
        success: false,
        error: `Permission denied: ${permissionKey} is not granted for your role.`,
      });
    }

    next();
  };
};
