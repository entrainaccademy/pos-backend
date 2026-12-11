import express from 'express';
import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import Staff from '../models/Staff.js';
import User from '../models/User.js';
import Attendance, { memoryAttendance } from '../models/Attendance.js';
import Expense from '../models/Expense.js';
import Shift from '../models/Shift.js';
import Purchase from '../models/Purchase.js';
import Wastage from '../models/Wastage.js';
import { Supplier, PurchaseReturn, StockTransfer } from '../models/InventoryMasterData.js';
import { verifyManager, verifyRoles, checkPermission } from '../middleware/authMiddleware.js';
import { tenantStorage } from '../config/tenantDbManager.js';
import { logActivity } from '../models/ActivityLog.js';
import { canCancelOrders, evaluateRefundLimit, refundLimitLogDetails, refundLimitMessage } from '../services/refundPolicy.js';
import { cancelOrderInTransaction, CancellationResultUnknownError, CancellationUnavailableError } from '../services/orderCancellationService.js';
import { memoryOrders, publishOrderCancelled } from './orderRoutes.js';
import { memoryProducts } from './productRoutes.js';
import { restoreOrderStock, InventoryValidationError } from '../services/inventoryService.js';

const router = express.Router();

// Helper to get Kolkata date string (YYYY-MM-DD)
function getKolkataDateKey(dateInput = new Date()) {
  try {
    const d = dateInput ? new Date(dateInput) : new Date();
    if (isNaN(d.getTime())) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
    }
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  } catch {
    return new Date().toISOString().split('T')[0];
  }
}

// In-memory fallback stores when MongoDB is disconnected (starts clean with no dummy data)
export let memoryStaff = [];

export { memoryAttendance };

export let memoryExpenses = [];

export let memoryShifts = [];

export let memoryPurchases = [];

export let memoryWastages = [];

// Seed initial staff for default shop if database is empty (Clean multi-tenant architecture: no demo seeds)
export const seedManagerDataIfEmpty = async () => {};

