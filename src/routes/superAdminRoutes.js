import express from 'express';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import Shop, { memoryShops } from '../models/Shop.js';
import User, { MasterUser, memoryUsers } from '../models/User.js';
import { getTenantDb, getTenantDbName, provisionTenantDatabase } from '../config/tenantDbManager.js';
import { authenticateUser } from '../middleware/authMiddleware.js';
import { requireSuperAdmin } from '../middleware/tenantMiddleware.js';
import { disconnectTenantSockets } from '../realtime/socketServer.js';
import { revokeUserSessions } from '../services/sessionService.js';
import { invalidateTenantRegistry, refreshTenantRegistry } from '../config/tenantRegistry.js';
import { logActivity } from '../models/ActivityLog.js';
import { PERMISSIONS } from '../config/permissions.js';
import {
  generateActivationToken,
  sendShopRegistrationEmail,
} from '../services/emailService.js';

const router = express.Router();

// Apply Authentication and Super Admin Gatekeeper to all routes in this router
router.use(authenticateUser);
router.use(requireSuperAdmin);
// Any shop creation, update or status change makes the tenant registry stale
router.use((req, res, next) => {
  if (req.method !== 'GET') res.on('finish', invalidateTenantRegistry);
  next();
});

function getShopLookupQuery(id) {
  return mongoose.Types.ObjectId.isValid(id)
    ? { $or: [{ _id: id }, { shopId: id }] }
    : { shopId: id };
}

function sanitizeStaffMember(u, fallbackTenantId) {
  return {
    _id: u._id || u.id,
    name: u.name || 'Staff Member',
    email: u.email || '',
    phone: u.phone || '',
    role: u.role || 'cashier',
    jobRole: u.jobRole || '',
    branch: u.branch || '',
    status: u.status || 'active',
    tenantId: u.tenantId || fallbackTenantId,
    lastLogin: u.lastLogin || null,
    createdAt: u.createdAt || null,
  };
}

