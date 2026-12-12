import express from 'express';
import { requireTenantContext } from '../middleware/tenantMiddleware.js';
import mongoose from 'mongoose';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Order from '../models/Order.js';
import RestaurantTable from '../models/RestaurantTable.js';
import { getDataDir } from '../config/paths.js';
import { getEffectiveSettings } from './settingRoutes.js';
import { deductStockForOrder } from './productRoutes.js';
import { authenticateUser, decodeAuthToken, requirePermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import { logActivity } from '../models/ActivityLog.js';
import { canCancelOrders, evaluateRefundLimit, refundLimitLogDetails, refundLimitMessage } from '../services/refundPolicy.js';
import { cancelOrderInTransaction, CancellationResultUnknownError, CancellationUnavailableError } from '../services/orderCancellationService.js';
import { tenantStorage } from '../config/tenantDbManager.js';
import { addItemsInTransaction, AddItemsResultUnknownError, AddItemsUnavailableError } from '../services/orderAddItemsService.js';
import { mergeOrdersInTransaction, OrderMergeResultUnknownError, OrderMergeUnavailableError } from '../services/orderMergeService.js';
import {
  validateAndDeductOrderStock,
  restoreOrderStock,
  InsufficientStockError,
  InventoryValidationError,
} from '../services/inventoryService.js';
import {
  SOCKET_EVENTS,
  emitToTenant,
  serializeRealtimeOrder,
  serializeRealtimeTable,
} from '../realtime/socketServer.js';

const router = express.Router();
router.use(requireTenantContext);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = getDataDir();
const ORDERS_CACHE_FILE = path.join(DATA_DIR, 'orders_cache.json');

// Persistent and memory order store
export const memoryOrders = [];
let memoryOrderSeq = 0;

function ensureDataDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  } catch (err) {
    console.warn('[ORDER_CACHE] Failed to ensure data directory:', err.message);
  }
}

export function saveOrdersToDisk() {
  try {
    ensureDataDir();
    fs.writeFileSync(ORDERS_CACHE_FILE, JSON.stringify(memoryOrders.slice(0, 500), null, 2), 'utf-8');
  } catch (err) {
    console.warn('[ORDER_CACHE] Failed to save orders to disk:', err.message);
  }
}

export function loadOrdersFromDisk() {
  try {
    ensureDataDir();
    if (fs.existsSync(ORDERS_CACHE_FILE)) {
      const raw = fs.readFileSync(ORDERS_CACHE_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        memoryOrders.length = 0;
        memoryOrders.push(...parsed);
        memoryOrderSeq = memoryOrders.length;
        console.log(`[ORDER_CACHE] Loaded ${memoryOrders.length} orders from disk cache.`);
        return;
      }
    }
  } catch (err) {
    console.warn('[ORDER_CACHE] Error loading orders from disk:', err.message);
  }
}

// Immediately load disk cache on module initialization
loadOrdersFromDisk();

// POST /api/orders - Create an order after cashier confirms payment
async function releaseTableForOrder(order, tenantId) {
  if (!order || mongoose.connection.readyState !== 1) return;
  try {
    const query = { tenantId };
    const orClauses = [];
    if (order._id) orClauses.push({ currentOrderId: String(order._id) });
    if (order.tableId && mongoose.Types.ObjectId.isValid(String(order.tableId))) {
      orClauses.push({ _id: order.tableId });
    }
    if (order.tableNumber) {
      orClauses.push({ normalizedName: String(order.tableNumber).trim().toLowerCase() });
    }
    if (orClauses.length === 0) return;
    query.$or = orClauses;

    const matchingTables = await RestaurantTable.find(query).lean();
    const primaryIds = matchingTables.map((t) => String(t._id));

    await RestaurantTable.updateMany(query, {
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
    });

    if (primaryIds.length > 0) {
      await RestaurantTable.updateMany(
        { tenantId, mergedWithTableId: { $in: primaryIds } },
        {
          $set: {
            status: 'Available',
            currentOrderId: null,
            currentOrderNumber: '',
            occupiedAt: null,
            mergedWithTableId: null,
          },
        }
      );
    }
  } catch (err) {
    console.warn('[TABLE_RELEASE] Could not release table for order:', err.message);
  }
}

function recalculateOrderTotals(order, settings) {
  const gstEnabled = settings.gstEnabled !== false;
  const gstRate = Number(settings.gstRate ?? 5);
  const taxPricingType = settings.taxPricingType || 'exclusive';

  const subtotal = (order.items || []).reduce(
    (sum, it) => sum + Number(it.price || 0) * Number(it.quantity || 1),
    0
  );
  let discount = Number(order.discount || 0);
  if (Number(order.discountPercent || 0) > 0) {
    discount = (subtotal * Number(order.discountPercent)) / 100;
  }
  discount = Math.min(subtotal, Math.max(0, discount));
  const taxable = Math.max(0, subtotal - discount);

  let tax = 0;
  let total = taxable;
  if (gstEnabled && gstRate > 0) {
    if (taxPricingType === 'inclusive') {
      const baseAmount = taxable / (1 + gstRate / 100);
      tax = Math.round((taxable - baseAmount) * 100) / 100;
      total = Math.round(taxable);
    } else {
      tax = Math.round(taxable * (gstRate / 100) * 100) / 100;
      total = Math.round(taxable + tax);
    }
  } else {
    total = Math.round(taxable);
  }

  order.subtotal = Math.round(subtotal * 100) / 100;
  order.discount = Math.round(discount * 100) / 100;
  order.tax = tax;
  order.taxRate = gstEnabled ? gstRate : 0;
  order.taxPricingType = taxPricingType;
  order.gstEnabled = gstEnabled;
  order.total = total;
}

function buildSanitizedItems(rawItems) {
  const sanitized = [];
  let calculatedSubtotal = 0;

  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i];
    if (!it.name || typeof it.name !== 'string') {
      return { error: `Item at index ${i} is missing a valid name.` };
    }

    const itemPrice = Number(it.price);
    const itemQty = Number(it.quantity);

    if (isNaN(itemPrice) || itemPrice < 0) {
      return { error: `Item "${it.name}" has an invalid price: ${it.price}.` };
    }

    if (isNaN(itemQty) || itemQty < 1 || !Number.isInteger(itemQty)) {
      return { error: `Item "${it.name}" quantity must be an integer >= 1. Received: ${it.quantity}.` };
    }

    const lineTotal = itemPrice * itemQty;
    calculatedSubtotal += lineTotal;

    sanitized.push({
      product: it.product || undefined,
      recipeId: it.recipeId || undefined,
      itemType: it.itemType || (it.recipeId ? 'recipe' : 'product'),
      name: it.name.trim(),
      variantId: it.variantId ? String(it.variantId).trim() : '',
      variantName: it.variantName ? String(it.variantName).trim() : '',
      variantSku: it.variantSku ? String(it.variantSku).trim() : '',
      variant: it.variant ? String(it.variant).trim() : (it.variantName ? String(it.variantName).trim() : ''),
      category: it.category ? String(it.category).trim() : undefined,
      price: itemPrice,
      quantity: itemQty,
      total: lineTotal,
      notes: it.notes ? String(it.notes).trim() : '',
    });
  }

  return { items: sanitized, subtotal: calculatedSubtotal };
}

