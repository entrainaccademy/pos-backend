import express from 'express';
import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import { verifyAdmin } from '../middleware/authMiddleware.js';
import { memoryOrders } from './orderRoutes.js';

const router = express.Router();

// GET /api/admin/stats - Sales and order summaries for Admin Dashboard
router.get('/stats', verifyAdmin, async (req, res, next) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (mongoose.connection.readyState === 1) {
      // Fetch all orders to compute stats
      const allOrders = await Order.find().sort({ createdAt: -1 });
      const productsCount = await Product.countDocuments();
      const activeProductsCount = await Product.countDocuments({ isAvailable: true });

      let totalSales = 0;
      let todaySales = 0;
      let todayOrdersCount = 0;

      const paymentStats = {
        UPI: { count: 0, total: 0 },
        Cash: { count: 0, total: 0 },
        Card: { count: 0, total: 0 },
      };

      const serviceTypeStats = {
        Takeaway: { count: 0, total: 0 },
        'Dine in': { count: 0, total: 0 },
      };

      allOrders.forEach((ord) => {
        const orderTotal = Number(ord.total) || 0;
        totalSales += orderTotal;

        const orderDate = new Date(ord.createdAt);
        if (orderDate >= today) {
          todaySales += orderTotal;
          todayOrdersCount += 1;
        }

        const method = ord.paymentMethod || 'UPI';
        if (paymentStats[method]) {
          paymentStats[method].count += 1;
          paymentStats[method].total += orderTotal;
        }

        const sType = ord.serviceType || 'Takeaway';
        if (serviceTypeStats[sType]) {
          serviceTypeStats[sType].count += 1;
          serviceTypeStats[sType].total += orderTotal;
        }
      });

      const totalOrdersCount = allOrders.length;
      const averageOrderValue = totalOrdersCount > 0 ? Math.round(totalSales / totalOrdersCount) : 0;

      return res.status(200).json({
        success: true,
        source: 'mongodb',
        data: {
          totalSales,
          totalOrders: totalOrdersCount,
          todaySales,
          todayOrders: todayOrdersCount,
          averageOrderValue,
          paymentStats,
          serviceTypeStats,
          productsCount,
          activeProductsCount,
          recentOrders: allOrders.slice(0, 5),
        },
      });
    }

    // In-memory fallback
    let totalSales = 0;
    let todaySales = 0;
    let todayOrdersCount = 0;

    const paymentStats = {
      UPI: { count: 0, total: 0 },
      Cash: { count: 0, total: 0 },
      Card: { count: 0, total: 0 },
    };

    const serviceTypeStats = {
      Takeaway: { count: 0, total: 0 },
      'Dine in': { count: 0, total: 0 },
    };

    memoryOrders.forEach((ord) => {
      const orderTotal = Number(ord.total) || 0;
      totalSales += orderTotal;

      const orderDate = new Date(ord.createdAt);
      if (orderDate >= today) {
        todaySales += orderTotal;
        todayOrdersCount += 1;
      }

      const method = ord.paymentMethod || 'UPI';
      if (paymentStats[method]) {
        paymentStats[method].count += 1;
        paymentStats[method].total += orderTotal;
      }

      const sType = ord.serviceType || 'Takeaway';
      if (serviceTypeStats[sType]) {
        serviceTypeStats[sType].count += 1;
        serviceTypeStats[sType].total += orderTotal;
      }
    });

    const totalOrdersCount = memoryOrders.length;
    const averageOrderValue = totalOrdersCount > 0 ? Math.round(totalSales / totalOrdersCount) : 0;

    res.status(200).json({
      success: true,
      source: 'memory-fallback',
      data: {
        totalSales,
        totalOrders: totalOrdersCount,
        todaySales,
        todayOrders: todayOrdersCount,
        averageOrderValue,
        paymentStats,
        serviceTypeStats,
        productsCount: 16,
        activeProductsCount: 16,
        recentOrders: memoryOrders.slice(0, 5),
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