// =========================================================================
// 1. MANAGER DASHBOARD STATS (KPI CARDS & CHARTS)
// =========================================================================
router.get('/stats', verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin', 'accountant']), async (req, res, next) => {
  try {
    const todayKey = getKolkataDateKey();
    const now = new Date();

    let orders = [];
    let products = [];
    let expenses = [];
    let shifts = [];

    const userTenant = req.user?.tenantId;
    const isSuperAdmin = req.user?.role === 'superadmin';
    const requestedShop = req.query.shopId;
    const effectiveTenant = isSuperAdmin ? (requestedShop || null) : (userTenant || req.tenantId || null);

    const tenantFilter = (effectiveTenant && effectiveTenant !== 'all') ? { tenantId: effectiveTenant } : {};

    // Today's Orders & Metrics
    let todaySales = 0;
    let todayOrdersCount = 0;
    let todayCash = 0;
    let todayUPI = 0;
    let todayCard = 0;
    let pendingOrdersCount = 0;

    // Detailed LithosPOS Metrics
    const yesterdayDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const yesterdayKey = getKolkataDateKey(yesterdayDate);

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

    let yesterdaySales = 0;
    let yesterdayOrdersCount = 0;
    let yesterdayCovers = 0;
    let yesterdayOnlineOrders = 0;

    let prev7DaysSales = 0;
    let last7DaysSales = 0;

    // Hourly distribution for today (00 to 23)
    const hourlyMap = Array.from({ length: 24 }, (_, i) => ({
      hour: `${String(i).padStart(2, '0')}:00`,
      sales: 0,
      orders: 0,
    }));

    // Weekly trend (last 7 days)
    const weekDays = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
      const k = getKolkataDateKey(d);
      const label = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short' }).format(d);
      weekDays.push({ dateKey: k, dayLabel: label, sales: 0, orders: 0, isToday: k === todayKey });
    }

    // Previous 7 days keys
    const prev7DaysKeys = [];
    for (let i = 13; i >= 7; i--) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
      prev7DaysKeys.push(getKolkataDateKey(d));
    }

    let todayExpensesTotal = 0;
    let lowStockAlerts = 0;
    let topProducts = [];
    let topCategories = [];
    const todayPaymentAllCounts = { UPI: 0, Cash: 0, Card: 0 };

    if (mongoose.connection.readyState === 1) {
      const weekDateKeys = weekDays.map((w) => w.dateKey);
      const payUpper = { $toUpper: { $ifNull: ['$paymentStatus', ''] } };
      const ordUpper = { $toUpper: { $ifNull: ['$orderStatus', ''] } };
      const isCancelledExpr = {
        $or: [{ $eq: [payUpper, 'CANCELLED'] }, { $eq: [ordUpper, 'CANCELLED'] }],
      };
      const isPendingOrUnpaidExpr = {
        $or: [
          { $in: [payUpper, ['PENDING', 'UNPAID']] },
          { $in: [ordUpper, ['DRAFT', 'PENDING']] },
        ],
      };
      const isPaidExpr = {
        $or: [{ $in: [payUpper, ['PAID', 'COMPLETED']] }, { $eq: [ordUpper, 'COMPLETED'] }],
      };
      const dateKeyExpr = {
        $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' },
      };
      const ordHourExpr = {
        $hour: { date: '$createdAt', timezone: 'Asia/Kolkata' },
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

      const [orderFacetArr, prodAggArr, expAggArr] = await Promise.all([
        Order.aggregate([
          { $match: tenantFilter },
          {
            $facet: {
              overall: [
                {
                  $group: {
                    _id: null,
                    pendingOrdersCount: { $sum: { $cond: [isPendingOrUnpaidExpr, 1, 0] } },
                    prev7DaysSales: {
                      $sum: {
                        $cond: [
                          { $and: [{ $in: [dateKeyExpr, prev7DaysKeys] }, { $not: [isCancelledExpr] }, isPaidExpr] },
                          orderTotalExpr,
                          0,
                        ],
                      },
                    },
                    last7DaysSales: {
                      $sum: {
                        $cond: [
                          { $and: [{ $in: [dateKeyExpr, weekDateKeys] }, { $not: [isCancelledExpr] }, isPaidExpr] },
                          orderTotalExpr,
                          0,
                        ],
                      },
                    },
                  },
                },
              ],
              weeklyTrend: [
                {
                  $match: {
                    $expr: {
                      $and: [{ $in: [dateKeyExpr, weekDateKeys] }, { $not: [isCancelledExpr] }, isPaidExpr],
                    },
                  },
                },
                { $group: { _id: dateKeyExpr, sales: { $sum: orderTotalExpr }, orders: { $sum: 1 } } },
              ],
              yesterdayStats: [
                { $match: { $expr: { $and: [{ $eq: [dateKeyExpr, yesterdayKey] }, { $not: [isCancelledExpr] }] } } },
                {
                  $group: {
                    _id: null,
                    yesterdaySales: { $sum: orderTotalExpr },
                    yesterdayOrdersCount: { $sum: 1 },
                    yesterdayCovers: { $sum: coversInOrderExpr },
                    yesterdayOnlineOrders: {
                      $sum: { $cond: [{ $and: [{ $not: [isDineInExpr] }, isDeliveryExpr] }, 1, 0] },
                    },
                  },
                },
              ],
              todaySummary: [
                { $match: { $expr: { $eq: [dateKeyExpr, todayKey] } } },
                {
                  $group: {
                    _id: null,
                    cancelledOrders: { $sum: { $cond: [isCancelledExpr, 1, 0] } },
                    activeOrders: {
                      $sum: { $cond: [{ $and: [{ $not: [isCancelledExpr] }, { $not: [isPaidExpr] }] }, 1, 0] },
                    },
                    completedOrders: {
                      $sum: { $cond: [{ $and: [{ $not: [isCancelledExpr] }, isPaidExpr] }, 1, 0] },
                    },
                    todaySales: {
                      $sum: { $cond: [{ $and: [{ $not: [isCancelledExpr] }, isPaidExpr] }, orderTotalExpr, 0] },
                    },
                    todayOrdersCount: {
                      $sum: { $cond: [{ $and: [{ $not: [isCancelledExpr] }, isPaidExpr] }, 1, 0] },
                    },
                    dineInSales: {
                      $sum: { $cond: [{ $and: [{ $not: [isCancelledExpr] }, isPaidExpr, isDineInExpr] }, orderTotalExpr, 0] },
                    },
                    homeDeliverySales: {
                      $sum: {
                        $cond: [{ $and: [{ $not: [isCancelledExpr] }, isPaidExpr, { $not: [isDineInExpr] }, isDeliveryExpr] }, orderTotalExpr, 0],
                      },
                    },
                    takeawaySales: {
                      $sum: {
                        $cond: [
                          { $and: [{ $not: [isCancelledExpr] }, isPaidExpr, { $not: [isDineInExpr] }, { $not: [isDeliveryExpr] }] },
                          orderTotalExpr,
                          0,
                        ],
                      },
                    },
                    onlineOrdersCount: {
                      $sum: { $cond: [{ $and: [{ $not: [isCancelledExpr] }, isPaidExpr, { $not: [isDineInExpr] }, isDeliveryExpr] }, 1, 0] },
                    },
                    onlineRevenue: {
                      $sum: {
                        $cond: [{ $and: [{ $not: [isCancelledExpr] }, isPaidExpr, { $not: [isDineInExpr] }, isDeliveryExpr] }, orderTotalExpr, 0],
                      },
                    },
                    totalCovers: {
                      $sum: { $cond: [{ $and: [{ $not: [isCancelledExpr] }, isPaidExpr] }, coversInOrderExpr, 0] },
                    },
                    todayCash: {
                      $sum: {
                        $cond: [{ $and: [{ $not: [isCancelledExpr] }, isPaidExpr, { $eq: ['$paymentMethod', 'Cash'] }] }, orderTotalExpr, 0],
                      },
                    },
                    todayUPI: {
                      $sum: {
                        $cond: [{ $and: [{ $not: [isCancelledExpr] }, isPaidExpr, { $eq: ['$paymentMethod', 'UPI'] }] }, orderTotalExpr, 0],
                      },
                    },
                    todayCard: {
                      $sum: {
                        $cond: [{ $and: [{ $not: [isCancelledExpr] }, isPaidExpr, { $eq: ['$paymentMethod', 'Card'] }] }, orderTotalExpr, 0],
                      },
                    },
                    tablesUsedSet: {
                      $addToSet: {
                        $cond: [
                          {
                            $and: [
                              { $not: [isCancelledExpr] },
                              isPaidExpr,
                              isDineInExpr,
                              { $gt: [{ $strLenCP: { $ifNull: ['$tableNumber', ''] } }, 0] },
                            ],
                          },
                          '$tableNumber',
                          '$$REMOVE',
                        ],
                      },
                    },
                    allTodayUPI: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'UPI'] }, 1, 0] } },
                    allTodayCash: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'Cash'] }, 1, 0] } },
                    allTodayCard: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'Card'] }, 1, 0] } },
                  },
                },
              ],
              todayHourly: [
                { $match: { $expr: { $and: [{ $eq: [dateKeyExpr, todayKey] }, { $not: [isCancelledExpr] }, isPaidExpr] } } },
                { $group: { _id: ordHourExpr, sales: { $sum: orderTotalExpr }, orders: { $sum: 1 } } },
              ],
              todayProducts: [
                { $match: { $expr: { $and: [{ $eq: [dateKeyExpr, todayKey] }, { $not: [isCancelledExpr] }, isPaidExpr] } } },
                { $unwind: { path: '$items', preserveNullAndEmptyArrays: false } },
                {
                  $group: {
                    _id: '$items.name',
                    category: { $first: { $ifNull: ['$items.category', 'Dessert'] } },
                    quantity: {
                      $sum: {
                        $cond: [
                          { $gt: [{ $convert: { input: '$items.quantity', to: 'double', onError: 0, onNull: 0 } }, 0] },
                          { $convert: { input: '$items.quantity', to: 'double', onError: 0, onNull: 0 } },
                          1,
                        ],
                      },
                    },
                    revenue: {
                      $sum: {
                        $cond: [
                          { $gt: [{ $convert: { input: '$items.total', to: 'double', onError: 0, onNull: 0 } }, 0] },
                          { $convert: { input: '$items.total', to: 'double', onError: 0, onNull: 0 } },
                          {
                            $multiply: [
                              { $convert: { input: '$items.price', to: 'double', onError: 0, onNull: 0 } },
                              { $convert: { input: '$items.quantity', to: 'double', onError: 0, onNull: 0 } },
                            ],
                          },
                        ],
                      },
                    },
                  },
                },
                { $sort: { revenue: -1, _id: 1 } },
                { $limit: 5 },
              ],
              todayCategories: [
                { $match: { $expr: { $and: [{ $eq: [dateKeyExpr, todayKey] }, { $not: [isCancelledExpr] }, isPaidExpr] } } },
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
                              { $convert: { input: '$items.quantity', to: 'double', onError: 0, onNull: 0 } },
                            ],
                          },
                        ],
                      },
                    },
                  },
                },
                { $sort: { revenue: -1 } },
              ],
            },
          },
        ]),
        Product.aggregate([
          { $match: tenantFilter },
          {
            $match: {
              $expr: {
                $or: [
                  { $eq: ['$isAvailable', false] },
                  {
                    $and: [
                      { $eq: ['$trackStock', true] },
                      {
                        $lte: [
                          { $convert: { input: '$stockQuantity', to: 'double', onError: 0, onNull: 0 } },
                          { $ifNull: ['$lowStockAlert', 10] },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          },
          { $count: 'count' },
        ]),
        Expense.aggregate([
          {
            $match: {
              ...tenantFilter,
              status: { $ne: 'Rejected' },
              $expr: {
                $eq: [{ $dateToString: { format: '%Y-%m-%d', date: '$date', timezone: 'Asia/Kolkata' } }, todayKey],
              },
            },
          },
          {
            $group: {
              _id: null,
              total: { $sum: { $convert: { input: '$amount', to: 'double', onError: 0, onNull: 0 } } },
            },
          },
        ]),
      ]);

      const facet = orderFacetArr[0] || {};
      const ov = (facet.overall && facet.overall[0]) || {};
      pendingOrdersCount = ov.pendingOrdersCount || 0;
      prev7DaysSales = ov.prev7DaysSales || 0;
      last7DaysSales = ov.last7DaysSales || 0;

      for (const wd of facet.weeklyTrend || []) {
        const slot = weekDays.find((w) => w.dateKey === wd._id);
        if (slot) {
          slot.sales = wd.sales || 0;
          slot.orders = wd.orders || 0;
        }
      }

      const ys = (facet.yesterdayStats && facet.yesterdayStats[0]) || {};
      yesterdaySales = ys.yesterdaySales || 0;
      yesterdayOrdersCount = ys.yesterdayOrdersCount || 0;
      yesterdayCovers = ys.yesterdayCovers || 0;
      yesterdayOnlineOrders = ys.yesterdayOnlineOrders || 0;

      const ts = (facet.todaySummary && facet.todaySummary[0]) || {};
      cancelledOrders = ts.cancelledOrders || 0;
      activeOrders = ts.activeOrders || 0;
      completedOrders = ts.completedOrders || 0;
      todaySales = ts.todaySales || 0;
      todayOrdersCount = ts.todayOrdersCount || 0;
      dineInSales = ts.dineInSales || 0;
      homeDeliverySales = ts.homeDeliverySales || 0;
      takeawaySales = ts.takeawaySales || 0;
      onlineOrdersCount = ts.onlineOrdersCount || 0;
      onlineRevenue = ts.onlineRevenue || 0;
      totalCovers = ts.totalCovers || 0;
      todayCash = ts.todayCash || 0;
      todayUPI = ts.todayUPI || 0;
      todayCard = ts.todayCard || 0;
      tablesUsed = Array.isArray(ts.tablesUsedSet) ? ts.tablesUsedSet.length : 0;
      todayPaymentAllCounts.UPI = ts.allTodayUPI || 0;
      todayPaymentAllCounts.Cash = ts.allTodayCash || 0;
      todayPaymentAllCounts.Card = ts.allTodayCard || 0;

      for (const hr of facet.todayHourly || []) {
        if (hourlyMap[hr._id]) {
          hourlyMap[hr._id].sales = hr.sales || 0;
          hourlyMap[hr._id].orders = hr.orders || 0;
        }
      }

      topProducts = (facet.todayProducts || []).map((p) => ({
        name: p._id,
        quantity: p.quantity || 0,
        revenue: p.revenue || 0,
        category: p.category || 'Dessert',
      }));

      topCategories = (facet.todayCategories || []).map((c) => ({
        category: c._id,
        revenue: c.revenue || 0,
        share: todaySales > 0 ? Math.round((c.revenue / todaySales) * 100) : 0,
      }));

      lowStockAlerts = (prodAggArr[0] && prodAggArr[0].count) || 0;
      todayExpensesTotal = (expAggArr[0] && expAggArr[0].total) || 0;
    } else {
      orders = (memoryOrders || []).filter((o) => {
        if (!effectiveTenant || effectiveTenant === 'all') return true;
        return String(o.tenantId) === String(tenantIdOrAll(effectiveTenant));
      });
      function tenantIdOrAll(t) { return t; }
      products = (memoryProducts || []).filter((p) => !effectiveTenant || String(p.tenantId) === String(effectiveTenant));
      expenses = (memoryExpenses || []).filter((e) => !effectiveTenant || String(e.tenantId) === String(effectiveTenant));

      const tablesUsedSet = new Set();
      const categoryRevenueMap = {};
      const productSoldMap = {};

      orders.forEach((ord) => {
        const ordTotal = Number(ord.total) || 0;
        const ordDateKey = getKolkataDateKey(ord.createdAt);
        const paymentStatus = String(ord.paymentStatus || '').toUpperCase();
        const orderStatus = String(ord.orderStatus || '').toUpperCase();

        const isCancelled = paymentStatus === 'CANCELLED' || orderStatus === 'CANCELLED';
        const isPendingOrUnpaid = paymentStatus === 'PENDING' || paymentStatus === 'UNPAID' || orderStatus === 'DRAFT' || orderStatus === 'PENDING';
        const isPaid = paymentStatus === 'PAID' || paymentStatus === 'COMPLETED' || orderStatus === 'COMPLETED';

        if (isPendingOrUnpaid) pendingOrdersCount++;

        const matchingDay = weekDays.find((wd) => wd.dateKey === ordDateKey);
        if (matchingDay && !isCancelled && isPaid) {
          matchingDay.sales += ordTotal;
          matchingDay.orders += 1;
          last7DaysSales += ordTotal;
        }
        if (prev7DaysKeys.includes(ordDateKey) && !isCancelled && isPaid) {
          prev7DaysSales += ordTotal;
        }

        if (ordDateKey === todayKey) {
          if (ord.paymentMethod === 'UPI') todayPaymentAllCounts.UPI += 1;
          else if (ord.paymentMethod === 'Cash') todayPaymentAllCounts.Cash += 1;
          else if (ord.paymentMethod === 'Card') todayPaymentAllCounts.Card += 1;

          if (isCancelled) {
            cancelledOrders++;
            return;
          }
          if (!isPaid) {
            activeOrders++;
            return;
          }

          todaySales += ordTotal;
          todayOrdersCount += 1;
          completedOrders++;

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

          if (ord.paymentMethod === 'Cash') todayCash += ordTotal;
          else if (ord.paymentMethod === 'UPI') todayUPI += ordTotal;
          else if (ord.paymentMethod === 'Card') todayCard += ordTotal;

          const ordHour = new Date(ord.createdAt).getHours();
          if (hourlyMap[ordHour]) {
            hourlyMap[ordHour].sales += ordTotal;
            hourlyMap[ordHour].orders += 1;
          }

          (ord.items || []).forEach((item) => {
            const cat = item.category || 'Dessert';
            categoryRevenueMap[cat] = (categoryRevenueMap[cat] || 0) + (Number(item.total) || item.price * item.quantity);

            const pName = item.name;
            if (!productSoldMap[pName]) {
              productSoldMap[pName] = { name: pName, quantity: 0, revenue: 0, category: cat };
            }
            productSoldMap[pName].quantity += Number(item.quantity) || 1;
            productSoldMap[pName].revenue += Number(item.total) || item.price * item.quantity;
          });
        } else if (ordDateKey === yesterdayKey && !isCancelled) {
          yesterdaySales += ordTotal;
          yesterdayOrdersCount += 1;
          const coversInOrder = (ord.items || []).reduce((sum, it) => sum + (Number(it.quantity) || 1), 0);
          yesterdayCovers += Math.max(1, coversInOrder);
          const sType = String(ord.serviceType || '').toLowerCase();
          if (sType.includes('delivery')) yesterdayOnlineOrders++;
        }
      });

      tablesUsed = tablesUsedSet.size;
      todayExpensesTotal = expenses
        .filter((exp) => getKolkataDateKey(exp.date) === todayKey && exp.status !== 'Rejected')
        .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
      lowStockAlerts = products.filter(
        (p) => p.isAvailable === false || (p.trackStock && Number(p.stockQuantity) <= Number(p.lowStockAlert || 10))
      ).length;
      topProducts = Object.values(productSoldMap)
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 5);
      topCategories = Object.entries(categoryRevenueMap)
        .map(([cat, rev]) => ({
          category: cat,
          revenue: rev,
          share: todaySales > 0 ? Math.round((rev / todaySales) * 100) : 0,
        }))
        .sort((a, b) => b.revenue - a.revenue);
    }

    // Calculate Peak Hour
    let peakHour = '—';
    let maxHourlySales = 0;
    hourlyMap.forEach((h) => {
      if (h.sales > maxHourlySales && h.sales > 0) {
        maxHourlySales = h.sales;
        const hourNum = parseInt(h.hour.split(':')[0], 10);
        const ampm = hourNum >= 12 ? 'PM' : 'AM';
        const formatted = `${hourNum % 12 || 12}:00 ${ampm}`;
        peakHour = formatted;
      }
    });

    // Percentage Growth vs Yesterday
    const revenueGrowth = yesterdaySales > 0 ? Math.round(((todaySales - yesterdaySales) / yesterdaySales) * 100) : 0;
    const ordersGrowth = yesterdayOrdersCount > 0 ? Math.round(((todayOrdersCount - yesterdayOrdersCount) / yesterdayOrdersCount) * 100) : 0;
    const coversGrowth = yesterdayCovers > 0 ? Math.round(((totalCovers - yesterdayCovers) / yesterdayCovers) * 100) : 0;
    const onlineGrowth = yesterdayOnlineOrders > 0 ? Math.round(((onlineOrdersCount - yesterdayOnlineOrders) / yesterdayOnlineOrders) * 100) : 0;

    const revPerCover = totalCovers > 0 ? Math.round((todaySales / totalCovers) * 100) / 100 : 0;
    const totalTables = 12;
    const turnoverRate = tablesUsed > 0 ? `${(Math.round((completedOrders / Math.max(1, tablesUsed)) * 10) / 10)}x` : '0x';
    const turnoverGrowth = 0;
    const avgTime = completedOrders > 0 ? '25 min' : '0 min';
    const onlinePercentage = todayOrdersCount > 0 ? Math.round((onlineOrdersCount / todayOrdersCount) * 100) : 0;

    const revenueComparisonPercent = prev7DaysSales > 0 ? Math.round(((last7DaysSales - prev7DaysSales) / prev7DaysSales) * 100) : 0;

    // Channel Performance
    const channelPerformance = {
      totalRevenue: todaySales,
      channelsCount: (dineInSales > 0 ? 1 : 0) + (takeawaySales > 0 ? 1 : 0) + (homeDeliverySales > 0 ? 1 : 0),
      channels: [
        {
          id: 'dine_in',
          name: 'Dine-In',
          revenue: dineInSales,
          percentage: todaySales > 0 ? Math.round((dineInSales / todaySales) * 100) : 0,
          color: '#3B82F6',
        },
        {
          id: 'takeaway',
          name: 'Takeaway',
          revenue: takeawaySales,
          percentage: todaySales > 0 ? Math.round((takeawaySales / todaySales) * 100) : 0,
          color: '#F97316',
        },
        {
          id: 'home_delivery',
          name: 'Home Delivery',
          revenue: homeDeliverySales,
          percentage: todaySales > 0 ? Math.round((homeDeliverySales / todaySales) * 100) : 0,
          color: '#10B981',
        },
      ],
    };

    // Food Cost estimate: ~35% of today's sales
    const estimatedCOGS = Math.round(todaySales * 0.35);
    const estimatedProfit = Math.max(0, todaySales - estimatedCOGS - todayExpensesTotal);
    const averageOrderValue = todayOrdersCount > 0 ? Math.round(todaySales / todayOrdersCount) : 0;

    res.status(200).json({
      success: true,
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
            peakHour,
            growthPercent: coversGrowth,
          },
          tableTurnover: {
            rate: turnoverRate,
            avgTime,
            tablesUsed: `${tablesUsed}/${totalTables}`,
            growthPercent: turnoverGrowth,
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
              revenue: w.sales,
              orders: w.orders,
              isToday: w.isToday,
            })),
            previousPeriodRevenue: prev7DaysSales,
            comparisonPercent: revenueComparisonPercent,
          },
          channelPerformance,
        },
        kpis: {
          todaySales,
          todayOrdersCount,
          estimatedProfit,
          todayExpensesTotal,
          todayCash,
          todayUPI,
          todayCard,
          averageOrderValue,
          pendingOrdersCount,
          lowStockAlerts,
        },
        charts: {
          weeklySales: weekDays,
          hourlySales: hourlyMap,
          topProducts,
          topCategories,
          paymentBreakdown: [
            { method: 'UPI', amount: todayUPI, count: todayPaymentAllCounts.UPI },
            { method: 'Cash', amount: todayCash, count: todayPaymentAllCounts.Cash },
            { method: 'Card', amount: todayCard, count: todayPaymentAllCounts.Card },
          ],
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

// =========================================================================
// 2. COMPLETE SALES & OPERATIONS REPORTS (15 REPORTS!)
// =========================================================================
router.get('/reports', verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin', 'accountant']), async (req, res, next) => {
  try {
    const { type = 'daily_sales', startDate, endDate, cashier, paymentMethod } = req.query;

    const userTenant = req.user?.tenantId;
    const isSuperAdmin = req.user?.role === 'superadmin';
    const requestedShop = req.query.shopId;
    const effectiveTenant = isSuperAdmin ? (requestedShop || null) : (userTenant || req.tenantId || null);

    if (!isSuperAdmin && (!effectiveTenant || effectiveTenant === 'all')) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Tenant context is required to access reports.',
      });
    }

    const scopedTenantId = effectiveTenant && effectiveTenant !== 'all' ? effectiveTenant : null;
    const tenantFilter = scopedTenantId ? { tenantId: scopedTenantId } : {};

    let reportRows = [];
    let summary = {
      grossSales: 0,
      discounts: 0,
      taxes: 0,
      refunds: 0,
      netSales: 0,
      orderCount: 0,
      totalExpenses: 0,
      estimatedProfit: 0,
    };

    if (mongoose.connection.readyState === 1) {
      await tenantStorage.run({ tenantId: scopedTenantId, user: req.user }, async () => {
        const filteredMatch = { ...tenantFilter };
        if (startDate || endDate) {
          filteredMatch.createdAt = {};
          if (startDate) filteredMatch.createdAt.$gte = new Date(startDate);
          if (endDate) filteredMatch.createdAt.$lte = new Date(endDate + 'T23:59:59.999Z');
        }
        if (paymentMethod && paymentMethod !== 'All') {
          filteredMatch.paymentMethod = paymentMethod;
        }

        const isCancelledPayOrOrd = {
          $or: [{ $eq: ['$paymentStatus', 'CANCELLED'] }, { $eq: ['$orderStatus', 'CANCELLED'] }],
        };
        const isNotCancelledPay = { $ne: ['$paymentStatus', 'CANCELLED'] };
        const num = (expr) => ({ $convert: { input: expr, to: 'double', onError: 0, onNull: 0 } });

        let rowsPipeline = [];
        switch (type) {
          case 'product_wise':
            rowsPipeline = [
              { $match: { $expr: isNotCancelledPay } },
              { $unwind: { path: '$items', preserveNullAndEmptyArrays: false } },
              {
                $group: {
                  _id: '$items.name',
                  category: { $first: { $ifNull: ['$items.category', 'Dessert'] } },
                  unitPrice: { $first: '$items.price' },
                  quantitySold: { $sum: { $ifNull: ['$items.quantity', 1] } },
                  totalRevenue: {
                    $sum: { $multiply: [num('$items.price'), { $ifNull: ['$items.quantity', 0] }] },
                  },
                },
              },
              {
                $project: {
                  _id: 0,
                  productName: '$_id',
                  category: 1,
                  quantitySold: 1,
                  unitPrice: 1,
                  totalRevenue: 1,
                },
              },
              { $sort: { totalRevenue: -1, productName: 1 } },
            ];
            break;

          case 'category_wise':
            rowsPipeline = [
              { $match: { $expr: isNotCancelledPay } },
              { $unwind: { path: '$items', preserveNullAndEmptyArrays: false } },
              {
                $group: {
                  _id: { $ifNull: ['$items.category', 'Dessert'] },
                  itemsSold: { $sum: { $ifNull: ['$items.quantity', 1] } },
                  revenue: {
                    $sum: { $multiply: [num('$items.price'), { $ifNull: ['$items.quantity', 0] }] },
                  },
                },
              },
              { $project: { _id: 0, category: '$_id', itemsSold: 1, revenue: 1 } },
            ];
            break;

          case 'payment_method':
            rowsPipeline = [
              { $match: { $expr: isNotCancelledPay } },
              {
                $group: {
                  _id: { $ifNull: ['$paymentMethod', 'UPI'] },
                  orders: { $sum: 1 },
                  total: { $sum: num('$total') },
                },
              },
              { $project: { _id: 0, method: '$_id', orders: 1, total: 1 } },
            ];
            break;

          case 'discounts':
            rowsPipeline = [
              { $match: { discount: { $gt: 0 } } },
              { $sort: { createdAt: -1 } },
              {
                $project: {
                  _id: 0,
                  orderNumber: 1,
                  date: '$createdAt',
                  serviceType: 1,
                  subtotal: 1,
                  discount: 1,
                  discountPercent: 1,
                  totalPaid: '$total',
                },
              },
            ];
            break;

          case 'tax_gst':
            rowsPipeline = [
              { $match: { $expr: isNotCancelledPay } },
              { $sort: { createdAt: -1 } },
              {
                $project: {
                  _id: 0,
                  orderNumber: 1,
                  date: '$createdAt',
                  taxableSubtotal: { $subtract: ['$subtotal', { $ifNull: ['$discount', 0] }] },
                  gstRate: {
                    $concat: [
                      {
                        $toString: {
                          $cond: [{ $gt: [{ $ifNull: ['$taxRate', 0] }, 0] }, '$taxRate', 5],
                        },
                      },
                      '%',
                    ],
                  },
                  taxAmount: '$tax',
                  pricingType: { $ifNull: ['$taxPricingType', 'exclusive'] },
                  totalWithTax: '$total',
                },
              },
            ];
            break;

          case 'refunds_cancellations':
            // Handled via top-level query (original code did not apply date/paymentMethod filter to refunds_cancellations)
            rowsPipeline = null;
            break;

          case 'daily_sales':
          default:
            rowsPipeline = [
              {
                $group: {
                  _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } },
                  ordersCount: { $sum: { $cond: [isNotCancelledPay, 1, 0] } },
                  gross: { $sum: { $cond: [isNotCancelledPay, { $ifNull: ['$subtotal', 0] }, 0] } },
                  discounts: { $sum: { $cond: [isNotCancelledPay, { $ifNull: ['$discount', 0] }, 0] } },
                  taxes: { $sum: { $cond: [isNotCancelledPay, { $ifNull: ['$tax', 0] }, 0] } },
                  net: { $sum: { $cond: [isNotCancelledPay, { $ifNull: ['$total', 0] }, 0] } },
                  cash: {
                    $sum: {
                      $cond: [{ $and: [isNotCancelledPay, { $eq: ['$paymentMethod', 'Cash'] }] }, '$total', 0],
                    },
                  },
                  upi: {
                    $sum: {
                      $cond: [{ $and: [isNotCancelledPay, { $eq: ['$paymentMethod', 'UPI'] }] }, '$total', 0],
                    },
                  },
                  card: {
                    $sum: {
                      $cond: [{ $and: [isNotCancelledPay, { $eq: ['$paymentMethod', 'Card'] }] }, '$total', 0],
                    },
                  },
                },
              },
              {
                $project: {
                  _id: 0,
                  date: '$_id',
                  ordersCount: 1,
                  gross: 1,
                  discounts: 1,
                  taxes: 1,
                  net: 1,
                  cash: 1,
                  upi: 1,
                  card: 1,
                },
              },
              { $sort: { date: -1 } },
            ];
            break;
        }

        const facetStages = {
          summary: [
            {
              $group: {
                _id: null,
                grossSales: { $sum: { $cond: [isCancelledPayOrOrd, 0, num('$subtotal')] } },
                discounts: { $sum: { $cond: [isCancelledPayOrOrd, 0, num('$discount')] } },
                taxes: { $sum: { $cond: [isCancelledPayOrOrd, 0, num('$tax')] } },
                refunds: { $sum: { $cond: [isCancelledPayOrOrd, num('$total'), 0] } },
                netSales: { $sum: { $cond: [isCancelledPayOrOrd, 0, num('$total')] } },
                orderCount: { $sum: { $cond: [isCancelledPayOrOrd, 0, 1] } },
              },
            },
          ],
        };
        if (rowsPipeline) {
          facetStages.rows = rowsPipeline;
        }

        const tasks = [
          Order.aggregate([
            { $match: filteredMatch },
            { $facet: facetStages },
          ]),
          Expense.aggregate([
            { $match: tenantFilter },
            {
              $group: {
                _id: null,
                totalExpenses: { $sum: num('$amount') },
              },
            },
          ]),
        ];

        if (type === 'refunds_cancellations') {
          tasks.push(
            Order.find({
              ...tenantFilter,
              $or: [{ paymentStatus: 'CANCELLED' }, { orderStatus: 'CANCELLED' }],
            })
              .select('orderNumber createdAt total notes paymentMethod')
              .sort({ createdAt: -1 })
              .lean()
          );
        }

        const [orderFacetArr, expAggArr, refundDocs] = await Promise.all(tasks);
        const facet = orderFacetArr[0] || {};
        const sm = (facet.summary && facet.summary[0]) || {};

        summary.grossSales = sm.grossSales || 0;
        summary.discounts = sm.discounts || 0;
        summary.taxes = sm.taxes || 0;
        summary.refunds = sm.refunds || 0;
        summary.netSales = sm.netSales || 0;
        summary.orderCount = sm.orderCount || 0;
        summary.totalExpenses = (expAggArr[0] && expAggArr[0].totalExpenses) || 0;
        summary.estimatedProfit = Math.max(
          0,
          summary.netSales - Math.round(summary.netSales * 0.35) - summary.totalExpenses
        );

        if (type === 'payment_method') {
          const pmMap = {
            UPI: { method: 'UPI', orders: 0, total: 0 },
            Cash: { method: 'Cash', orders: 0, total: 0 },
            Card: { method: 'Card', orders: 0, total: 0 },
          };
          for (const row of facet.rows || []) {
            pmMap[row.method] = row;
          }
          reportRows = Object.values(pmMap);
        } else if (type === 'refunds_cancellations') {
          reportRows = (refundDocs || []).map((o) => ({
            orderNumber: o.orderNumber,
            date: o.createdAt,
            totalRefunded: o.total,
            reason: o.notes || 'Customer cancelled bill',
            paymentMethod: o.paymentMethod,
          }));
        } else {
          reportRows = facet.rows || [];
        }
      });
    } else {
      const orders = (memoryOrders || []).filter(
        (o) => !scopedTenantId || String(o.tenantId || '') === String(scopedTenantId)
      );
      const expenses = (memoryExpenses || []).filter(
        (e) => !scopedTenantId || String(e.tenantId || '') === String(scopedTenantId)
      );

      const filteredOrders = orders.filter((ord) => {
        if (startDate && new Date(ord.createdAt) < new Date(startDate)) return false;
        if (endDate && new Date(ord.createdAt) > new Date(endDate + 'T23:59:59.999Z')) return false;
        if (paymentMethod && paymentMethod !== 'All' && ord.paymentMethod !== paymentMethod) return false;
        return true;
      });

      filteredOrders.forEach((ord) => {
        if (ord.paymentStatus === 'CANCELLED' || ord.orderStatus === 'CANCELLED') {
          summary.refunds += Number(ord.total) || 0;
          return;
        }
        summary.grossSales += Number(ord.subtotal) || 0;
        summary.discounts += Number(ord.discount) || 0;
        summary.taxes += Number(ord.tax) || 0;
        summary.netSales += Number(ord.total) || 0;
        summary.orderCount += 1;
      });

      summary.totalExpenses = expenses.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
      summary.estimatedProfit = Math.max(0, summary.netSales - Math.round(summary.netSales * 0.35) - summary.totalExpenses);

      switch (type) {
        case 'product_wise': {
          const prodMap = {};
          filteredOrders.forEach((ord) => {
            if (ord.paymentStatus === 'CANCELLED') return;
            (ord.items || []).forEach((item) => {
              if (!prodMap[item.name]) {
                prodMap[item.name] = {
                  productName: item.name,
                  category: item.category || 'Dessert',
                  quantitySold: 0,
                  unitPrice: item.price,
                  totalRevenue: 0,
                };
              }
              prodMap[item.name].quantitySold += item.quantity || 1;
              prodMap[item.name].totalRevenue += item.price * item.quantity;
            });
          });
          reportRows = Object.values(prodMap).sort((a, b) => b.totalRevenue - a.totalRevenue);
          break;
        }
        case 'category_wise': {
          const catMap = {};
          filteredOrders.forEach((ord) => {
            if (ord.paymentStatus === 'CANCELLED') return;
            (ord.items || []).forEach((item) => {
              const cat = item.category || 'Dessert';
              if (!catMap[cat]) catMap[cat] = { category: cat, itemsSold: 0, revenue: 0 };
              catMap[cat].itemsSold += item.quantity || 1;
              catMap[cat].revenue += item.price * item.quantity;
            });
          });
          reportRows = Object.values(catMap);
          break;
        }
        case 'payment_method': {
          const pmMap = {
            UPI: { method: 'UPI', orders: 0, total: 0 },
            Cash: { method: 'Cash', orders: 0, total: 0 },
            Card: { method: 'Card', orders: 0, total: 0 },
          };
          filteredOrders.forEach((ord) => {
            if (ord.paymentStatus === 'CANCELLED') return;
            const pm = ord.paymentMethod || 'UPI';
            if (!pmMap[pm]) pmMap[pm] = { method: pm, orders: 0, total: 0 };
            pmMap[pm].orders += 1;
            pmMap[pm].total += Number(ord.total) || 0;
          });
          reportRows = Object.values(pmMap);
          break;
        }
        case 'discounts': {
          reportRows = filteredOrders
            .filter((o) => (Number(o.discount) || 0) > 0)
            .map((o) => ({
              orderNumber: o.orderNumber,
              date: o.createdAt,
              serviceType: o.serviceType,
              subtotal: o.subtotal,
              discount: o.discount,
              discountPercent: o.discountPercent,
              totalPaid: o.total,
            }));
          break;
        }
        case 'refunds_cancellations': {
          reportRows = orders
            .filter((o) => o.paymentStatus === 'CANCELLED' || o.orderStatus === 'CANCELLED')
            .map((o) => ({
              orderNumber: o.orderNumber,
              date: o.createdAt,
              totalRefunded: o.total,
              reason: o.notes || 'Customer cancelled bill',
              paymentMethod: o.paymentMethod,
            }));
          break;
        }
        case 'tax_gst': {
          reportRows = filteredOrders
            .filter((o) => o.paymentStatus !== 'CANCELLED')
            .map((o) => ({
              orderNumber: o.orderNumber,
              date: o.createdAt,
              taxableSubtotal: o.subtotal - (o.discount || 0),
              gstRate: `${o.taxRate || 5}%`,
              taxAmount: o.tax,
              pricingType: o.taxPricingType || 'exclusive',
              totalWithTax: o.total,
            }));
          break;
        }
        case 'daily_sales':
        default: {
          const dayMap = {};
          filteredOrders.forEach((ord) => {
            const dKey = getKolkataDateKey(ord.createdAt);
            if (!dayMap[dKey]) {
              dayMap[dKey] = { date: dKey, ordersCount: 0, gross: 0, discounts: 0, taxes: 0, net: 0, cash: 0, upi: 0, card: 0 };
            }
            if (ord.paymentStatus !== 'CANCELLED') {
              dayMap[dKey].ordersCount += 1;
              dayMap[dKey].gross += ord.subtotal || 0;
              dayMap[dKey].discounts += ord.discount || 0;
              dayMap[dKey].taxes += ord.tax || 0;
              dayMap[dKey].net += ord.total || 0;
              if (ord.paymentMethod === 'Cash') dayMap[dKey].cash += ord.total;
              else if (ord.paymentMethod === 'UPI') dayMap[dKey].upi += ord.total;
              else if (ord.paymentMethod === 'Card') dayMap[dKey].card += ord.total;
            }
          });
          reportRows = Object.values(dayMap).sort((a, b) => b.date.localeCompare(a.date));
          break;
        }
      }
    }

    res.status(200).json({
      success: true,
      reportType: type,
      summary,
      rows: reportRows,
    });
  } catch (error) {
    next(error);
  }
});