router.post('/', authenticateUser, async (req, res, next) => {
  try {
    const {
      serviceType,
      tableId,
      tableNumber,
      items,
      cartItems,
      subtotal,
      discount = 0,
      discountPercent = 0,
      tax,
      total,
      paymentMethod,
      cashTendered,
      changeDue,
      kitchenNotes,
      idempotencyKey,
    } = req.body;

    const callerRole = String(req.user?.role || '').toLowerCase();
    const isWaiterKOT =
      callerRole === 'waiter' &&
      serviceType === 'Dine in' &&
      paymentMethod === 'Pending';

    if (callerRole !== 'cashier' && !isWaiterKOT) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Cashier accounts are allowed to create Counter POS orders.',
      });
    }

    // 1. Validate serviceType
    if (!serviceType || !['Takeaway', 'Dine in'].includes(serviceType)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid serviceType. Must be either "Takeaway" or "Dine in".',
      });
    }

    // 2. Validate items array (support items or cartItems)
    const rawItems = Array.isArray(items) ? items : (Array.isArray(cartItems) ? cartItems : []);
    if (rawItems.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Order must contain at least one item.',
      });
    }

    // Validate each item
    const sanitizedItems = [];
    let calculatedSubtotal = 0;

    for (let i = 0; i < rawItems.length; i++) {
      const it = rawItems[i];
      if (!it.name || typeof it.name !== 'string') {
        return res.status(400).json({
          success: false,
          error: `Item at index ${i} is missing a valid name.`,
        });
      }

      const itemPrice = Number(it.price);
      const itemQty = Number(it.quantity);

      if (isNaN(itemPrice) || itemPrice < 0) {
        return res.status(400).json({
          success: false,
          error: `Item "${it.name}" has an invalid price: ${it.price}.`,
        });
      }

      if (isNaN(itemQty) || itemQty < 1 || !Number.isInteger(itemQty)) {
        return res.status(400).json({
          success: false,
          error: `Item "${it.name}" quantity must be an integer >= 1. Received: ${it.quantity}.`,
        });
      }

      const lineTotal = itemPrice * itemQty;
      calculatedSubtotal += lineTotal;

      sanitizedItems.push({
        product: it.product || undefined,
        recipeId: it.recipeId || undefined,
        itemType: it.itemType || (it.recipeId ? 'recipe' : 'product'),
        name: it.name.trim(),
        variantId: it.variantId ? String(it.variantId).trim() : '',
        variantName: it.variantName ? String(it.variantName).trim() : '',
        variantSku: it.variantSku ? String(it.variantSku).trim() : '',
        variant: it.variant ? String(it.variant).trim() : (it.variantName ? String(it.variantName).trim() : ''),
        category: it.category ? String(it.category).trim() : undefined,
        price: itemPrice,
        quantity: itemQty,
        total: lineTotal,
        notes: it.notes ? String(it.notes).trim() : '',
      });
    }

    // 3. Validate paymentMethod (UPI, Cash, Card, or Pending for table-based KOT)
    if (!paymentMethod || !['UPI', 'Cash', 'Card', 'Pending'].includes(paymentMethod)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid paymentMethod. Allowed methods are "UPI", "Cash", "Card", or "Pending".',
      });
    }

    // 4. Derive tenant scope strictly from authenticated user & load store settings
    const authUser = req.user;
    const orderTenantId = authUser?.tenantId;

    const settings = await getEffectiveSettings(orderTenantId);
    const isTableOrderingEnabled = Boolean(settings.enableTableBasedOrdering);
    let resolvedTableId = tableId ? String(tableId).trim() : null;
    let resolvedTableName = tableNumber ? String(tableNumber).trim() : null;

    // Validate table assignment when table-based ordering is ON or dine-in tableId is supplied
    let matchedTableDoc = null;
    if (mongoose.connection.readyState === 1 && (isTableOrderingEnabled || (serviceType === 'Dine in' && (resolvedTableId || resolvedTableName)))) {
      if (isTableOrderingEnabled && !resolvedTableId && !resolvedTableName) {
        return res.status(400).json({
          success: false,
          error: 'Please select an active table before confirming the order.',
        });
      }

      if (resolvedTableId || resolvedTableName) {
        await tenantStorage.run({ tenantId: orderTenantId }, async () => {
          const tableOr = [];
          if (resolvedTableId && mongoose.Types.ObjectId.isValid(resolvedTableId)) {
            tableOr.push({ _id: resolvedTableId });
          }
          if (resolvedTableName) {
            tableOr.push({ normalizedName: resolvedTableName.toLowerCase() });
          }
          if (tableOr.length > 0) {
            matchedTableDoc = await RestaurantTable.findOne({ tenantId: orderTenantId, $or: tableOr });
          }

          if (matchedTableDoc) {
            if (!matchedTableDoc.isActive) {
              throw new InventoryValidationError(
                `Table "${matchedTableDoc.name}" is inactive and cannot be selected.`,
                400
              );
            }
            if (matchedTableDoc.mergedWithTableId) {
              throw new InventoryValidationError(
                `Table "${matchedTableDoc.name}" is currently merged with another primary table. Please select the primary combined table.`,
                400
              );
            }
            if (matchedTableDoc.status === 'Reserved') {
              throw new InventoryValidationError(
                `Table "${matchedTableDoc.name}" is currently reserved and cannot be assigned.`,
                409
              );
            }
            const existingTableOrder = await Order.findOne({
              tenantId: orderTenantId,
              serviceType: 'Dine in',
              $or: [
                { tableId: String(matchedTableDoc._id) },
                { tableNumber: matchedTableDoc.name },
              ],
              orderStatus: { $nin: ['COMPLETED', 'CANCELLED', 'REFUNDED'] },
              paymentStatus: 'PENDING',
            }).lean();

            if (existingTableOrder) {
              throw new InventoryValidationError(
                `Table "${matchedTableDoc.name}" is currently occupied by order ${existingTableOrder.orderNumber}.`,
                409
              );
            }

            resolvedTableId = String(matchedTableDoc._id);
            resolvedTableName = matchedTableDoc.name;
          } else if (isTableOrderingEnabled || serviceType === 'Dine in') {
            throw new InventoryValidationError(
              'Selected restaurant table was not found or is not available.',
              400
            );
          }
        }).catch((tblErr) => {
          if (tblErr instanceof InventoryValidationError) {
            throw tblErr;
          }
          throw tblErr;
        });
      }
    }
    const gstEnabled = settings.gstEnabled !== false;
    const gstRate = Number(settings.gstRate ?? 5);
    const taxPricingType = settings.taxPricingType || 'exclusive';
    const billingDetails = {
      businessName: settings.businessName || 'NexPOS',
      address: settings.address || '',
      phone: settings.phone || '',
      gstin: settings.gstin || '',
      receiptFooter: settings.receiptFooter || '',
      paperSize: settings.paperSize || '80mm',
    };

    // Calculate / verify financials
    const validatedSubtotal = Number(subtotal) || calculatedSubtotal;
    const validatedDiscount = Math.min(Number(discount) || 0, validatedSubtotal);
    const taxable = Math.max(0, validatedSubtotal - validatedDiscount);

    let calculatedTax = 0;
    let expectedTotal = taxable;

    if (gstEnabled && gstRate > 0) {
      if (taxPricingType === 'inclusive') {
        // Item price includes GST: Tax = Taxable - (Taxable / (1 + Rate))
        const baseAmount = taxable / (1 + gstRate / 100);
        calculatedTax = Math.round((taxable - baseAmount) * 100) / 100;
        expectedTotal = taxable;
      } else {
        // Exclusive: Tax = Taxable * Rate
        calculatedTax = Math.round(taxable * (gstRate / 100) * 100) / 100;
        expectedTotal = Math.round((taxable + calculatedTax) * 100) / 100;
      }
    }

    const validatedTax = tax !== undefined ? Number(tax) : calculatedTax;
    const validatedTotal = total !== undefined ? Math.round(Number(total)) : Math.round(expectedTotal);

    // 5. If MongoDB is connected, save to MongoDB
    if (mongoose.connection.readyState === 1) {
      return await tenantStorage.run({ tenantId: orderTenantId }, async () => {
        const cleanIdempotencyKey = idempotencyKey ? String(idempotencyKey).trim() : '';
        if (cleanIdempotencyKey) {
          const existingOrder = await Order.findOne({
            tenantId: orderTenantId,
            idempotencyKey: cleanIdempotencyKey,
          });
          if (existingOrder) {
            return res.status(200).json({
              success: true,
              duplicate: true,
              source: 'mongodb',
              message: 'Order already processed (duplicate submission prevented)',
              data: existingOrder,
            });
          }
        }

        const { orderNumber, pickupToken } = await Order.generateNextIdentifiers(orderTenantId);
        const orderObjectId = new mongoose.Types.ObjectId();

        let stockResult = { deductedMovements: [], transactions: [] };
        try {
          stockResult = await validateAndDeductOrderStock({
            items: sanitizedItems,
            tenantId: orderTenantId,
            orderId: orderObjectId,
            orderNumber,
            staffName: authUser?.name || authUser?.email || 'Cashier',
          });
        } catch (stockErr) {
          if (
            stockErr instanceof InsufficientStockError ||
            stockErr instanceof InventoryValidationError ||
            stockErr.statusCode === 400
          ) {
            return res.status(400).json({
              success: false,
              error: stockErr.message,
              shortages: stockErr.shortages || [],
            });
          }
          throw stockErr;
        }

        const effectiveServiceType = isTableOrderingEnabled && resolvedTableName ? 'Dine in' : serviceType;
        const isDineInOrder = effectiveServiceType === 'Dine in';
        const effectivePaymentMethod = isDineInOrder ? 'Pending' : paymentMethod;
        const defaultPayStatus = isDineInOrder || paymentMethod === 'Pending' ? 'PENDING' : 'PAID';
        const defaultOrderStatus = isDineInOrder ? (req.body.orderStatus || 'CONFIRMED') : 'COMPLETED';
        const initialKotNumber = `KOT-${orderNumber}-1`;
        const tableNamesList =
          isDineInOrder && matchedTableDoc
            ? (Array.isArray(matchedTableDoc.mergedTableNames) && matchedTableDoc.mergedTableNames.length > 0
                ? matchedTableDoc.mergedTableNames
                : [matchedTableDoc.name])
            : isDineInOrder && resolvedTableName
              ? [resolvedTableName]
              : [];

        const newOrder = new Order({
          _id: orderObjectId,
          tenantId: orderTenantId,
          orderNumber,
          pickupToken,
          billNumber: !isDineInOrder && defaultPayStatus === 'PAID' ? `BILL-${orderNumber}` : '',
          serviceType: effectiveServiceType,
          tableId: isDineInOrder ? resolvedTableId : null,
          tableNumber: isDineInOrder ? (resolvedTableName || 'Table 1') : null,
          tableNames: tableNamesList,
          items: sanitizedItems,
          subtotal: validatedSubtotal,
          discount: validatedDiscount,
          discountPercent: Number(discountPercent) || 0,
          tax: validatedTax,
          taxRate: gstEnabled ? gstRate : 0,
          taxPricingType,
          gstEnabled,
          stockDeducted: true,
          stockRestored: false,
          ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {}),
          deductedMovements: stockResult.deductedMovements || [],
          billingDetails,
          total: validatedTotal,
          paymentMethod: effectivePaymentMethod,
          paymentStatus: req.body.paymentStatus || defaultPayStatus,
          orderStatus: defaultOrderStatus,
          cashTendered: !isDineInOrder && effectivePaymentMethod === 'Cash' && cashTendered ? Number(cashTendered) : null,
          changeDue: !isDineInOrder && effectivePaymentMethod === 'Cash' && changeDue !== undefined ? Number(changeDue) : null,
          kitchenNotes: kitchenNotes ? String(kitchenNotes).trim() : '',
          kotRecords: [
            {
              kotNumber: initialKotNumber,
              printedAt: new Date(),
              notes: kitchenNotes ? String(kitchenNotes).trim() : '',
              addedBy: authUser?.name || authUser?.email || 'Cashier',
              items: sanitizedItems.map((it) => ({
                name: it.name,
                category: it.category || '',
                price: it.price,
                quantity: it.quantity,
                total: it.total,
                notes: it.notes || '',
              })),
            },
          ],
        });

        // Atomic table lock prevents two cashiers from booking the same Available table simultaneously
        let claimedTable = null;
        if (isDineInOrder && matchedTableDoc) {
          claimedTable = await RestaurantTable.findOneAndUpdate(
            {
              _id: matchedTableDoc._id,
              tenantId: orderTenantId,
              isActive: true,
              status: 'Available',
              currentOrderId: null,
              mergedWithTableId: null,
            },
            {
              $set: {
                status: 'Occupied',
                currentOrderId: String(orderObjectId),
                currentOrderNumber: orderNumber,
                occupiedAt: new Date(),
              },
            },
            { new: true }
          );

          if (!claimedTable) {
            await restoreOrderStock({
              order: newOrder,
              tenantId: orderTenantId,
              staffName: 'System',
              reason: 'Table concurrent lock conflict rollback',
              transactionType: 'Stock Restoration',
            }).catch(() => {});
            return res.status(409).json({
              success: false,
              error: `Table "${matchedTableDoc.name}" was just occupied or is no longer available.`,
            });
          }

          if (claimedTable.isMergedPrimary && Array.isArray(claimedTable.mergedTableIds) && claimedTable.mergedTableIds.length > 0) {
            await RestaurantTable.updateMany(
              { tenantId: orderTenantId, mergedWithTableId: String(claimedTable._id) },
              {
                $set: {
                  status: 'Occupied',
                  currentOrderId: String(orderObjectId),
                  currentOrderNumber: orderNumber,
                  occupiedAt: new Date(),
                },
              }
            );
          }
        }

        let savedOrder;
        try {
          savedOrder = await newOrder.save();
        } catch (saveErr) {
          if (claimedTable) {
            await RestaurantTable.updateOne(
              { _id: claimedTable._id, tenantId: orderTenantId },
              {
                $set: {
                  status: 'Available',
                  currentOrderId: null,
                  currentOrderNumber: '',
                  occupiedAt: null,
                },
              }
            ).catch(() => {});
            if (claimedTable.isMergedPrimary) {
              await RestaurantTable.updateMany(
                { tenantId: orderTenantId, mergedWithTableId: String(claimedTable._id) },
                {
                  $set: {
                    status: 'Available',
                    currentOrderId: null,
                    currentOrderNumber: '',
                    occupiedAt: null,
                  },
                }
              ).catch(() => {});
            }
          }
          await restoreOrderStock({
            order: newOrder,
            tenantId: orderTenantId,
            staffName: 'System',
            reason: 'Order creation rollback',
            transactionType: 'Stock Restoration',
          }).catch(() => {});
          throw saveErr;
        }

        // Keep in-memory store and disk cache in sync with newly created MongoDB orders
        const orderPlain = savedOrder.toObject ? savedOrder.toObject() : savedOrder;
        memoryOrders.unshift(orderPlain);
        saveOrdersToDisk();

        const rtPayload = serializeRealtimeOrder(orderPlain);
        emitToTenant(orderTenantId, SOCKET_EVENTS.ORDER_CREATED, { order: rtPayload });
        if (isDineInOrder || (Array.isArray(orderPlain.kotRecords) && orderPlain.kotRecords.length > 0)) {
          emitToTenant(orderTenantId, SOCKET_EVENTS.KOT_CREATED, {
            order: rtPayload,
            kot: orderPlain.kotRecords?.[0] || null,
          });
        }
        if (claimedTable) {
          emitToTenant(
            orderTenantId,
            SOCKET_EVENTS.TABLE_STATUS_CHANGED,
            serializeRealtimeTable(claimedTable, { orderId: rtPayload.orderId, orderNumber: rtPayload.orderNumber })
          );
        }

        return res.status(201).json({
          success: true,
          source: 'mongodb',
          message: 'Order created and payment recorded successfully',
          data: savedOrder,
        });
      });
    }

    // 6. In-memory fallback if MongoDB is not yet connected
    const cleanMemIdemp = idempotencyKey ? String(idempotencyKey).trim() : '';
    if (cleanMemIdemp) {
      const existingMem = memoryOrders.find(
        (o) => String(o.tenantId) === String(orderTenantId) && o.idempotencyKey === cleanMemIdemp
      );
      if (existingMem) {
        return res.status(200).json({
          success: true,
          duplicate: true,
          source: 'memory-fallback',
          message: 'Order already processed (duplicate submission prevented)',
          data: existingMem,
        });
      }
    }

    memoryOrderSeq += 1;
    const orderNumber = `LBN-${1000 + memoryOrderSeq}`;
    const pickupToken = `Token #${String((memoryOrderSeq % 99) || 1).padStart(2, '0')}`;
    const memOrderId = `mem_ord_${Date.now()}`;

    let memStockResult = { deductedMovements: [], transactions: [] };
    try {
      memStockResult = await validateAndDeductOrderStock({
        items: sanitizedItems,
        tenantId: orderTenantId,
        orderId: memOrderId,
        orderNumber,
        staffName: authUser?.name || authUser?.email || 'Cashier',
      });
    } catch (stockErr) {
      if (
        stockErr instanceof InsufficientStockError ||
        stockErr instanceof InventoryValidationError ||
        stockErr.statusCode === 400
      ) {
        return res.status(400).json({
          success: false,
          error: stockErr.message,
          shortages: stockErr.shortages || [],
        });
      }
      throw stockErr;
    }

    const initialKotNumber = `KOT-${orderNumber}-1`;
    const isMemDineIn = serviceType === 'Dine in';
    const trimmedNotes = kitchenNotes ? String(kitchenNotes).trim() : '';

    const memoryOrder = {
      _id: memOrderId,
      tenantId: orderTenantId,
      orderNumber,
      pickupToken,
      serviceType,
      tableId: isMemDineIn ? resolvedTableId || null : null,
      tableNumber: isMemDineIn ? (resolvedTableName || 'Table 1') : null,
      items: sanitizedItems,
      subtotal: validatedSubtotal,
      discount: validatedDiscount,
      discountPercent: Number(discountPercent) || 0,
      tax: validatedTax,
      taxRate: gstEnabled ? gstRate : 0,
      taxPricingType,
      gstEnabled,
      stockDeducted: true,
      stockRestored: false,
      ...(cleanMemIdemp ? { idempotencyKey: cleanMemIdemp } : {}),
      deductedMovements: memStockResult.deductedMovements || [],
      billingDetails,
      total: validatedTotal,
      paymentMethod,
      paymentStatus: req.body.paymentStatus || (isMemDineIn || paymentMethod === 'Pending' ? 'PENDING' : 'PAID'),
      orderStatus: req.body.orderStatus || 'CONFIRMED',
      cashTendered: paymentMethod === 'Cash' && cashTendered ? Number(cashTendered) : null,
      changeDue: paymentMethod === 'Cash' && changeDue !== undefined ? Number(changeDue) : null,
      kitchenNotes: trimmedNotes,
      kotRecords: [
        {
          kotNumber: initialKotNumber,
          printedAt: new Date().toISOString(),
          notes: trimmedNotes,
          addedBy: authUser?.name || authUser?.email || 'Staff',
          items: sanitizedItems.map((it) => ({
            name: it.name,
            category: it.category || '',
            price: it.price,
            quantity: it.quantity,
            total: it.total,
            notes: it.notes || '',
          })),
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    memoryOrders.unshift(memoryOrder);
    saveOrdersToDisk();

    const memRtPayload = serializeRealtimeOrder(memoryOrder);
    emitToTenant(orderTenantId, SOCKET_EVENTS.ORDER_CREATED, { order: memRtPayload });
    if (isMemDineIn || (Array.isArray(memoryOrder.kotRecords) && memoryOrder.kotRecords.length > 0)) {
      emitToTenant(orderTenantId, SOCKET_EVENTS.KOT_CREATED, {
        order: memRtPayload,
        kot: memoryOrder.kotRecords?.[0] || null,
      });
    }
    if (isMemDineIn && (memoryOrder.tableId || memoryOrder.tableNumber)) {
      emitToTenant(orderTenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
        tableId: memoryOrder.tableId || null,
        name: memoryOrder.tableNumber || '',
        status: 'Occupied',
        currentOrderId: memRtPayload.orderId,
        currentOrderNumber: memRtPayload.orderNumber,
      });
    }

    res.status(201).json({
      success: true,
      source: 'memory-fallback',
      message: 'Order created and payment recorded successfully (memory store)',
      data: memoryOrder,
    });
  } catch (error) {
    if (error instanceof InventoryValidationError) {
      return res.status(error.statusCode || 400).json({
        success: false,
        error: error.message,
      });
    }
    next(error);
  }
});

