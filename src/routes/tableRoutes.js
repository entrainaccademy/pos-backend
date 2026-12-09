import express from 'express';
import mongoose from 'mongoose';
import RestaurantTable from '../models/RestaurantTable.js';
import Order from '../models/Order.js';
import { memoryOrders } from './orderRoutes.js';
import { verifyManager, verifyRoles, authenticateUser, decodeAuthToken } from '../middleware/authMiddleware.js';
import { tenantStorage } from '../config/tenantDbManager.js';
import { logActivity } from '../models/ActivityLog.js';
import {
  SOCKET_EVENTS,
  emitToTenant,
  serializeRealtimeTable,
  serializeRealtimeOrder,
} from '../realtime/socketServer.js';

const router = express.Router();

export const memoryTables = [];

function resolveTableTenantId(req) {
  const authUser = req.user || decodeAuthToken(req);
  if (authUser?.role === 'superadmin') {
    return (
      req.query?.shopId ||
      req.body?.tenantId ||
      req.headers['x-tenant-id'] ||
      authUser?.tenantId ||
      'shop_laban_01'
    );
  }
  return authUser?.tenantId || req.tenantId || req.headers['x-tenant-id'] || 'shop_laban_01';
}

async function runInTableScope(tenantId, fn) {
  const existing = tenantStorage.getStore();
  if (existing && existing.tenantId === tenantId) {
    return fn();
  }
  return tenantStorage.run({ tenantId }, fn);
}

export function isOrderOccupyingTable(ord) {
  if (!ord) return false;
  const os = String(ord.orderStatus || '').toUpperCase();
  const ps = String(ord.paymentStatus || '').toUpperCase();
  if (['CANCELLED', 'REFUNDED', 'COMPLETED'].includes(os)) return false;
  if (['CANCELLED', 'REFUNDED'].includes(ps)) return false;
  if (
    ord.serviceType === 'Dine in' &&
    (ps === 'PENDING' || ['PENDING', 'CONFIRMED', 'PREPARING', 'READY', 'SERVED', 'BILLED'].includes(os))
  ) {
    if (ps === 'PAID' && !ord.tableId && os === 'CONFIRMED') return false;
    return true;
  }
  return false;
}

function serializeActiveOrder(ord) {
  if (!ord) return null;
  return {
    _id: String(ord._id),
    id: String(ord._id),
    orderNumber: ord.orderNumber,
    pickupToken: ord.pickupToken,
    billNumber: ord.billNumber || '',
    tableId: ord.tableId || null,
    tableNumber: ord.tableNumber || '',
    tableNames: Array.isArray(ord.tableNames) ? ord.tableNames : [],
    total: ord.total,
    subtotal: ord.subtotal,
    discount: ord.discount,
    discountPercent: ord.discountPercent || 0,
    tax: ord.tax,
    taxRate: ord.taxRate,
    taxPricingType: ord.taxPricingType || 'exclusive',
    gstEnabled: ord.gstEnabled !== false,
    items: ord.items || [],
    kotRecords: ord.kotRecords || [],
    transferHistory: ord.transferHistory || [],
    mergedFromOrders: ord.mergedFromOrders || [],
    paymentMethod: ord.paymentMethod,
    paymentStatus: ord.paymentStatus,
    orderStatus: ord.orderStatus,
    kitchenNotes: ord.kitchenNotes || '',
    createdAt: ord.createdAt,
    updatedAt: ord.updatedAt,
  };
}