// =========================================================================
// 3. STAFF MANAGEMENT ENDPOINTS (CRUD)
// =========================================================================
router.get('/staff', verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']), async (req, res, next) => {
  try {
    const userTenant = req.user?.role === 'superadmin' ? (req.query.shopId || null) : (req.user?.tenantId);
    const tenantFilter = userTenant ? { tenantId: userTenant } : {};

    let staffList = [];
    if (mongoose.connection.readyState === 1) {
      const dbStaff = await Staff.find(tenantFilter).sort({ createdAt: -1 }).lean();
      staffList = [...dbStaff];

      // Auto-include any Cashier or operational users in staff roster if not already present
      const operationalUsers = await User.find({
        ...tenantFilter,
        role: { $in: ['cashier', 'waiter', 'kitchen', 'storekeeper'] },
      }).lean();

      for (const u of operationalUsers) {
        const alreadyExists = staffList.some(
          (s) => (s.email && u.email && s.email.toLowerCase() === u.email.toLowerCase()) ||
                 (s.name && u.name && s.name.toLowerCase() === u.name.toLowerCase())
        );
        if (!alreadyExists) {
          staffList.push({
            _id: u._id,
            tenantId: u.tenantId || userTenant,
            staffId: `USR-${String(u._id).slice(-4).toUpperCase()}`,
            name: u.name,
            phone: u.phone || '',
            email: u.email,
            role: u.role === 'cashier' ? 'Cashier' : u.role.charAt(0).toUpperCase() + u.role.slice(1),
            salary: 20000,
            assignedShift: 'Morning (8am-4pm)',
            branch: u.branch || req.user?.branch || 'Main Branch',
            status: u.status || 'active',
          });
        }
      }
    } else {
      staffList = memoryStaff.filter((s) => !userTenant || (s.tenantId || 'shop_laban_01') === userTenant);
    }
    res.status(200).json({ success: true, data: staffList });
  } catch (error) {
    next(error);
  }
});