// GET /api/orders - List all recent orders with optional filters (date, status, serviceType, search, limit)
router.get('/', authenticateUser, async (req, res, next) => {
  try {
    const callerRole = String(req.user?.role || '').toLowerCase();
    const allowedOrderReadRoles = [
      'cashier',
      'waiter',
      'kitchen',
      'accountant',
      'manager',
      'admin',
      'shopadmin',
      'superadmin',
    ];
    if (!allowedOrderReadRoles.includes(callerRole)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. You do not have permission to view orders.',
      });
    }

    const { date, startDate, endDate, status, serviceType, search } = req.query;
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const pageNum = Math.max(1, Number(req.query.page) || 1);
    const skip = req.query.page ? (pageNum - 1) * limit : 0;

    const authUser = req.user;
    const queryTenantId =
      callerRole === 'superadmin'
        ? (req.query.shopId || authUser?.tenantId)
        : (authUser?.tenantId);

    if (mongoose.connection.readyState === 1) {
      return await tenantStorage.run({ tenantId: queryTenantId }, async () => {
        const query = {};

        if (queryTenantId && queryTenantId !== 'all') {
          query.tenantId = queryTenantId;
        }

        // 1. Date Filtering (exact date or range)
        if (date) {
          const start = new Date(`${date}T00:00:00.000Z`);
          const end = new Date(`${date}T23:59:59.999Z`);
          query.createdAt = { $gte: start, $lte: end };
        } else if (startDate || endDate) {
          query.createdAt = {};
          if (startDate) query.createdAt.$gte = new Date(startDate);
          if (endDate) query.createdAt.$lte = new Date(endDate);
        }

        // 2. Status Filtering
        if (status && status !== 'All') {
          query.$or = [{ orderStatus: status }, { paymentStatus: status }];
        }

        // 3. Service Type Filtering
        if (serviceType && serviceType !== 'All') {
          query.serviceType = serviceType;
        }

        // 4. Search Filter (by orderNumber or pickupToken)
        if (search && search.trim()) {
          const cleanSearch = search.trim();
          query.$or = [
            { orderNumber: { $regex: cleanSearch, $options: 'i' } },
            { pickupToken: { $regex: cleanSearch, $options: 'i' } },
          ];
        }

        const orders = await Order.find(query)
          .select('-deductedMovements -__v')
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean();
        return res.status(200).json({
          success: true,
          source: 'mongodb',
          count: orders.length,
          data: orders,
        });
      });
    }

    // In-memory / cache fallback (offline mode only)
    let filtered = [...memoryOrders];

    if (queryTenantId && queryTenantId !== 'all') {
      filtered = filtered.filter(
        (o) => String(o.tenantId) === String(queryTenantId)
      );
    }

    if (date) {
      filtered = filtered.filter((o) => {
        const orderDate = new Date(o.createdAt).toISOString().slice(0, 10);
        return orderDate === date;
      });
    } else if (startDate || endDate) {
      filtered = filtered.filter((o) => {
        const time = new Date(o.createdAt).getTime();
        const start = startDate ? new Date(startDate).getTime() : 0;
        const end = endDate ? new Date(endDate).getTime() : Infinity;
        return time >= start && time <= end;
      });
    }

    if (status && status !== 'All') {
      filtered = filtered.filter(
        (o) => o.orderStatus === status || o.paymentStatus === status
      );
    }

    if (serviceType && serviceType !== 'All') {
      filtered = filtered.filter((o) => o.serviceType === serviceType);
    }

    if (search && search.trim()) {
      const s = search.trim().toLowerCase();
      filtered = filtered.filter(
        (o) =>
          o.orderNumber?.toLowerCase().includes(s) ||
          o.pickupToken?.toLowerCase().includes(s)
      );
    }

    res.status(200).json({
      success: true,
      source: 'memory-fallback',
      count: filtered.length,
      data: filtered.slice(0, limit),
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/orders/:orderNumber - Fetch order by unique order number
// Support GET /api/orders/:orderNumber
router.get('/:orderNumber', authenticateUser, async (req, res, next) => {
  try {
    const callerRole = String(req.user?.role || '').toLowerCase();
    const allowedOrderReadRoles = [
      'cashier',
      'waiter',
      'kitchen',
      'accountant',
      'manager',
      'admin',
      'shopadmin',
      'superadmin',
    ];
    if (!allowedOrderReadRoles.includes(callerRole)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. You do not have permission to view orders.',
      });
    }

    const orderNum = req.params.orderNumber.trim().toUpperCase();
    const authUser = req.user;
    const queryTenantId =
      callerRole === 'superadmin'
        ? (req.query.shopId || authUser?.tenantId)
        : (authUser?.tenantId);
    const tenantFilter = queryTenantId ? { tenantId: queryTenantId } : {};

    if (mongoose.connection.readyState === 1) {
      return await tenantStorage.run({ tenantId: queryTenantId }, async () => {
        const order = await Order.findOne({ orderNumber: orderNum, ...tenantFilter });
        if (!order) {
          return res.status(404).json({
            success: false,
            error: `Order with number "${orderNum}" was not found in this shop.`,
          });
        }
        return res.status(200).json({
          success: true,
          source: 'mongodb',
          data: order,
        });
      });
    }

    // In-memory lookup
    const order = memoryOrders.find(
      (o) =>
        o.orderNumber === orderNum &&
        (!queryTenantId || String(o.tenantId) === String(queryTenantId))
    );
    if (!order) {
      return res.status(404).json({
        success: false,
        error: `Order with number "${orderNum}" was not found in storage.`,
      });
    }

    res.status(200).json({
      success: true,
      source: 'memory-fallback',
      data: order,
    });
  } catch (error) {
    next(error);
  }
});

// Helper to find order by ObjectId or orderNumber within tenant
async function findTenantOrder(idOrNumber, tenantId) {
  const clean = String(idOrNumber || '').trim();
  const isObjId = mongoose.Types.ObjectId.isValid(clean);
  const query = isObjId
    ? { tenantId, $or: [{ _id: clean }, { orderNumber: clean }] }
    : { tenantId, orderNumber: clean };
  return Order.findOne(query);
}

/**
 * Side effects of a cancellation that is ALREADY COMMITTED: the in-memory order, the orders cache file and the realtime events.
 * They run once, only after a confirmed commit, and a failure here never touches the database (the cancellation stays committed;
 * clients reconcile from the database on their next load or reconnect).
 */
export async function publishOrderCancelled(order, tenantId) {
  try {
    const idx = memoryOrders.findIndex((o) => String(o._id) === String(order._id) || o.orderNumber === order.orderNumber);
    const plain = order.toObject ? order.toObject() : order;
    if (idx !== -1) memoryOrders[idx] = plain;
    saveOrdersToDisk();

    const cancelPayload = serializeRealtimeOrder(plain);
    emitToTenant(tenantId, SOCKET_EVENTS.ORDER_CANCELLED, { order: cancelPayload });
    if ((plain.kotRecords && plain.kotRecords.length > 0) || plain.serviceType === 'Dine in') {
      emitToTenant(tenantId, SOCKET_EVENTS.KOT_CANCELLED, { order: cancelPayload });
    }
    if (plain.serviceType === 'Dine in') {
      emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
        tableId: cancelPayload.tableId,
        name: cancelPayload.tableNumber || '',
        status: 'Available',
        currentOrderId: null,
        currentOrderNumber: '',
      });
    }
  } catch (err) {
    console.warn('[ORDER_CANCEL] The cancellation is committed, but the cache/realtime update failed:', err.message);
  }
}

