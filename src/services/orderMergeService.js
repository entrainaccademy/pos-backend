/**
 * Merging orders as ONE database transaction (Step 8.4.5B.1B, findings F-16 and F-17).
 *
 * Before this service the merge route read the target and every source, folded the sources into the target in memory, saved the
 * target, and then saved each source as CANCELLED with scalar fields only. Two concurrency defects followed:
 *   F-16  an add-items on the TARGET between the read and the save made the target save fail (stale document version) after
 *         nothing had been written: a safe 500, retryable.
 *   F-17  an add-items on a SOURCE between the read and the source save was NOT detected (a scalar-only save has no version
 *         check): the source was cancelled with the new items still on it, the target never received them, and their stock stayed
 *         deducted. A silent loss, acknowledged with 200.
 *
 * Now, inside a single MongoDB transaction (one explicit session, sequential operations only), every attempt
 *   1. re-reads the CURRENT stored target and every source (tenant ownership is part of each query),
 *   2. re-validates existence and eligibility of ALL of them,
 *   3. folds the sources into the target, recalculates totals, saves the target,
 *   4. cancels every source and releases their tables, all with the same session.
 * The transaction reads from one snapshot and every order it writes is part of that snapshot, so a concurrent commit on ANY
 * involved order (a source as well as the target) is detected as a write conflict. The driver then aborts and re-runs the callback,
 * and the new attempt reads the committed items, so they are merged and nothing is lost. Either all of it commits or none of it does.
 *
 * Nothing outside the database happens in here (no in-memory cache, no cache file, no realtime event): the callback can run more
 * than once, so those side effects belong to the caller and run only after a confirmed commit.
 *
 * Transactions need a replica set (or a sharded cluster). When they are unavailable the request FAILS (503) before anything is
 * changed; there is no non-transactional fallback. A repeated request after a commit finds the sources already CANCELLED and is
 * refused as ineligible, so it cannot duplicate items, discounts or inventory.
 */
import mongoose from 'mongoose';
import Order from '../models/Order.js';
import RestaurantTable from '../models/RestaurantTable.js';
import { tenantStorage } from '../config/tenantDbManager.js';

export class OrderMergeUnavailableError extends Error {
  constructor() {
    super('Merging orders is temporarily unavailable. No changes were made.');
    this.name = 'OrderMergeUnavailableError';
    this.statusCode = 503;
    this.code = 'ORDER_MERGE_UNAVAILABLE';
  }
}

export class OrderMergeResultUnknownError extends Error {
  constructor() {
    super('The result of this merge could not be confirmed. Check the orders before merging again.');
    this.name = 'OrderMergeResultUnknownError';
    this.statusCode = 503;
    this.code = 'ORDER_MERGE_RESULT_UNKNOWN';
  }
}

const TRANSACTION_OPTIONS = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } };

const isTransactionUnsupported = (err) =>
  err?.code === 20 ||
  /Transaction numbers are only allowed on a replica set member or mongos|does not support transactions|transactions are not supported/i.test(String(err?.message || ''));

const hasLabel = (err, label) => (typeof err?.hasErrorLabel === 'function' ? err.hasErrorLabel(label) : Array.isArray(err?.errorLabels) && err.errorLabels.includes(label));

const orderQuery = (tenantId, ref) => {
  const clean = String(ref || '').trim();
  return mongoose.Types.ObjectId.isValid(clean) ? { tenantId, $or: [{ _id: clean }, { orderNumber: clean }] } : { tenantId, orderNumber: clean };
};

/** The existing merge eligibility rule of the route, unchanged. */
export const mergeIneligibleMessage = (ord) =>
  ord.paymentStatus === 'PAID' || ['COMPLETED', 'CANCELLED', 'REFUNDED'].includes(ord.orderStatus)
    ? `Order ${ord.orderNumber} is already ${ord.paymentStatus === 'PAID' ? 'paid' : ord.orderStatus.toLowerCase()} and cannot be merged.`
    : null;

/**
 * The existing releaseTableForOrder queries, unchanged, but with the transaction's session and WITHOUT swallowing errors: an error
 * must abort the whole merge instead of leaving a half-applied state.
 */