router.post('/staff', verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']), async (req, res, next) => {
  try {
    const { name, phone, email, role, salary, assignedShift, branch } = req.body;
    if (!name || !role) {
      return res.status(400).json({ success: false, error: 'Staff name and job role are required' });
    }

    const userTenant = req.user?.role === 'superadmin' ? (req.body.tenantId) : (req.user?.tenantId);
    const tenantFilter = { tenantId: userTenant };

    const count = (mongoose.connection.readyState === 1 ? await Staff.countDocuments(tenantFilter) : memoryStaff.filter(s => (s.tenantId || 'shop_laban_01') === userTenant).length) + 1;
    const staffId = `STF-${100 + count}`;

    const newStaffData = {
      tenantId: userTenant,
      staffId,
      name: name.trim(),
      phone: phone || '',
      email: email ? email.trim().toLowerCase() : '',
      role: role.trim(),
      salary: Number(salary) || 20000,
      assignedShift: assignedShift || 'Morning (8am-4pm)',
      branch: branch || req.user?.branch || 'Main Branch - Indiranagar',
      status: 'active',
      joiningDate: new Date(),
    };

    let createdStaff;
    if (mongoose.connection.readyState === 1) {
      createdStaff = await Staff.create(newStaffData);
    } else {
      createdStaff = { _id: `stf_${Date.now()}`, ...newStaffData };
      memoryStaff.unshift(createdStaff);
    }

    res.status(201).json({ success: true, message: 'Staff member added', data: createdStaff });
  } catch (error) {
    next(error);
  }
});

