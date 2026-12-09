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

    const tenantId = req.user?.role === 'superadmin' ? (req.query.shopId || null) : req.user?.tenantId;
    const tenantFilter = tenantId ? { tenantId } : {};

    let totalSales = 0;
    let totalOrdersCount = 0;
    let todaySales = 0;
    let todayOrdersCount = 0;
    let yesterdaySales = 0;
    let thisWeekSales = 0;
    let lastWeekSales = 0;
    let thisMonthSales = 0;
    let lastMonthSales = 0;

    let categorySales = [];
    const paymentStats = {
      UPI: { count: 0, total: 0 },
      Cash: { count: 0, total: 0 },
      Card: { count: 0, total: 0 },
    };
    const serviceTypeStats = {
      Takeaway: { count: 0, total: 0 },
      'Dine in': { count: 0, total: 0 },
    };

    let productsCount = 0;
    let activeProductsCount = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;

    let todayOrders = [];
    let recentOrders = [];

    let dineInSales = 0;
    let homeDeliverySales = 0;
    let takeawaySales = 0;
    let completedOrders = 0;
    let activeOrders = 0;
    let cancelledOrders = 0;
    let totalCovers = 0;
    let onlineOrdersCount = 0;
    let onlineRevenue = 0;
    let tablesUsed = 0;
    let yesterdayOrdersCount = 0;
    let yesterdayCovers = 0;
    let yesterdayOnlineOrders = 0;

    if (mongoose.connection.readyState === 1) {
      const weekDateKeys = weekDays.map((w) => w.dateKey);
      // Query window with safety buffer so UTC boundary covers IST today
      const todayUtcStartBuffer = new Date(now.getTime() - 36 * 60 * 60 * 1000);

      const payUpper = { $toUpper: { $ifNull: ['$paymentStatus', ''] } };
      const ordUpper = { $toUpper: { $ifNull: ['$orderStatus', ''] } };
      const isCancelledExpr = {
        $or: [{ $eq: [payUpper, 'CANCELLED'] }, { $eq: [ordUpper, 'CANCELLED'] }],
      };
      const isPendingExpr = {
        $or: [
          { $in: [payUpper, ['PENDING', 'UNPAID']] },
          { $in: [ordUpper, ['DRAFT', 'PENDING']] },
        ],
      };
      const isPaidExpr = {
        $or: [{ $in: [payUpper, ['PAID', 'COMPLETED']] }, { $eq: [ordUpper, 'COMPLETED'] }],
      };
      const isEligibleSalesExpr = {
        $and: [{ $not: [isCancelledExpr] }, { $not: [isPendingExpr] }, isPaidExpr],
      };
      const dateKeyExpr = {
        $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' },
      };
      const monthKeyExpr = {
        $substrBytes: [dateKeyExpr, 0, 7],
      };
      const orderTotalExpr = { $convert: { input: '$total', to: 'double', onError: 0, onNull: 0 } };
      const coversInOrderExpr = {
        $max: [
          1,
          {
            $reduce: {
              input: { $ifNull: ['$items', []] },
              initialValue: 0,
              in: {
                $add: [
                  '$$value',
                  { $convert: { input: '$$this.quantity', to: 'double', onError: 1, onNull: 1 } },
                ],
              },
            },
          },
        ],
      };
      const svcLowerExpr = { $toLower: { $ifNull: ['$serviceType', ''] } };
      const isDineInExpr = { $gte: [{ $indexOfCP: [svcLowerExpr, 'dine'] }, 0] };
      const isDeliveryExpr = { $gte: [{ $indexOfCP: [svcLowerExpr, 'delivery'] }, 0] };

      const [orderFacetArr, prodAggArr, recentDocs, todayOrderCandidates] = await Promise.all([
        Order.aggregate([
          { $match: tenantFilter },
          {
            $facet: {
              overall: [
                {
                  $group: {
                    _id: null,
                    totalOrdersCount: { $sum: 1 },
                    totalSales: { $sum: { $cond: [isEligibleSalesExpr, orderTotalExpr, 0] } },
                    todaySales: {
                      $sum: {
                        $cond: [{ $and: [isEligibleSalesExpr, { $eq: [dateKeyExpr, todayKey] }] }, orderTotalExpr, 0],
                      },
                    },
                    todayOrdersCount: {
                      $sum: { $cond: [{ $and: [isEligibleSalesExpr, { $eq: [dateKeyExpr, todayKey] }] }, 1, 0] },
                    },
                    yesterdaySales: {
                      $sum: {
                        $cond: [{ $and: [isEligibleSalesExpr, { $eq: [dateKeyExpr, yesterdayKey] }] }, orderTotalExpr, 0],
                      },
                    },
                    thisWeekSales: {
                      $sum: {
                        $cond: [{ $and: [isEligibleSalesExpr, { $in: [dateKeyExpr, weekDateKeys] }] }, orderTotalExpr, 0],
                      },
                    },
                    lastWeekSales: {
                      $sum: {
                        $cond: [
                          {
                            $and: [
                              isEligibleSalesExpr,
                              { $gte: ['$createdAt', fourteenDaysAgoDate] },
                              { $lt: ['$createdAt', sevenDaysAgoDate] },
                            ],
                          },
                          orderTotalExpr,
                          0,
                        ],
                      },
                    },
                    thisMonthSales: {
                      $sum: {
                        $cond: [{ $and: [isEligibleSalesExpr, { $eq: [monthKeyExpr, currentMonthPrefix] }] }, orderTotalExpr, 0],
                      },
                    },
                    lastMonthSales: {
                      $sum: {
                        $cond: [{ $and: [isEligibleSalesExpr, { $eq: [monthKeyExpr, prevMonthPrefix] }] }, orderTotalExpr, 0],
                      },
                    },
                  },
                },
              ],
              weekBreakdown: [
                { $match: { $expr: { $and: [isEligibleSalesExpr, { $in: [dateKeyExpr, weekDateKeys] }] } } },
                { $group: { _id: dateKeyExpr, total: { $sum: orderTotalExpr } } },
              ],
              byPayment: [
                { $match: { $expr: isEligibleSalesExpr } },
                { $group: { _id: { $ifNull: ['$paymentMethod', 'UPI'] }, count: { $sum: 1 }, total: { $sum: orderTotalExpr } } },
              ],
              byServiceType: [
                { $match: { $expr: isEligibleSalesExpr } },
                { $group: { _id: { $ifNull: ['$serviceType', 'Takeaway'] }, count: { $sum: 1 }, total: { $sum: orderTotalExpr } } },
              ],
              byCategory: [
                { $match: { $expr: isEligibleSalesExpr } },
                { $unwind: { path: '$items', preserveNullAndEmptyArrays: false } },
                {
                  $group: {
                    _id: { $ifNull: ['$items.category', 'Dessert'] },
                    revenue: {
                      $sum: {
                        $cond: [
                          { $gt: [{ $convert: { input: '$items.total', to: 'double', onError: 0, onNull: 0 } }, 0] },
                          { $convert: { input: '$items.total', to: 'double', onError: 0, onNull: 0 } },
                          {
                            $multiply: [
                              { $convert: { input: '$items.price', to: 'double', onError: 0, onNull: 0 } },
                              { $ifNull: [{ $convert: { input: '$items.quantity', to: 'double', onError: null, onNull: null } }, 1] },
                            ],
                          },
                        ],
                      },
                    },
                    count: {
                      $sum: {
                        $cond: [
                          { $gt: [{ $convert: { input: '$items.quantity', to: 'double', onError: 0, onNull: 0 } }, 0] },
                          { $convert: { input: '$items.quantity', to: 'double', onError: 0, onNull: 0 } },
                          1,
                        ],
                      },
                    },
                  },
                },
                { $sort: { revenue: -1, _id: 1 } },
              ],
              lithosToday: [
                { $match: { $expr: { $eq: [dateKeyExpr, todayKey] } } },
                {
                  $group: {
                    _id: null,
                    cancelledOrders: { $sum: { $cond: [isCancelledExpr, 1, 0] } },
                    completedOrders: {
                      $sum: {
                        $cond: [
                          {
                            $and: [
                              { $not: [isCancelledExpr] },
                              { $or: [{ $eq: ['$orderStatus', 'COMPLETED'] }, { $eq: ['$paymentStatus', 'PAID'] }] },
                            ],
                          },
                          1,
                          0,
                        ],
                      },
                    },
                    activeOrders: {
                      $sum: {
                        $cond: [
                          {
                            $and: [
                              { $not: [isCancelledExpr] },
                              { $not: [{ $or: [{ $eq: ['$orderStatus', 'COMPLETED'] }, { $eq: ['$paymentStatus', 'PAID'] }] }] },
                            ],
                          },
                          1,
                          0,
                        ],
                      },
                    },
                    dineInSales: {
                      $sum: { $cond: [{ $and: [{ $not: [isCancelledExpr] }, isDineInExpr] }, orderTotalExpr, 0] },
                    },
                    homeDeliverySales: {
                      $sum: {
                        $cond: [{ $and: [{ $not: [isCancelledExpr] }, { $not: [isDineInExpr] }, isDeliveryExpr] }, orderTotalExpr, 0],
                      },
                    },
                    takeawaySales: {
                      $sum: {
                        $cond: [
                          { $and: [{ $not: [isCancelledExpr] }, { $not: [isDineInExpr] }, { $not: [isDeliveryExpr] }] },
                          orderTotalExpr,
                          0,
                        ],
                      },
                    },
                    onlineOrdersCount: {
                      $sum: {
                        $cond: [{ $and: [{ $not: [isCancelledExpr] }, { $not: [isDineInExpr] }, isDeliveryExpr] }, 1, 0],
                      },
                    },
                    onlineRevenue: {
                      $sum: {
                        $cond: [{ $and: [{ $not: [isCancelledExpr] }, { $not: [isDineInExpr] }, isDeliveryExpr] }, orderTotalExpr, 0],
                      },
                    },
                    totalCovers: { $sum: { $cond: [{ $not: [isCancelledExpr] }, coversInOrderExpr, 0] } },
                    tablesUsedSet: {
                      $addToSet: {
                        $cond: [
                          { $and: [{ $not: [isCancelledExpr] }, isDineInExpr, { $gt: [{ $strLenCP: { $ifNull: ['$tableNumber', ''] } }, 0] }] },
                          '$tableNumber',
                          '$$REMOVE',
                        ],
                      },
                    },
                  },
                },
              ],
              lithosYesterday: [
                { $match: { $expr: { $and: [{ $eq: [dateKeyExpr, yesterdayKey] }, { $not: [isCancelledExpr] }] } } },
                {
                  $group: {
                    _id: null,
                    yesterdayOrdersCount: { $sum: 1 },
                    yesterdayCovers: { $sum: coversInOrderExpr },
                    yesterdayOnlineOrders: {
                      $sum: { $cond: [{ $and: [{ $not: [isDineInExpr] }, isDeliveryExpr] }, 1, 0] },
                    },
                  },
                },
              ],
            },
          },
        ]),
        Product.aggregate([
          { $match: tenantFilter },
          {
            $project: {
              isAvailable: 1,
              qty: { $ifNull: ['$stockQuantity', 50] },
              threshold: { $ifNull: ['$lowStockAlert', 10] },
              tracking: { $ne: ['$trackStock', false] },
            },
          },
          {
            $group: {
              _id: null,
              productsCount: { $sum: 1 },
              activeProductsCount: { $sum: { $cond: ['$isAvailable', 1, 0] } },
              outOfStockCount: {
                $sum: {
                  $cond: [{ $or: [{ $not: ['$isAvailable'] }, { $and: ['$tracking', { $lte: ['$qty', 0] }] }] }, 1, 0],
                },
              },
              lowStockCount: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        '$isAvailable',
                        { $or: [{ $not: ['$tracking'] }, { $gt: ['$qty', 0] }] },
                        '$tracking',
                        { $lte: ['$qty', '$threshold'] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
            },
          },
        ]),
        Order.find(tenantFilter)
          .select('-deductedMovements -__v')
          .sort({ createdAt: -1 })
          .limit(8)
          .lean(),
        Order.find({
          ...tenantFilter,
          createdAt: { $gte: todayUtcStartBuffer },
          $or: [{ paymentStatus: 'PAID' }, { orderStatus: 'CONFIRMED' }],
        })
          .select('-deductedMovements -__v')
          .sort({ createdAt: -1 })
          .lean(),
      ]);

      const facet = orderFacetArr[0] || {};
      const ov = (facet.overall && facet.overall[0]) || {};
      totalOrdersCount = ov.totalOrdersCount || 0;
      totalSales = ov.totalSales || 0;
      todaySales = ov.todaySales || 0;
      todayOrdersCount = ov.todayOrdersCount || 0;
      yesterdaySales = ov.yesterdaySales || 0;
      thisWeekSales = ov.thisWeekSales || 0;
      lastWeekSales = ov.lastWeekSales || 0;
      thisMonthSales = ov.thisMonthSales || 0;
      lastMonthSales = ov.lastMonthSales || 0;

      for (const wd of facet.weekBreakdown || []) {
        const slot = weekDays.find((w) => w.dateKey === wd._id);
        if (slot) slot.total = wd.total || 0;
      }

      for (const pm of facet.byPayment || []) {
        if (paymentStats[pm._id]) {
          paymentStats[pm._id].count = pm.count || 0;
          paymentStats[pm._id].total = pm.total || 0;
        }
      }

      for (const st of facet.byServiceType || []) {
        if (serviceTypeStats[st._id]) {
          serviceTypeStats[st._id].count = st.count || 0;
          serviceTypeStats[st._id].total = st.total || 0;
        }
      }

      categorySales = (facet.byCategory || []).map((c) => ({
        name: c._id,
        revenue: c.revenue || 0,
        count: c.count || 0,
        percentage: totalSales > 0 ? Math.round((c.revenue / totalSales) * 1000) / 10 : 0,
      }));

      const lt = (facet.lithosToday && facet.lithosToday[0]) || {};
      dineInSales = lt.dineInSales || 0;
      homeDeliverySales = lt.homeDeliverySales || 0;
      takeawaySales = lt.takeawaySales || 0;
      completedOrders = lt.completedOrders || 0;
      activeOrders = lt.activeOrders || 0;
      cancelledOrders = lt.cancelledOrders || 0;
      totalCovers = lt.totalCovers || 0;
      onlineOrdersCount = lt.onlineOrdersCount || 0;
      onlineRevenue = lt.onlineRevenue || 0;
      tablesUsed = Array.isArray(lt.tablesUsedSet) ? lt.tablesUsedSet.length : 0;

      const ly = (facet.lithosYesterday && facet.lithosYesterday[0]) || {};
      yesterdayOrdersCount = ly.yesterdayOrdersCount || 0;
      yesterdayCovers = ly.yesterdayCovers || 0;
      yesterdayOnlineOrders = ly.yesterdayOnlineOrders || 0;

      const pa = prodAggArr[0] || {};
      productsCount = pa.productsCount || 0;
      activeProductsCount = pa.activeProductsCount || 0;
      outOfStockCount = pa.outOfStockCount || 0;
      lowStockCount = pa.lowStockCount || 0;

      recentOrders = recentDocs;
      todayOrders = todayOrderCandidates.filter((ord) => getKolkataDateKey(new Date(ord.createdAt)) === todayKey);
    } else {
      const ordersList = (memoryOrders || []).filter((o) => {
        if (!tenantId || tenantId === 'all') return true;
        return String(o.tenantId) === String(tenantId);
      });
      const productsList = (memoryProducts || []).filter((p) => !tenantId || String(p.tenantId) === String(tenantId));

      const categoryMap = {};
      ordersList.forEach((ord) => {
        const paymentStatus = String(ord.paymentStatus || '').toUpperCase();
        const orderStatus = String(ord.orderStatus || '').toUpperCase();
        const isCancelled = paymentStatus === 'CANCELLED' || orderStatus === 'CANCELLED';
        const isPendingOrUnpaid = paymentStatus === 'PENDING' || paymentStatus === 'UNPAID' || orderStatus === 'DRAFT' || orderStatus === 'PENDING';
        const isPaid = paymentStatus === 'PAID' || paymentStatus === 'COMPLETED' || orderStatus === 'COMPLETED';
        if (isCancelled || isPendingOrUnpaid || !isPaid) return;

        const orderTotal = Number(ord.total) || 0;
        totalSales += orderTotal;
        const orderCreatedAt = new Date(ord.createdAt);
        const orderDateKey = getKolkataDateKey(orderCreatedAt);

        if (orderDateKey === todayKey) {
          todaySales += orderTotal;
          todayOrdersCount += 1;
        }
        if (orderDateKey === yesterdayKey) yesterdaySales += orderTotal;
        const daySlot = weekDays.find((w) => w.dateKey === orderDateKey);
        if (daySlot) {
          daySlot.total += orderTotal;
          thisWeekSales += orderTotal;
        }
        if (orderCreatedAt >= fourteenDaysAgoDate && orderCreatedAt < sevenDaysAgoDate) lastWeekSales += orderTotal;
        if (orderDateKey.startsWith(currentMonthPrefix)) thisMonthSales += orderTotal;
        if (orderDateKey.startsWith(prevMonthPrefix)) lastMonthSales += orderTotal;

        if (Array.isArray(ord.items)) {
          ord.items.forEach((item) => {
            const cat = item.category || 'Dessert';
            const lineTotal = Number(item.total) || (Number(item.price) || 0) * (Number(item.quantity) || 1);
            if (!categoryMap[cat]) categoryMap[cat] = { name: cat, revenue: 0, count: 0 };
            categoryMap[cat].revenue += lineTotal;
            categoryMap[cat].count += Number(item.quantity) || 1;
          });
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

      categorySales = Object.values(categoryMap)
        .map((c) => ({ ...c, percentage: totalSales > 0 ? Math.round((c.revenue / totalSales) * 1000) / 10 : 0 }))
        .sort((a, b) => b.revenue - a.revenue);

      productsCount = productsList.length;
      activeProductsCount = productsList.filter((p) => p.isAvailable).length;
      productsList.forEach((p) => {
        const qty = Number(p.stockQuantity ?? 50);
        const threshold = Number(p.lowStockAlert ?? 10);
        const tracking = p.trackStock !== false;
        if (!p.isAvailable || (tracking && qty <= 0)) outOfStockCount += 1;
        else if (tracking && qty <= threshold) lowStockCount += 1;
      });

      totalOrdersCount = ordersList.length;
      todayOrders = ordersList.filter(
        (ord) => getKolkataDateKey(new Date(ord.createdAt)) === todayKey && (ord.paymentStatus === 'PAID' || ord.orderStatus === 'CONFIRMED')
      );
      recentOrders = ordersList.slice(0, 8);

      const tablesUsedSet = new Set();
      ordersList.forEach((ord) => {
        const ordDateKey = getKolkataDateKey(new Date(ord.createdAt));
        const ordTotal = Number(ord.total) || 0;
        const isCancelled = ord.paymentStatus === 'CANCELLED' || ord.orderStatus === 'CANCELLED';
        if (ordDateKey === todayKey) {
          if (isCancelled) cancelledOrders++;
          else {
            if (ord.orderStatus === 'COMPLETED' || ord.paymentStatus === 'PAID') completedOrders++;
            else activeOrders++;
            const sType = String(ord.serviceType || '').toLowerCase();
            if (sType.includes('dine')) {
              dineInSales += ordTotal;
              if (ord.tableNumber) tablesUsedSet.add(ord.tableNumber);
            } else if (sType.includes('delivery')) {
              homeDeliverySales += ordTotal;
              onlineOrdersCount++;
              onlineRevenue += ordTotal;
            } else takeawaySales += ordTotal;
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
      tablesUsed = tablesUsedSet.size;
    }

    const needRefillCount = lowStockCount + outOfStockCount;

    const todayComparison = yesterdaySales > 0 ? Math.round(((todaySales - yesterdaySales) / yesterdaySales) * 100) : null;
    const weekComparison = lastWeekSales > 0 ? Math.round(((thisWeekSales - lastWeekSales) / lastWeekSales) * 100) : null;
    const monthComparison = lastMonthSales > 0 ? Math.round(((thisMonthSales - lastMonthSales) / lastMonthSales) * 100) : null;
    const averageOrderValue = totalOrdersCount > 0 ? Math.round(totalSales / totalOrdersCount) : 0;

    const revenueGrowth = yesterdaySales > 0 ? Math.round(((todaySales - yesterdaySales) / yesterdaySales) * 100) : 0;
    const ordersGrowth = yesterdayOrdersCount > 0 ? Math.round(((todayOrdersCount - yesterdayOrdersCount) / yesterdayOrdersCount) * 100) : 0;
    const coversGrowth = yesterdayCovers > 0 ? Math.round(((totalCovers - yesterdayCovers) / yesterdayCovers) * 100) : 0;
    const onlineGrowth = yesterdayOnlineOrders > 0 ? Math.round(((onlineOrdersCount - yesterdayOnlineOrders) / yesterdayOnlineOrders) * 100) : 0;
    const revPerCover = totalCovers > 0 ? Math.round((todaySales / totalCovers) * 100) / 100 : 0;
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
        productsCount,
        activeProductsCount,
        stockNeedsRefill: {
          needRefillCount,
          outOfStockCount,
          lowStockCount,
        },
        weekDaysBreakdown: weekDays,
        categorySales,
        todayOrdersList: todayOrders,
        recentOrders,
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
