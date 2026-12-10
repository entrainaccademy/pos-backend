import { verifyAuthToken, SESSION_MAX_AGE_MS } from '../config/jwtConfig.js';
import mongoose from 'mongoose';
import User, { MasterUser, memoryUsers } from '../models/User.js';
import Shop, { memoryShops } from '../models/Shop.js';
import { PERMISSIONS, PLATFORM_ONLY_PERMISSIONS, resolveUserPermissions } from '../config/permissions.js';
import { getTenantDb, tenantStorage } from '../config/tenantDbManager.js';
import { normalizeTenantId, isActiveShopStatus } from '../config/tenantRegistry.js';
import { isProductionEnvironment } from '../config/db.js';

const DECODED_TOKEN_SYM = Symbol('decodedAuthToken');

// User ids that only ever existed as hardcoded demo / manager-PIN "counter" accounts. They have no user
// record and must never authenticate, even when a token carrying them is correctly signed. Every legacy
// token carried one of these ids; matching on id (never on e-mail) cannot lock out a real account.
const LEGACY_COUNTER_IDS = new Set(['manager_counter', 'cashier_counter', 'admin_counter']);

export const isLegacyCounterIdentity = (claims) => LEGACY_COUNTER_IDS.has(String(claims?.id ?? ''));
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
  'activeSessions.loginDate': 1,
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

  try {
    // HS256 only, mandatory exp (max 12h), issuer, audience and a validated claim set (see config/jwtConfig.js)
    const verified = verifyAuthToken(token);
    if (isLegacyCounterIdentity(verified)) {
      // Tokens issued by the removed manager-PIN / demo flow can never authenticate again
      if (req && typeof req === 'object') {
        req._jwtErrorName = 'LegacyCounterTokenRejected';
      }
      return cacheResult(null);
    }
    return cacheResult(verified);
  } catch (err) {
    if (req && typeof req === 'object') {
      req._jwtErrorName = err?.name || 'JsonWebTokenError';
      if (err?.name === 'JwtConfigError') console.error('[AUTH] JWT configuration is invalid:', err.message);
    }
    return cacheResult(null);
  }
};

/**
 * Helper to fetch live user with lean + strict field projection (no password/loginHistory/bloated session metadata)
 */