async function getShopStaffMembers(shopId) {
  if (!shopId) return [];

  if (mongoose.connection.readyState === 1) {
    const tenantDb = getTenantDb(shopId);
    const [tenantUsers, masterUsers] = await Promise.all([
      tenantDb
        .collection('users')
        .find({ role: { $ne: 'superadmin' } }, { projection: { password: 0 } })
        .toArray(),
      MasterUser.find({ tenantId: shopId, role: { $ne: 'superadmin' } })
        .select('-password')
        .lean(),
    ]);

    const byKey = new Map();

    // MasterUser records for this tenant
    for (const mu of masterUsers) {
      if ((mu.tenantId || shopId) !== shopId) continue;
      const key = (mu.email || String(mu._id || '')).toLowerCase().trim();
      if (!key) continue;
      byKey.set(key, sanitizeStaffMember(mu, shopId));
    }

    // Tenant DB users take precedence as the authoritative store staff list
    for (const tu of tenantUsers) {
      if (tu.tenantId && tu.tenantId !== shopId) continue;
      const key = (tu.email || String(tu._id || '')).toLowerCase().trim();
      if (!key) continue;
      byKey.set(key, sanitizeStaffMember(tu, shopId));
    }

    return Array.from(byKey.values()).sort((a, b) =>
      (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' })
    );
  }

  return (memoryUsers || [])
    .filter((u) => (u.tenantId || 'shop_laban_01') === shopId && u.role !== 'superadmin')
    .map((u) => sanitizeStaffMember(u, shopId))
    .sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }));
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
      const [allShops, staffCount] = await Promise.all([
        Shop.find({}).select('shopId status').lean(),
        MasterUser.countDocuments({ role: { $ne: 'superadmin' } }),
      ]);
      totalShops = allShops.length;
      activeShops = allShops.filter((s) => s.status === 'active').length;
      totalStaff = staffCount;

      // Single parallel aggregation per shop (replaces sequential countDocuments + aggregate loop)
      const perShopTotals = await Promise.all(
        allShops.map(async (shop) => {
          try {
            const tenantDb = getTenantDb(shop.shopId);
            const ordersColl = tenantDb.collection('orders');
            const agg = await ordersColl
              .aggregate([
                {
                  $group: {
                    _id: null,
                    ordersCount: { $sum: 1 },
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
            return agg[0] || { ordersCount: 0, revenue: 0 };
          } catch (shopErr) {
            console.warn(`[SUPERADMIN_STATS] Error querying shop [${shop.shopId}]:`, shopErr.message);
            return { ordersCount: 0, revenue: 0 };
          }
        })
      );

      for (const t of perShopTotals) {
        totalOrders += t.ordersCount || 0;
        totalRevenue += t.revenue || 0;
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
      const [dbShops, allMasterUsers] = await Promise.all([
        Shop.find({}).sort({ createdAt: -1 }).lean(),
        MasterUser.find({})
          .select('email tenantId role name phone status')
          .lean(),
      ]);

      const masterUsersByTenant = new Map();
      const masterUserByEmail = new Map();
      for (const mu of allMasterUsers) {
        const em = String(mu.email || '').toLowerCase().trim();
        if (em) masterUserByEmail.set(em, mu);
        if (mu.role === 'superadmin' || !mu.tenantId) continue;
        if (!masterUsersByTenant.has(mu.tenantId)) masterUsersByTenant.set(mu.tenantId, []);
        masterUsersByTenant.get(mu.tenantId).push(mu);
      }

      shops = await Promise.all(
        dbShops.map(async (shop) => {
          let ordersCount = 0;
          let revenue = 0;
          let adminUser = null;
          let staffCount = 0;

          try {
            const tenantDb = getTenantDb(shop.shopId);
            const [ordersAgg, tenantUsers] = await Promise.all([
              tenantDb
                .collection('orders')
                .aggregate([
                  {
                    $group: {
                      _id: null,
                      ordersCount: { $sum: 1 },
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
                .toArray(),
              tenantDb
                .collection('users')
                .find({}, { projection: { _id: 1, email: 1, tenantId: 1, role: 1, name: 1, phone: 1, status: 1 } })
                .toArray(),
            ]);

            if (ordersAgg.length > 0) {
              ordersCount = ordersAgg[0].ordersCount || 0;
              revenue = ordersAgg[0].revenue || 0;
            }

            // Compute exact unique staffCount matching getShopStaffMembers
            const staffKeys = new Set();
            for (const mu of masterUsersByTenant.get(shop.shopId) || []) {
              const key = (mu.email || String(mu._id || '')).toLowerCase().trim();
              if (key) staffKeys.add(key);
            }
            for (const tu of tenantUsers) {
              if (tu.role === 'superadmin') continue;
              if (tu.tenantId && tu.tenantId !== shop.shopId) continue;
              const key = (tu.email || String(tu._id || '')).toLowerCase().trim();
              if (key) staffKeys.add(key);
            }
            staffCount = staffKeys.size;

            if (shop.shopAdminEmail) {
              const targetEmail = String(shop.shopAdminEmail).toLowerCase().trim();
              const tAdmin = tenantUsers.find((u) => String(u.email || '').toLowerCase().trim() === targetEmail);
              const matchedAdmin = tAdmin || masterUserByEmail.get(targetEmail) || null;
              if (matchedAdmin) {
                adminUser = {
                  _id: matchedAdmin._id,
                  name: matchedAdmin.name,
                  email: matchedAdmin.email,
                  phone: matchedAdmin.phone,
                  status: matchedAdmin.status,
                };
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
            staffCount,
            adminUser,
          };
        })
      );
    } else {
      shops = await Promise.all(
        memoryShops.map(async (shop) => {
          const staffList = await getShopStaffMembers(shop.shopId);
          return {
            ...shop,
            databaseName: getTenantDbName(shop.shopId),
            ordersCount: 0,
            revenue: 0,
            staffCount: staffList.length,
            adminUser: memoryUsers.find((u) => u.email === shop.shopAdminEmail) || null,
          };
        })
      );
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
      adminPassword = '',
    } = req.body;

    // Validation
    if (!shopId || !name || !adminEmail) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: shopId, name, and adminEmail are required.',
      });
    }

    const cleanShopId = String(shopId).toLowerCase().trim().replace(/[^a-z0-9_-]/g, '_');
    const cleanAdminEmail = String(adminEmail).toLowerCase().trim();
    const cleanAdminName = String(adminName || 'Shop Administrator').trim() || 'Shop Administrator';
    const tenantDbName = getTenantDbName(cleanShopId);
    const hasExplicitPassword = typeof adminPassword === 'string' && adminPassword.trim().length > 0;

    if (hasExplicitPassword && adminPassword.trim().length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Admin initial password must be at least 6 characters long.',
      });
    }

    // Generate unguessable secret when no initial password is supplied; account waits for activation link
    const passwordPlainToHash = hasExplicitPassword
      ? adminPassword.trim()
      : crypto.randomBytes(24).toString('hex');
    const initialAdminStatus = hasExplicitPassword ? 'active' : 'pending_activation';

    // Generate secure 15-minute single-use activation link token
    const {
      rawToken: activationToken,
      tokenHash: activationTokenHash,
      expiresAt: activationTokenExpiresAt,
    } = generateActivationToken();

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
      const hashedPassword = await bcrypt.hash(passwordPlainToHash, 10);

      let createdShop = null;
      let createdAdmin = null;

      try {
        // 1. Physically provision dedicated MongoDB database for the new tenant
        await provisionTenantDatabase(
          cleanShopId,
          { name, branch, address, phone, email, gstin, plan },
          {
            name: cleanAdminName,
            email: cleanAdminEmail,
            password: hashedPassword,
            phone,
            status: initialAdminStatus,
            activationTokenHash,
            activationTokenExpiresAt,
            activationTokenUsedAt: null,
          }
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
          registrationEmailStatus: 'pending',
          registrationEmailAttempts: 0,
        });
        // The new shop is now a registered tenant: make it visible to tenant resolution immediately
        await refreshTenantRegistry();

        // 3. Create Shop Admin reference in platform_master for O(1) global login lookup
        createdAdmin = await MasterUser.create({
          name: cleanAdminName,
          email: cleanAdminEmail,
          password: hashedPassword,
          role: 'shopadmin',
          tenantId: cleanShopId,
          databaseName: tenantDbName,
          shopName: name.trim(),
          branch: branch.trim(),
          phone: phone.trim(),
          status: initialAdminStatus,
          activationTokenHash,
          activationTokenExpiresAt,
          activationTokenUsedAt: null,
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
      } catch (provisionErr) {
        console.error('[PROVISIONING FAILURE - ROLLING BACK]:', provisionErr.message);
        if (createdShop) await Shop.deleteOne({ _id: createdShop._id }).catch(() => {});
        if (createdAdmin) await MasterUser.deleteOne({ _id: createdAdmin._id }).catch(() => {});
        throw provisionErr;
      }

      // 4. Send automatic registration email AFTER shop & DB creation succeeded (never rolls back shop on failure)
      let emailDelivery = { status: 'failed', error: 'Unknown email error' };
      try {
        const delivery = await sendShopRegistrationEmail({
          shop: createdShop,
          adminName: cleanAdminName,
          adminEmail: cleanAdminEmail,
          activationToken,
          idempotencyKey: `shop-reg-${cleanShopId}-1`,
        });

        createdShop.registrationEmailAttempts = 1;
        if (delivery.success) {
          createdShop.registrationEmailStatus = 'sent';
          createdShop.registrationEmailSentAt = delivery.sentAt || new Date();
          createdShop.registrationEmailError = '';
          createdShop.registrationEmailMessageId = delivery.messageId || '';
          emailDelivery = {
            status: 'sent',
            sentAt: createdShop.registrationEmailSentAt,
            messageId: createdShop.registrationEmailMessageId,
          };
          await logActivity(
            req,
            'SHOP_REGISTRATION_EMAIL_SENT',
            'Shop',
            `Registration email sent to ${cleanAdminEmail} for shop [${cleanShopId}]`,
            { targetId: cleanShopId, targetName: name }
          );
        } else {
          createdShop.registrationEmailStatus = 'failed';
          createdShop.registrationEmailError = delivery.error || 'Email delivery failed.';
          emailDelivery = {
            status: 'failed',
            error: createdShop.registrationEmailError,
          };
          await logActivity(
            req,
            'SHOP_REGISTRATION_EMAIL_FAILED',
            'Shop',
            `Registration email failed for ${cleanAdminEmail} (${createdShop.registrationEmailError})`,
            { targetId: cleanShopId, targetName: name, outcome: 'FAILURE' }
          );
        }
        await createdShop.save();
      } catch (mailSaveErr) {
        console.warn('[SUPERADMIN_SHOP_EMAIL] Post-provision email tracking error:', mailSaveErr.message);
      }

      return res.status(201).json({
        success: true,
        message:
          emailDelivery.status === 'sent'
            ? `Shop [${name}] provisioned and registration email sent to ${cleanAdminEmail}.`
            : `Shop [${name}] provisioned successfully, but registration email failed (${emailDelivery.error}). You can resend it from the Shops Directory.`,
        emailDelivery,
        data: {
          shop: createdShop,
          databaseName: tenantDbName,
          emailDelivery,
          shopAdmin: {
            id: createdAdmin._id,
            name: createdAdmin.name,
            email: createdAdmin.email,
            role: createdAdmin.role,
            status: createdAdmin.status,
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
          status: createdAdmin.status,
          tenantId: createdAdmin.tenantId,
          databaseName: tenantDbName,
        },
      });
    } else {
      // In-Memory Fallback
      if (memoryShops.some((s) => s.shopId === cleanShopId)) {
        return res.status(400).json({ success: false, error: `Shop ID [${cleanShopId}] already exists in memory.` });
      }
      if (memoryUsers.some((u) => u.email === cleanAdminEmail)) {
        return res.status(400).json({ success: false, error: `Email [${cleanAdminEmail}] already exists in memory.` });
      }

      const hashedPassword = await bcrypt.hash(passwordPlainToHash, 10);
      const newAdminId = `usr_admin_${Date.now()}`;
      const newAdmin = {
        _id: newAdminId,
        name: cleanAdminName,
        email: cleanAdminEmail,
        password: hashedPassword,
        role: 'shopadmin',
        tenantId: cleanShopId,
        databaseName: tenantDbName,
        shopName: name.trim(),
        branch: branch.trim(),
        phone: phone.trim(),
        status: initialAdminStatus,
        activationTokenHash,
        activationTokenExpiresAt,
        activationTokenUsedAt: null,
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
        registrationEmailStatus: 'pending',
        registrationEmailSentAt: null,
        registrationEmailError: '',
        registrationEmailAttempts: 0,
        registrationEmailMessageId: '',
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

      const delivery = await sendShopRegistrationEmail({
        shop: newShop,
        adminName: cleanAdminName,
        adminEmail: cleanAdminEmail,
        activationToken,
        idempotencyKey: `shop-reg-${cleanShopId}-1`,
      });

      newShop.registrationEmailAttempts = 1;
      if (delivery.success) {
        newShop.registrationEmailStatus = 'sent';
        newShop.registrationEmailSentAt = delivery.sentAt || new Date();
        newShop.registrationEmailError = '';
        newShop.registrationEmailMessageId = delivery.messageId || '';
      } else {
        newShop.registrationEmailStatus = 'failed';
        newShop.registrationEmailError = delivery.error || 'Email delivery failed.';
      }

      const emailDelivery = delivery.success
        ? { status: 'sent', sentAt: newShop.registrationEmailSentAt, messageId: newShop.registrationEmailMessageId }
        : { status: 'failed', error: newShop.registrationEmailError };

      const { password: _omitted, activationTokenHash: _th, ...safeAdmin } = newAdmin;

      return res.status(201).json({
        success: true,
        message:
          emailDelivery.status === 'sent'
            ? `Shop [${name}] provisioned and registration email sent to ${cleanAdminEmail}.`
            : `Shop [${name}] provisioned successfully, but registration email failed (${emailDelivery.error}).`,
        emailDelivery,
        data: { shop: newShop, shopAdmin: safeAdmin, emailDelivery },
        shop: newShop,
        shopAdmin: safeAdmin,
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

      if (status === 'inactive') {
        disconnectTenantSockets(shop.shopId);
      }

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
      if (status === 'inactive') {
        disconnectTenantSockets(shop.shopId);
      }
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
      const passwordChangedAt = new Date();

      // Update in tenant database
      try {
        const tenantDb = getTenantDb(shop.shopId);
        await tenantDb
          .collection('users')
          .updateOne(
            { email: shop.shopAdminEmail },
            {
              $set: {
                password: hashedPassword,
                passwordUpdatedAt: passwordChangedAt,
                status: 'active',
                activationTokenHash: null,
                activationTokenExpiresAt: null,
              },
            }
          );
      } catch (tenantErr) {
        console.warn(`[SUPERADMIN] Could not update password in tenant DB:`, tenantErr.message);
      }

      // Update in MasterUser
      await MasterUser.updateOne(
        { email: shop.shopAdminEmail },
        {
          $set: {
            password: hashedPassword,
            passwordUpdatedAt: passwordChangedAt,
            status: 'active',
            activationTokenHash: null,
            activationTokenExpiresAt: null,
          },
        }
      );
      const resetTarget = await MasterUser.findOne({ email: shop.shopAdminEmail }).select('_id').lean();
      await revokeUserSessions({ userId: resetTarget?._id, email: shop.shopAdminEmail, tenantId: shop.shopId });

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

      const adminUser = memoryUsers.find(
        (u) => u.email === shop.shopAdminEmail && u.tenantId === shop.shopId
      );
      if (!adminUser) return res.status(404).json({ success: false, error: 'Shop Admin not found in memory.' });

      adminUser.password = await bcrypt.hash(newPassword, 10);
      adminUser.status = 'active';
      adminUser.activationTokenHash = null;
      adminUser.activationTokenExpiresAt = null;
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
 * POST /api/superadmin/shops/:id/resend-registration-email
 * Issues a fresh single-use 15-minute setup link and resends the Shop Registration Email.
 */
router.post('/shops/:id/resend-registration-email', async (req, res, next) => {
  try {
    const { id } = req.params;
    const DUPLICATE_GUARD_MS = 15 * 1000;

    if (mongoose.connection.readyState === 1) {
      const shop = await Shop.findOne(getShopLookupQuery(id));
      if (!shop) {
        return res.status(404).json({ success: false, error: 'Shop not found.' });
      }

      if (
        shop.registrationEmailStatus === 'sent' &&
        shop.registrationEmailSentAt &&
        Date.now() - new Date(shop.registrationEmailSentAt).getTime() < DUPLICATE_GUARD_MS
      ) {
        return res.status(429).json({
          success: false,
          error: 'Registration email was just sent. Please wait a few seconds before resending.',
        });
      }

      const recipientEmail = (shop.shopAdminEmail || shop.email || '').toLowerCase().trim();
      if (!recipientEmail) {
        return res.status(400).json({
          success: false,
          error: 'No Shop Admin email address is registered for this shop.',
        });
      }

      const tenantDb = getTenantDb(shop.shopId);
      const tenantAdmin = await tenantDb
        .collection('users')
        .findOne({ email: recipientEmail, tenantId: shop.shopId });
      const masterAdmin = await MasterUser.findOne({ email: recipientEmail, tenantId: shop.shopId }).lean();
      const adminName = tenantAdmin?.name || masterAdmin?.name || 'Shop Administrator';

      const {
        rawToken: activationToken,
        tokenHash: activationTokenHash,
        expiresAt: activationTokenExpiresAt,
      } = generateActivationToken();

      // Store fresh single-use activation token (invalidates prior unused link)
      await Promise.all([
        tenantDb.collection('users').updateOne(
          { email: recipientEmail, tenantId: shop.shopId },
          {
            $set: {
              activationTokenHash,
              activationTokenExpiresAt,
              activationTokenUsedAt: null,
            },
          }
        ),
        MasterUser.updateOne(
          { email: recipientEmail, tenantId: shop.shopId },
          {
            $set: {
              activationTokenHash,
              activationTokenExpiresAt,
              activationTokenUsedAt: null,
            },
          }
        ),
      ]);

      const attemptNumber = (Number(shop.registrationEmailAttempts) || 0) + 1;
      const delivery = await sendShopRegistrationEmail({
        shop,
        adminName,
        adminEmail: recipientEmail,
        activationToken,
        idempotencyKey: `shop-reg-${shop.shopId}-${attemptNumber}`,
      });

      shop.registrationEmailAttempts = attemptNumber;
      if (delivery.success) {
        shop.registrationEmailStatus = 'sent';
        shop.registrationEmailSentAt = delivery.sentAt || new Date();
        shop.registrationEmailError = '';
        shop.registrationEmailMessageId = delivery.messageId || '';
        await shop.save();

        await logActivity(
          req,
          'SHOP_REGISTRATION_EMAIL_SENT',
          'Shop',
          `Registration email resent to ${recipientEmail} for shop [${shop.shopId}]`,
          { targetId: shop.shopId, targetName: shop.name }
        );

        return res.status(200).json({
          success: true,
          message: `Registration email resent successfully to ${recipientEmail}.`,
          emailDelivery: {
            status: 'sent',
            sentAt: shop.registrationEmailSentAt,
            messageId: shop.registrationEmailMessageId,
          },
          data: shop,
        });
      }

      shop.registrationEmailStatus = 'failed';
      shop.registrationEmailError = delivery.error || 'Email delivery failed.';
      await shop.save();

      return res.status(502).json({
        success: false,
        error: shop.registrationEmailError,
        emailDelivery: {
          status: 'failed',
          error: shop.registrationEmailError,
        },
        data: shop,
      });
    } else {
      const shop = memoryShops.find((s) => s._id === id || s.shopId === id);
      if (!shop) {
        return res.status(404).json({ success: false, error: 'Shop not found in memory.' });
      }

      if (
        shop.registrationEmailStatus === 'sent' &&
        shop.registrationEmailSentAt &&
        Date.now() - new Date(shop.registrationEmailSentAt).getTime() < DUPLICATE_GUARD_MS
      ) {
        return res.status(429).json({
          success: false,
          error: 'Registration email was just sent. Please wait a few seconds before resending.',
        });
      }

      const recipientEmail = (shop.shopAdminEmail || shop.email || '').toLowerCase().trim();
      const adminUser = memoryUsers.find(
        (u) => u.email === recipientEmail && u.tenantId === shop.shopId
      );
      if (!adminUser) {
        return res.status(404).json({ success: false, error: 'Shop Admin account not found for this shop.' });
      }

      const {
        rawToken: activationToken,
        tokenHash: activationTokenHash,
        expiresAt: activationTokenExpiresAt,
      } = generateActivationToken();

      adminUser.activationTokenHash = activationTokenHash;
      adminUser.activationTokenExpiresAt = activationTokenExpiresAt;
      adminUser.activationTokenUsedAt = null;

      const attemptNumber = (Number(shop.registrationEmailAttempts) || 0) + 1;
      const delivery = await sendShopRegistrationEmail({
        shop,
        adminName: adminUser.name,
        adminEmail: recipientEmail,
        activationToken,
        idempotencyKey: `shop-reg-${shop.shopId}-${attemptNumber}`,
      });

      shop.registrationEmailAttempts = attemptNumber;
      if (delivery.success) {
        shop.registrationEmailStatus = 'sent';
        shop.registrationEmailSentAt = delivery.sentAt || new Date();
        shop.registrationEmailError = '';
        shop.registrationEmailMessageId = delivery.messageId || '';
        return res.status(200).json({
          success: true,
          message: `Registration email resent successfully to ${recipientEmail}.`,
          emailDelivery: {
            status: 'sent',
            sentAt: shop.registrationEmailSentAt,
            messageId: shop.registrationEmailMessageId,
          },
          data: shop,
        });
      }

      shop.registrationEmailStatus = 'failed';
      shop.registrationEmailError = delivery.error || 'Email delivery failed.';
      return res.status(502).json({
        success: false,
        error: shop.registrationEmailError,
        emailDelivery: {
          status: 'failed',
          error: shop.registrationEmailError,
        },
        data: shop,
      });
    }
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/superadmin/shops/:id/staff
 * List staff members belonging strictly to the selected tenant shop
 */
router.get('/shops/:id/staff', async (req, res, next) => {
  try {
    const { id } = req.params;
    let shop = null;

    if (mongoose.connection.readyState === 1) {
      shop = await Shop.findOne(getShopLookupQuery(id)).lean();
      if (!shop) {
        return res.status(404).json({ success: false, error: 'Shop not found.' });
      }
    } else {
      shop = memoryShops.find((s) => s._id === id || s.shopId === id);
      if (!shop) {
        return res.status(404).json({ success: false, error: 'Shop not found in memory.' });
      }
    }

    const staff = await getShopStaffMembers(shop.shopId);

    res.status(200).json({
      success: true,
      count: staff.length,
      data: {
        shop,
        staff,
      },
    });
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