// GET /api/tables - List tables for the shop with live active order status
router.get('/', async (req, res, next) => {
  try {
    const tenantId = resolveTableTenantId(req);
    const activeOnly = String(req.query.activeOnly || '').toLowerCase() === 'true';
    const sectionFilter = req.query.section ? String(req.query.section).trim() : '';

    if (mongoose.connection.readyState === 1) {
      return await runInTableScope(tenantId, async () => {
        const tableFilter = { tenantId };
        if (activeOnly) tableFilter.isActive = true;
        if (sectionFilter && sectionFilter !== 'All') {
          tableFilter.section = sectionFilter;
        }

        const [tables, recentOrders] = await Promise.all([
          RestaurantTable.find(tableFilter).sort({ section: 1, createdAt: 1, name: 1 }).lean(),
          Order.find({
            tenantId,
            serviceType: 'Dine in',
            orderStatus: { $nin: ['COMPLETED', 'CANCELLED', 'REFUNDED'] },
            paymentStatus: { $nin: ['CANCELLED', 'REFUNDED'] },
          })
            .select(
              'orderNumber pickupToken billNumber tableId tableNumber tableNames total subtotal discount discountPercent tax taxRate taxPricingType gstEnabled items kotRecords transferHistory mergedFromOrders paymentMethod paymentStatus orderStatus kitchenNotes serviceType createdAt updatedAt'
            )
            .sort({ createdAt: -1 })
            .lean(),
        ]);

        const byId = new Map(tables.map((t) => [String(t._id), t]));

        const resolveOrderForTable = (tbl) => {
          const tblIdStr = String(tbl._id);
          const tblNorm = String(tbl.name || '').trim().toLowerCase();
          return recentOrders.find((ord) => {
            if (!isOrderOccupyingTable(ord)) return false;
            if (ord.tableId && String(ord.tableId) === tblIdStr) return true;
            if (tbl.currentOrderId && String(ord._id) === String(tbl.currentOrderId)) return true;
            return String(ord.tableNumber || '').trim().toLowerCase() === tblNorm;
          });
        };

        const enriched = tables.map((tbl) => {
          const tblIdStr = String(tbl._id);
          let matchingOrder = resolveOrderForTable(tbl);
          const primaryTable = tbl.mergedWithTableId ? byId.get(String(tbl.mergedWithTableId)) : null;

          if (!matchingOrder && primaryTable) {
            matchingOrder = resolveOrderForTable(primaryTable);
          }

          const mergedIds = Array.isArray(tbl.mergedTableIds) ? tbl.mergedTableIds.map(String) : [];
          const combinedCapacity = tbl.isMergedPrimary
            ? mergedIds.reduce((sum, cid) => sum + (Number(byId.get(cid)?.capacity) || 0), Number(tbl.capacity) || 0)
            : Number(tbl.capacity) || 4;

          const effectiveStatus = matchingOrder
            ? 'Occupied'
            : tbl.status === 'Reserved'
              ? 'Reserved'
              : 'Available';

          return {
            ...tbl,
            id: tblIdStr,
            section: tbl.section || 'Main Area',
            tableCode: tbl.tableCode || '',
            combinedCapacity,
            mergedWithTableName: primaryTable ? primaryTable.name : '',
            status: effectiveStatus,
            activeOrder: serializeActiveOrder(matchingOrder),
          };
        });

        return res.status(200).json({
          success: true,
          source: 'mongodb',
          data: enriched,
        });
      });
    }

    // Memory fallback
    const list = memoryTables.filter(
      (t) =>
        String(t.tenantId) === String(tenantId) &&
        (!activeOnly || t.isActive !== false) &&
        (!sectionFilter || sectionFilter === 'All' || (t.section || 'Main Area') === sectionFilter)
    );
    const activeOrders = memoryOrders.filter(
      (o) => String(o.tenantId) === String(tenantId) && isOrderOccupyingTable(o)
    );
    const enriched = list.map((tbl) => {
      const tblIdStr = String(tbl._id || tbl.id);
      const tblNorm = String(tbl.name || '').trim().toLowerCase();
      const matchingOrder = activeOrders.find(
        (ord) =>
          (ord.tableId && String(ord.tableId) === tblIdStr) ||
          String(ord.tableNumber || '').trim().toLowerCase() === tblNorm
      );
      return {
        ...tbl,
        id: tblIdStr,
        section: tbl.section || 'Main Area',
        tableCode: tbl.tableCode || '',
        combinedCapacity: Number(tbl.capacity) || 4,
        status: matchingOrder ? 'Occupied' : tbl.status === 'Reserved' ? 'Reserved' : 'Available',
        activeOrder: matchingOrder || null,
      };
    });

    return res.status(200).json({
      success: true,
      source: 'memory-fallback',
      data: enriched,
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/tables - Add a new restaurant table (Admin / Manager)
router.post('/', verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']), async (req, res, next) => {
  try {
    const tenantId = resolveTableTenantId(req);
    const {
      name,
      tableCode = '',
      section = 'Main Area',
      capacity = 4,
      isActive = true,
      status = 'Available',
    } = req.body || {};

    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, error: 'Table name or number is required.' });
    }

    const capNum = Number(capacity);
    if (isNaN(capNum) || capNum < 1 || capNum > 50) {
      return res.status(400).json({ success: false, error: 'Table capacity must be between 1 and 50 seats.' });
    }

    const cleanName = String(name).trim();
    const cleanCode = String(tableCode || '').trim();
    const cleanSection = String(section || 'Main Area').trim() || 'Main Area';
    const normalizedName = cleanName.toLowerCase();
    const validStatus = ['Available', 'Reserved'].includes(status) ? status : 'Available';

    if (mongoose.connection.readyState === 1) {
      return await runInTableScope(tenantId, async () => {
        const duplicate = await RestaurantTable.findOne({ tenantId, normalizedName });
        if (duplicate) {
          return res.status(409).json({
            success: false,
            error: `A table named "${cleanName}" already exists.`,
          });
        }

        const created = await RestaurantTable.create({
          tenantId,
          name: cleanName,
          tableCode: cleanCode,
          section: cleanSection,
          normalizedName,
          capacity: capNum,
          isActive: Boolean(isActive),
          status: validStatus,
        });

        await logActivity(req, 'TABLE_CREATED', 'RestaurantTable', `Added table ${cleanName} (${cleanSection}, ${capNum} seats)`, {
          targetId: String(created._id),
          targetName: cleanName,
        });

        const createdData = { ...created.toObject(), id: String(created._id) };
        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_CREATED, serializeRealtimeTable(createdData));

        return res.status(201).json({
          success: true,
          data: createdData,
        });
      });
    }

    const memDup = memoryTables.find(
      (t) => String(t.tenantId) === String(tenantId) && t.normalizedName === normalizedName
    );
    if (memDup) {
      return res.status(409).json({ success: false, error: `A table named "${cleanName}" already exists.` });
    }

    const memCreated = {
      _id: `tbl_${Date.now()}`,
      id: `tbl_${Date.now()}`,
      tenantId,
      name: cleanName,
      tableCode: cleanCode,
      section: cleanSection,
      normalizedName,
      capacity: capNum,
      isActive: Boolean(isActive),
      status: validStatus,
      currentOrderId: null,
      currentOrderNumber: '',
      createdAt: new Date().toISOString(),
    };
    memoryTables.push(memCreated);
    emitToTenant(tenantId, SOCKET_EVENTS.TABLE_CREATED, serializeRealtimeTable(memCreated));
    return res.status(201).json({ success: true, data: memCreated });
  } catch (error) {
    next(error);
  }
});