export async function getLiveUser(decoded, options = {}) {
  if (!decoded) return null;

  // Legacy demo / manager-PIN counter identities have no user record and never authenticate
  if (isLegacyCounterIdentity(decoded)) return null;

  // Production fails closed: without the database the user cannot be verified, and decoded JWT claims alone must
  // never establish an identity (deleted, deactivated or revoked users would otherwise slip through an outage).
  if (isProductionEnvironment() && mongoose.connection.readyState !== 1) return null;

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
    const activeSessions = Array.isArray(dbUser.activeSessions)
      ? dbUser.activeSessions.filter((s) => s?.sessionId).map((s) => ({ sessionId: s.sessionId, loginDate: s.loginDate || null }))
      : null;
    return {
      activeSessions,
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
      const activeSessions = Array.isArray(memUser.activeSessions)
        ? memUser.activeSessions.filter((s) => s?.sessionId).map((s) => ({ sessionId: s.sessionId, loginDate: s.loginDate || null }))
        : null;
      return {
        activeSessions,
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

  // A validly signed token whose user cannot be found in the connected database must never authorize anything
  // (deleted accounts, forged claims for non-existent users). The decoded-payload identity below exists only for the
  // offline development / unseeded harness mode where no database is connected.
  if (mongoose.connection.readyState === 1) {
    return null;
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

/**
 * Server-side session and identity evaluation shared by every HTTP request and the Socket.IO handshake/sweep.
 * Returns null when the token is acceptable, otherwise { status, error } describing the refusal.
 *
 * strict (database connected): the token must belong to this exact account and tenant, its session must exist in the
 * account's own session list (so a session of another user or tenant can never authorize), the session must not be older
 * than the maximum token lifetime, and no password change may have happened after the token was issued.
 * Authorization itself (role, permissions, status) always comes from the live user record, never from the claims.
 */
export function evaluateSession(decoded, liveUser, { strict = true } = {}) {
  const fail = (error, status = 401) => ({ status, error });
  if (strict) {
    if (String(liveUser.id ?? liveUser._id ?? '') !== String(decoded.id)) return fail('Session does not belong to this account. Please log in again.');
    if (liveUser.role === 'superadmin') {
      if (decoded.tenantId) return fail('Session is not valid for this account. Please log in again.');
    } else if (normalizeTenantId(decoded.tenantId) !== normalizeTenantId(liveUser.tenantId)) {
      return fail('Session does not belong to this shop. Please log in again.');
    }
    const ids = liveUser.activeSessionIds;
    if (!Array.isArray(ids) || !ids.includes(decoded.sessionId)) {
      return fail('Your session has been revoked. Please log in again.');
    }
    const session = Array.isArray(liveUser.activeSessions) ? liveUser.activeSessions.find((s) => s.sessionId === decoded.sessionId) : null;
    const startedMs = session?.loginDate ? new Date(session.loginDate).getTime() : NaN;
    if (!Number.isFinite(startedMs)) return fail('Session record is invalid. Please log in again.');
    if (Date.now() - startedMs > SESSION_MAX_AGE_MS + 5000) return fail('Session expired. Please log in again.');
  }

  // Password-change invalidation (tokens issued before the last password change are dead)
  if (liveUser.passwordUpdatedAt) {
    const pwdUpdatedMs = new Date(liveUser.passwordUpdatedAt).getTime();
    const invalidated =
      decoded.pwdAt !== undefined
        ? pwdUpdatedMs > Number(decoded.pwdAt)
        : Boolean(decoded.iat && Math.floor(pwdUpdatedMs / 1000) > Number(decoded.iat));
    if (invalidated) return fail('Session invalidated after password change. Please log in again.');
  }
  return null;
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
    if (req?._jwtErrorName === 'JwtConfigError') {
      const cfgCtx = {
        verified: false,
        decoded: null,
        liveUser: null,
        shopDoc: null,
        authError: { status: 503, code: 'AUTH_CONFIGURATION_ERROR', error: 'Authentication is temporarily unavailable.' },
      };
      if (req && typeof req === 'object') req[AUTH_CONTEXT_SYM] = cfgCtx;
      return cfgCtx;
    }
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

  // Production fails closed during a database outage: a correctly signed token is NOT enough to be authenticated.
  // 503 (temporary, machine-readable) keeps clients from treating the outage as a logout (they keep their token).
  if (isProductionEnvironment() && mongoose.connection.readyState !== 1) {
    const ctx = {
      verified: false,
      decoded,
      liveUser: null,
      shopDoc: null,
      authError: {
        status: 503,
        code: 'DATABASE_UNAVAILABLE',
        error: 'Service temporarily unavailable: authorization cannot be verified. Please retry shortly.',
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

  // Session, ownership, session age and password-change checks (strict whenever the database is connected)
  const sessionProblem = evaluateSession(decoded, liveUser, { strict: mongoose.connection.readyState === 1 });
  if (sessionProblem) {
    const ctx = {
      verified: false,
      decoded,
      liveUser,
      shopDoc: initialShopDoc,
      authError: sessionProblem,
    };
    if (req && typeof req === 'object') req[AUTH_CONTEXT_SYM] = ctx;
    return ctx;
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

    // Fail closed: tenant users must belong to a registered shop (and carry a well-formed tenant id)
    if (mongoose.connection.readyState === 1 && (!normalizeTenantId(liveUser.tenantId) || !shopDoc)) {
      const ctx = {
        verified: false,
        decoded,
        liveUser,
        shopDoc: null,
        authError: {
          status: 403,
          error: 'Forbidden. Your shop is not registered on this platform.',
        },
      };
      if (req && typeof req === 'object') req[AUTH_CONTEXT_SYM] = ctx;
      return ctx;
    }

    // Only an explicitly 'active' shop grants access: inactive, suspended, null, missing or unknown statuses all fail closed
    if (shopDoc && !isActiveShopStatus(shopDoc.status) && (mongoose.connection.readyState === 1 || shopDoc.status === 'inactive')) {
      const ctx = {
        verified: false,
        decoded,
        liveUser,
        shopDoc,
        authError: {
          status: 403,
          error:
            shopDoc.status === 'inactive'
              ? `Access Denied. Shop [${shopDoc.name || liveUser.tenantId}] has been deactivated by platform administration.`
              : `Access Denied. Shop [${shopDoc.name || liveUser.tenantId}] is not active.`,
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
      return res.status(status).json({ success: false, ...(ctx.authError?.code ? { code: ctx.authError.code } : {}), error });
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
