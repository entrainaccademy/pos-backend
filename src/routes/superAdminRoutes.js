import express from 'express';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import Shop, { memoryShops } from '../models/Shop.js';
import User, { MasterUser, memoryUsers } from '../models/User.js';
import { getTenantDb, getTenantDbName, provisionTenantDatabase } from '../config/tenantDbManager.js';
import { authenticateUser } from '../middleware/authMiddleware.js';
import { requireSuperAdmin } from '../middleware/tenantMiddleware.js';
import { logActivity } from '../models/ActivityLog.js';
import { PERMISSIONS } from '../config/permissions.js';

const router = express.Router();

// Apply Authentication and Super Admin Gatekeeper to all routes in this router
router.use(authenticateUser);
router.use(requireSuperAdmin);

function getShopLookupQuery(id) {
  return mongoose.Types.ObjectId.isValid(id)
    ? { $or: [{ _id: id }, { shopId: id }] }
    : { shopId: id };
}

/**
 * GET /api/superadmin/stats
 * Platform-wide aggregated metrics across all shops in platform_master & tenant databases
 */
router.get('/stats', async (req, res, next) => {
  try {
    let totalShops = 0;
    let activeShops = 0;
    let totalOrders = 0;
    let totalRevenue = 0;
    let totalStaff = 0;

    if (mongoose.connection.readyState === 1) {
      totalShops = await Shop.countDocuments();
      activeShops = await Shop.countDocuments({ status: 'active' });
      totalStaff = await MasterUser.countDocuments({ role: { $ne: 'superadmin' } });

      const allShops = await Shop.find({}).lean();

      // Aggregate orders & revenue across all tenant databases
      for (const shop of allShops) {
        try {
          const tenantDb = getTenantDb(shop.shopId);
          const ordersColl = tenantDb.collection('orders');
          const shopOrderCount = await ordersColl.countDocuments();
          totalOrders += shopOrderCount;

          const revAgg = await ordersColl
            .aggregate([
              {
                $group: {
                  _id: null,
                  revenue: {
                    $sum: {
                      $cond: [
                        { $in: [{ $toUpper: { $ifNull: ['$paymentStatus', ''] } }, ['PAID', 'COMPLETED']] },
                        { $ifNull: ['$total', { $ifNull: ['$totalAmount', 0] }] },
                        0,
                      ],
                    },
                  },
                },
              },
            ])
            .toArray();

          if (revAgg.length > 0) {
            totalRevenue += revAgg[0].revenue || 0;
          }
        } catch (shopErr) {
          console.warn(`[SUPERADMIN_STATS] Error querying shop [${shop.shopId}]:`, shopErr.message);
        }
      }
    } else {
      totalShops = memoryShops.length;
      activeShops = memoryShops.filter((s) => s.status === 'active').length;
      totalStaff = memoryUsers.filter((u) => u.role !== 'superadmin').length;
      totalOrders = 0;
      totalRevenue = 0;
    }

    res.status(200).json({
      success: true,
      data: {
        totalShops,
        activeShops,
        inactiveShops: Math.max(0, totalShops - activeShops),
        totalOrders,
        totalRevenue: Math.round(totalRevenue * 100) / 100,
        totalStaff,
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/superadmin/shops
 * List all shops from platform_master with enriched metrics from their tenant databases
 */
router.get('/shops', async (req, res, next) => {
  try {
    let shops = [];

    if (mongoose.connection.readyState === 1) {
      const dbShops = await Shop.find({}).sort({ createdAt: -1 }).lean();

      shops = await Promise.all(
        dbShops.map(async (shop) => {
          let ordersCount = 0;
          let revenue = 0;
          let adminUser = null;

          try {
            const tenantDb = getTenantDb(shop.shopId);
            const ordersColl = tenantDb.collection('orders');
            ordersCount = await ordersColl.countDocuments();

            const revAgg = await ordersColl
              .aggregate([
                {
                  $group: {
                    _id: null,
                    revenue: {
                      $sum: {
                        $cond: [
                          { $in: [{ $toUpper: { $ifNull: ['$paymentStatus', ''] } }, ['PAID', 'COMPLETED']] },
                          { $ifNull: ['$total', { $ifNull: ['$totalAmount', 0] }] },
                          0,
                        ],
                      },
                    },
                  },
                },
              ])
              .toArray();

            if (revAgg.length > 0) {
              revenue = revAgg[0].revenue || 0;
            }

            if (shop.shopAdminEmail) {
              adminUser = await tenantDb
                .collection('users')
                .findOne(
                  { email: shop.shopAdminEmail },
                  { projection: { name: 1, email: 1, phone: 1, status: 1 } }
                );
              if (!adminUser) {
                adminUser = await MasterUser.findOne({ email: shop.shopAdminEmail })
                  .select('name email phone status')
                  .lean();
              }
            }
          } catch (shopErr) {
            console.warn(`[SUPERADMIN_SHOPS] Error enriching shop [${shop.shopId}]:`, shopErr.message);
          }

          return {
            ...shop,
            databaseName: shop.databaseName || getTenantDbName(shop.shopId),
            ordersCount,
            revenue: Math.round(revenue * 100) / 100,
            adminUser,
          };
        })
      );
    } else {
      shops = memoryShops.map((shop) => ({
        ...shop,
        databaseName: getTenantDbName(shop.shopId),
        ordersCount: 0,
        revenue: 0,
        adminUser: memoryUsers.find((u) => u.email === shop.shopAdminEmail) || null,
      }));
    }

    res.status(200).json({
      success: true,
      data: shops,
      count: shops.length,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/superadmin/shops
 * Create a new shop and automatically provision a fresh, dedicated MongoDB database for that shop.
 */
router.post('/shops', async (req, res, next) => {
  try {
    const {
      shopId,
      name,
      branch = 'Main Branch',
      address = '',
      phone = '',
      email = '',
      gstin = '',
      plan = 'Standard',
      adminName = 'Shop Administrator',
      adminEmail,
      adminPassword,
    } = req.body;

    // Validation
    if (!shopId || !name || !adminEmail || !adminPassword) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: shopId, name, adminEmail, and adminPassword are required.',
      });
    }

    const cleanShopId = String(shopId).toLowerCase().trim().replace(/[^a-z0-9_-]/g, '_');
    const cleanAdminEmail = String(adminEmail).toLowerCase().trim();
    const tenantDbName = getTenantDbName(cleanShopId);

    if (adminPassword.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Admin initial password must be at least 6 characters long.',
      });
    }

    // Check duplicate shopId or adminEmail
    if (mongoose.connection.readyState === 1) {
      const existingShop = await Shop.findOne({ shopId: cleanShopId });
      if (existingShop) {
        return res.status(400).json({
          success: false,
          error: `A shop with ID [${cleanShopId}] already exists. Please choose a unique shopId.`,
        });
      }

      const existingMasterUser = await MasterUser.findOne({ email: cleanAdminEmail });
      if (existingMasterUser) {
        return res.status(400).json({
          success: false,
          error: `An account with email [${cleanAdminEmail}] already exists on the platform.`,
        });
      }

      // Hash admin password
      const hashedPassword = await bcrypt.hash(adminPassword, 10);

      let createdShop = null;
      let createdAdmin = null;

      try {
        // 1. Physically provision dedicated MongoDB database for the new tenant
        const provisionResult = await provisionTenantDatabase(
          cleanShopId,
          { name, branch, address, phone, email, gstin, plan },
          { name: adminName, email: cleanAdminEmail, password: hashedPassword, phone }
        );

        // 2. Create Shop record in platform_master registry
        createdShop = await Shop.create({
          shopId: cleanShopId,
          databaseName: tenantDbName,
          name: name.trim(),
          branch: branch.trim(),
          address: address.trim(),
          phone: phone.trim(),
          email: email.trim() || cleanAdminEmail,
          gstin: gstin.trim(),
          plan,
          status: 'active',
          shopAdminEmail: cleanAdminEmail,
        });

        // 3. Create Shop Admin reference in platform_master for O(1) global login lookup
        createdAdmin = await MasterUser.create({
          name: adminName.trim(),
          email: cleanAdminEmail,
          password: hashedPassword,
          role: 'shopadmin',
          tenantId: cleanShopId,
          databaseName: tenantDbName,
          shopName: name.trim(),
          branch: branch.trim(),
          phone: phone.trim(),
          status: 'active',
          permissions: Object.values(PERMISSIONS).filter(
            (p) => !p.startsWith('platform:') && !p.startsWith('shops:')
          ),
        });

        createdShop.shopAdminId = createdAdmin._id;
        await createdShop.save();

        await logActivity(
          req,
          'SHOP_CREATED',
          'Shop',
          `Super Admin created fresh shop [${name}] with dedicated database [${tenantDbName}] and admin [${cleanAdminEmail}]`,
          { targetId: cleanShopId, targetName: name }
        );

        return res.status(201).json({
          success: true,
          message: `Dedicated database [${tenantDbName}] created and Shop [${name}] provisioned successfully.`,
          data: {
            shop: createdShop,
            databaseName: tenantDbName,
            shopAdmin: {
              id: createdAdmin._id,
              name: createdAdmin.name,
              email: createdAdmin.email,
              role: createdAdmin.role,
              tenantId: createdAdmin.tenantId,
              databaseName: tenantDbName,
            },
          },
          shop: createdShop,
          shopAdmin: {
            id: createdAdmin._id,
            name: createdAdmin.name,
            email: createdAdmin.email,
            role: createdAdmin.role,
            tenantId: createdAdmin.tenantId,
            databaseName: tenantDbName,
          },
        });
      } catch (provisionErr) {
        console.error('[PROVISIONING FAILURE - ROLLING BACK]:', provisionErr.message);
        if (createdShop) await Shop.deleteOne({ _id: createdShop._id }).catch(() => {});
        if (createdAdmin) await MasterUser.deleteOne({ _id: createdAdmin._id }).catch(() => {});
        throw provisionErr;
      }
    } else {
      // In-Memory Fallback
      if (memoryShops.some((s) => s.shopId === cleanShopId)) {
        return res.status(400).json({ success: false, error: `Shop ID [${cleanShopId}] already exists in memory.` });
      }
      if (memoryUsers.some((u) => u.email === cleanAdminEmail)) {
        return res.status(400).json({ success: false, error: `Email [${cleanAdminEmail}] already exists in memory.` });
      }

      const hashedPassword = await bcrypt.hash(adminPassword, 10);
      const newAdminId = `usr_admin_${Date.now()}`;
      const newAdmin = {
        _id: newAdminId,
        name: adminName.trim(),
        email: cleanAdminEmail,
        password: hashedPassword,
        role: 'shopadmin',
        tenantId: cleanShopId,
        databaseName: tenantDbName,
        shopName: name.trim(),
        branch: branch.trim(),
        phone: phone.trim(),
        status: 'active',
        permissions: {},
        createdAt: new Date(),
      };
      memoryUsers.push(newAdmin);

      const newShop = {
        _id: `shop_${Date.now()}`,
        shopId: cleanShopId,
        databaseName: tenantDbName,
        name: name.trim(),
        branch: branch.trim(),
        address: address.trim(),
        phone: phone.trim(),
        email: email.trim() || cleanAdminEmail,
        gstin: gstin.trim(),
        plan,
        status: 'active',
        shopAdminId: newAdminId,
        shopAdminEmail: cleanAdminEmail,
        createdAt: new Date(),
      };
      memoryShops.push(newShop);

      await logActivity(
        req,
        'SHOP_CREATED',
        'Shop',
        `Super Admin created in-memory shop [${name}] with ID [${cleanShopId}]`,
        { targetId: cleanShopId, targetName: name }
      );

      return res.status(201).json({
        success: true,
        message: `Shop [${name}] provisioned successfully in memory.`,
        data: { shop: newShop, shopAdmin: newAdmin },
        shop: newShop,
        shopAdmin: newAdmin,
      });
    }
  } catch (error) {
    next(error);
  }
});

/**
 * PUT /api/superadmin/shops/:id
 * Update shop details in platform_master and propagate settings to tenant database
 */
router.put('/shops/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, branch, address, phone, email, gstin, plan } = req.body;

    if (mongoose.connection.readyState === 1) {
      const shop = await Shop.findOne(getShopLookupQuery(id));
      if (!shop) {
        return res.status(404).json({ success: false, error: 'Shop not found.' });
      }

      if (name) shop.name = name.trim();
      if (branch) shop.branch = branch.trim();
      if (address !== undefined) shop.address = address.trim();
      if (phone !== undefined) shop.phone = phone.trim();
      if (email !== undefined) shop.email = email.trim();
      if (gstin !== undefined) shop.gstin = gstin.trim();
      if (plan) shop.plan = plan;

      await shop.save();

      // Propagate updated business details to tenant settings
      try {
        const tenantDb = getTenantDb(shop.shopId);
        await tenantDb.collection('settings').updateOne(
          { tenantId: shop.shopId },
          {
            $set: {
              businessName: shop.name,
              branch: shop.branch,
              address: shop.address,
              phone: shop.phone,
              email: shop.email,
              gstin: shop.gstin,
              gstEnabled: Boolean(shop.gstin && shop.gstin.trim()),
              updatedAt: new Date(),
            },
          }
        );
      } catch (propagateErr) {
        console.warn(`[SUPERADMIN] Could not update tenant settings for [${shop.shopId}]:`, propagateErr.message);
      }

      await logActivity(req, 'SHOP_UPDATED', 'Shop', `Super Admin updated shop details for [${shop.name}]`, {
        targetId: shop.shopId,
        targetName: shop.name,
      });

      return res.status(200).json({
        success: true,
        message: 'Shop updated successfully.',
        data: shop,
      });
    } else {
      const shop = memoryShops.find((s) => s._id === id || s.shopId === id);
      if (!shop) return res.status(404).json({ success: false, error: 'Shop not found in memory.' });

      if (name) shop.name = name.trim();
      if (branch) shop.branch = branch.trim();
      if (address !== undefined) shop.address = address.trim();
      if (phone !== undefined) shop.phone = phone.trim();
      if (email !== undefined) shop.email = email.trim();
      if (gstin !== undefined) shop.gstin = gstin.trim();
      if (plan) shop.plan = plan;

      return res.status(200).json({ success: true, message: 'Shop updated successfully.', data: shop });
    }
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /api/superadmin/shops/:id/status
 * Activate / Deactivate Shop
 */
router.patch('/shops/:id/status', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!['active', 'inactive'].includes(status)) {
      return res.status(400).json({
        success: false,
        error: "Invalid status value. Must be 'active' or 'inactive'.",
      });
    }

    if (mongoose.connection.readyState === 1) {
      const shop = await Shop.findOne(getShopLookupQuery(id));
      if (!shop) {
        return res.status(404).json({ success: false, error: 'Shop not found.' });
      }

      shop.status = status;
      await shop.save();

      // Also update shop status in MasterUser
      await MasterUser.updateMany({ tenantId: shop.shopId }, { $set: { status } }).catch(() => {});

      await logActivity(
        req,
        status === 'active' ? 'SHOP_ACTIVATED' : 'SHOP_DEACTIVATED',
        'Shop',
        `Super Admin set shop [${shop.name}] (${shop.shopId}) status to ${status.toUpperCase()}`,
        { targetId: shop.shopId, targetName: shop.name }
      );

      return res.status(200).json({
        success: true,
        message: `Shop [${shop.name}] has been ${status === 'active' ? 'activated' : 'deactivated'}.`,
        data: shop,
      });
    } else {
      const shop = memoryShops.find((s) => s._id === id || s.shopId === id);
      if (!shop) return res.status(404).json({ success: false, error: 'Shop not found in memory.' });

      shop.status = status;
      return res.status(200).json({
        success: true,
        message: `Shop [${shop.name}] status updated to ${status}.`,
        data: shop,
      });
    }
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/superadmin/shops/:id/reset-admin-password
 * Reset Shop Admin password
 */
router.post('/shops/:id/reset-admin-password', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { newPassword } = req.body;

    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'New password must be at least 6 characters.',
      });
    }

    if (mongoose.connection.readyState === 1) {
      const shop = await Shop.findOne(getShopLookupQuery(id));
      if (!shop) return res.status(404).json({ success: false, error: 'Shop not found.' });

      const hashedPassword = await bcrypt.hash(newPassword, 10);

      // Update in tenant database
      try {
        const tenantDb = getTenantDb(shop.shopId);
        await tenantDb
          .collection('users')
          .updateOne({ email: shop.shopAdminEmail }, { $set: { password: hashedPassword } });
      } catch (tenantErr) {
        console.warn(`[SUPERADMIN] Could not update password in tenant DB:`, tenantErr.message);
      }

      // Update in MasterUser
      await MasterUser.updateOne({ email: shop.shopAdminEmail }, { $set: { password: hashedPassword } });

      await logActivity(
        req,
        'PASSWORD_RESET',
        'User',
        `Super Admin reset password for Shop Admin [${shop.shopAdminEmail}] of shop [${shop.name}]`,
        { targetId: shop.shopId, targetName: shop.name }
      );

      return res.status(200).json({
        success: true,
        message: `Password reset successfully for Shop Admin [${shop.shopAdminEmail}].`,
      });
    } else {
      const shop = memoryShops.find((s) => s._id === id || s.shopId === id);
      if (!shop) return res.status(404).json({ success: false, error: 'Shop not found in memory.' });

      const adminUser = memoryUsers.find((u) => u.email === shop.shopAdminEmail);
      if (!adminUser) return res.status(404).json({ success: false, error: 'Shop Admin not found in memory.' });

      adminUser.password = await bcrypt.hash(newPassword, 10);
      return res.status(200).json({
        success: true,
        message: `Password reset successfully for Shop Admin [${adminUser.email}].`,
      });
    }
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/superadmin/shops/:id/performance
 * Individual shop performance drilldown from tenant database
 */
router.get('/shops/:id/performance', async (req, res, next) => {
  try {
    const { id } = req.params;

    let shop = null;
    let orders = [];

    if (mongoose.connection.readyState === 1) {
      shop = await Shop.findOne(getShopLookupQuery(id)).lean();
      if (!shop) return res.status(404).json({ success: false, error: 'Shop not found.' });

      const tenantDb = getTenantDb(shop.shopId);
      orders = await tenantDb.collection('orders').find({}).sort({ createdAt: -1 }).limit(100).toArray();
    } else {
      shop = memoryShops.find((s) => s._id === id || s.shopId === id);
      if (!shop) return res.status(404).json({ success: false, error: 'Shop not found in memory.' });
    }

    const totalOrders = orders.length;
    const paidOrders = orders.filter(
      (o) => String(o.paymentStatus || '').toUpperCase() === 'PAID'
    );
    const totalSales = paidOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);

    const paymentModes = { cash: 0, upi: 0, card: 0 };
    paidOrders.forEach((o) => {
      const method = (o.paymentMethod || 'cash').toLowerCase();
      if (paymentModes[method] !== undefined) {
        paymentModes[method] += Number(o.total) || 0;
      }
    });

    res.status(200).json({
      success: true,
      data: {
        shop,
        metrics: {
          totalOrders,
          paidOrdersCount: paidOrders.length,
          totalSales: Math.round(totalSales * 100) / 100,
          paymentModes,
          recentOrders: orders.slice(0, 10),
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