// POST /api/tables/transfer - Move an active Dine In order from sourceTable to destinationTable
router.post('/transfer', authenticateUser, async (req, res, next) => {
  try {
    const callerRole = String(req.user?.role || '').toLowerCase();
    if (!['cashier', 'waiter'].includes(callerRole)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Cashier or Waiter floor accounts can transfer tables.',
      });
    }
    const tenantId = resolveTableTenantId(req);
    const { sourceTableId, destinationTableId } = req.body || {};

    if (!sourceTableId || !destinationTableId) {
      return res.status(400).json({ success: false, error: 'Both source and destination tables are required.' });
    }
    if (String(sourceTableId) === String(destinationTableId)) {
      return res.status(400).json({ success: false, error: 'Source and destination tables must be different.' });
    }

    if (mongoose.connection.readyState === 1) {
      return await runInTableScope(tenantId, async () => {
        if (!mongoose.Types.ObjectId.isValid(sourceTableId) || !mongoose.Types.ObjectId.isValid(destinationTableId)) {
          return res.status(404).json({ success: false, error: 'Invalid table selected for transfer.' });
        }

        const [sourceTbl, destTbl] = await Promise.all([
          RestaurantTable.findOne({ _id: sourceTableId, tenantId }),
          RestaurantTable.findOne({ _id: destinationTableId, tenantId }),
        ]);

        if (!sourceTbl || !destTbl) {
          return res.status(404).json({ success: false, error: 'Source or destination table was not found in this shop.' });
        }
        if (sourceTbl.mergedWithTableId) {
          return res.status(400).json({
            success: false,
            error: `"${sourceTbl.name}" is merged into another primary table. Select the main merged table to transfer.`,
          });
        }
        if (!destTbl.isActive) {
          return res.status(400).json({ success: false, error: `Destination table "${destTbl.name}" is inactive.` });
        }
        if (destTbl.mergedWithTableId) {
          return res.status(400).json({
            success: false,
            error: `Destination table "${destTbl.name}" is currently merged with another table.`,
          });
        }
        if (destTbl.status === 'Reserved') {
          return res.status(400).json({
            success: false,
            error: `Destination table "${destTbl.name}" is reserved and cannot accept a transfer.`,
          });
        }

        const activeOrder = await Order.findOne({
          tenantId,
          serviceType: 'Dine in',
          $or: [
            ...(sourceTbl.currentOrderId && mongoose.Types.ObjectId.isValid(sourceTbl.currentOrderId)
              ? [{ _id: sourceTbl.currentOrderId }]
              : []),
            { tableId: String(sourceTbl._id) },
            { tableNumber: sourceTbl.name },
          ],
          orderStatus: { $nin: ['COMPLETED', 'CANCELLED', 'REFUNDED'] },
          paymentStatus: { $nin: ['CANCELLED', 'REFUNDED'] },
        });

        if (!activeOrder || !isOrderOccupyingTable(activeOrder)) {
          return res.status(400).json({
            success: false,
            error: `Table "${sourceTbl.name}" has no active occupying order to transfer.`,
          });
        }

        // Atomic claim of destination table prevents concurrent assignment collisions
        const claimedDest = await RestaurantTable.findOneAndUpdate(
          {
            _id: destTbl._id,
            tenantId,
            isActive: true,
            status: 'Available',
            currentOrderId: null,
            mergedWithTableId: null,
          },
          {
            $set: {
              status: 'Occupied',
              currentOrderId: String(activeOrder._id),
              currentOrderNumber: activeOrder.orderNumber,
              occupiedAt: activeOrder.createdAt || new Date(),
            },
          },
          { new: true }
        );

        if (!claimedDest) {
          return res.status(409).json({
            success: false,
            error: `Destination table "${destTbl.name}" is no longer available.`,
          });
        }

        try {
          const staffName = req.user?.name || req.user?.email || 'Cashier';
          activeOrder.transferHistory = activeOrder.transferHistory || [];
          activeOrder.transferHistory.push({
            fromTableId: String(sourceTbl._id),
            fromTableName: sourceTbl.name,
            toTableId: String(claimedDest._id),
            toTableName: claimedDest.name,
            transferredAt: new Date(),
            transferredBy: staffName,
          });
          activeOrder.tableId = String(claimedDest._id);
          activeOrder.tableNumber = claimedDest.name;
          activeOrder.tableNames =
            claimedDest.isMergedPrimary && Array.isArray(claimedDest.mergedTableNames) && claimedDest.mergedTableNames.length > 0
              ? claimedDest.mergedTableNames
              : [claimedDest.name];

          await activeOrder.save();

          // Sync any merged secondary tables on destination
          if (claimedDest.isMergedPrimary && Array.isArray(claimedDest.mergedTableIds) && claimedDest.mergedTableIds.length > 0) {
            await RestaurantTable.updateMany(
              { tenantId, mergedWithTableId: String(claimedDest._id) },
              {
                $set: {
                  status: 'Occupied',
                  currentOrderId: String(activeOrder._id),
                  currentOrderNumber: activeOrder.orderNumber,
                  occupiedAt: activeOrder.createdAt || new Date(),
                },
              }
            );
          }

          // Release source table & any merged secondary tables under source
          await RestaurantTable.updateOne(
            { _id: sourceTbl._id, tenantId },
            {
              $set: {
                status: 'Available',
                currentOrderId: null,
                currentOrderNumber: '',
                occupiedAt: null,
              },
            }
          );
          if (sourceTbl.isMergedPrimary) {
            await RestaurantTable.updateMany(
              { tenantId, mergedWithTableId: String(sourceTbl._id) },
              {
                $set: {
                  status: 'Available',
                  currentOrderId: null,
                  currentOrderNumber: '',
                  occupiedAt: null,
                },
              }
            );
          }
        } catch (err) {
          // Rollback destination table claim on failure
          await RestaurantTable.updateOne(
            { _id: claimedDest._id, tenantId },
            {
              $set: {
                status: 'Available',
                currentOrderId: null,
                currentOrderNumber: '',
                occupiedAt: null,
              },
            }
          ).catch(() => {});
          throw err;
        }

        const idx = memoryOrders.findIndex(
          (o) => String(o._id) === String(activeOrder._id) || o.orderNumber === activeOrder.orderNumber
        );
        const plainOrder = activeOrder.toObject ? activeOrder.toObject() : activeOrder;
        if (idx !== -1) memoryOrders[idx] = plainOrder;

        await logActivity(
          req,
          'TABLE_TRANSFERRED',
          'Order',
          `Transferred order ${activeOrder.orderNumber} from ${sourceTbl.name} to ${claimedDest.name}`,
          { targetId: String(activeOrder._id), targetName: activeOrder.orderNumber }
        );

        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
          tableId: String(sourceTbl._id),
          name: sourceTbl.name,
          status: 'Available',
          currentOrderId: null,
          currentOrderNumber: '',
        });
        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, {
          tableId: String(claimedDest._id),
          name: claimedDest.name,
          status: 'Occupied',
          currentOrderId: String(activeOrder._id),
          currentOrderNumber: activeOrder.orderNumber,
        });
        emitToTenant(tenantId, SOCKET_EVENTS.ORDER_UPDATED, {
          order: serializeRealtimeOrder(plainOrder),
        });

        return res.status(200).json({
          success: true,
          message: `Order ${activeOrder.orderNumber} transferred from ${sourceTbl.name} to ${claimedDest.name}.`,
          data: plainOrder,
        });
      });
    }

    return res.status(503).json({ success: false, error: 'Database connection required for table transfer.' });
  } catch (error) {
    next(error);
  }
});