router.put('/staff/:id', verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']), async (req, res, next) => {
  try {
    const { id } = req.params;
    const updates = req.body;
    const userTenant = req.user?.role === 'superadmin' ? null : (req.user?.tenantId);
    const tenantFilter = userTenant ? { tenantId: userTenant } : {};

    let updatedStaff;
    if (mongoose.connection.readyState === 1) {
      updatedStaff = await Staff.findOneAndUpdate({ _id: id, ...tenantFilter }, updates, { new: true });
    } else {
      const idx = memoryStaff.findIndex((s) => (s._id === id || s.staffId === id) && (!userTenant || (s.tenantId || 'shop_laban_01') === userTenant));
      if (idx !== -1) {
        memoryStaff[idx] = { ...memoryStaff[idx], ...updates };
        updatedStaff = memoryStaff[idx];
      }
    }

    if (!updatedStaff) {
      return res.status(404).json({ success: false, error: 'Staff member not found in this shop' });
    }

    res.status(200).json({ success: true, message: 'Staff updated', data: updatedStaff });
  } catch (error) {
    next(error);
  }
});

router.delete('/staff/:id', verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']), async (req, res, next) => {
  try {
    const { id } = req.params;
    const userTenant = req.user?.role === 'superadmin' ? null : (req.user?.tenantId);
    const tenantFilter = userTenant ? { tenantId: userTenant } : {};

    if (mongoose.connection.readyState === 1) {
      await Staff.findOneAndUpdate({ _id: id, ...tenantFilter }, { status: 'inactive' });
    } else {
      const idx = memoryStaff.findIndex((s) => (s._id === id || s.staffId === id) && (!userTenant || (s.tenantId || 'shop_laban_01') === userTenant));
      if (idx !== -1) memoryStaff[idx].status = 'inactive';
    }
    res.status(200).json({ success: true, message: 'Staff member deactivated' });
  } catch (error) {
    next(error);
  }
});

// =========================================================================
// 4. ATTENDANCE SYSTEM
// =========================================================================
router.get('/attendance', verifyManager, async (req, res, next) => {
  try {
    const requestedDate = req.query.date;
    const dateKey = requestedDate === 'all' ? 'all' : (requestedDate || getKolkataDateKey());
    const userTenant = req.user?.role === 'superadmin' ? null : (req.user?.tenantId);
    const tenantFilter = userTenant ? { tenantId: userTenant } : {};
    const queryFilter = dateKey === 'all' ? { ...tenantFilter } : { ...tenantFilter, date: dateKey };
    let records = [];

    if (mongoose.connection.readyState === 1) {
      records = await tenantStorage.run({ tenantId: userTenant }, async () => {
        return Attendance.find(queryFilter).sort({ clockIn: -1 }).limit(200);
      });
    } else {
      records = memoryAttendance.filter(
        (a) => (dateKey === 'all' || a.date === dateKey) && (!userTenant || a.tenantId === userTenant)
      );
    }

    res.status(200).json({ success: true, data: records });
  } catch (error) {
    next(error);
  }
});

router.post('/attendance/clock-in', verifyManager, async (req, res, next) => {
  try {
    const { staffId, staffName, notes } = req.body;
    if (!staffId || !staffName) {
      return res.status(400).json({ success: false, error: 'Staff ID and name required' });
    }

    const cleanStaffId = String(staffId).trim().toUpperCase();
    const today = getKolkataDateKey();
    const tenantId = req.user?.tenantId;

    if (mongoose.connection.readyState === 1) {
      const existing = await tenantStorage.run({ tenantId }, async () => {
        return Attendance.findOne({ tenantId, staffId: cleanStaffId, clockOut: null });
      });
      if (existing) {
        return res.status(200).json({
          success: true,
          duplicatePrevented: true,
          message: 'Staff already has an active check-in.',
          data: existing,
        });
      }
    }

    const clockInData = {
      tenantId,
      staffId: cleanStaffId,
      staffName,
      role: 'cashier',
      date: today,
      clockIn: new Date(),
      clockOut: null,
      workingMinutes: 0,
      workingHours: 0,
      shiftStatus: 'Checked In',
      status: 'Present',
      notes: notes || '',
      recordedBy: req.user?.name || 'Manager',
    };

    let record;
    if (mongoose.connection.readyState === 1) {
      record = await tenantStorage.run({ tenantId }, async () => Attendance.create(clockInData));
    } else {
      record = { _id: `att_${Date.now()}`, ...clockInData };
      memoryAttendance.unshift(record);
    }

    res.status(201).json({ success: true, message: 'Staff clocked in successfully', data: record });
  } catch (error) {
    next(error);
  }
});