// POST /api/orders/:id/cancel - Cancel full order and restore remaining inventory stock
router.post('/:id/cancel', authenticateUser, async (req, res, next) => {
  try {
    const role = String(req.user?.role || '').toLowerCase();
    const canCancel = canCancelOrders(req.user);

    if (!canCancel) {
      await logActivity(req, 'ORDER_CANCEL_DENIED', 'Order', `Order cancellation denied for role ${role || 'unknown'}: no cancel permission`, {
        targetId: String(req.params.id || ''),
        outcome: 'DENIED',
      });
      return res.status(403).json({
        success: false,
        error: 'Forbidden. You do not have permission to cancel orders.',
      });
    }

    const { id } = req.params;
    const { reason = 'Order cancelled' } = req.body || {};
    const tenantId =
      req.user?.role === 'superadmin'
        ? req.body?.tenantId || req.query?.shopId || req.user?.tenantId
        : req.user?.tenantId;

    if (mongoose.connection.readyState === 1) {
      // One database transaction (orderCancellationService): everything commits together or nothing changes.
      const result = await cancelOrderInTransaction({
        req,
        tenantId,
        orderRef: id,
        reason,
        applyNote: (o) => {
          o.kitchenNotes = [o.kitchenNotes, `Cancelled: ${reason} (${req.user?.name || 'Staff'})`].filter(Boolean).join(' | ');
        },
      });
      if (result.kind === 'not_found') return res.status(404).json({ success: false, error: 'Order not found' });
      if (result.kind === 'already') {
        return res.status(400).json({
          success: false,
          error: `Order ${result.orderNumber} is already cancelled or stock has already been restored.`,
        });
      }
      if (result.kind === 'limit_denied') return res.status(403).json({ success: false, error: refundLimitMessage(result.limit) });

      await publishOrderCancelled(result.order, tenantId);
      return res.json({
        success: true,
        message: `Order ${result.order.orderNumber} cancelled and inventory restored.`,
        data: result.order,
        restoredMovements: result.restoration.restoredMovements,
      });
    }

    const memOrder = memoryOrders.find((o) => String(o._id) === String(id) || o.orderNumber === id);
    if (!memOrder) return res.status(404).json({ success: false, error: 'Order not found' });
    if (memOrder.orderStatus === 'CANCELLED' || memOrder.stockRestored) {
      return res.status(400).json({ success: false, error: 'Order is already cancelled or stock was already restored.' });
    }
    const memLimit = evaluateRefundLimit(req.user, memOrder.total);
    if (memLimit.denied) {
      await logActivity(req, 'REFUND_REJECTED_LIMIT', 'Order', refundLimitLogDetails(memOrder.orderNumber, memLimit), {
        targetId: String(memOrder._id || memOrder.orderNumber),
        targetName: memOrder.orderNumber,
        outcome: 'DENIED',
        metadata: { orderTotal: memLimit.orderTotal, maxRefund: memLimit.maxRefund, invalidLimit: memLimit.invalidLimit },
      });
      return res.status(403).json({ success: false, error: refundLimitMessage(memLimit) });
    }
    const memRest = await restoreOrderStock({
      order: memOrder,
      tenantId,
      refundItems: null,
      staffName: req.user?.name || 'Manager',
      reason,
      transactionType: 'Order Cancellation',
    });
    memOrder.orderStatus = 'CANCELLED';
    memOrder.paymentStatus = 'CANCELLED';
    memOrder.stockRestored = true;
    saveOrdersToDisk();
    await logActivity(req, 'ORDER_CANCELLED', 'Order', `Order ${memOrder.orderNumber} cancelled & refunded (₹${memLimit.orderTotal}). Reason: ${reason}`, {
      targetId: String(memOrder._id || memOrder.orderNumber),
      targetName: memOrder.orderNumber,
      metadata: { orderTotal: memLimit.orderTotal, reason, refundedBy: req.user?.name },
    });

    const memCancelPayload = serializeRealtimeOrder(memOrder);
    emitToTenant(tenantId, SOCKET_EVENTS.ORDER_CANCELLED, { order: memCancelPayload });
    if (memCancelPayload.serviceType === 'Dine in' || (memOrder.kotRecords?.length || 0) > 0) {
      emitToTenant(tenantId, SOCKET_EVENTS.KOT_CANCELLED, { order: memCancelPayload });
    }
    if (memCancelPayload.serviceType === 'Dine in') {
      emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
        tableId: memCancelPayload.tableId,
        name: memCancelPayload.tableNumber || '',
        status: 'Available',
      });
    }

    return res.json({
      success: true,
      message: `Order ${memOrder.orderNumber} cancelled and stock restored.`,
      data: memOrder,
      restoredMovements: memRest.restoredMovements,
    });
  } catch (error) {
    if (error instanceof CancellationUnavailableError || error instanceof CancellationResultUnknownError) {
      return res.status(503).json({ success: false, error: error.message, code: error.code });
    }
    if (error instanceof InventoryValidationError || error.statusCode === 400) {
      return res.status(400).json({ success: false, error: error.message });
    }
    next(error);
  }
});

