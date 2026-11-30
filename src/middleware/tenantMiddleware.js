import mongoose from 'mongoose';
import Shop, { memoryShops } from '../models/Shop.js';
import { getTenantDbName, tenantStorage } from '../config/tenantDbManager.js';
import { decodeAuthToken } from './authMiddleware.js';

/**
 * Centralized Tenant Isolation Middleware
 * Enforces strict backend database isolation:
 * Sets req.tenantId, req.tenantDbName, and runs downstream requests
 * inside the tenantStorage AsyncLocalStorage context.
 */
export const attachTenantScope = async (req, res, next) => {
  try {
    let user = req.user;
    if (!user) {
      const decoded = decodeAuthToken(req);
      if (decoded) {
        user = decoded;
        req.user = decoded;
      }
    }

    // 1. Unauthenticated or public requests
    if (!user) {
      const explicitTenant = (req.headers['x-tenant-id'] || req.query.shopId || '').trim();
      const tenantId = explicitTenant || null;
      req.tenantId = tenantId;
      req.tenantDbName = tenantId ? getTenantDbName(tenantId) : 'platform_master';
      req.tenantFilter = tenantId ? { tenantId } : {};

      return tenantStorage.run({ tenantId: req.tenantId, user: null }, () => next());
    }

    // 2. Super Admin: Platform master scope (cross-tenant or optional shop-scoped query)
    if (user.role === 'superadmin') {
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

      return tenantStorage.run({ tenantId: req.tenantId, user }, () => next());
    }

    // 3. Tenant Users (Shop Admin, Manager, Cashier, Waiter, Kitchen, etc.)
    // STRICT RULE: Strictly use req.user.tenantId from authenticated session.
    // Client-supplied tenantId parameters are strictly ignored.
    const userTenantId = user.tenantId;
    if (!userTenantId) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Your user account is not associated with any active tenant shop.',
      });
    }

    req.tenantId = userTenantId;
    req.tenantDbName = user.databaseName || getTenantDbName(userTenantId);
    req.tenantFilter = { tenantId: userTenantId };

    // 4. Verify shop status: If shop is deactivated by platform admin, reject request
    let shopRecord = null;
    if (mongoose.connection.readyState === 1) {
      shopRecord = await Shop.findOne({ shopId: userTenantId });
    } else {
      shopRecord = memoryShops.find((s) => s.shopId === userTenantId);
    }

    if (shopRecord && shopRecord.status === 'inactive') {
      return res.status(403).json({
        success: false,
        error: `Access Denied. Shop [${shopRecord.name || userTenantId}] has been deactivated by platform administration.`,
      });
    }

    return tenantStorage.run({ tenantId: req.tenantId, user }, () => next());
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