router.post('/attendance/clock-out', verifyManager, async (req, res, next) => {
  try {
    const { id, notes } = req.body;
    const tenantId = req.user?.tenantId;
    const now = new Date();

    let record;
    if (mongoose.connection.readyState === 1 && mongoose.Types.ObjectId.isValid(id)) {
      record = await tenantStorage.run({ tenantId }, async () => {
        const found = await Attendance.findOne({ _id: id, tenantId });
        if (found) {
          found.clockOut = now;
          const diffMs = Math.max(0, now.getTime() - new Date(found.clockIn).getTime());
          found.workingMinutes = Math.round(diffMs / 60000);
          found.workingHours = Math.round((diffMs / (1000 * 60 * 60)) * 100) / 100;
          found.shiftStatus = 'Checked Out';
          if (notes) found.notes = notes;
          await found.save();
        }
        return found;
      });
    } else {
      const r = memoryAttendance.find((a) => String(a._id) === String(id));
      if (r) {
        r.clockOut = now.toISOString();
        const diffMs = Math.max(0, now.getTime() - new Date(r.clockIn).getTime());
        r.workingMinutes = Math.round(diffMs / 60000);
        r.workingHours = Math.round((diffMs / (1000 * 60 * 60)) * 100) / 100;
        r.shiftStatus = 'Checked Out';
        if (notes) r.notes = notes;
        record = r;
      }
    }

    if (!record) {
      return res.status(404).json({ success: false, error: 'Attendance record not found' });
    }

    res.status(200).json({ success: true, message: 'Staff clocked out', data: record });
  } catch (error) {
    next(error);
  }
});

// =========================================================================
// 5. EXPENSE MANAGEMENT (CRUD)
// =========================================================================
router.get('/expenses', verifyManager, async (req, res, next) => {
  try {
    const isSuperAdmin = req.user?.role === 'superadmin';
    const effectiveTenant = isSuperAdmin ? (req.query.shopId || null) : (req.user?.tenantId || req.tenantId || null);
    const tenantFilter = (effectiveTenant && effectiveTenant !== 'all') ? { tenantId: effectiveTenant } : {};

    let list = [];
    if (mongoose.connection.readyState === 1) {
      list = await Expense.find(tenantFilter).sort({ date: -1 });
    } else {
      list = (memoryExpenses || []).filter(
        (e) => !effectiveTenant || effectiveTenant === 'all' || String(e.tenantId) === String(effectiveTenant)
      );
    }
    res.status(200).json({ success: true, data: list });
  } catch (error) {
    next(error);
  }
});

router.post('/expenses', verifyManager, checkPermission('canManageExpenses'), async (req, res, next) => {
  try {
    const { title, category, amount, paymentMethod, date, notes } = req.body;
    if (!title || !amount) {
      return res.status(400).json({ success: false, error: 'Expense title and amount are required' });
    }

    const effectiveTenant = req.user?.tenantId || req.tenantId;

    const newExpense = {
      tenantId: effectiveTenant,
      title: title.trim(),
      category: category || 'Other Expenses',
      amount: Number(amount),
      paymentMethod: paymentMethod || 'Cash',
      date: date ? new Date(date) : new Date(),
      notes: notes || '',
      status: 'Approved',
      recordedBy: req.user?.name || 'Manager',
      branch: req.user?.branch || 'Main Branch - Indiranagar',
    };

    let created;
    if (mongoose.connection.readyState === 1) {
      created = await Expense.create(newExpense);
    } else {
      created = { _id: `exp_${Date.now()}`, ...newExpense };
      memoryExpenses.unshift(created);
    }

    res.status(201).json({ success: true, message: 'Expense recorded successfully', data: created });
  } catch (error) {
    next(error);
  }
});

router.delete('/expenses/:id', verifyManager, checkPermission('canManageExpenses'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const isSuperAdmin = req.user?.role === 'superadmin';
    const effectiveTenant = isSuperAdmin ? null : (req.user?.tenantId || req.tenantId || null);

    if (mongoose.connection.readyState === 1) {
      const deleteQuery = effectiveTenant ? { _id: id, tenantId: effectiveTenant } : { _id: id };
      await Expense.findOneAndDelete(deleteQuery);
    } else {
      memoryExpenses = memoryExpenses.filter(
        (e) => !(e._id === id && (!effectiveTenant || String(e.tenantId) === String(effectiveTenant)))
      );
    }
    res.status(200).json({ success: true, message: 'Expense deleted' });
  } catch (error) {
    next(error);
  }
});

// =========================================================================
// 6. SHIFT & CASH RECONCILIATION
// =========================================================================
router.get('/shifts/current', verifyManager, async (req, res, next) => {
  try {
    let currentShift = null;
    if (mongoose.connection.readyState === 1) {
      currentShift = await Shift.findOne({ status: 'OPEN' }).sort({ createdAt: -1 });
    } else {
      currentShift = memoryShifts.find((s) => s.status === 'OPEN') || null;
    }
    res.status(200).json({ success: true, data: currentShift });
  } catch (error) {
    next(error);
  }
});

router.post('/shifts/open', verifyManager, async (req, res, next) => {
  try {
    const { cashierName, openingCash, notes } = req.body;
    const shiftNumber = `SHF-${getKolkataDateKey().replace(/-/g, '')}-${Date.now().toString().slice(-4)}`;

    const newShiftData = {
      shiftNumber,
      cashierName: cashierName || req.user?.name || 'Counter Cashier',
      cashierId: req.user?.id || 'STF-01',
      startTime: new Date(),
      // Always the verified tenant of this request (never request input, never the schema's default shop)
      tenantId: req.tenantId,
      status: 'OPEN',
      openingCash: Number(openingCash) || 2000,
      cashSales: 0,
      cashRefunds: 0,
      cashExpenses: 0,
      cashDepositsWithdrawals: 0,
      expectedCash: Number(openingCash) || 2000,
      actualCash: Number(openingCash) || 2000,
      cashDifference: 0,
      notes: notes || '',
      approvedBy: req.user?.name || 'Manager',
      branch: req.user?.branch || 'Main Branch - Indiranagar',
    };

    let shift;
    if (mongoose.connection.readyState === 1) {
      shift = await Shift.create(newShiftData);
    } else {
      shift = { _id: `shf_${Date.now()}`, ...newShiftData };
      memoryShifts.unshift(shift);
    }

    res.status(201).json({ success: true, message: 'Shift opened successfully', data: shift });
  } catch (error) {
    next(error);
  }
});

router.post('/shifts/close', verifyManager, async (req, res, next) => {
  try {
    const { id, actualCash, notes } = req.body;
    const actual = Number(actualCash) || 0;

    let shift;
    if (mongoose.connection.readyState === 1) {
      shift = id ? await Shift.findById(id) : await Shift.findOne({ status: 'OPEN' });
      if (shift) {
        shift.endTime = new Date();
        shift.status = 'CLOSED';
        shift.actualCash = actual;
        shift.cashDifference = actual - shift.expectedCash;
        if (notes) shift.notes = notes;
        await shift.save();
      }
    } else {
      shift = memoryShifts.find((s) => s.status === 'OPEN');
      if (shift) {
        shift.endTime = new Date().toISOString();
        shift.status = 'CLOSED';
        shift.actualCash = actual;
        shift.cashDifference = actual - shift.expectedCash;
        if (notes) shift.notes = notes;
      }
    }

    if (!shift) {
      return res.status(404).json({ success: false, error: 'No active open shift found to close' });
    }

    res.status(200).json({ success: true, message: 'Shift closed successfully', data: shift });
  } catch (error) {
    next(error);
  }
});

// =========================================================================
// 7. INVENTORY PURCHASES & WASTAGE
// =========================================================================
router.get('/purchases', verifyManager, async (req, res, next) => {
  try {
    let list = [];
    const tenantId = req.user?.role === 'superadmin' ? (req.query.shopId || null) : (req.user?.tenantId || req.tenantId || null);
    const tenantFilter = tenantId ? { tenantId } : {};

    if (mongoose.connection.readyState === 1) {
      list = await Purchase.find(tenantFilter).sort({ purchaseDate: -1, createdAt: -1 });
    } else {
      list = memoryPurchases.filter(
        (p) => !tenantId || String(p.tenantId) === String(tenantId)
      );
    }
    res.status(200).json({ success: true, data: list });
  } catch (error) {
    next(error);
  }
});

router.post('/purchases', verifyManager, async (req, res, next) => {
  try {
    const {
      supplierName,
      supplierContact,
      items,
      subtotal,
      tax,
      discount,
      totalAmount,
      status = 'Pending',
      paymentStatus = 'PENDING',
      notes,
      invoiceNumber: customInv,
      orderDate,
      purchaseDate,
      expectedDelivery,
    } = req.body;

    if (!supplierName || !items || items.length === 0) {
      return res.status(400).json({ success: false, error: 'Supplier name and line items are required' });
    }

    const tenantId = req.user?.role === 'superadmin' ? (req.query.shopId || req.body.tenantId) : (req.user?.tenantId || req.tenantId);
    const invoiceNumber = (customInv || req.body.poNumber || '').trim() || `PO-${Date.now().toString().slice(-6)}`;
    const normalizedStatus = ['Draft', 'Pending', 'Received', 'Cancelled'].includes(status) ? status : 'Pending';

    const pDate = purchaseDate || orderDate ? new Date(purchaseDate || orderDate) : new Date();
    const expDel = expectedDelivery ? new Date(expectedDelivery) : null;

    const newPurchase = {
      tenantId,
      invoiceNumber,
      supplierName: supplierName.trim(),
      supplierContact: supplierContact ? supplierContact.trim() : '',
      items,
      subtotal: Number(subtotal) || Number(totalAmount) || 0,
      tax: Number(tax) || 0,
      discount: Number(discount) || 0,
      totalAmount: Number(totalAmount) || 0,
      status: normalizedStatus,
      paymentStatus: paymentStatus || (normalizedStatus === 'Draft' ? 'PENDING' : 'PAID'),
      purchaseDate: pDate,
      expectedDelivery: expDel,
      notes: notes ? notes.trim() : '',
      receivedBy: req.user?.name || 'Manager',
    };

    let created;
    if (mongoose.connection.readyState === 1) {
      created = await Purchase.create(newPurchase);

      // Automatically update product stock only when marked as Received
      if (normalizedStatus === 'Received') {
        try {
          const Product = (await import('../models/Product.js')).default;
          for (const item of items) {
            if (item.productId) {
              await Product.updateOne(
                { _id: item.productId, tenantId },
                { $inc: { stockQuantity: Number(item.quantity) || 0 } }
              );
            } else if (item.itemName) {
              await Product.updateOne(
                { name: { $regex: new RegExp(`^${item.itemName.trim()}$`, 'i') }, tenantId },
                { $inc: { stockQuantity: Number(item.quantity) || 0 } }
              );
            }
          }
        } catch (stockErr) {
          console.warn('Could not increment stock for purchase item:', stockErr.message);
        }
      }
    } else {
      created = { _id: `pur_${Date.now()}`, ...newPurchase };
      memoryPurchases.unshift(created);
    }

    res.status(201).json({ success: true, message: 'Purchase order created successfully', data: created });
  } catch (error) {
    next(error);
  }
});