// POST /api/tables/merge - Combine physical tables for a shared group seating
router.post('/merge', authenticateUser, async (req, res, next) => {
  try {
    const callerRole = String(req.user?.role || '').toLowerCase();
    if (!['cashier', 'waiter'].includes(callerRole)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden. Only Cashier or Waiter floor accounts can merge tables.',
      });
    }
    const tenantId = resolveTableTenantId(req);
    const { primaryTableId, secondaryTableIds = [] } = req.body || {};

    if (!primaryTableId || !Array.isArray(secondaryTableIds) || secondaryTableIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Select a main table and at least one additional table to merge.',
      });
    }

    const uniqueSecondaryIds = [...new Set(secondaryTableIds.map(String))].filter(
      (id) => id !== String(primaryTableId)
    );
    if (uniqueSecondaryIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Select at least one different table to merge with the main table.',
      });
    }

    if (mongoose.connection.readyState === 1) {
      return await runInTableScope(tenantId, async () => {
        const allIds = [String(primaryTableId), ...uniqueSecondaryIds];
        if (allIds.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
          return res.status(400).json({ success: false, error: 'Invalid table ID supplied.' });
        }

        const foundTables = await RestaurantTable.find({ _id: { $in: allIds }, tenantId });
        const byId = new Map(foundTables.map((t) => [String(t._id), t]));

        const primary = byId.get(String(primaryTableId));
        if (!primary || !primary.isActive) {
          return res.status(404).json({ success: false, error: 'Main table not found or inactive.' });
        }
        if (primary.mergedWithTableId) {
          return res.status(400).json({
            success: false,
            error: `"${primary.name}" is already merged into another primary table.`,
          });
        }

        const secondaries = [];
        for (const secId of uniqueSecondaryIds) {
          const sec = byId.get(secId);
          if (!sec || !sec.isActive) {
            return res.status(400).json({ success: false, error: 'One or more selected secondary tables are inactive or missing.' });
          }
          if (sec.mergedWithTableId || sec.isMergedPrimary) {
            return res.status(400).json({
              success: false,
              error: `Table "${sec.name}" is already part of an existing table merge.`,
            });
          }
          if (sec.status !== 'Available' || sec.currentOrderId) {
            return res.status(400).json({
              success: false,
              error: `Table "${sec.name}" is currently ${sec.status}. Use Order Merge to combine active orders, or select available tables.`,
            });
          }
          const secActiveOrder = await Order.findOne({
            tenantId,
            serviceType: 'Dine in',
            $or: [{ tableId: String(sec._id) }, { tableNumber: sec.name }],
            orderStatus: { $nin: ['COMPLETED', 'CANCELLED', 'REFUNDED'] },
            paymentStatus: { $nin: ['CANCELLED', 'REFUNDED'] },
          }).lean();
          if (isOrderOccupyingTable(secActiveOrder)) {
            return res.status(400).json({
              success: false,
              error: `Table "${sec.name}" has active order ${secActiveOrder.orderNumber}. Use Order Merge instead.`,
            });
          }
          secondaries.push(sec);
        }

        const existingChildIds = Array.isArray(primary.mergedTableIds) ? primary.mergedTableIds.map(String) : [];
        const existingChildren = existingChildIds.length
          ? await RestaurantTable.find({ _id: { $in: existingChildIds }, tenantId }).lean()
          : [];

        const combinedIds = [...new Set([...existingChildIds, ...secondaries.map((s) => String(s._id))])];
        const combinedNames = [
          primary.name,
          ...existingChildren.map((c) => c.name),
          ...secondaries.map((s) => s.name),
        ].filter((v, idx, arr) => arr.indexOf(v) === idx);

        primary.isMergedPrimary = true;
        primary.mergedTableIds = combinedIds;
        primary.mergedTableNames = combinedNames;
        primary.mergedAt = primary.mergedAt || new Date();
        await primary.save();

        await RestaurantTable.updateMany(
          { _id: { $in: secondaries.map((s) => s._id) }, tenantId },
          {
            $set: {
              mergedWithTableId: String(primary._id),
              status: primary.status,
              currentOrderId: primary.currentOrderId || null,
              currentOrderNumber: primary.currentOrderNumber || '',
              occupiedAt: primary.occupiedAt || null,
            },
          }
        );

        if (primary.currentOrderId && mongoose.Types.ObjectId.isValid(primary.currentOrderId)) {
          await Order.updateOne(
            { _id: primary.currentOrderId, tenantId },
            { $set: { tableNames: combinedNames } }
          ).catch(() => {});
        }

        await logActivity(
          req,
          'TABLES_MERGED',
          'RestaurantTable',
          `Merged tables: ${combinedNames.join(' + ')}`,
          { targetId: String(primary._id), targetName: combinedNames.join(' + ') }
        );

        const mergedPrimary = { ...primary.toObject(), id: String(primary._id) };
        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_UPDATED, serializeRealtimeTable(mergedPrimary));
        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, serializeRealtimeTable(mergedPrimary));

        return res.status(200).json({
          success: true,
          message: `Combined seating created: ${combinedNames.join(' + ')}.`,
          data: mergedPrimary,
        });
      });
    }

    return res.status(503).json({ success: false, error: 'Database connection required for table merge.' });
  } catch (error) {
    next(error);
  }
});

