import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

const activityLogSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      default: null, // null for platform events, string for shop tenant
    },
    userId: {
      type: String,
      default: 'system',
    },
    userName: {
      type: String,
      required: true,
      default: 'System User',
    },
    userRole: {
      type: String,
      enum: [
        'superadmin',
        'shopadmin',
        'admin',
        'manager',
        'cashier',
        'waiter',
        'kitchen',
        'accountant',
        'inventory',
        'storekeeper',
        'staff',
        'system',
      ],
      default: 'system',
    },
    action: {
      type: String,
      required: true,
      // e.g., 'USER_CREATED', 'USER_UPDATED', 'USER_STATUS_CHANGED', 'PASSWORD_RESET',
      // 'PRICE_CHANGED', 'STOCK_ADJUSTED', 'DISCOUNT_APPROVED', 'ORDER_REFUNDED',
      // 'ORDER_CANCELLED', 'SETTINGS_UPDATED', 'LOGIN_SUCCESS', 'LOGIN_FAILED'
    },
    resource: {
      type: String,
      required: true,
      // e.g., 'User', 'Product', 'Order', 'Setting', 'Shift'
    },
    targetId: {
      type: String,
      default: '',
    },
    targetName: {
      type: String,
      default: '',
    },
    details: {
      type: String,
      default: '',
      // Detailed summary of changes (passwords, PINs, and tokens are STRICTLY sanitized)
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    ipAddress: {
      type: String,
      default: '127.0.0.1',
    },
    outcome: {
      type: String,
      enum: ['SUCCESS', 'FAILURE', 'DENIED'],
      default: 'SUCCESS',
    },
  },
  {
    timestamps: true,
  }
);

activityLogSchema.index({ createdAt: -1 });
activityLogSchema.index({ tenantId: 1, createdAt: -1 });
activityLogSchema.index({ tenantId: 1, action: 1, createdAt: -1 });
activityLogSchema.index({ tenantId: 1, userId: 1, createdAt: -1 });

export { activityLogSchema };
const ActivityLog = createTenantModelProxy('ActivityLog', activityLogSchema, { allowPlatformScope: true });

// In-memory fallback for activity logs when offline
export const memoryActivityLogs = [];

/**
 * Audit log recorder helper. Strictly strips out passwords, PINs, and tokens.
 */
export async function logActivity(req, action, resource, details, options = {}) {
  try {
    const user = req?.user || req?.admin || {};
    const tenantId = req?.tenantId || user?.tenantId || options.tenantId || null;
    const ipAddress =
      req?.ip ||
      req?.headers?.['x-forwarded-for'] ||
      req?.socket?.remoteAddress ||
      '127.0.0.1';

    // Sanitize any metadata so sensitive fields never get persisted
    const sanitizedMetadata = { ...(options.metadata || {}) };
    delete sanitizedMetadata.password;
    delete sanitizedMetadata.token;
    delete sanitizedMetadata.pin;
    delete sanitizedMetadata.currentPassword;
    delete sanitizedMetadata.newPassword;

    const logEntry = {
      tenantId: tenantId ? String(tenantId) : null,
      userId: String(user.id || user._id || options.userId || 'system'),
      userName: String(user.name || options.userName || 'System User'),
      userRole: String(user.role || options.userRole || 'system'),
      action: String(action),
      resource: String(resource),
      targetId: String(options.targetId || ''),
      targetName: String(options.targetName || ''),
      details: String(details || ''),
      metadata: sanitizedMetadata,
      ipAddress: String(ipAddress),
      outcome: options.outcome || 'SUCCESS',
      createdAt: new Date(),
    };

    if (mongoose.connection.readyState === 1) {
      // `options.session` makes the record part of the caller's transaction (it commits or rolls back with it)
      if (options.session) await ActivityLog.create([logEntry], { session: options.session });
      else await ActivityLog.create(logEntry);
    } else {
      memoryActivityLogs.unshift({
        _id: `act_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        ...logEntry,
      });
      if (memoryActivityLogs.length > 200) {
        memoryActivityLogs.pop();
      }
    }
  } catch (err) {
    // `options.strict` (used for records that must commit together with a financial operation) never swallows the failure
    if (options.strict) throw err;
    console.warn('[AUDIT_LOG_ERROR] Could not write activity log:', err.message);
  }
}

export default ActivityLog;
