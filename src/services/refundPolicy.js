/**
 * The one refund-approval policy for order cancellation / refund (Step 8.4.5, finding F-1).
 *
 * It existed only inside POST /api/manager/orders/:id/cancel, so POST /api/orders/:id/cancel let the same people cancel
 * (and refund) orders of any value. Both routes now ask this helper, so the rule cannot drift apart again:
 *   - administrators (admin, shopadmin, superadmin) are not limited;
 *   - everyone else who may cancel is limited to the user's configured `maxRefundLimit` (default 2500);
 *   - an order whose total is EXACTLY the limit is allowed; only a larger total is refused.
 * No new limit is introduced: this is the pre-existing manager limit, applied to every cancellation path.
 * (Concurrent cancellations are serialized by the database transaction in orderCancellationService.js; `stockRestored` is not used as a lock.)
 */
import { PERMISSIONS } from '../config/permissions.js';

export const DEFAULT_MANAGER_REFUND_LIMIT = 2500;
const LIMIT_EXEMPT_ROLES = ['admin', 'shopadmin', 'superadmin'];

/**
 * Who may cancel an order: administrators and managers, or any user who was explicitly granted the cancel / refund-approval
 * permission. This is the rule POST /api/orders/:id/cancel always applied; the manager endpoint now uses it too.
 */
export function canCancelOrders(user) {
  const permissions = Array.isArray(user?.permissions) ? user.permissions : [];
  const role = String(user?.role || '').toLowerCase();
  return (
    ['admin', 'shopadmin', 'superadmin', 'manager'].includes(role) ||
    permissions.includes(PERMISSIONS.ORDERS_CANCEL) ||
    permissions.includes(PERMISSIONS.ORDERS_REFUND_APPROVE)
  );
}

// A configured limit is valid when it is a finite, non-negative number (or a plain decimal string). Missing / null means "not
// configured" and uses the default. Anything else is an invalid configuration: it is never silently replaced by the default.
function readConfiguredLimit(raw) {
  if (raw === undefined || raw === null) return { valid: true, value: DEFAULT_MANAGER_REFUND_LIMIT };
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? { valid: true, value: raw } : { valid: false, value: null };
  if (typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw.trim())) return { valid: true, value: Number(raw.trim()) };
  return { valid: false, value: null };
}

export function evaluateRefundLimit(user, orderTotal) {
  const configured = readConfiguredLimit(user?.rawPermissions?.maxRefundLimit);
  const total = Number(orderTotal || 0);
  const exempt = LIMIT_EXEMPT_ROLES.includes(user?.role);
  const invalidLimit = !exempt && !configured.valid;
  return {
    exempt,
    maxRefund: configured.value,
    orderTotal: total,
    invalidLimit,
    denied: !exempt && (!configured.valid || total > configured.value),
  };
}

export const refundLimitMessage = ({ orderTotal, maxRefund, invalidLimit }) =>
  invalidLimit
    ? 'Your refund approval limit is not configured correctly, so this refund cannot be approved. Ask a shop administrator to correct it.'
    : `Order total of ₹${orderTotal} exceeds your manager refund approval limit of ₹${maxRefund}. Super Admin approval is required.`;

export const refundLimitLogDetails = (orderNumber, { orderTotal, maxRefund, invalidLimit }) =>
  invalidLimit
    ? `Refund refused for order ${orderNumber}: the configured refund limit is invalid`
    : `Refund exceeded limit for order ${orderNumber} (₹${orderTotal} > limit ₹${maxRefund})`;