// POST /api/tables/unmerge - Separate previously merged physical tables
router.post('/unmerge', authenticateUser, async (req, res, next) => {
  try {
    const tenantId = resolveTableTenantId(req);
    const { tableId } = req.body || {};

    if (!tableId) {
      return res.status(400).json({ success: false, error: 'Table ID is required to unmerge.' });
    }

    if (mongoose.connection.readyState === 1) {
      return await runInTableScope(tenantId, async () => {
        if (!mongoose.Types.ObjectId.isValid(tableId)) {
          return res.status(404).json({ success: false, error: 'Table not found.' });
        }

        const primary = await RestaurantTable.findOne({ _id: tableId, tenantId });
        if (!primary) {
          return res.status(404).json({ success: false, error: 'Table not found.' });
        }

        const targetPrimaryId = primary.mergedWithTableId || String(primary._id);
        const primaryDoc =
          targetPrimaryId === String(primary._id)
            ? primary
            : await RestaurantTable.findOne({ _id: targetPrimaryId, tenantId });

        if (!primaryDoc) {
          return res.status(404).json({ success: false, error: 'Primary merged table not found.' });
        }

        await RestaurantTable.updateMany(
          { tenantId, mergedWithTableId: String(primaryDoc._id) },
          {
            $set: {
              mergedWithTableId: null,
              status: 'Available',
              currentOrderId: null,
              currentOrderNumber: '',
              occupiedAt: null,
            },
          }
        );

        primaryDoc.isMergedPrimary = false;
        primaryDoc.mergedTableIds = [];
        primaryDoc.mergedTableNames = [];
        primaryDoc.mergedAt = null;
        await primaryDoc.save();

        if (primaryDoc.currentOrderId && mongoose.Types.ObjectId.isValid(primaryDoc.currentOrderId)) {
          await Order.updateOne(
            { _id: primaryDoc.currentOrderId, tenantId },
            { $set: { tableNames: [primaryDoc.name] } }
          ).catch(() => {});
        }

        await logActivity(req, 'TABLES_UNMERGED', 'RestaurantTable', `Unmerged seating group for ${primaryDoc.name}`, {
          targetId: String(primaryDoc._id),
          targetName: primaryDoc.name,
        });

        const unmergedPrimary = { ...primaryDoc.toObject(), id: String(primaryDoc._id) };
        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_UPDATED, serializeRealtimeTable(unmergedPrimary));
        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, serializeRealtimeTable(unmergedPrimary));

        return res.status(200).json({
          success: true,
          message: `Tables unmerged around ${primaryDoc.name}.`,
          data: unmergedPrimary,
        });
      });
    }

    return res.status(503).json({ success: false, error: 'Database connection required to unmerge tables.' });
  } catch (error) {
    next(error);
  }
});

