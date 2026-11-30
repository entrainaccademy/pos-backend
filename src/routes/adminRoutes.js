import express from 'express';
import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import { verifyAdmin } from '../middleware/authMiddleware.js';
import { memoryOrders } from './orderRoutes.js';
import { memoryProducts } from './productRoutes.js';

const router = express.Router();

// Helper to get Kolkata date key (YYYY-MM-DD)
function getKolkataDateKey(dateInput) {
  const d = new Date(dateInput);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

// GET /api/admin/stats - Sales and order summaries for Admin Dashboard
router.get('/stats', verifyAdmin, async (req, res, next) => {
  try {
    const now = new Date();
    const todayKey = getKolkataDateKey(now);

    // Calculate yesterday key
    const yesterdayDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const yesterdayKey = getKolkataDateKey(yesterdayDate);

    // Calculate 7-day range ending today
    const weekDays = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
      const key = getKolkataDateKey(d);
      const dayLabel = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
      }).format(d);
      weekDays.push({
        dateKey: key,
        dayLabel,
        dayNum: new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric' }).format(d),
        isToday: key === todayKey,
        total: 0,
      });
    }

    // Current month prefix (YYYY-MM)
    const currentMonthPrefix = todayKey.slice(0, 7);
    const prevMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevMonthPrefix = getKolkataDateKey(prevMonthDate).slice(0, 7);

    // Calculate 7 days ago and 14 days ago for week comparisons
    const sevenDaysAgoDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const fourteenDaysAgoDate = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

    let ordersList = [];
    let productsList = [];

    const tenantId = req.user?.role === 'superadmin' ? (req.query.shopId || null) : req.user?.tenantId;
    const tenantFilter = tenantId ? { tenantId } : {};

    if (mongoose.connection.readyState === 1) {
      ordersList = await Order.find(tenantFilter).sort({ createdAt: -1 });
      productsList = await Product.find(tenantFilter);
    } else {
      ordersList = (memoryOrders || []).filter((o) => {
        if (!tenantId || tenantId === 'all') return true;
        return String(o.tenantId) === String(tenantId);
      });
      productsList = (memoryProducts || []).filter((p) => !tenantId || String(p.tenantId) === String(tenantId));
    }

    let totalSales = 0;
    let todaySales = 0;
    let todayOrdersCount = 0;
    let yesterdaySales = 0;
    let thisWeekSales = 0;
    let lastWeekSales = 0;
    let thisMonthSales = 0;
    let lastMonthSales = 0;

    const categoryMap = {};
    const paymentStats = {
      UPI: { count: 0, total: 0 },
      Cash: { count: 0, total: 0 },
      Card: { count: 0, total: 0 },
    };
    const serviceTypeStats = {
      Takeaway: { count: 0, total: 0 },
      'Dine in': { count: 0, total: 0 },
    };

    ordersList.forEach((ord) => {
      // Revenue eligibility check: Only count actual paid/completed orders.
      // Strictly exclude cancelled, pending, unpaid, and draft orders.
      const paymentStatus = String(ord.paymentStatus || '').toUpperCase();
      const orderStatus = String(ord.orderStatus || '').toUpperCase();

      const isCancelled = paymentStatus === 'CANCELLED' || orderStatus === 'CANCELLED';
      const isPendingOrUnpaid = paymentStatus === 'PENDING' || paymentStatus === 'UNPAID' || orderStatus === 'DRAFT' || orderStatus === 'PENDING';
      const isPaid = paymentStatus === 'PAID' || paymentStatus === 'COMPLETED' || orderStatus === 'COMPLETED';

      // Skip non-eligible orders from sales revenue calculations
      if (isCancelled || isPendingOrUnpaid || !isPaid) return;

      const orderTotal = Number(ord.total) || 0;
      totalSales += orderTotal;

      const orderCreatedAt = new Date(ord.createdAt);
      const orderDateKey = getKolkataDateKey(orderCreatedAt);

      // Today
      if (orderDateKey === todayKey) {
        todaySales += orderTotal;
        todayOrdersCount += 1;
      }

      // Yesterday
      if (orderDateKey === yesterdayKey) {
        yesterdaySales += orderTotal;
      }

      // 7-day breakdown & this week total
      const daySlot = weekDays.find((w) => w.dateKey === orderDateKey);
      if (daySlot) {
        daySlot.total += orderTotal;
        thisWeekSales += orderTotal;
      }

      // Prior 7 days for comparison
      if (orderCreatedAt >= fourteenDaysAgoDate && orderCreatedAt < sevenDaysAgoDate) {
        lastWeekSales += orderTotal;
      }

      // Monthly
      if (orderDateKey.startsWith(currentMonthPrefix)) {
        thisMonthSales += orderTotal;
      }
      if (orderDateKey.startsWith(prevMonthPrefix)) {
        lastMonthSales += orderTotal;
      }

      // Category breakdown from items
      if (Array.isArray(ord.items)) {
        ord.items.forEach((item) => {
          const cat = item.category || 'Dessert';
          const lineTotal = Number(item.total) || (Number(item.price) || 0) * (Number(item.quantity) || 1);
          if (!categoryMap[cat]) {
            categoryMap[cat] = { name: cat, revenue: 0, count: 0 };
          }
          categoryMap[cat].revenue += lineTotal;
          categoryMap[cat].count += Number(item.quantity) || 1;
        });
      }

      // Payment & service stats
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

    // Compute Category Percentages
    const categorySales = Object.values(categoryMap).map((c) => {
      const share = totalSales > 0 ? Math.round((c.revenue / totalSales) * 1000) / 10 : 0;
      return {
        ...c,
        percentage: share,
      };
    }).sort((a, b) => b.revenue - a.revenue);

    // Compute stock refill counts
    let lowStockCount = 0;
    let outOfStockCount = 0;

    productsList.forEach((p) => {
      const qty = Number(p.stockQuantity ?? 50);
      const threshold = Number(p.lowStockAlert ?? 10);
      const tracking = p.trackStock !== false;

      if (!p.isAvailable || (tracking && qty <= 0)) {
        outOfStockCount += 1;
      } else if (tracking && qty <= threshold) {
        lowStockCount += 1;
      }
    });

    const needRefillCount = lowStockCount + outOfStockCount;

    // Comparisons (show percentage only when valid prior period exists)
    const todayComparison = yesterdaySales > 0
      ? Math.round(((todaySales - yesterdaySales) / yesterdaySales) * 100)
      : null;

    const weekComparison = lastWeekSales > 0
      ? Math.round(((thisWeekSales - lastWeekSales) / lastWeekSales) * 100)
      : null;

    const monthComparison = lastMonthSales > 0
      ? Math.round(((thisMonthSales - lastMonthSales) / lastMonthSales) * 100)
      : null;

    const totalOrdersCount = ordersList.length;
    const averageOrderValue = totalOrdersCount > 0 ? Math.round(totalSales / totalOrdersCount) : 0;

    // Filter today's completed orders, newest first
    const todayOrders = ordersList.filter((ord) => {
      const key = getKolkataDateKey(new Date(ord.createdAt));
      return key === todayKey && (ord.paymentStatus === 'PAID' || ord.orderStatus === 'CONFIRMED');
    });

    // Lithos Dashboard Metrics
    let dineInSales = 0;
    let homeDeliverySales = 0;
    let takeawaySales = 0;
    let completedOrders = 0;
    let activeOrders = 0;
    let cancelledOrders = 0;
    let totalCovers = 0;
    let onlineOrdersCount = 0;
    let onlineRevenue = 0;
    const tablesUsedSet = new Set();
    let yesterdayOrdersCount = 0;
    let yesterdayCovers = 0;
    let yesterdayOnlineOrders = 0;

    ordersList.forEach((ord) => {
      const ordDateKey = getKolkataDateKey(new Date(ord.createdAt));
      const ordTotal = Number(ord.total) || 0;
      const isCancelled = ord.paymentStatus === 'CANCELLED' || ord.orderStatus === 'CANCELLED';

      if (ordDateKey === todayKey) {
        if (isCancelled) {
          cancelledOrders++;
        } else {
          if (ord.orderStatus === 'COMPLETED' || ord.paymentStatus === 'PAID') {
            completedOrders++;
          } else {
            activeOrders++;
          }
          const sType = String(ord.serviceType || '').toLowerCase();
          if (sType.includes('dine')) {
            dineInSales += ordTotal;
            if (ord.tableNumber) tablesUsedSet.add(ord.tableNumber);
          } else if (sType.includes('delivery')) {
            homeDeliverySales += ordTotal;
            onlineOrdersCount++;
            onlineRevenue += ordTotal;
          } else {
            takeawaySales += ordTotal;
          }
          const coversInOrder = (ord.items || []).reduce((sum, it) => sum + (Number(it.quantity) || 1), 0);
          totalCovers += Math.max(1, coversInOrder);
        }
      } else if (ordDateKey === yesterdayKey && !isCancelled) {
        yesterdayOrdersCount++;
        const coversInOrder = (ord.items || []).reduce((sum, it) => sum + (Number(it.quantity) || 1), 0);
        yesterdayCovers += Math.max(1, coversInOrder);
        const sType = String(ord.serviceType || '').toLowerCase();
        if (sType.includes('delivery')) yesterdayOnlineOrders++;
      }
    });

    const revenueGrowth = yesterdaySales > 0 ? Math.round(((todaySales - yesterdaySales) / yesterdaySales) * 100) : 0;
    const ordersGrowth = yesterdayOrdersCount > 0 ? Math.round(((todayOrdersCount - yesterdayOrdersCount) / yesterdayOrdersCount) * 100) : 0;
    const coversGrowth = yesterdayCovers > 0 ? Math.round(((totalCovers - yesterdayCovers) / yesterdayCovers) * 100) : 0;
    const onlineGrowth = yesterdayOnlineOrders > 0 ? Math.round(((onlineOrdersCount - yesterdayOnlineOrders) / yesterdayOnlineOrders) * 100) : 0;
    const revPerCover = totalCovers > 0 ? Math.round((todaySales / totalCovers) * 100) / 100 : 0;
    const tablesUsed = tablesUsedSet.size;
    const totalTables = 12;
    const turnoverRate = tablesUsed > 0 ? `${Math.round((completedOrders / Math.max(1, tablesUsed)) * 10) / 10}x` : '0x';
    const onlinePercentage = todayOrdersCount > 0 ? Math.round((onlineOrdersCount / todayOrdersCount) * 100) : 0;

    const channelPerformance = {
      totalRevenue: todaySales,
      channelsCount: (dineInSales > 0 ? 1 : 0) + (takeawaySales > 0 ? 1 : 0) + (homeDeliverySales > 0 ? 1 : 0),
      channels: [
        { id: 'dine_in', name: 'Dine-In', revenue: dineInSales, percentage: todaySales > 0 ? Math.round((dineInSales / todaySales) * 100) : 0, color: '#3B82F6' },
        { id: 'takeaway', name: 'Takeaway', revenue: takeawaySales, percentage: todaySales > 0 ? Math.round((takeawaySales / todaySales) * 100) : 0, color: '#F97316' },
        { id: 'home_delivery', name: 'Home Delivery', revenue: homeDeliverySales, percentage: todaySales > 0 ? Math.round((homeDeliverySales / todaySales) * 100) : 0, color: '#10B981' },
      ],
    };

    res.status(200).json({
      success: true,
      source: mongoose.connection.readyState === 1 ? 'mongodb' : 'memory-fallback',
      data: {
        lithosStats: {
          todayRevenue: {
            total: todaySales,
            dineIn: dineInSales,
            homeDelivery: homeDeliverySales,
            takeaway: takeawaySales,
            growthPercent: revenueGrowth,
          },
          orders: {
            total: todayOrdersCount,
            completed: completedOrders,
            active: activeOrders,
            cancelled: cancelledOrders,
            growthPercent: ordersGrowth,
          },
          covers: {
            total: totalCovers,
            revPerCover,
            peakHour: '—',
            growthPercent: coversGrowth,
          },
          tableTurnover: {
            rate: turnoverRate,
            avgTime: completedOrders > 0 ? '25 min' : '0 min',
            tablesUsed: `${tablesUsed}/${totalTables}`,
            growthPercent: 0,
          },
          onlineOrders: {
            total: onlineOrdersCount,
            revenue: onlineRevenue,
            avgPrepTime: onlineOrdersCount > 0 ? '15 min' : '0 min',
            percentage: onlinePercentage,
            growthPercent: onlineGrowth,
          },
          revenueLast7Days: {
            days: weekDays.map((w) => ({
              day: w.dayLabel,
              date: w.dateKey,
              revenue: w.total,
              orders: 0,
              isToday: w.isToday,
            })),
            previousPeriodRevenue: lastWeekSales,
            comparisonPercent: weekComparison || 0,
          },
          channelPerformance,
        },
        totalSales,
        totalOrders: totalOrdersCount,
        todaySales,
        todayOrders: todayOrdersCount,
        thisWeekSales,
        thisMonthSales,
        yesterdaySales,
        lastWeekSales,
        lastMonthSales,
        todayComparison,
        weekComparison,
        monthComparison,
        averageOrderValue,
        paymentStats,
        serviceTypeStats,
        productsCount: productsList.length,
        activeProductsCount: productsList.filter((p) => p.isAvailable).length,
        stockNeedsRefill: {
          needRefillCount,
          outOfStockCount,
          lowStockCount,
        },
        weekDaysBreakdown: weekDays,
        categorySales,
        todayOrdersList: todayOrders,
        recentOrders: ordersList.slice(0, 8),
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
