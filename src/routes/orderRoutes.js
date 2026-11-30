import express from 'express';
import mongoose from 'mongoose';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Order from '../models/Order.js';
import { getEffectiveSettings } from './settingRoutes.js';
import { deductStockForOrder } from './productRoutes.js';
import { decodeAuthToken } from '../middleware/authMiddleware.js';

const router = express.Router();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../../data');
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
router.post('/', async (req, res, next) => {
  try {
    const {
      serviceType,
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
    } = req.body;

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
        name: it.name.trim(),
        category: it.category && ['Dessert', 'Drink'].includes(it.category) ? it.category : undefined,
        price: itemPrice,
        quantity: itemQty,
        total: lineTotal,
      });
    }

    // 3. Validate paymentMethod (UPI, Cash, or Card only - no card details stored)
    if (!paymentMethod || !['UPI', 'Cash', 'Card'].includes(paymentMethod)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid paymentMethod. Allowed methods are "UPI", "Cash", or "Card".',
      });
    }

    // 4. Derive tenant scope & load store settings for billing details and tax rules
    const authUser = decodeAuthToken(req);
    const orderTenantId = authUser?.tenantId || req.body.tenantId || 'shop_laban_01';

    const settings = await getEffectiveSettings(orderTenantId);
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
      const { orderNumber, pickupToken } = await Order.generateNextIdentifiers(orderTenantId);

      const newOrder = new Order({
        tenantId: orderTenantId,
        orderNumber,
        pickupToken,
        serviceType,
        tableNumber: serviceType === 'Dine in' ? (tableNumber || 'Table 1') : null,
        items: sanitizedItems,
        subtotal: validatedSubtotal,
        discount: validatedDiscount,
        discountPercent: Number(discountPercent) || 0,
        tax: validatedTax,
        taxRate: gstEnabled ? gstRate : 0,
        taxPricingType,
        gstEnabled,
        stockDeducted: true,
        billingDetails,
        total: validatedTotal,
        paymentMethod,
        paymentStatus: req.body.paymentStatus || 'PAID',
        orderStatus: req.body.orderStatus || 'CONFIRMED',
        cashTendered: paymentMethod === 'Cash' && cashTendered ? Number(cashTendered) : null,
        changeDue: paymentMethod === 'Cash' && changeDue !== undefined ? Number(changeDue) : null,
        kitchenNotes: kitchenNotes ? String(kitchenNotes).trim() : '',
      });

      const savedOrder = await newOrder.save();

      // Deduct stock idempotently for tracked items
      await deductStockForOrder(sanitizedItems, orderNumber, orderTenantId);

      // Keep in-memory store and disk cache in sync with newly created MongoDB orders
      const orderPlain = savedOrder.toObject ? savedOrder.toObject() : savedOrder;
      memoryOrders.unshift(orderPlain);
      saveOrdersToDisk();

      return res.status(201).json({
        success: true,
        source: 'mongodb',
        message: 'Order created and payment recorded successfully',
        data: savedOrder,
      });
    }

    // 6. In-memory fallback if MongoDB is not yet connected
    memoryOrderSeq += 1;
    const orderNumber = `LBN-${1000 + memoryOrderSeq}`;
    const pickupToken = `Token #${String((memoryOrderSeq % 99) || 1).padStart(2, '0')}`;

    const memoryOrder = {
      _id: `mem_ord_${Date.now()}`,
      tenantId: orderTenantId,
      orderNumber,
      pickupToken,
      serviceType,
      tableNumber: serviceType === 'Dine in' ? (tableNumber || 'Table 1') : null,
      items: sanitizedItems,
      subtotal: validatedSubtotal,
      discount: validatedDiscount,
      discountPercent: Number(discountPercent) || 0,
      tax: validatedTax,
      taxRate: gstEnabled ? gstRate : 0,
      taxPricingType,
      gstEnabled,
      stockDeducted: true,
      billingDetails,
      total: validatedTotal,
      paymentMethod,
      paymentStatus: req.body.paymentStatus || 'PAID',
      orderStatus: req.body.orderStatus || 'CONFIRMED',
      cashTendered: paymentMethod === 'Cash' && cashTendered ? Number(cashTendered) : null,
      changeDue: paymentMethod === 'Cash' && changeDue !== undefined ? Number(changeDue) : null,
      kitchenNotes: kitchenNotes ? String(kitchenNotes).trim() : '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    memoryOrders.unshift(memoryOrder);
    saveOrdersToDisk();

    // Deduct stock idempotently for tracked items in memory
    await deductStockForOrder(sanitizedItems, orderNumber, orderTenantId);

    res.status(201).json({
      success: true,
      source: 'memory-fallback',
      message: 'Order created and payment recorded successfully (memory store)',
      data: memoryOrder,
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/orders - List all recent orders with optional filters (date, status, serviceType, search, limit)
router.get('/', async (req, res, next) => {
  try {
    const { date, startDate, endDate, status, serviceType, search } = req.query;
    const limit = Math.min(Number(req.query.limit) || 100, 500);

    const authUser = decodeAuthToken(req);
    const queryTenantId =
      authUser?.role === 'superadmin'
        ? (req.query.shopId || null)
        : (authUser?.tenantId || req.tenantId || null);

    if (mongoose.connection.readyState === 1) {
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

      const orders = await Order.find(query).sort({ createdAt: -1 }).limit(limit);
      return res.status(200).json({
        success: true,
        source: 'mongodb',
        count: orders.length,
        data: orders,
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
router.get('/:orderNumber', async (req, res, next) => {
  try {
    const orderNum = req.params.orderNumber.trim().toUpperCase();
    const authUser = decodeAuthToken(req);
    const queryTenantId =
      authUser?.role === 'superadmin'
        ? (req.query.shopId || null)
        : (authUser?.tenantId || req.tenantId || null);
    const tenantFilter = queryTenantId ? { tenantId: queryTenantId } : {};

    if (mongoose.connection.readyState === 1) {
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

export default router;