// POST /api/orders/:id/refund - Partial or full bill refund with exact ingredient stock restoration
router.post('/:id/refund', authenticateUser, async (req, res, next) => {
  try {
    const userPerms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
    const role = String(req.user?.role || '').toLowerCase();
    const canRefund =
      ['admin', 'shopadmin', 'superadmin', 'manager'].includes(role) ||
      userPerms.includes(PERMISSIONS.ORDERS_REFUND_APPROVE) ||
      userPerms.includes(PERMISSIONS.ORDERS_CANCEL);

    if (!canRefund) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. You do not have permission to process refunds.',
      });
    }

    const { id } = req.params;
    const { items = null, reason = 'Bill refund processed' } = req.body || {};
    const tenantId =
      req.user?.role === 'superadmin'
        ? req.body?.tenantId || req.query?.shopId || req.user?.tenantId
        : req.user?.tenantId;

    if (mongoose.connection.readyState === 1) {
      return await tenantStorage.run({ tenantId }, async () => {
        const order = await findTenantOrder(id, tenantId);
        if (!order) {
          return res.status(404).json({ success: false, error: 'Order not found' });
        }

        if (order.orderStatus === 'CANCELLED' || order.orderStatus === 'REFUNDED' || order.stockRestored) {
          return res.status(400).json({
            success: false,
            error: `Order ${order.orderNumber} has already been fully refunded or cancelled.`,
          });
        }

        const restoration = await restoreOrderStock({
          order,
          tenantId,
          refundItems: Array.isArray(items) && items.length > 0 ? items : null,
          staffName: req.user?.name || 'Manager',
          reason,
          transactionType: 'Recipe Refund',
        });

        if (restoration.allItemsRefunded) {
          order.paymentStatus = 'REFUNDED';
          order.orderStatus = 'REFUNDED';
          await releaseTableForOrder(order, tenantId);
        } else {
          order.paymentStatus = 'PARTIALLY_REFUNDED';
          order.orderStatus = 'PARTIALLY_REFUNDED';
        }
        order.kitchenNotes = [order.kitchenNotes, `Refund: ${reason} (${req.user?.name || 'Staff'})`]
          .filter(Boolean)
          .join(' | ');
        await order.save();

        const idx = memoryOrders.findIndex((o) => String(o._id) === String(order._id) || o.orderNumber === order.orderNumber);
        const plain = order.toObject ? order.toObject() : order;
        if (idx !== -1) memoryOrders[idx] = plain;
        saveOrdersToDisk();

        const refundPayload = serializeRealtimeOrder(plain);
        emitToTenant(tenantId, SOCKET_EVENTS.ORDER_UPDATED, { order: refundPayload });
        if (restoration.allItemsRefunded && plain.serviceType === 'Dine in') {
          emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
            tableId: refundPayload.tableId,
            name: refundPayload.tableNumber || '',
            status: 'Available',
            currentOrderId: null,
            currentOrderNumber: '',
          });
        }

        return res.json({
          success: true,
          message: restoration.allItemsRefunded
            ? `Order ${order.orderNumber} fully refunded and inventory restored.`
            : `Partial refund processed for ${order.orderNumber} and inventory restored.`,
          data: order,
          restoredMovements: restoration.restoredMovements,
          refundedAmount: restoration.refundedAmount,
          allItemsRefunded: restoration.allItemsRefunded,
        });
      });
    }

    const memOrder = memoryOrders.find((o) => String(o._id) === String(id) || o.orderNumber === id);
    if (!memOrder) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }
    if (memOrder.orderStatus === 'CANCELLED' || memOrder.orderStatus === 'REFUNDED' || memOrder.stockRestored) {
      return res.status(400).json({
        success: false,
        error: `Order ${memOrder.orderNumber} has already been fully refunded or cancelled.`,
      });
    }

    const memRest = await restoreOrderStock({
      order: memOrder,
      tenantId,
      refundItems: Array.isArray(items) && items.length > 0 ? items : null,
      staffName: req.user?.name || 'Manager',
      reason,
      transactionType: 'Recipe Refund',
    });

    if (memRest.allItemsRefunded) {
      memOrder.paymentStatus = 'REFUNDED';
      memOrder.orderStatus = 'REFUNDED';
    } else {
      memOrder.paymentStatus = 'PARTIALLY_REFUNDED';
      memOrder.orderStatus = 'PARTIALLY_REFUNDED';
    }
    saveOrdersToDisk();

    return res.json({
      success: true,
      message: memRest.allItemsRefunded
        ? `Order ${memOrder.orderNumber} fully refunded and inventory restored.`
        : `Partial refund processed for ${memOrder.orderNumber} and inventory restored.`,
      data: memOrder,
      restoredMovements: memRest.restoredMovements,
      refundedAmount: memRest.refundedAmount,
      allItemsRefunded: memRest.allItemsRefunded,
    });
  } catch (error) {
    if (error instanceof InventoryValidationError || error.statusCode === 400) {
      return res.status(400).json({ success: false, error: error.message });
    }
    next(error);
  }
});

/**
 * Merge newly added items, batch notes, stock movements, and sequential KOT onto an order.
 */