async function releaseTableInSession(order, tenantId, session) {
  const orClauses = [];
  if (order._id) orClauses.push({ currentOrderId: String(order._id) });
  if (order.tableId && mongoose.Types.ObjectId.isValid(String(order.tableId))) orClauses.push({ _id: order.tableId });
  if (order.tableNumber) orClauses.push({ normalizedName: String(order.tableNumber).trim().toLowerCase() });
  if (orClauses.length === 0) return;
  const query = { tenantId, $or: orClauses };

  const matchingTables = await RestaurantTable.find(query).session(session).lean();
  const primaryIds = matchingTables.map((t) => String(t._id));

  await RestaurantTable.updateMany(
    query,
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

  if (primaryIds.length > 0) {
    await RestaurantTable.updateMany(
      { tenantId, mergedWithTableId: { $in: primaryIds } },
      { $set: { status: 'Available', currentOrderId: null, currentOrderNumber: '', occupiedAt: null, mergedWithTableId: null } },
      { session }
    );
  }
}

/**
 * Resolves with one of
 *   { kind: 'merged', targetOrder, sourceOrders }   confirmed commit
 *   { kind: 'target_not_found' }
 *   { kind: 'source_not_found', sourceId }
 *   { kind: 'no_sources' }
 *   { kind: 'ineligible', message }                 nothing was changed
 * Rejects with OrderMergeUnavailableError (no transaction support, nothing changed), OrderMergeResultUnknownError (commit outcome
 * unconfirmed) or the original error (confirmed abort: nothing changed).
 *
 * @param {object} args
 * @param {string} args.tenantId
 * @param {string} args.targetOrderId
 * @param {string[]} args.sourceIds      de-duplicated source references, target excluded
 * @param {object} args.settings         effective tax settings (read before the transaction)
 * @param {(target, sources, settings) => void} args.applyMerge   the route's existing item/KOT/discount fold + totals
 * @param {(source, target) => void} args.markSourceMerged        the route's existing source cancellation fields
 * @param {(source, target) => boolean} args.shouldReleaseTable   the route's existing "different table" rule
 */
export async function mergeOrdersInTransaction({ tenantId, targetOrderId, sourceIds, settings, applyMerge, markSourceMerged, shouldReleaseTable }) {
  const run = () =>
    tenantStorage.run({ tenantId }, () =>
      mongoose.connection.transaction(async (session) => {
        // Every attempt starts from the CURRENT stored orders; nothing from an earlier attempt is reused.
        const targetOrder = await Order.findOne(orderQuery(tenantId, targetOrderId)).session(session);
        if (!targetOrder) return { kind: 'target_not_found' };

        const sourceOrders = [];
        for (const sid of sourceIds) {
          const src = await Order.findOne(orderQuery(tenantId, sid)).session(session);
          if (!src) return { kind: 'source_not_found', sourceId: sid };
          if (String(src._id) === String(targetOrder._id)) continue;
          if (sourceOrders.some((s) => String(s._id) === String(src._id))) continue;
          sourceOrders.push(src);
        }
        if (sourceOrders.length === 0) return { kind: 'no_sources' };

        for (const ord of [targetOrder, ...sourceOrders]) {
          const message = mergeIneligibleMessage(ord);
          if (message) return { kind: 'ineligible', message };
        }

        applyMerge(targetOrder, sourceOrders, settings);
        await targetOrder.save({ session });

        for (const src of sourceOrders) {
          markSourceMerged(src, targetOrder);
          await src.save({ session });
          if (shouldReleaseTable(src, targetOrder)) await releaseTableInSession(src, tenantId, session);
        }
        return { kind: 'merged', targetOrder, sourceOrders };
      }, TRANSACTION_OPTIONS)
    );

  try {
    return await run();
  } catch (err) {
    if (isTransactionUnsupported(err)) {
      console.error('[ORDER_MERGE] Transactions are not available on this database; the request was refused:', err.message);
      throw new OrderMergeUnavailableError();
    }
    if (hasLabel(err, 'UnknownTransactionCommitResult') || hasLabel(err?.cause, 'UnknownTransactionCommitResult')) {
      throw new OrderMergeResultUnknownError();
    }
    throw err;
  }
}
