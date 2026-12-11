/**
 * Adding items to an open order as ONE database transaction (Step 8.4.5B.1, finding F-8).
 *
 * Before this service the add-items route loaded the order, deducted stock (independent atomic updates), then saved the order. When
 * two requests raced, the loser's save failed (stale document version) AFTER its stock had been deducted, and nothing gave the
 * stock back: the inventory lost the units of every failed request.
 *
 * Now, inside a single MongoDB transaction (one explicit session, sequential operations only), every attempt
 *   1. re-reads the CURRENT stored order and re-checks its eligibility (tenant ownership is part of the query),
 *   2. validates and deducts stock (stock, stock history and inventory ledger, all with the same session),
 *   3. appends the items, the KOT record (sequence taken from the freshly read order) and recalculates the totals,
 *   4. saves the order.
 * Either all of that commits or none of it does. A transient conflict (two requests touching the same order or product) makes the
 * driver abort and re-run the callback; every attempt starts again from freshly read state and nothing from an earlier attempt
 * survives, so no deduction or KOT record can be duplicated. A failure of any kind aborts the transaction, so there is no manual
 * stock compensation for work that was already rolled back.
 *
 * Nothing outside the database happens in here (no in-memory state, no cache file, no realtime event): the callback can run more
 * than once, so those side effects belong to the caller and run only after a confirmed commit.
 *
 * Transactions need a replica set (or a sharded cluster). When they are unavailable the request FAILS (503) before anything is
 * changed; it never falls back to the old non-transactional path.
 *
 * Commit uncertainty: when the commit outcome cannot be confirmed, the service reports it (503 ADD_ITEMS_RESULT_UNKNOWN). Add-items
 * has no durable per-request marker (that would need a schema change), so it cannot look the outcome up, never retries on its own and
 * never treats another request's update as evidence.
 */
import mongoose from 'mongoose';
import Order from '../models/Order.js';
import { tenantStorage } from '../config/tenantDbManager.js';
import { validateAndDeductOrderStock, InsufficientStockError, InventoryValidationError } from './inventoryService.js';

export class AddItemsUnavailableError extends Error {
  constructor() {
    super('Adding items is temporarily unavailable. No changes were made.');
    this.name = 'AddItemsUnavailableError';
    this.statusCode = 503;
    this.code = 'ADD_ITEMS_UNAVAILABLE';
  }
}

export class AddItemsResultUnknownError extends Error {
  constructor() {
    super('The result of this request could not be confirmed. Check the order before adding the items again.');
    this.name = 'AddItemsResultUnknownError';
    this.statusCode = 503;
    this.code = 'ADD_ITEMS_RESULT_UNKNOWN';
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

/** The existing eligibility rule of the add-items route, unchanged. */
export const addItemsIneligibleMessage = (order) =>
  order.paymentStatus === 'PAID' || ['COMPLETED', 'CANCELLED', 'REFUNDED'].includes(order.orderStatus)
    ? `Cannot add items to order ${order.orderNumber} because it is already ${String(order.orderStatus || '').toLowerCase()}.`
    : null;

/**
 * Resolves with one of
 *   { kind: 'added', order, newKot, stockResult }   confirmed commit
 *   { kind: 'not_found' }
 *   { kind: 'ineligible', message }                 nothing was changed
 *   { kind: 'stock_error', error }                  insufficient stock / invalid item; the transaction was aborted, nothing was changed
 * Rejects with AddItemsUnavailableError (no transaction support, nothing changed), AddItemsResultUnknownError (commit outcome
 * unconfirmed) or the original error (confirmed abort: nothing changed).
 *
 * @param {object} args
 * @param {string} args.tenantId    the verified tenant
 * @param {string} args.orderRef    order id or order number
 * @param {object[]} args.items     sanitized items to add
 * @param {string} args.kitchenNotes
 * @param {string} args.addedBy
 * @param {object} args.settings    effective tax settings (read before the transaction)
 * @param {(order, items, notes, addedBy, stockResult, settings) => object} args.applyAdded  the route's existing merge + KOT + totals function
 */
export async function addItemsInTransaction({ tenantId, orderRef, items, kitchenNotes, addedBy, settings, applyAdded }) {
  const run = () =>
    tenantStorage.run({ tenantId }, () =>
      mongoose.connection.transaction(async (session) => {
        // Every attempt starts from the CURRENT stored order; nothing from an earlier attempt is reused.
        const order = await Order.findOne(orderQuery(tenantId, orderRef)).session(session);
        if (!order) return { kind: 'not_found' };
        const ineligible = addItemsIneligibleMessage(order);
        if (ineligible) return { kind: 'ineligible', message: ineligible };

        // Throws (and so aborts everything) on insufficient stock or an invalid item.
        const stockResult = await validateAndDeductOrderStock({
          items,
          tenantId,
          orderId: order._id,
          orderNumber: order.orderNumber,
          staffName: addedBy,
          session,
        });

        const newKot = applyAdded(order, items, kitchenNotes, addedBy, stockResult, settings);
        await order.save({ session });
        return { kind: 'added', order, newKot, stockResult };
      }, TRANSACTION_OPTIONS)
    );

  try {
    return await run();
  } catch (err) {
    if (isTransactionUnsupported(err)) {
      console.error('[ORDER_ADD_ITEMS] Transactions are not available on this database; the request was refused:', err.message);
      throw new AddItemsUnavailableError();
    }
    if (hasLabel(err, 'UnknownTransactionCommitResult') || hasLabel(err?.cause, 'UnknownTransactionCommitResult')) {
      throw new AddItemsResultUnknownError();
    }
    if (err instanceof InsufficientStockError || err instanceof InventoryValidationError || err?.statusCode === 400) {
      return { kind: 'stock_error', error: err };
    }
    throw err;
  }
}