// PUT /api/tables/:id - Edit table details
router.put('/:id', verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']), async (req, res, next) => {
  try {
    const tenantId = resolveTableTenantId(req);
    const { id } = req.params;
    const { name, tableCode, section, capacity, isActive, status } = req.body || {};

    if (mongoose.connection.readyState === 1) {
      return await runInTableScope(tenantId, async () => {
        if (!mongoose.Types.ObjectId.isValid(id)) {
          return res.status(404).json({ success: false, error: 'Table not found.' });
        }

        const existing = await RestaurantTable.findOne({ _id: id, tenantId });
        if (!existing) {
          return res.status(404).json({ success: false, error: 'Table not found in this shop.' });
        }

        // Check active occupying order
        const activeOrder = await Order.findOne({
          tenantId,
          serviceType: 'Dine in',
          $or: [{ tableId: String(existing._id) }, { tableNumber: existing.name }],
          orderStatus: { $nin: ['COMPLETED', 'CANCELLED', 'REFUNDED'] },
          paymentStatus: { $nin: ['CANCELLED', 'REFUNDED'] },
        }).lean();

        const hasActiveOrder = isOrderOccupyingTable(activeOrder);

        if (isActive === false && hasActiveOrder) {
          return res.status(400).json({
            success: false,
            error: `Cannot deactivate "${existing.name}" while order ${activeOrder.orderNumber} is active.`,
          });
        }

        if (status && status !== 'Occupied' && hasActiveOrder) {
          return res.status(400).json({
            success: false,
            error: `Cannot change status of "${existing.name}" while order ${activeOrder.orderNumber} is active.`,
          });
        }

        if (name !== undefined) {
          const cleanName = String(name).trim();
          if (!cleanName) {
            return res.status(400).json({ success: false, error: 'Table name cannot be empty.' });
          }
          const normalizedName = cleanName.toLowerCase();
          const duplicate = await RestaurantTable.findOne({
            tenantId,
            normalizedName,
            _id: { $ne: existing._id },
          });
          if (duplicate) {
            return res.status(409).json({ success: false, error: `A table named "${cleanName}" already exists.` });
          }
          existing.name = cleanName;
          existing.normalizedName = normalizedName;
        }

        if (tableCode !== undefined) {
          existing.tableCode = String(tableCode || '').trim();
        }
        if (section !== undefined) {
          existing.section = String(section || 'Main Area').trim() || 'Main Area';
        }

        if (capacity !== undefined) {
          const capNum = Number(capacity);
          if (isNaN(capNum) || capNum < 1 || capNum > 50) {
            return res.status(400).json({ success: false, error: 'Capacity must be between 1 and 50.' });
          }
          existing.capacity = capNum;
        }

        if (isActive !== undefined) {
          existing.isActive = Boolean(isActive);
        }

        if (status !== undefined && ['Available', 'Occupied', 'Reserved'].includes(status)) {
          existing.status = status;
        }

        await existing.save();

        await logActivity(req, 'TABLE_UPDATED', 'RestaurantTable', `Updated table ${existing.name}`, {
          targetId: String(existing._id),
          targetName: existing.name,
        });

        const updatedTblData = { ...existing.toObject(), id: String(existing._id) };
        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_UPDATED, serializeRealtimeTable(updatedTblData));
        if (status !== undefined || isActive !== undefined) {
          emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, serializeRealtimeTable(updatedTblData));
        }

        return res.status(200).json({
          success: true,
          data: updatedTblData,
        });
      });
    }

    const memTbl = memoryTables.find((t) => String(t._id) === String(id) && String(t.tenantId) === String(tenantId));
    if (!memTbl) return res.status(404).json({ success: false, error: 'Table not found.' });
    if (name !== undefined && String(name).trim()) {
      memTbl.name = String(name).trim();
      memTbl.normalizedName = memTbl.name.toLowerCase();
    }
    if (tableCode !== undefined) memTbl.tableCode = String(tableCode || '').trim();
    if (section !== undefined) memTbl.section = String(section || 'Main Area').trim() || 'Main Area';
    if (capacity !== undefined) memTbl.capacity = Math.max(1, Number(capacity) || 4);
    if (isActive !== undefined) memTbl.isActive = Boolean(isActive);
    if (status !== undefined && ['Available', 'Occupied', 'Reserved'].includes(status)) memTbl.status = status;
    emitToTenant(tenantId, SOCKET_EVENTS.TABLE_UPDATED, serializeRealtimeTable(memTbl));
    if (status !== undefined || isActive !== undefined) {
      emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, serializeRealtimeTable(memTbl));
    }
    return res.status(200).json({ success: true, data: memTbl });
  } catch (error) {
    next(error);
  }
});

