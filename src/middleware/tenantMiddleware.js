import { getTenantDbName, tenantStorage } from '../config/tenantDbManager.js';
import { ensureTenantRegistryFresh, normalizeTenantId, resolveRegisteredTenant } from '../config/tenantRegistry.js';
import { logActivity } from '../models/ActivityLog.js';
import { decodeAuthToken, resolveRequestAuthContext } from './authMiddleware.js';

/**
 * Centralized Tenant Isolation Middleware
 *
 * Trust model (Step 8.4.1):
 *  - Unauthenticated requests ALWAYS run in platform scope. x-tenant-id, ?shopId= and body tenant ids are ignored,
 *    so an anonymous caller can never read, write, log into or create a tenant database.
 *  - Tenant users get their tenant only from the verified live user record (never from client input).
 *  - Only a verified Super Admin may select a shop, and the selection must name a registered shop.
 * The shared request-scoped auth context is reused by downstream authenticateUser / role guards.
 */

const setPlatformScope = (req) => {
  req.tenantId = null;
  req.tenantDbName = 'platform_master';
  req.tenantFilter = {};
};

const reject = (res, status, code, error) => res.status(status).json({ success: false, code, error });

// Super Admin tenant selection is audited at most once per admin+shop per window (bounded map)
const selectionAudit = new Map();
const SELECTION_AUDIT_WINDOW_MS = 10 * 60 * 1000;
const SELECTION_AUDIT_MAX = 500;

async function auditTenantSelection(req, admin, shopId) {
  const key = `${admin?.id || admin?._id}:${shopId}`;
  const last = selectionAudit.get(key) || 0;
  if (Date.now() - last < SELECTION_AUDIT_WINDOW_MS) return;
  if (selectionAudit.size >= SELECTION_AUDIT_MAX) selectionAudit.delete(selectionAudit.keys().next().value);
  selectionAudit.set(key, Date.now());
  try {
    // Recorded in the platform audit log, never in the selected shop's database
    await tenantStorage.run({ tenantId: null, user: admin, platformScope: true }, () =>
      logActivity(req, 'SUPERADMIN_TENANT_SELECTED', 'Shop', `Super Admin selected shop [${shopId}] (${req.method} ${req.path})`, {
        targetId: shopId,
        userId: admin?.id || admin?._id,
        userName: admin?.name,
        userRole: 'superadmin',
        tenantId: shopId,
      })
    );
  } catch {
    // auditing must never block the request
  }
}

/** Collects every tenant selector a Super Admin request carries (query, header, body). */
function collectSelectors(req) {
  const found = [];
  const add = (source, value) => {
    if (value === undefined || value === null || value === '') return;
    // 'all' is the long-standing platform-wide sentinel used by reporting endpoints: it selects no single shop
    if (typeof value === 'string' && value.trim().toLowerCase() === 'all') return;
    found.push({ source, raw: value });
  };
  add('query.shopId', req.query?.shopId);
  add('header.x-tenant-id', req.headers?.['x-tenant-id']);
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) add('body.tenantId', req.body.tenantId);
  return found;
}

export const attachTenantScope = async (req, res, next) => {
  try {
    // Fast-path health check without touching database
    if (req.path === '/api/health' || req.path === '/health') {
      setPlatformScope(req);
      return tenantStorage.run({ tenantId: null, user: null }, () => next());
    }

    // The registry must be loaded before any tenant database handle can be requested during this request
    await ensureTenantRegistryFresh();

    const decoded = decodeAuthToken(req);
    const rawAuth = req.headers?.authorization || req.headers?.Authorization;
    const hasBearerHeader =
      typeof rawAuth === 'string' &&
      rawAuth.startsWith('Bearer ') &&
      !['', 'null', 'undefined'].includes(rawAuth.slice(7).trim());

    // 1. No credentials: platform scope only. Tenant hints from the client are ignored entirely.
    if (!decoded && !hasBearerHeader) {
      setPlatformScope(req);
      return tenantStorage.run({ tenantId: null, user: null }, () => next());
    }

    // 2. Credentials present: resolve and enforce the live user, session and shop status
    const ctx = await resolveRequestAuthContext(req);
    const isPublicAuthRoute = /^\/(api\/)?auth\/(login|register-shop|forgot-password|reset-password|activate-account|pin-login)/i.test(
      req.originalUrl || req.path || ''
    );

    if (!ctx.verified && ctx.authError && !isPublicAuthRoute) {
      return res.status(ctx.authError.status || 401).json({
        success: false,
        ...(ctx.authError.code ? { code: ctx.authError.code } : {}),
        error: ctx.authError.error || 'Authentication failed.',
      });
    }

    // An unverified credential (for example a bad token sent to the login route) never selects a tenant
    const activeUser = ctx.verified ? ctx.liveUser : null;
    if (!activeUser) {
      setPlatformScope(req);
      return tenantStorage.run({ tenantId: null, user: null }, () => next());
    }

    req.user = activeUser;
    req.admin = activeUser;

    // 3. Super Admin: platform scope, or a validated selection of one registered shop
    if (activeUser.role === 'superadmin') {
      req.isSuperAdmin = true;
      const selectors = collectSelectors(req);
      if (selectors.length === 0) {
        setPlatformScope(req);
        return tenantStorage.run({ tenantId: null, user: activeUser }, () => next());
      }

      const normalized = new Set();
      for (const { raw } of selectors) {
        const id = normalizeTenantId(raw);
        if (!id) return reject(res, 400, 'INVALID_TENANT_ID', 'The selected shop identifier is not valid.');
        normalized.add(id);
      }
      if (normalized.size > 1) {
        return reject(res, 400, 'TENANT_SELECTION_CONFLICT', 'Conflicting shop selectors were supplied.');
      }
      const shop = await resolveRegisteredTenant([...normalized][0]);
      if (!shop) return reject(res, 404, 'TENANT_NOT_FOUND', 'The selected shop does not exist.');

      req.tenantId = shop.shopId;
      req.tenantDbName = getTenantDbName(shop.shopId);
      req.tenantFilter = { tenantId: shop.shopId };
      await auditTenantSelection(req, activeUser, shop.shopId);
      return tenantStorage.run({ tenantId: shop.shopId, user: activeUser }, () => next());
    }

    // 4. Tenant users: the tenant comes only from the verified live user record, never from client input.
    //    resolveRequestAuthContext has already confirmed the shop is registered and active.
    const userTenantId = activeUser.tenantId;
    if (!normalizeTenantId(userTenantId)) {
      return reject(res, 403, 'TENANT_CONTEXT_REQUIRED', 'Forbidden. Your user account is not associated with any active tenant shop.');
    }

    req.tenantId = userTenantId;
    req.tenantDbName = getTenantDbName(userTenantId);
    req.tenantFilter = { tenantId: userTenantId };

    return tenantStorage.run({ tenantId: userTenantId, user: activeUser }, () => next());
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

/**
 * Router guard for tenant-scoped APIs: a Super Admin who has not selected a (registered) shop gets a clear refusal
 * instead of the request running against the platform database or an implicit default shop. Anonymous callers fall
 * through so the authentication guard on each route can answer 401.
 */
export const requireTenantContext = (req, res, next) => {
  if (req.user && !req.tenantId) {
    return res.status(403).json({
      success: false,
      code: 'TENANT_CONTEXT_REQUIRED',
      error: 'Select a shop (shopId) to use this endpoint.',
    });
  }
  return next();
};