function applyAddedItemsToOrder(order, newSanitizedItems, kitchenNotes, addedBy, stockResult, settings) {
  order.items = order.items || [];
  for (const newIt of newSanitizedItems) {
    const match = order.items.find(
      (existing) =>
        existing.name.trim().toLowerCase() === newIt.name.trim().toLowerCase() &&
        Number(existing.price) === Number(newIt.price) &&
        String(existing.notes || '').trim() === String(newIt.notes || '').trim()
    );
    if (match) {
      match.quantity = Number(match.quantity || 0) + Number(newIt.quantity || 1);
      match.total = Number(match.price) * Number(match.quantity);
    } else {
      order.items.push(newIt);
    }
  }

  order.deductedMovements = [
    ...(order.deductedMovements || []),
    ...(stockResult?.deductedMovements || []),
  ];

  const cleanBatchNotes = String(kitchenNotes || '').trim();
  if (cleanBatchNotes) {
    order.kitchenNotes = [order.kitchenNotes, cleanBatchNotes].filter(Boolean).join(' | ');
  }

  const nextSeq = (order.kotRecords?.length || 0) + 1;
  const newKot = {
    kotNumber: `KOT-${order.orderNumber}-${nextSeq}`,
    printedAt: new Date(),
    notes: cleanBatchNotes,
    addedBy: addedBy || 'Cashier',
    items: newSanitizedItems.map((it) => ({
      name: it.name,
      category: it.category || '',
      price: it.price,
      quantity: it.quantity,
      total: it.total,
      notes: it.notes || '',
    })),
  };
  order.kotRecords = order.kotRecords || [];
  order.kotRecords.push(newKot);

  recalculateOrderTotals(order, settings);
  return newKot;
}

/**
 * Side effects of an add-items request that is ALREADY COMMITTED: the in-memory order, the orders cache file and the realtime
 * events. They run once, only after a confirmed commit; a failure here never touches the database or the stock.
 */
export async function publishOrderItemsAdded(plain, newKot, tenantId) {
  try {
    const idx = memoryOrders.findIndex((o) => String(o._id) === String(plain._id) || o.orderNumber === plain.orderNumber);
    if (idx !== -1) memoryOrders[idx] = plain;
    saveOrdersToDisk();

    const addRtPayload = serializeRealtimeOrder(plain, { kotNumber: newKot.kotNumber });
    emitToTenant(tenantId, SOCKET_EVENTS.KOT_CREATED, { order: addRtPayload, kot: newKot });
    emitToTenant(tenantId, SOCKET_EVENTS.ORDER_UPDATED, { order: addRtPayload });
    emitToTenant(tenantId, SOCKET_EVENTS.TABLE_UPDATED, {
      tableId: addRtPayload.tableId,
      name: addRtPayload.tableNumber || '',
      currentOrderId: addRtPayload.orderId,
      currentOrderNumber: addRtPayload.orderNumber,
    });
  } catch (err) {
    console.warn('[ORDER_ADD_ITEMS] The items are committed, but the cache/realtime update failed:', err.message);
  }
}

// POST /api/orders/:id/add-items - Append additional food items to an occupied table order & issue a new KOT
router.post('/:id/add-items', authenticateUser, async (req, res, next) => {
  try {
    const callerRole = String(req.user?.role || '').toLowerCase();
    if (!['cashier', 'waiter'].includes(callerRole)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Cashier or Waiter floor accounts can add items to active table orders.',
      });
    }
    const { id } = req.params;
    const { items, cartItems, kitchenNotes = '' } = req.body || {};
    const rawItems = Array.isArray(items) ? items : Array.isArray(cartItems) ? cartItems : [];

    if (rawItems.length === 0) {
      return res.status(400).json({ success: false, error: 'At least one item is required to add to the order.' });
    }

    const parsed = buildSanitizedItems(rawItems);
    if (parsed.error) {
      return res.status(400).json({ success: false, error: parsed.error });
    }
    const newSanitizedItems = parsed.items;

    const authUser = req.user || decodeAuthToken(req);
    const tenantId =
      authUser?.role === 'superadmin'
        ? req.body?.tenantId || req.query?.shopId || authUser?.tenantId
        : authUser?.tenantId;
    const settings = await getEffectiveSettings(tenantId);
    const addedByName = authUser?.name || authUser?.email || 'Cashier';

    const validateAddedStock = async (order) => {
      try {
        return await validateAndDeductOrderStock({
          items: newSanitizedItems,
          tenantId,
          orderId: order._id,
          orderNumber: order.orderNumber,
          staffName: addedByName,
        });
      } catch (stockErr) {
        if (
          stockErr instanceof InsufficientStockError ||
          stockErr instanceof InventoryValidationError ||
          stockErr.statusCode === 400
        ) {
          return { stockErrorStatus: 400, stockErr };
        }
        throw stockErr;
      }
    };

    if (mongoose.connection.readyState === 1) {
      // One database transaction for the whole operation (see orderAddItemsService.js). The cache and realtime updates below run
      // only after the commit is confirmed.
      const result = await addItemsInTransaction({
        tenantId,
        orderRef: id,
        items: newSanitizedItems,
        kitchenNotes,
        addedBy: addedByName,
        settings,
        applyAdded: applyAddedItemsToOrder,
      });
      if (result.kind === 'not_found') {
        return res.status(404).json({ success: false, error: 'Active table order not found.' });
      }
      if (result.kind === 'ineligible') {
        return res.status(400).json({ success: false, error: result.message });
      }
      if (result.kind === 'stock_error') {
        return res.status(400).json({
          success: false,
          error: result.error.message,
          shortages: result.error.shortages || [],
        });
      }

      const { order, newKot } = result;
      const plain = order.toObject ? order.toObject() : order;
      await publishOrderItemsAdded(plain, newKot, tenantId);

      return res.status(200).json({
        success: true,
        message: `Added ${newSanitizedItems.length} item(s) to ${order.orderNumber} (${newKot.kotNumber}).`,
        data: plain,
        newKot,
      });
    }

    // Memory-store fallback when database is offline
    const memOrder = memoryOrders.find(
      (o) =>
        String(o.tenantId) === String(tenantId) &&
        (String(o._id) === String(id) || o.orderNumber === id)
    );
    if (!memOrder) {
      return res.status(404).json({ success: false, error: 'Active table order not found.' });
    }
    if (
      memOrder.paymentStatus === 'PAID' ||
      ['COMPLETED', 'CANCELLED', 'REFUNDED'].includes(memOrder.orderStatus)
    ) {
      return res.status(400).json({
        success: false,
        error: `Cannot add items to order ${memOrder.orderNumber} because it is already ${String(memOrder.orderStatus || '').toLowerCase()}.`,
      });
    }

    const memStockResult = await validateAddedStock(memOrder);
    if (memStockResult.stockErrorStatus) {
      return res.status(400).json({
        success: false,
        error: memStockResult.stockErr.message,
        shortages: memStockResult.stockErr.shortages || [],
      });
    }

    const newKot = applyAddedItemsToOrder(
      memOrder,
      newSanitizedItems,
      kitchenNotes,
      addedByName,
      memStockResult,
      settings
    );
    memOrder.updatedAt = new Date().toISOString();
    saveOrdersToDisk();

    const memAddPayload = serializeRealtimeOrder(memOrder, { kotNumber: newKot.kotNumber });
    emitToTenant(tenantId, SOCKET_EVENTS.KOT_CREATED, { order: memAddPayload, kot: newKot });
    emitToTenant(tenantId, SOCKET_EVENTS.ORDER_UPDATED, { order: memAddPayload });
    emitToTenant(tenantId, SOCKET_EVENTS.TABLE_UPDATED, {
      tableId: memAddPayload.tableId,
      name: memAddPayload.tableNumber || '',
      currentOrderId: memAddPayload.orderId,
      currentOrderNumber: memAddPayload.orderNumber,
    });

    return res.status(200).json({
      success: true,
      source: 'memory-fallback',
      message: `Added ${newSanitizedItems.length} item(s) to ${memOrder.orderNumber} (${newKot.kotNumber}).`,
      data: memOrder,
      newKot,
    });
  } catch (error) {
    if (error instanceof AddItemsUnavailableError || error instanceof AddItemsResultUnknownError) {
      return res.status(503).json({ success: false, error: error.message, code: error.code });
    }
    next(error);
  }
});

