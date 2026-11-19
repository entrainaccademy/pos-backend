import express from 'express';
import mongoose from 'mongoose';
import Order from '../models/Order.js';

const router = express.Router();

// Fallback in-memory order store when MongoDB connection is not yet ready or IP is unwhitelisted
export const memoryOrders = [];
let memoryOrderSeq = 0;

// POST /api/orders - Create an order after cashier confirms payment
router.post('/', async (req, res, next) => {
  try {
    const {
      serviceType,
      tableNumber,
      items,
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

    // 2. Validate items array
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Order must contain at least one item.',
      });
    }

    // Validate each item
    const sanitizedItems = [];
    let calculatedSubtotal = 0;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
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

    // 4. Calculate / verify financials
    const validatedSubtotal = Number(subtotal) || calculatedSubtotal;
    const validatedDiscount = Math.min(Number(discount) || 0, validatedSubtotal);
    const taxable = Math.max(0, validatedSubtotal - validatedDiscount);
    const calculatedTax = Math.round(taxable * 0.05 * 100) / 100;
    const validatedTax = tax !== undefined ? Number(tax) : calculatedTax;
    const validatedTotal = total !== undefined ? Math.round(Number(total)) : Math.round(taxable + calculatedTax);

    // 5. If MongoDB is connected, save to MongoDB
    if (mongoose.connection.readyState === 1) {
      const { orderNumber, pickupToken } = await Order.generateNextIdentifiers();

      const newOrder = new Order({
        orderNumber,
        pickupToken,
        serviceType,
        tableNumber: serviceType === 'Dine in' ? (tableNumber || 'Table 1') : null,
        items: sanitizedItems,
        subtotal: validatedSubtotal,
        discount: validatedDiscount,
        discountPercent: Number(discountPercent) || 0,
        tax: validatedTax,
        taxRate: 5,
        total: validatedTotal,
        paymentMethod,
        paymentStatus: 'PAID', // Cashier counter confirmed
        orderStatus: 'CONFIRMED',
        cashTendered: paymentMethod === 'Cash' && cashTendered ? Number(cashTendered) : null,
        changeDue: paymentMethod === 'Cash' && changeDue !== undefined ? Number(changeDue) : null,
        kitchenNotes: kitchenNotes ? String(kitchenNotes).trim() : '',
      });

      const savedOrder = await newOrder.save();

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
      orderNumber,
      pickupToken,
      serviceType,
      tableNumber: serviceType === 'Dine in' ? (tableNumber || 'Table 1') : null,
      items: sanitizedItems,
      subtotal: validatedSubtotal,
      discount: validatedDiscount,
      discountPercent: Number(discountPercent) || 0,
      tax: validatedTax,
      taxRate: 5,
      total: validatedTotal,
      paymentMethod,
      paymentStatus: 'PAID',
      orderStatus: 'CONFIRMED',
      cashTendered: paymentMethod === 'Cash' && cashTendered ? Number(cashTendered) : null,
      changeDue: paymentMethod === 'Cash' && changeDue !== undefined ? Number(changeDue) : null,
      kitchenNotes: kitchenNotes ? String(kitchenNotes).trim() : '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    memoryOrders.unshift(memoryOrder);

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
    const limit = Math.min(Number(req.query.limit) || 100, 200);

    if (mongoose.connection.readyState === 1) {
      const query = {};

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

    // In-memory fallback
    let filtered = [...memoryOrders];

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

    if (mongoose.connection.readyState === 1) {
      const order = await Order.findOne({ orderNumber: orderNum });
      if (!order) {
        return res.status(404).json({
          success: false,
          error: `Order with number "${orderNum}" was not found.`,
        });
      }
      return res.status(200).json({
        success: true,
        source: 'mongodb',
        data: order,
      });
    }

    // In-memory lookup
    const order = memoryOrders.find((o) => o.orderNumber === orderNum);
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