// PATCH /api/tables/:id/toggle - Activate or deactivate table
router.patch('/:id/toggle', verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']), async (req, res, next) => {
  try {
    const tenantId = resolveTableTenantId(req);
    const { id } = req.params;

    if (mongoose.connection.readyState === 1) {
      return await runInTableScope(tenantId, async () => {
        if (!mongoose.Types.ObjectId.isValid(id)) {
          return res.status(404).json({ success: false, error: 'Table not found.' });
        }
        const existing = await RestaurantTable.findOne({ _id: id, tenantId });
        if (!existing) {
          return res.status(404).json({ success: false, error: 'Table not found.' });
        }

        if (existing.isActive) {
          const activeOrder = await Order.findOne({
            tenantId,
            serviceType: 'Dine in',
            $or: [{ tableId: String(existing._id) }, { tableNumber: existing.name }],
            orderStatus: { $nin: ['COMPLETED', 'CANCELLED', 'REFUNDED'] },
            paymentStatus: { $nin: ['CANCELLED', 'REFUNDED'] },
          }).lean();
          if (isOrderOccupyingTable(activeOrder)) {
            return res.status(400).json({
              success: false,
              error: `Cannot deactivate "${existing.name}" while order ${activeOrder.orderNumber} is active.`,
            });
          }
        }

        existing.isActive = !existing.isActive;
        await existing.save();

        const toggledData = { ...existing.toObject(), id: String(existing._id) };
        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_UPDATED, serializeRealtimeTable(toggledData));
        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, serializeRealtimeTable(toggledData));

        return res.status(200).json({
          success: true,
          data: toggledData,
        });
      });
    }

    const memTbl = memoryTables.find((t) => String(t._id) === String(id) && String(t.tenantId) === String(tenantId));
    if (!memTbl) return res.status(404).json({ success: false, error: 'Table not found.' });
    memTbl.isActive = !memTbl.isActive;
    emitToTenant(tenantId, SOCKET_EVENTS.TABLE_UPDATED, serializeRealtimeTable(memTbl));
    emitToTenant(tenantId, SOCKET_EVENTS.TABLE_STATUS_CHANGED, serializeRealtimeTable(memTbl));
    return res.status(200).json({ success: true, data: memTbl });
  } catch (error) {
    next(error);
  }
});