router.put('/purchases/:id', verifyManager, async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      supplierName,
      supplierContact,
      items,
      subtotal,
      tax,
      discount,
      totalAmount,
      status,
      paymentStatus,
      notes,
      expectedDelivery,
      orderDate,
    } = req.body;

    const tenantId = req.user?.role === 'superadmin' ? (req.query.shopId || null) : (req.user?.tenantId || req.tenantId || null);
    const filter = { _id: id };
    if (tenantId) filter.tenantId = tenantId;

    if (mongoose.connection.readyState === 1) {
      const existing = await Purchase.findOne(filter);
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Purchase order not found.' });
      }

      const prevStatus = existing.status;
      if (supplierName) existing.supplierName = supplierName.trim();
      if (supplierContact !== undefined) existing.supplierContact = supplierContact.trim();
      if (Array.isArray(items) && items.length > 0) existing.items = items;
      if (subtotal !== undefined) existing.subtotal = Number(subtotal);
      if (tax !== undefined) existing.tax = Number(tax);
      if (discount !== undefined) existing.discount = Number(discount);
      if (totalAmount !== undefined) existing.totalAmount = Number(totalAmount);
      if (status && ['Draft', 'Pending', 'Received', 'Cancelled'].includes(status)) {
        existing.status = status;
      }
      if (paymentStatus) existing.paymentStatus = paymentStatus;
      if (notes !== undefined) existing.notes = notes.trim();
      if (expectedDelivery !== undefined) existing.expectedDelivery = expectedDelivery ? new Date(expectedDelivery) : null;
      if (orderDate) existing.purchaseDate = new Date(orderDate);

      const updated = await existing.save();

      // If transitioning to Received for the first time, increment product stock
      if (existing.status === 'Received' && prevStatus !== 'Received') {
        try {
          const Product = (await import('../models/Product.js')).default;
          for (const item of existing.items || []) {
            if (item.productId) {
              await Product.updateOne(
                { _id: item.productId, tenantId: existing.tenantId },
                { $inc: { stockQuantity: Number(item.quantity) || 0 } }
              );
            } else if (item.itemName) {
              await Product.updateOne(
                { name: { $regex: new RegExp(`^${item.itemName.trim()}$`, 'i') }, tenantId: existing.tenantId },
                { $inc: { stockQuantity: Number(item.quantity) || 0 } }
              );
            }
          }
        } catch (stockErr) {
          console.warn('Could not increment stock on PO status change:', stockErr.message);
        }
      }

      return res.status(200).json({ success: true, message: 'Purchase order updated successfully', data: updated });
    }

    const idx = memoryPurchases.findIndex((p) => p._id === id);
    if (idx === -1) {
      return res.status(404).json({ success: false, error: 'Purchase order not found.' });
    }
    const memPO = { ...memoryPurchases[idx], ...req.body };
    memoryPurchases[idx] = memPO;
    res.status(200).json({ success: true, message: 'Purchase order updated', data: memPO });
  } catch (error) {
    next(error);
  }
});

router.delete('/purchases/:id', verifyManager, async (req, res, next) => {
  try {
    const { id } = req.params;
    const tenantId = req.user?.role === 'superadmin' ? (req.query.shopId || null) : (req.user?.tenantId || req.tenantId || null);
    const filter = { _id: id };
    if (tenantId) filter.tenantId = tenantId;

    if (mongoose.connection.readyState === 1) {
      const deleted = await Purchase.findOneAndDelete(filter);
      if (!deleted) {
        return res.status(404).json({ success: false, error: 'Purchase order not found.' });
      }
      return res.status(200).json({ success: true, message: 'Purchase order deleted successfully' });
    }

    const idx = memoryPurchases.findIndex((p) => p._id === id);
    if (idx !== -1) {
      memoryPurchases.splice(idx, 1);
    }
    res.status(200).json({ success: true, message: 'Purchase order deleted successfully' });
  } catch (error) {
    next(error);
  }
});

router.get('/wastages', verifyManager, async (req, res, next) => {
  try {
    const tenantId =
      req.user?.role === 'superadmin'
        ? (req.query.shopId)
        : (req.user?.tenantId || req.tenantId);
    let list = [];
    if (mongoose.connection.readyState === 1) {
      list = await tenantStorage.run({ tenantId }, () =>
        Wastage.find({ tenantId }).sort({ date: -1 })
      );
    } else {
      list = memoryWastages.filter((w) => !w.tenantId || String(w.tenantId) === String(tenantId));
    }
    res.status(200).json({ success: true, data: list });
  } catch (error) {
    next(error);
  }
});

