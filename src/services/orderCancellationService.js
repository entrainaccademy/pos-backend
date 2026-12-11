/**
 * Order cancellation as ONE database transaction (Step 8.4.5, finding D1-D3).
 *
 * Both POST /api/orders/:id/cancel and POST /api/manager/orders/:id/cancel use this service, so the financial behaviour
 * cannot drift apart. Inside a single MongoDB transaction (one explicit session, sequential operations only) it
 *   1. re-reads the order and re-checks its eligibility and tenant ownership,
 *   2. applies the refund-limit policy,
 *   3. restores inventory (stock, stock history, inventory ledger, per-movement restored quantities),
 *   4. marks the order CANCELLED (and its payment CANCELLED), and saves it,
 *   5. releases only the tables owned by this order,
 *   6. writes the success audit record (strict: a failure aborts everything).
 * Either all of that commits or none of it does. There is no persistent "claim" and no lock to leave behind: a crash, an
 * error or a database interruption before the commit leaves the order exactly as it was and it can simply be cancelled again;
 * `stockRestored` keeps its original meaning (inventory restoration is complete) and is written only by the committed result.
 *
 * Nothing outside the database happens in here (no in-memory state, no file cache, no realtime event): the callback may be
 * retried by the driver after a transient error, so those side effects belong to the caller and run only after a confirmed commit.
 *
 * Transactions need a replica set (or a sharded cluster). When they are unavailable the cancellation FAILS (503); it never
 * falls back to an unprotected, non-transactional cancellation.
 */
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import Order from '../models/Order.js';
import RestaurantTable from '../models/RestaurantTable.js';
import ActivityLog, { logActivity } from '../models/ActivityLog.js';
import { tenantStorage } from '../config/tenantDbManager.js';
import { restoreOrderStock } from './inventoryService.js';
import { evaluateRefundLimit, refundLimitLogDetails } from './refundPolicy.js';

export class CancellationUnavailableError extends Error {
  constructor() {
    super('Order cancellation is temporarily unavailable. No changes were made.');
    this.name = 'CancellationUnavailableError';
    this.statusCode = 503;
    this.code = 'CANCELLATION_UNAVAILABLE';
  }
}

export class CancellationResultUnknownError extends Error {
  constructor() {
    super('The result of this cancellation could not be confirmed. Check the order status before trying again.');
    this.name = 'CancellationResultUnknownError';
    this.statusCode = 503;
    this.code = 'CANCELLATION_RESULT_UNKNOWN';
  }
}

const TRANSACTION_OPTIONS = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } };

const isTransactionUnsupported = (err) =>
  err?.code === 20 ||
  /Transaction numbers are only allowed on a replica set member or mongos|does not support transactions|transactions are not supported/i.test(String(err?.message || ''));

const hasLabel = (err, label) => (typeof err?.hasErrorLabel === 'function' ? err.hasErrorLabel(label) : Array.isArray(err?.errorLabels) && err.errorLabels.includes(label));

/**
 * Releases ONLY the tables currently owned by this order (the table's `currentOrderId` is this order), plus the merged-child
 * tables of those tables. A table that merely carries this order's table id or name in its history, or that is now occupied by a
 * different order, is never touched. Runs in the caller's transaction.
 */
export async function releaseTablesOwnedByOrder(order, tenantId, session) {
  if (!order?._id) return [];
  const ownerId = String(order._id);
  const owned = await RestaurantTable.find({ tenantId, currentOrderId: ownerId }, null, { session }).lean();
  if (owned.length === 0) return [];
  const ownedIds = owned.map((t) => String(t._id));
  await RestaurantTable.updateMany(
    { tenantId, currentOrderId: ownerId },
    {
      $set: {
        status: 'Available',
        currentOrderId: null,
        currentOrderNumber: '',
        occupiedAt: null,
        isMergedPrimary: false,
        mergedTableIds: [],
        mergedTableNames: [],
        mergedWithTableId: null,
        mergedAt: null,
      },
    },
    { session }
  );
  await RestaurantTable.updateMany(
    { tenantId, mergedWithTableId: { $in: ownedIds } },
    { $set: { status: 'Available', currentOrderId: null, currentOrderNumber: '', occupiedAt: null, mergedWithTableId: null } },
    { session }
  );
  return ownedIds;
}

const orderQuery = (tenantId, ref) => {
  const clean = String(ref || '').trim();
  return mongoose.Types.ObjectId.isValid(clean) ? { tenantId, $or: [{ _id: clean }, { orderNumber: clean }] } : { tenantId, orderNumber: clean };
};