// DELETE /api/tables/:id - Delete table when no active orders exist
router.delete('/:id', verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']), async (req, res, next) => {
  try {
    const tenantId = resolveTableTenantId(req);
    const { id } = req.params;

    if (mongoose.connection.readyState === 1) {
      return await runInTableScope(tenantId, async () => {
        if (!mongoose.Types.ObjectId.isValid(id)) {
          return res.status(404).json({ success: false, error: 'Table not found.' });
        }
        const existing = await RestaurantTable.findOne({ _id: id, tenantId });
        if (!existing) {
          return res.status(404).json({ success: false, error: 'Table not found.' });
        }

        const activeOrder = await Order.findOne({
          tenantId,
          serviceType: 'Dine in',
          $or: [{ tableId: String(existing._id) }, { tableNumber: existing.name }],
          orderStatus: { $nin: ['COMPLETED', 'CANCELLED', 'REFUNDED'] },
          paymentStatus: { $nin: ['CANCELLED', 'REFUNDED'] },
        }).lean();

        if (isOrderOccupyingTable(activeOrder) || existing.status === 'Occupied' || existing.isMergedPrimary || existing.mergedWithTableId) {
          return res.status(400).json({
            success: false,
            error: `Cannot delete "${existing.name}" while it has an active order or is part of a table merge.`,
          });
        }

        await RestaurantTable.deleteOne({ _id: existing._id, tenantId });

        await logActivity(req, 'TABLE_DELETED', 'RestaurantTable', `Deleted table ${existing.name}`, {
          targetId: String(existing._id),
          targetName: existing.name,
        });

        emitToTenant(tenantId, SOCKET_EVENTS.TABLE_UPDATED, {
          tableId: String(existing._id),
          name: existing.name,
          deleted: true,
        });

        return res.status(200).json({ success: true, message: `Table "${existing.name}" deleted.` });
      });
    }

    const idx = memoryTables.findIndex((t) => String(t._id) === String(id) && String(t.tenantId) === String(tenantId));
    if (idx === -1) return res.status(404).json({ success: false, error: 'Table not found.' });
    if (memoryTables[idx].status === 'Occupied') {
      return res.status(400).json({ success: false, error: 'Cannot delete an occupied table.' });
    }
    memoryTables.splice(idx, 1);
    emitToTenant(tenantId, SOCKET_EVENTS.TABLE_UPDATED, { tableId: String(id), deleted: true });
    return res.status(200).json({ success: true, message: 'Table deleted.' });
  } catch (error) {
    next(error);
  }
});

export default router;