router.post('/wastages', verifyManager, async (req, res, next) => {
  try {
    const { productName, quantity, reason, estimatedCost, notes } = req.body;
    if (!productName || !quantity) {
      return res.status(400).json({ success: false, error: 'Product name and quantity required' });
    }

    const tenantId =
      req.user?.role === 'superadmin'
        ? (req.query.shopId || req.body.tenantId)
        : (req.user?.tenantId || req.tenantId);

    const newWastage = {
      tenantId,
      productName: productName.trim(),
      quantity: Number(quantity),
      reason: reason || 'damaged',
      estimatedCost: Number(estimatedCost) || 0,
      notes: notes || '',
      recordedBy: req.user?.name || 'Manager',
      date: new Date(),
    };

    let created;
    if (mongoose.connection.readyState === 1) {
      created = await tenantStorage.run({ tenantId }, async () => {
        const doc = await Wastage.create(newWastage);

        // Auto-deduct stock for this product within the same tenant
        const product = await Product.findOne({
          tenantId,
          name: { $regex: new RegExp(`^${productName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        });
        if (product && product.trackStock) {
          const prevStock = product.stockQuantity;
          product.stockQuantity = Math.max(0, product.stockQuantity - Number(quantity));
          product.stockHistory.push({
            type: 'wasted',
            quantity: Number(quantity),
            previousStock: prevStock,
            newStock: product.stockQuantity,
            reason: `Wastage logged: ${reason} (${notes || ''})`,
            staff: req.user?.name || 'Manager',
            createdAt: new Date(),
          });
          await product.save();
        }
        return doc;
      });
    } else {
      created = { _id: `wst_${Date.now()}`, ...newWastage };
      memoryWastages.unshift(created);
    }

    res.status(201).json({ success: true, message: 'Wastage recorded and stock deducted', data: created });
  } catch (error) {
    next(error);
  }
});

// =========================================================================
// 8. ORDER REFUND & CANCELLATION ACTIONS
// =========================================================================
router.post('/orders/:id/cancel', verifyManager, checkPermission('canApproveRefunds'), async (req, res, next) => {
  try {
    // Same cancellation permission as POST /api/orders/:id/cancel; refused before the order is even loaded
    if (!canCancelOrders(req.user)) {
      const role = String(req.user?.role || '').toLowerCase();
      await logActivity(req, 'ORDER_CANCEL_DENIED', 'Order', `Order cancellation denied for role ${role || 'unknown'}: no cancel permission`, {
        targetId: String(req.params.id || ''),
        outcome: 'DENIED',
      });
      return res.status(403).json({ success: false, error: 'Forbidden. You do not have permission to cancel orders.' });
    }
    const { id } = req.params;
    const { reason = 'Order cancelled by manager' } = req.body;

    if (mongoose.connection.readyState === 1) {
      const tenantId = req.tenantId || req.user?.tenantId;
      if (!tenantId) {
        return res.status(403).json({ success: false, error: 'Forbidden. Tenant context is required to cancel orders.' });
      }
      // One database transaction (orderCancellationService), shared with POST /api/orders/:id/cancel
      const result = await cancelOrderInTransaction({
        req,
        tenantId,
        orderRef: id,
        reason,
        applyNote: (o) => {
          o.notes = (o.notes ? o.notes + ' | ' : '') + `Cancelled: ${reason} (by ${req.user?.name || 'Manager'})`;
        },
      });
      if (result.kind === 'not_found') return res.status(404).json({ success: false, error: 'Order not found' });
      if (result.kind === 'already') {
        return res.status(400).json({
          success: false,
          error: `Order ${result.orderNumber} is already cancelled or stock was already restored.`,
        });
      }
      if (result.kind === 'limit_denied') return res.status(403).json({ success: false, error: refundLimitMessage(result.limit) });

      await publishOrderCancelled(result.order, tenantId);
      return res.status(200).json({
        success: true,
        message: 'Order cancelled and stock restored successfully',
        data: result.order,
        restoredMovements: result.restoration.restoredMovements || [],
      });
    }

    // Database-less (in-memory) mode
    const order = memoryOrders.find((o) => String(o._id) === String(id) || o.orderNumber === id);
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }
    if (order.orderStatus === 'CANCELLED' || order.paymentStatus === 'CANCELLED' || order.stockRestored) {
      return res.status(400).json({
        success: false,
        error: `Order ${order.orderNumber} is already cancelled or stock was already restored.`,
      });
    }
    const limit = evaluateRefundLimit(req.user, order.total);
    if (limit.denied) {
      await logActivity(req, 'REFUND_REJECTED_LIMIT', 'Order', refundLimitLogDetails(order.orderNumber, limit), {
        targetId: String(order._id || order.orderNumber),
        targetName: order.orderNumber,
        outcome: 'DENIED',
        metadata: { orderTotal: limit.orderTotal, maxRefund: limit.maxRefund, invalidLimit: limit.invalidLimit },
      });
      return res.status(403).json({ success: false, error: refundLimitMessage(limit) });
    }
    const memRest = await restoreOrderStock({
      order,
      tenantId: order.tenantId || req.user?.tenantId,
      refundItems: null,
      staffName: req.user?.name || 'Manager',
      reason,
      transactionType: 'Order Cancellation',
    });
    order.paymentStatus = 'CANCELLED';
    order.orderStatus = 'CANCELLED';
    order.stockRestored = true;
    await logActivity(req, 'ORDER_CANCELLED', 'Order', `Order ${order.orderNumber} cancelled & refunded (₹${limit.orderTotal}). Reason: ${reason}`, {
      targetId: String(order._id || order.orderNumber),
      targetName: order.orderNumber,
      metadata: { orderTotal: limit.orderTotal, reason, refundedBy: req.user?.name, restoredMovements: memRest.restoredMovements || [] },
    });
    res.status(200).json({
      success: true,
      message: 'Order cancelled and stock restored successfully',
      data: order,
      restoredMovements: memRest.restoredMovements || [],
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

// =========================================================================
// 9. NOTIFICATIONS & ALERTS
// =========================================================================
router.get('/notifications', verifyManager, async (req, res, next) => {
  try {
    const userTenant = req.user?.tenantId;
    const isSuperAdmin = req.user?.role === 'superadmin';
    const requestedShop = req.query.shopId;
    const effectiveTenant = isSuperAdmin ? (requestedShop || null) : (userTenant || req.tenantId || null);

    if (!isSuperAdmin && (!effectiveTenant || effectiveTenant === 'all')) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Tenant context is required to access notifications.',
      });
    }

    const scopedTenantId = effectiveTenant && effectiveTenant !== 'all' ? effectiveTenant : null;
    const tenantFilter = scopedTenantId ? { tenantId: scopedTenantId } : {};

    let products = [];
    let orders = [];
    if (mongoose.connection.readyState === 1) {
      await tenantStorage.run({ tenantId: scopedTenantId, user: req.user }, async () => {
        products = await Product.find(tenantFilter);
        orders = await Order.find(tenantFilter).sort({ createdAt: -1 }).limit(50);
      });
    } else {
      products = (memoryProducts || []).filter(
        (p) => !scopedTenantId || String(p.tenantId || '') === String(scopedTenantId)
      );
      orders = (memoryOrders || []).filter(
        (o) => !scopedTenantId || String(o.tenantId || '') === String(scopedTenantId)
      );
    }

    const notifications = [];

    // 1. Low stock alerts
    products.forEach((p) => {
      if (p.isAvailable === false || (p.trackStock && p.stockQuantity === 0)) {
        notifications.push({
          id: `out_${p._id}`,
          type: 'danger',
          title: 'Product Out of Stock',
          message: `${p.name} is currently out of stock. Immediate refill required.`,
          time: 'Active now',
        });
      } else if (p.trackStock && p.stockQuantity <= (p.lowStockAlert || 10)) {
        notifications.push({
          id: `low_${p._id}`,
          type: 'warning',
          title: 'Low Stock Alert',
          message: `${p.name} has only ${p.stockQuantity} portions remaining (threshold: ${p.lowStockAlert}).`,
          time: 'Active now',
        });
      }
    });

    // 2. High value discounts
    orders.forEach((o) => {
      if (o.discountPercent >= 15 || o.discount >= 100) {
        notifications.push({
          id: `disc_${o.orderNumber}`,
          type: 'info',
          title: 'High-Value Discount Given',
          message: `Order ${o.orderNumber} was given a ₹${o.discount} (${o.discountPercent}%) discount.`,
          time: new Date(o.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        });
      }
    });

    res.status(200).json({ success: true, data: notifications });
  } catch (error) {
    next(error);
  }
});

// =========================================================================
// 10. SUPPLIERS DIRECTORY, PURCHASE RETURNS & STOCK TRANSFERS (MongoDB)
// =========================================================================
function getManagerTenant(req) {
  return req.user?.role === 'superadmin'
    ? (req.query?.shopId || req.body?.tenantId)
    : (req.user?.tenantId || req.tenantId);
}

router.get('/suppliers', verifyManager, async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, error: 'Database disconnected.' });
    }
    const tenantId = getManagerTenant(req);
    const list = await tenantStorage.run({ tenantId }, () =>
      Supplier.find({ tenantId }).sort({ name: 1 })
    );
    res.json({ success: true, data: list.map((d) => ({ ...d.toObject(), id: String(d._id) })) });
  } catch (error) {
    next(error);
  }
});

router.post('/suppliers', verifyManager, async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, error: 'Database disconnected.' });
    }
    const tenantId = getManagerTenant(req);
    const { name, category, contactPerson, contact, email, address, gstin, leadTime } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, error: 'Supplier name is required.' });
    }
    const created = await tenantStorage.run({ tenantId }, () =>
      Supplier.create({
        tenantId,
        name: String(name).trim(),
        category: category || 'Dairy & Milk',
        contactPerson: String(contactPerson || '').trim(),
        contact: String(contact || '').trim(),
        email: String(email || '').trim(),
        address: String(address || '').trim(),
        gstin: String(gstin || '').trim().toUpperCase(),
        leadTime: String(leadTime || '24 Hours').trim(),
        balanceDue: 0,
      })
    );
    res.status(201).json({ success: true, data: { ...created.toObject(), id: String(created._id) } });
  } catch (error) {
    next(error);
  }
});

router.delete('/suppliers/:id', verifyManager, async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, error: 'Database disconnected.' });
    }
    const tenantId = getManagerTenant(req);
    const deleted = await tenantStorage.run({ tenantId }, () =>
      Supplier.findOneAndDelete({ _id: req.params.id, tenantId })
    );
    if (!deleted) return res.status(404).json({ success: false, error: 'Supplier not found.' });
    res.json({ success: true, deletedId: String(deleted._id) });
  } catch (error) {
    next(error);
  }
});

router.get('/purchase-returns', verifyManager, async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, error: 'Database disconnected.' });
    }
    const tenantId = getManagerTenant(req);
    const list = await tenantStorage.run({ tenantId }, () =>
      PurchaseReturn.find({ tenantId }).sort({ createdAt: -1 })
    );
    res.json({
      success: true,
      data: list.map((d) => ({ ...d.toObject(), id: d.returnNumber || String(d._id) })),
    });
  } catch (error) {
    next(error);
  }
});

router.post('/purchase-returns', verifyManager, async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, error: 'Database disconnected.' });
    }
    const tenantId = getManagerTenant(req);
    const {
      originalPo,
      supplierName,
      itemName,
      quantity,
      unit = 'KG',
      refundAmount = 0,
      reason = 'Damaged / Defective',
      notes = '',
    } = req.body || {};

    if (!supplierName || !itemName || !quantity) {
      return res.status(400).json({ success: false, error: 'Supplier, item name, and quantity are required.' });
    }
    const returnNumber = `RET-${Date.now().toString().slice(-5)}`;
    const created = await tenantStorage.run({ tenantId }, () =>
      PurchaseReturn.create({
        tenantId,
        returnNumber,
        originalPo: String(originalPo || `PO-${Date.now().toString().slice(-5)}`).trim().toUpperCase(),
        supplierName: String(supplierName).trim(),
        returnDate: new Date().toISOString().split('T')[0],
        itemName: String(itemName).trim(),
        quantity: Number(quantity),
        unit,
        refundAmount: Number(refundAmount) || 0,
        reason,
        status: 'PENDING_CREDIT',
        notes: String(notes || '').trim(),
        recordedBy: req.user?.name || 'Manager',
      })
    );
    res.status(201).json({
      success: true,
      data: { ...created.toObject(), id: created.returnNumber || String(created._id) },
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/purchase-returns/:id/status', verifyManager, async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, error: 'Database disconnected.' });
    }
    const tenantId = getManagerTenant(req);
    const { id } = req.params;
    const isObjId = mongoose.Types.ObjectId.isValid(id);
    const updated = await tenantStorage.run({ tenantId }, () =>
      PurchaseReturn.findOneAndUpdate(
        isObjId ? { tenantId, $or: [{ _id: id }, { returnNumber: id }] } : { tenantId, returnNumber: id },
        { $set: { status: req.body?.status || 'CREDITED' } },
        { new: true }
      )
    );
    if (!updated) return res.status(404).json({ success: false, error: 'Purchase return not found.' });
    res.json({
      success: true,
      data: { ...updated.toObject(), id: updated.returnNumber || String(updated._id) },
    });
  } catch (error) {
    next(error);
  }
});

router.get('/stock-transfers', verifyManager, async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, error: 'Database disconnected.' });
    }
    const tenantId = getManagerTenant(req);
    const list = await tenantStorage.run({ tenantId }, () =>
      StockTransfer.find({ tenantId }).sort({ createdAt: -1 })
    );
    res.json({
      success: true,
      data: list.map((d) => ({ ...d.toObject(), id: d.transferNumber || String(d._id) })),
    });
  } catch (error) {
    next(error);
  }
});

router.post('/stock-transfers', verifyManager, async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, error: 'Database disconnected.' });
    }
    const tenantId = getManagerTenant(req);
    const { source, destination, items, notes = '' } = req.body || {};
    if (!source || !destination || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'Source, destination, and transfer items are required.' });
    }
    const transferNumber = `TRF-${Date.now().toString().slice(-4)}`;
    const created = await tenantStorage.run({ tenantId }, () =>
      StockTransfer.create({
        tenantId,
        transferNumber,
        date: new Date().toISOString().split('T')[0],
        source: String(source).trim(),
        destination: String(destination).trim(),
        items,
        dispatchedBy: req.user?.name || 'Store Manager',
        status: 'IN_TRANSIT',
        notes: String(notes || '').trim(),
      })
    );
    res.status(201).json({
      success: true,
      data: { ...created.toObject(), id: created.transferNumber || String(created._id) },
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/stock-transfers/:id/status', verifyManager, async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, error: 'Database disconnected.' });
    }
    const tenantId = getManagerTenant(req);
    const { id } = req.params;
    const isObjId = mongoose.Types.ObjectId.isValid(id);
    const updated = await tenantStorage.run({ tenantId }, () =>
      StockTransfer.findOneAndUpdate(
        isObjId ? { tenantId, $or: [{ _id: id }, { transferNumber: id }] } : { tenantId, transferNumber: id },
        { $set: { status: req.body?.status || 'COMPLETED' } },
        { new: true }
      )
    );
    if (!updated) return res.status(404).json({ success: false, error: 'Stock transfer not found.' });
    res.json({
      success: true,
      data: { ...updated.toObject(), id: updated.transferNumber || String(updated._id) },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