/**
 * Cancels one order. Resolves with one of:
 *   { kind: 'cancelled', order, restoration, requestId }   confirmed commit
 *   { kind: 'already' }       the order was already cancelled / its inventory already restored (nothing was changed by this request)
 *   { kind: 'not_found' }
 *   { kind: 'limit_denied', limit }   refused by the refund policy; nothing was changed
 * Rejects with CancellationUnavailableError (no transaction support, nothing changed), CancellationResultUnknownError (the
 * commit outcome could not be confirmed) or the original error (confirmed abort: nothing changed).
 *
 * @param {object} args
 * @param {object} args.req            the request (actor, tenant and IP for the audit record)
 * @param {string} args.tenantId       the verified tenant
 * @param {string} args.orderRef       order id or order number
 * @param {string} args.reason
 * @param {(order: object) => void} args.applyNote   writes the cancellation note on the order (the routes keep their own field)
 */
export async function cancelOrderInTransaction({ req, tenantId, orderRef, reason, applyNote }) {
  const requestId = crypto.randomUUID();
  const actorName = req.user?.name || 'Manager';
  let lastOrderNumber = '';

  const run = () =>
    tenantStorage.run({ tenantId }, () =>
      mongoose.connection.transaction(async (session) => {
        // Every attempt starts from the CURRENT stored order; nothing from an earlier attempt is reused.
        const order = await Order.findOne(orderQuery(tenantId, orderRef)).session(session);
        if (!order) return { kind: 'not_found' };
        lastOrderNumber = order.orderNumber;

        if (order.orderStatus === 'CANCELLED' || order.paymentStatus === 'CANCELLED' || order.stockRestored) {
          return { kind: 'already', orderNumber: order.orderNumber };
        }

        const limit = evaluateRefundLimit(req.user, order.total);
        if (limit.denied) return { kind: 'limit_denied', limit, order: { _id: order._id, orderNumber: order.orderNumber } };

        const restoration = await restoreOrderStock({
          order,
          tenantId,
          refundItems: null,
          staffName: actorName,
          reason,
          transactionType: 'Order Cancellation',
          session,
        });

        order.paymentStatus = 'CANCELLED';
        order.orderStatus = 'CANCELLED';
        applyNote?.(order);
        await order.save({ session });

        await releaseTablesOwnedByOrder(order, tenantId, session);

        await logActivity(req, 'ORDER_CANCELLED', 'Order', `Order ${order.orderNumber} cancelled & refunded (₹${limit.orderTotal}). Reason: ${reason}`, {
          targetId: String(order._id || order.orderNumber),
          targetName: order.orderNumber,
          metadata: {
            orderTotal: limit.orderTotal,
            reason,
            refundedBy: req.user?.name,
            restoredMovements: restoration.restoredMovements,
            cancellationRequestId: requestId,
          },
          session,
          strict: true,
        });

        return { kind: 'cancelled', order, restoration, requestId };
      }, TRANSACTION_OPTIONS)
    );

  let result;
  try {
    result = await run();
  } catch (err) {
    if (isTransactionUnsupported(err)) {
      console.error('[ORDER_CANCEL] Transactions are not available on this database; the cancellation was refused:', err.message);
      throw new CancellationUnavailableError();
    }
    // The driver may wrap the labelled commit error (for example in a server-selection error after repeated commit retries)
    if (hasLabel(err, 'UnknownTransactionCommitResult') || hasLabel(err?.cause, 'UnknownTransactionCommitResult')) {
      // The commit may or may not have been applied. Never assume it was rolled back and never repeat the cancellation blindly:
      // the success audit record carries this request's id and commits atomically with the cancellation, so it settles the question.
      const settled = await tenantStorage
        .run({ tenantId }, async () => {
          const audit = await ActivityLog.findOne({ action: 'ORDER_CANCELLED', targetName: lastOrderNumber, 'metadata.cancellationRequestId': requestId }).lean();
          if (!audit) return null;
          const order = await Order.findOne(orderQuery(tenantId, lastOrderNumber));
          return order ? { kind: 'cancelled', order, restoration: { restoredMovements: audit.metadata?.restoredMovements || [] }, requestId } : null;
        })
        .catch(() => null);
      if (settled) return settled;
      throw new CancellationResultUnknownError();
    }
    throw err;
  }

  if (result.kind === 'limit_denied') {
    // Best-effort denial audit, written after the (read-only) transaction. If the database is unavailable the record can be
    // lost, but the refund stays refused either way.
    await tenantStorage.run({ tenantId }, () =>
      logActivity(req, 'REFUND_REJECTED_LIMIT', 'Order', refundLimitLogDetails(result.order.orderNumber, result.limit), {
        targetId: String(result.order._id || result.order.orderNumber),
        targetName: result.order.orderNumber,
        outcome: 'DENIED',
        metadata: { orderTotal: result.limit.orderTotal, maxRefund: result.limit.maxRefund, invalidLimit: result.limit.invalidLimit },
      })
    );
  }
  return result;
}
