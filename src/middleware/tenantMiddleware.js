import { getTenantDbName, tenantStorage } from '../config/tenantDbManager.js';
import { decodeAuthToken, resolveRequestAuthContext } from './authMiddleware.js';

/**
 * Centralized Tenant Isolation Middleware
 * Enforces strict backend database isolation and shares the verified
 * request-scoped auth context with downstream authenticateUser / role guards.
 */
export const attachTenantScope = async (req, res, next) => {
  try {
    // Fast-path health check without touching database
    if (req.path === '/api/health' || req.path === '/health') {
      req.tenantId = null;
      req.tenantDbName = 'platform_master';
      req.tenantFilter = {};
      return tenantStorage.run({ tenantId: null, user: null }, () => next());
    }

    const decoded = decodeAuthToken(req);

    // 1. Unauthenticated requests (no Bearer token)
    const rawAuth = req.headers?.authorization || req.headers?.Authorization;
    const hasBearerHeader =
      typeof rawAuth === 'string' &&
      rawAuth.startsWith('Bearer ') &&
      !['', 'null', 'undefined'].includes(rawAuth.slice(7).trim());

    if (!decoded && !hasBearerHeader) {
      const explicitTenant = (req.headers['x-tenant-id'] || req.query.shopId || '').trim();
      const tenantId = explicitTenant || null;
      req.tenantId = tenantId;
      req.tenantDbName = tenantId ? getTenantDbName(tenantId) : 'platform_master';
      req.tenantFilter = tenantId ? { tenantId } : {};

      return tenantStorage.run({ tenantId: req.tenantId, user: null }, () => next());
    }

    // 2. Requests carrying Bearer credentials: resolve & enforce live user, session, and shop status once in parallel (1 RTT)
    const ctx = await resolveRequestAuthContext(req);
    const isPublicAuthRoute = /^\/(api\/)?auth\/(login|register-shop|forgot-password|reset-password|activate-account|pin-login)/i.test(
      req.originalUrl || req.path || ''
    );

    if (!ctx.verified && ctx.authError && !isPublicAuthRoute) {
      return res.status(ctx.authError.status || 401).json({
        success: false,
        error: ctx.authError.error || 'Authentication failed.',
      });
    }

    // Only expose req.user when fully verified against live DB status, session, and passwordUpdatedAt
    const activeUser = ctx.verified ? ctx.liveUser : null;
    if (activeUser) {
      req.user = activeUser;
      req.admin = activeUser;
    }

    // 3. Super Admin: Platform master scope (cross-tenant or optional shop-scoped query)
    const effectiveRole = activeUser?.role || ctx.decoded?.role;
    if (effectiveRole === 'superadmin') {
      req.isSuperAdmin = true;
      const requestedTenant = (req.query.shopId || req.headers['x-tenant-id'] || '').trim();
      if (requestedTenant) {
        req.tenantId = requestedTenant;
        req.tenantDbName = getTenantDbName(requestedTenant);
        req.tenantFilter = { tenantId: requestedTenant };
      } else {
        req.tenantId = null;
        req.tenantDbName = 'platform_master';
        req.tenantFilter = {};
      }

      return tenantStorage.run({ tenantId: req.tenantId, user: activeUser }, () => next());
    }

    // 4. Tenant Users: Strictly derive tenantId from verified session (never trust client headers)
    const userTenantId = activeUser?.tenantId || ctx.liveUser?.tenantId || ctx.decoded?.tenantId;
    if (!userTenantId) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Your user account is not associated with any active tenant shop.',
      });
    }

    req.tenantId = userTenantId;
    req.tenantDbName =
      activeUser?.databaseName ||
      ctx.shopDoc?.databaseName ||
      ctx.decoded?.databaseName ||
      getTenantDbName(userTenantId);
    req.tenantFilter = { tenantId: userTenantId };

    return tenantStorage.run({ tenantId: req.tenantId, user: activeUser }, () => next());
  } catch (error) {
    next(error);
  }
};

/**
 * Middleware: Restrict access strictly to Platform Super Admin
 */
export const requireSuperAdmin = (req, res, next) => {
  if (!req.user || req.user.role !== 'superadmin') {
    return res.status(403).json({
      success: false,
      error: 'Forbidden. Platform Super Admin privileges required.',
    });
  }
  next();
};

/**
 * Middleware: Restrict access to Shop Admin or Super Admin
 */
export const requireTenantAdmin = (req, res, next) => {
  if (!req.user || !['superadmin', 'shopadmin', 'admin'].includes(req.user.role)) {
    return res.status(403).json({
      success: false,
      error: 'Forbidden. Shop Administrator privileges required.',
    });
  }
  next();
};