// PATCH /api/orders/:id/status - Update kitchen/service lifecycle status
router.patch('/:id/status', authenticateUser, async (req, res, next) => {
  try {
    const callerRole = String(req.user?.role || '').toLowerCase();
    if (!['cashier', 'kitchen', 'waiter', 'manager', 'admin', 'shopadmin'].includes(callerRole)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. You do not have permission to update order status.',
      });
    }
    const { id } = req.params;
    const { orderStatus } = req.body || {};
    const validStatuses = ['PENDING', 'CONFIRMED', 'PREPARING', 'READY', 'SERVED', 'BILLED', 'COMPLETED'];

    if (!orderStatus || !validStatuses.includes(String(orderStatus).toUpperCase())) {
      return res.status(400).json({
        success: false,
        error: `Invalid orderStatus. Allowed: ${validStatuses.join(', ')}`,
      });
    }

    const nextStatus = String(orderStatus).toUpperCase();
    const authUser = req.user || decodeAuthToken(req);
    const tenantId =
      authUser?.role === 'superadmin'
        ? req.body?.tenantId || req.query?.shopId || authUser?.tenantId
        : authUser?.tenantId;

    if (mongoose.connection.readyState === 1) {
      return await tenantStorage.run({ tenantId }, async () => {
        const order = await findTenantOrder(id, tenantId);
        if (!order) {
          return res.status(404).json({ success: false, error: 'Order not found.' });
        }
        if (['CANCELLED', 'REFUNDED'].includes(order.orderStatus)) {
          return res.status(400).json({ success: false, error: 'Cannot change status of a cancelled or refunded order.' });
        }
        if (nextStatus === 'COMPLETED' && order.paymentStatus !== 'PAID') {
          return res.status(400).json({
            success: false,
            error: 'Complete payment checkout before marking order as COMPLETED.',
          });
        }

        order.orderStatus = nextStatus;
        if (nextStatus === 'BILLED' && !order.billNumber) {
          order.billNumber = `BILL-${order.orderNumber}`;
        }
        await order.save();

        const idx = memoryOrders.findIndex(
          (o) => String(o._id) === String(order._id) || o.orderNumber === order.orderNumber
        );
        const plain = order.toObject ? order.toObject() : order;
        if (idx !== -1) memoryOrders[idx] = plain;
        saveOrdersToDisk();

        const statusPayload = serializeRealtimeOrder(plain);
        emitToTenant(tenantId, SOCKET_EVENTS.ORDER_UPDATED, { order: statusPayload });
        emitToTenant(tenantId, SOCKET_EVENTS.KOT_UPDATED, { order: statusPayload });
        if (nextStatus === 'COMPLETED') {
          emitToTenant(tenantId, SOCKET_EVENTS.ORDER_COMPLETED, { order: statusPayload });
        } else if (nextStatus === 'BILLED' && plain.serviceType === 'Dine in') {
          emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
            tableId: statusPayload.tableId,
            name: statusPayload.tableNumber || '',
            status: 'Reserved',
            displayStatus: 'Billed',
            currentOrderId: statusPayload.orderId,
            currentOrderNumber: statusPayload.orderNumber,
          });
        }

        return res.status(200).json({
          success: true,
          message: `Order ${order.orderNumber} updated to ${nextStatus}.`,
          data: plain,
        });
      });
    }

    const memOrder = memoryOrders.find(
      (o) => (String(o._id) === String(id) || o.orderNumber === id) && (!o.tenantId || o.tenantId === tenantId)
    );
    if (!memOrder) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }
    if (['CANCELLED', 'REFUNDED'].includes(memOrder.orderStatus)) {
      return res.status(400).json({ success: false, error: 'Cannot change status of a cancelled or refunded order.' });
    }
    if (nextStatus === 'COMPLETED' && memOrder.paymentStatus !== 'PAID') {
      return res.status(400).json({
        success: false,
        error: 'Complete payment checkout before marking order as COMPLETED.',
      });
    }

    memOrder.orderStatus = nextStatus;
    if (nextStatus === 'BILLED' && !memOrder.billNumber) {
      memOrder.billNumber = `BILL-${memOrder.orderNumber}`;
    }
    memOrder.updatedAt = new Date().toISOString();
    saveOrdersToDisk();

    const memStatusPayload = serializeRealtimeOrder(memOrder);
    emitToTenant(tenantId, SOCKET_EVENTS.ORDER_UPDATED, { order: memStatusPayload });
    emitToTenant(tenantId, SOCKET_EVENTS.KOT_UPDATED, { order: memStatusPayload });
    if (nextStatus === 'COMPLETED') {
      emitToTenant(tenantId, SOCKET_EVENTS.ORDER_COMPLETED, { order: memStatusPayload });
    } else if (nextStatus === 'BILLED' && memOrder.serviceType === 'Dine in') {
      emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
        tableId: memStatusPayload.tableId,
        name: memStatusPayload.tableNumber || '',
        status: 'Reserved',
        displayStatus: 'Billed',
        currentOrderId: memStatusPayload.orderId,
        currentOrderNumber: memStatusPayload.orderNumber,
      });
    }

    return res.status(200).json({
      success: true,
      source: 'memory-fallback',
      message: `Order ${memOrder.orderNumber} updated to ${nextStatus}.`,
      data: memOrder,
    });
  } catch (error) {
    next(error);
  }
});

/** The existing merge fold (items, movements, KOT history, notes, discount, merge trail, totals), unchanged; runs inside the merge transaction. */
function applyMergeToTarget(targetOrder, sourceOrders, settings) {
  for (const src of sourceOrders) {
    for (const srcItem of src.items || []) {
      const existing = (targetOrder.items || []).find(
        (tItem) =>
          tItem.name.trim().toLowerCase() === srcItem.name.trim().toLowerCase() &&
          Number(tItem.price) === Number(srcItem.price) &&
          String(tItem.notes || '').trim() === String(srcItem.notes || '').trim()
      );
      if (existing) {
        existing.quantity = Number(existing.quantity || 0) + Number(srcItem.quantity || 1);
        existing.total = Number(existing.price) * Number(existing.quantity);
      } else {
        targetOrder.items.push(srcItem.toObject ? srcItem.toObject() : { ...srcItem });
      }
    }

    targetOrder.deductedMovements = [
      ...(targetOrder.deductedMovements || []),
      ...((src.deductedMovements || []).map((m) => (m.toObject ? m.toObject() : { ...m }))),
    ];

    if (Array.isArray(src.kotRecords) && src.kotRecords.length > 0) {
      targetOrder.kotRecords = [
        ...(targetOrder.kotRecords || []),
        ...src.kotRecords.map((k) => ({
          kotNumber: k.kotNumber,
          printedAt: k.printedAt,
          notes: [k.notes, `From ${src.orderNumber}`].filter(Boolean).join(' | '),
          addedBy: k.addedBy || 'Cashier',
          items: k.items || [],
        })),
      ];
    }

    if (src.kitchenNotes) {
      targetOrder.kitchenNotes = [targetOrder.kitchenNotes, `[${src.orderNumber}] ${src.kitchenNotes}`]
        .filter(Boolean)
        .join(' | ');
    }

    targetOrder.discount = Number(targetOrder.discount || 0) + Number(src.discount || 0);
    targetOrder.mergedFromOrders = targetOrder.mergedFromOrders || [];
    targetOrder.mergedFromOrders.push({
      orderId: String(src._id),
      orderNumber: src.orderNumber,
      tableId: src.tableId || null,
      tableNumber: src.tableNumber || '',
      total: Number(src.total || 0),
      mergedAt: new Date(),
    });
  }
  recalculateOrderTotals(targetOrder, settings);
}

function markSourceMerged(src, targetOrder) {
  src.paymentStatus = 'CANCELLED';
  src.orderStatus = 'CANCELLED';
  src.mergedIntoOrderId = String(targetOrder._id);
  src.mergedIntoOrderNumber = targetOrder.orderNumber;
  src.kitchenNotes = [src.kitchenNotes, `Merged into ${targetOrder.orderNumber}`]
    .filter(Boolean)
    .join(' | ');
}

function shouldReleaseMergedSourceTable(src, targetOrder) {
  return (
    (!targetOrder.tableId || String(src.tableId || '') !== String(targetOrder.tableId || '')) &&
    (!targetOrder.tableNumber ||
      String(src.tableNumber || '').trim().toLowerCase() !== String(targetOrder.tableNumber || '').trim().toLowerCase())
  );
}

// POST /api/orders/merge - Consolidate multiple unpaid Dine In orders into one billing order
router.post('/merge', authenticateUser, async (req, res, next) => {
  try {
    const callerRole = String(req.user?.role || '').toLowerCase();
    if (callerRole !== 'cashier') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Cashier accounts can merge Counter POS table orders.',
      });
    }
    const { targetOrderId, sourceOrderIds = [] } = req.body || {};
    if (!targetOrderId || !Array.isArray(sourceOrderIds) || sourceOrderIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Select a target order and at least one source order to merge.',
      });
    }

    const cleanSourceIds = [...new Set(sourceOrderIds.map(String))].filter(
      (sid) => sid !== String(targetOrderId)
    );
    if (cleanSourceIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Select at least one different order to merge into the target order.',
      });
    }

    const authUser = req.user || decodeAuthToken(req);
    const tenantId =
      authUser?.role === 'superadmin'
        ? req.body?.tenantId || req.query?.shopId || authUser?.tenantId
        : authUser?.tenantId;
    const settings = await getEffectiveSettings(tenantId);

    if (mongoose.connection.readyState === 1) {
      return await tenantStorage.run({ tenantId }, async () => {
        const outcome = await mergeOrdersInTransaction({
          tenantId,
          targetOrderId,
          sourceIds: cleanSourceIds,
          settings,
          applyMerge: applyMergeToTarget,
          markSourceMerged,
          shouldReleaseTable: shouldReleaseMergedSourceTable,
        });
        if (outcome.kind === 'target_not_found') {
          return res.status(404).json({ success: false, error: 'Target order not found.' });
        }
        if (outcome.kind === 'source_not_found') {
          return res.status(404).json({ success: false, error: `Source order "${outcome.sourceId}" was not found.` });
        }
        if (outcome.kind === 'no_sources') {
          return res.status(400).json({ success: false, error: 'At least two distinct orders are required to merge.' });
        }
        if (outcome.kind === 'ineligible') {
          return res.status(400).json({ success: false, error: outcome.message });
        }

        // The merge is COMMITTED. Everything below is a side effect that never touches the database.
        const { targetOrder, sourceOrders } = outcome;
        const tgtPlain = targetOrder.toObject ? targetOrder.toObject() : targetOrder;
        try {
          for (const src of sourceOrders) {
            const srcIdx = memoryOrders.findIndex(
              (o) => String(o._id) === String(src._id) || o.orderNumber === src.orderNumber
            );
            const srcPlain = src.toObject ? src.toObject() : src;
            if (srcIdx !== -1) memoryOrders[srcIdx] = srcPlain;
          }
          const tgtIdx = memoryOrders.findIndex(
            (o) => String(o._id) === String(targetOrder._id) || o.orderNumber === targetOrder.orderNumber
          );
          if (tgtIdx !== -1) memoryOrders[tgtIdx] = tgtPlain;
          saveOrdersToDisk();

          const mergedPayload = serializeRealtimeOrder(tgtPlain);
          emitToTenant(tenantId, SOCKET_EVENTS.ORDER_UPDATED, { order: mergedPayload });
          for (const src of sourceOrders) {
            emitToTenant(tenantId, SOCKET_EVENTS.ORDER_CANCELLED, {
              order: serializeRealtimeOrder(src),
              mergedIntoOrderNumber: tgtPlain.orderNumber,
            });
          }
          emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
            tableId: mergedPayload.tableId,
            name: mergedPayload.tableNumber || '',
            status: 'Occupied',
          });

        } catch (sideEffectError) {
          console.warn('[ORDER_MERGE] Post-commit cache/realtime update failed; the merge itself is committed:', sideEffectError.message);
        }

        return res.status(200).json({
          success: true,
          message: `Merged ${sourceOrders.map((s) => s.orderNumber).join(', ')} into ${targetOrder.orderNumber}.`,
          data: tgtPlain,
        });
      });
    }

    return res.status(503).json({ success: false, error: 'Database connection required to merge orders.' });
  } catch (error) {
    if (error instanceof OrderMergeUnavailableError || error instanceof OrderMergeResultUnknownError) {
      return res.status(503).json({ success: false, error: error.message, code: error.code });
    }
    next(error);
  }
});

// POST /api/orders/:id/settle - Generate final customer bill & free occupied table
router.post('/:id/settle', authenticateUser, async (req, res, next) => {
  try {
    const callerRole = String(req.user?.role || '').toLowerCase();
    if (callerRole !== 'cashier') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Cashier accounts can settle Counter POS bills.',
      });
    }
    const { id } = req.params;
    const {
      paymentMethod,
      discount = 0,
      discountPercent = 0,
      cashTendered = null,
      changeDue = null,
      kitchenNotes,
      generateBillOnly = false,
    } = req.body || {};

    if (!generateBillOnly && (!paymentMethod || !['UPI', 'Cash', 'Card'].includes(paymentMethod))) {
      return res.status(400).json({
        success: false,
        error: 'Valid paymentMethod ("UPI", "Cash", or "Card") is required to generate the final bill.',
      });
    }

    const authUser = req.user || decodeAuthToken(req);
    const tenantId =
      authUser?.role === 'superadmin'
        ? req.body?.tenantId || req.query?.shopId || authUser?.tenantId
        : authUser?.tenantId;

    const settings = await getEffectiveSettings(tenantId);
    const gstEnabled = settings.gstEnabled !== false;
    const gstRate = Number(settings.gstRate ?? 5);
    const taxPricingType = settings.taxPricingType || 'exclusive';

    if (mongoose.connection.readyState === 1) {
      return await tenantStorage.run({ tenantId }, async () => {
        const order = await findTenantOrder(id, tenantId);
        if (!order) {
          return res.status(404).json({ success: false, error: 'Order not found.' });
        }
        if (['CANCELLED', 'REFUNDED'].includes(order.orderStatus)) {
          return res.status(400).json({
            success: false,
            error: `Order ${order.orderNumber} has been ${order.orderStatus.toLowerCase()} and cannot be settled.`,
          });
        }

        const sub = Number(order.subtotal || 0);
        const appliedDiscount = Math.min(sub, Number(discount) || 0);
        const taxable = Math.max(0, sub - appliedDiscount);
        let computedTax = 0;
        let computedTotal = taxable;
        if (gstEnabled && gstRate > 0) {
          if (taxPricingType === 'inclusive') {
            const baseAmount = taxable / (1 + gstRate / 100);
            computedTax = Math.round((taxable - baseAmount) * 100) / 100;
            computedTotal = Math.round(taxable);
          } else {
            computedTax = Math.round(taxable * (gstRate / 100) * 100) / 100;
            computedTotal = Math.round(taxable + computedTax);
          }
        } else {
          computedTotal = Math.round(taxable);
        }

        order.discount = appliedDiscount;
        order.discountPercent = Number(discountPercent) || 0;
        order.tax = computedTax;
        order.taxRate = gstEnabled ? gstRate : 0;
        order.taxPricingType = taxPricingType;
        order.gstEnabled = gstEnabled;
        order.total = computedTotal;
        if (!order.billNumber) {
          order.billNumber = `BILL-${order.orderNumber}`;
        }
        if (kitchenNotes !== undefined) {
          order.kitchenNotes = String(kitchenNotes).trim();
        }

        if (generateBillOnly) {
          order.orderStatus = 'BILLED';
          await order.save();
        } else {
          order.paymentMethod = paymentMethod;
          order.paymentStatus = 'PAID';
          order.orderStatus = 'COMPLETED';
          order.cashTendered = paymentMethod === 'Cash' && cashTendered !== null ? Number(cashTendered) : null;
          order.changeDue = paymentMethod === 'Cash' && changeDue !== null ? Number(changeDue) : null;
          await order.save();
          await releaseTableForOrder(order, tenantId);
        }

        const idx = memoryOrders.findIndex(
          (o) => String(o._id) === String(order._id) || o.orderNumber === order.orderNumber
        );
        const plain = order.toObject ? order.toObject() : order;
        if (idx !== -1) memoryOrders[idx] = plain;
        saveOrdersToDisk();

        const settlePayload = serializeRealtimeOrder(plain);
        if (generateBillOnly) {
          emitToTenant(tenantId, SOCKET_EVENTS.ORDER_UPDATED, { order: settlePayload });
          if (plain.serviceType === 'Dine in') {
            emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
              tableId: settlePayload.tableId,
              name: settlePayload.tableNumber || '',
              status: 'Reserved',
              displayStatus: 'Billed',
              currentOrderId: settlePayload.orderId,
              currentOrderNumber: settlePayload.orderNumber,
            });
          }
        } else {
          emitToTenant(tenantId, SOCKET_EVENTS.ORDER_COMPLETED, { order: settlePayload });
          emitToTenant(tenantId, SOCKET_EVENTS.KOT_UPDATED, { order: settlePayload });
          if (plain.serviceType === 'Dine in') {
            emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
              tableId: settlePayload.tableId,
              name: settlePayload.tableNumber || '',
              status: 'Available',
              currentOrderId: null,
              currentOrderNumber: '',
            });
          }
        }

        return res.status(200).json({
          success: true,
          message: generateBillOnly
            ? `Customer bill ${order.billNumber} generated for ${order.orderNumber}.`
            : `Payment completed & bill generated for ${order.orderNumber}.`,
          data: order,
        });
      });
    }

    const memOrder = memoryOrders.find((o) => String(o._id) === String(id) || o.orderNumber === id);
    if (!memOrder) return res.status(404).json({ success: false, error: 'Order not found.' });
    if (!memOrder.billNumber) memOrder.billNumber = `BILL-${memOrder.orderNumber}`;
    if (generateBillOnly) {
      memOrder.orderStatus = 'BILLED';
    } else {
      memOrder.paymentMethod = paymentMethod;
      memOrder.paymentStatus = 'PAID';
      memOrder.orderStatus = 'COMPLETED';
    }
    saveOrdersToDisk();

    const memSettlePayload = serializeRealtimeOrder(memOrder);
    if (generateBillOnly) {
      emitToTenant(tenantId, SOCKET_EVENTS.ORDER_UPDATED, { order: memSettlePayload });
      if (memOrder.serviceType === 'Dine in') {
        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
          tableId: memSettlePayload.tableId,
          name: memSettlePayload.tableNumber || '',
          status: 'Reserved',
          displayStatus: 'Billed',
        });
      }
    } else {
      emitToTenant(tenantId, SOCKET_EVENTS.ORDER_COMPLETED, { order: memSettlePayload });
      emitToTenant(tenantId, SOCKET_EVENTS.KOT_UPDATED, { order: memSettlePayload });
      if (memOrder.serviceType === 'Dine in') {
        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
          tableId: memSettlePayload.tableId,
          name: memSettlePayload.tableNumber || '',
          status: 'Available',
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: generateBillOnly
        ? `Customer bill ${memOrder.billNumber} generated.`
        : `Final bill generated for ${memOrder.orderNumber}.`,
      data: memOrder,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
