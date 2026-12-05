import express from 'express';
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import {
  Category,
  Unit,
  Brand,
  MenuConfig,
  ModifierGroup,
  DiscountRule,
  PriceBookEntry,
} from '../models/CatalogMasterData.js';
import {
  authenticateUser,
  decodeAuthToken,
  requirePermission,
} from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import { tenantStorage } from '../config/tenantDbManager.js';

const router = express.Router();

function resolveTenantContext(req) {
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

async function runInTenantScope(tenantId, fn) {
  const existing = tenantStorage.getStore();
  if (existing && existing.tenantId === tenantId) {
    return fn();
  }
  return tenantStorage.run({ tenantId }, fn);
}

function requireDbReady(res) {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      success: false,
      error: 'MongoDB database is not connected. Cannot persist master data safely.',
    });
    return false;
  }
  return true;
}

function normalizeDoc(doc) {
  const plain = doc.toObject ? doc.toObject() : doc;
  return { ...plain, id: String(plain._id || plain.id) };
}

/**
 * GET /api/master/all
 * Loads all master data collections for the authenticated tenant shop.
 */
router.get('/all', async (req, res, next) => {
  try {
    if (!requireDbReady(res)) return;
    const tenantId = resolveTenantContext(req);

    return await runInTenantScope(tenantId, async () => {
      const [categories, units, brands, menus, modifiers, discounts, priceBookEntries] =
        await Promise.all([
          Category.find({ tenantId }).sort({ displayOrder: 1, name: 1 }),
          Unit.find({ tenantId }).sort({ name: 1 }),
          Brand.find({ tenantId }).sort({ name: 1 }),
          MenuConfig.find({ tenantId }).sort({ createdAt: -1 }),
          ModifierGroup.find({ tenantId }).sort({ createdAt: -1 }),
          DiscountRule.find({ tenantId }).sort({ createdAt: -1 }),
          PriceBookEntry.find({ tenantId }),
        ]);

      const priceBook = {};
      priceBookEntries.forEach((pb) => {
        priceBook[pb.productId] = normalizeDoc(pb);
      });

      return res.json({
        success: true,
        data: {
          categories: categories.map(normalizeDoc),
          units: units.map(normalizeDoc),
          brands: brands.map(normalizeDoc),
          menus: menus.map(normalizeDoc),
          modifiers: modifiers.map(normalizeDoc),
          discounts: discounts.map(normalizeDoc),
          priceBook,
        },
      });
    });
  } catch (error) {
    next(error);
  }
});

// =========================================================================
// CATEGORIES
// =========================================================================
router.get('/categories', async (req, res, next) => {
  try {
    if (!requireDbReady(res)) return;
    const tenantId = resolveTenantContext(req);
    return await runInTenantScope(tenantId, async () => {
      const list = await Category.find({ tenantId }).sort({ displayOrder: 1, name: 1 });
      return res.json({ success: true, data: list.map(normalizeDoc) });
    });
  } catch (error) {
    next(error);
  }
});

router.post(
  '/categories',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_CREATE),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      const { name, displayOrder = 1, image = '', status = 'Active' } = req.body || {};
      const cleanName = String(name || '').trim();
      if (!cleanName) {
        return res.status(400).json({ success: false, error: 'Category name is required.' });
      }

      return await runInTenantScope(tenantId, async () => {
        const normalizedName = cleanName.toLowerCase();
        const existing = await Category.findOne({ tenantId, normalizedName });
        if (existing) {
          return res.status(409).json({
            success: false,
            error: `Category "${existing.name}" already exists.`,
          });
        }
        const created = await Category.create({
          tenantId,
          name: cleanName,
          normalizedName,
          displayOrder: Number(displayOrder) || 1,
          image: String(image || '').trim(),
          status: status === 'Inactive' ? 'Inactive' : 'Active',
        });
        return res.status(201).json({ success: true, data: normalizeDoc(created) });
      });
    } catch (error) {
      if (error.code === 11000) {
        return res.status(409).json({ success: false, error: 'Category already exists.' });
      }
      next(error);
    }
  }
);

router.patch(
  '/categories/:id/status',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      const { id } = req.params;
      return await runInTenantScope(tenantId, async () => {
        const doc = await Category.findOne({ _id: id, tenantId });
        if (!doc) return res.status(404).json({ success: false, error: 'Category not found.' });
        doc.status =
          req.body?.status && ['Active', 'Inactive'].includes(req.body.status)
            ? req.body.status
            : doc.status === 'Active'
              ? 'Inactive'
              : 'Active';
        await doc.save();
        return res.json({ success: true, data: normalizeDoc(doc) });
      });
    } catch (error) {
      next(error);
    }
  }
);

router.delete(
  '/categories/:id',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      return await runInTenantScope(tenantId, async () => {
        const deleted = await Category.findOneAndDelete({ _id: req.params.id, tenantId });
        if (!deleted) return res.status(404).json({ success: false, error: 'Category not found.' });
        return res.json({ success: true, deletedId: String(deleted._id) });
      });
    } catch (error) {
      next(error);
    }
  }
);

// =========================================================================
// UNITS
// =========================================================================
router.get('/units', async (req, res, next) => {
  try {
    if (!requireDbReady(res)) return;
    const tenantId = resolveTenantContext(req);
    return await runInTenantScope(tenantId, async () => {
      const list = await Unit.find({ tenantId }).sort({ name: 1 });
      return res.json({ success: true, data: list.map(normalizeDoc) });
    });
  } catch (error) {
    next(error);
  }
});

router.post(
  '/units',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_CREATE),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      const { name, uomCode, decimalPlaces = 0, status = 'Active' } = req.body || {};
      const cleanName = String(name || '').trim();
      if (!cleanName) {
        return res.status(400).json({ success: false, error: 'Unit name is required.' });
      }
      return await runInTenantScope(tenantId, async () => {
        const normalizedName = cleanName.toLowerCase();
        const existing = await Unit.findOne({ tenantId, normalizedName });
        if (existing) {
          return res.status(409).json({
            success: false,
            error: `Unit "${existing.name}" already exists.`,
          });
        }
        const created = await Unit.create({
          tenantId,
          name: cleanName,
          normalizedName,
          uomCode: String(uomCode || cleanName).trim().toUpperCase(),
          decimalPlaces: Number(decimalPlaces) || 0,
          status: status === 'Inactive' ? 'Inactive' : 'Active',
        });
        return res.status(201).json({ success: true, data: normalizeDoc(created) });
      });
    } catch (error) {
      if (error.code === 11000) {
        return res.status(409).json({ success: false, error: 'Unit already exists.' });
      }
      next(error);
    }
  }
);

router.delete(
  '/units/:id',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      return await runInTenantScope(tenantId, async () => {
        const deleted = await Unit.findOneAndDelete({ _id: req.params.id, tenantId });
        if (!deleted) return res.status(404).json({ success: false, error: 'Unit not found.' });
        return res.json({ success: true, deletedId: String(deleted._id) });
      });
    } catch (error) {
      next(error);
    }
  }
);

// =========================================================================
// BRANDS
// =========================================================================
router.get('/brands', async (req, res, next) => {
  try {
    if (!requireDbReady(res)) return;
    const tenantId = resolveTenantContext(req);
    return await runInTenantScope(tenantId, async () => {
      const list = await Brand.find({ tenantId }).sort({ name: 1 });
      return res.json({ success: true, data: list.map(normalizeDoc) });
    });
  } catch (error) {
    next(error);
  }
});

router.post(
  '/brands',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_CREATE),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      const { name, subtitle = '', logo = '', status = 'Active' } = req.body || {};
      const cleanName = String(name || '').trim();
      if (!cleanName) {
        return res.status(400).json({ success: false, error: 'Brand name is required.' });
      }
      return await runInTenantScope(tenantId, async () => {
        const normalizedName = cleanName.toLowerCase();
        const existing = await Brand.findOne({ tenantId, normalizedName });
        if (existing) {
          return res.status(409).json({
            success: false,
            error: `Brand "${existing.name}" already exists.`,
          });
        }
        const created = await Brand.create({
          tenantId,
          name: cleanName,
          normalizedName,
          subtitle: String(subtitle || '').trim(),
          logo: String(logo || '').trim(),
          status: status === 'Inactive' ? 'Inactive' : 'Active',
        });
        return res.status(201).json({ success: true, data: normalizeDoc(created) });
      });
    } catch (error) {
      if (error.code === 11000) {
        return res.status(409).json({ success: false, error: 'Brand already exists.' });
      }
      next(error);
    }
  }
);

router.delete(
  '/brands/:id',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      return await runInTenantScope(tenantId, async () => {
        const deleted = await Brand.findOneAndDelete({ _id: req.params.id, tenantId });
        if (!deleted) return res.status(404).json({ success: false, error: 'Brand not found.' });
        return res.json({ success: true, deletedId: String(deleted._id) });
      });
    } catch (error) {
      next(error);
    }
  }
);

// =========================================================================
// MENUS
// =========================================================================
router.post(
  '/menus',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_CREATE),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      const {
        name,
        itemsCount = 0,
        delivery = true,
        takeaway = true,
        online = true,
      } = req.body || {};
      const cleanName = String(name || '').trim();
      if (!cleanName) {
        return res.status(400).json({ success: false, error: 'Menu name is required.' });
      }
      return await runInTenantScope(tenantId, async () => {
        const created = await MenuConfig.create({
          tenantId,
          name: cleanName,
          itemsCount: Number(itemsCount) || 0,
          delivery: Boolean(delivery),
          takeaway: Boolean(takeaway),
          online: Boolean(online),
          status: 'Active',
        });
        return res.status(201).json({ success: true, data: normalizeDoc(created) });
      });
    } catch (error) {
      next(error);
    }
  }
);

router.patch(
  '/menus/:id/status',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      return await runInTenantScope(tenantId, async () => {
        const doc = await MenuConfig.findOne({ _id: req.params.id, tenantId });
        if (!doc) return res.status(404).json({ success: false, error: 'Menu not found.' });
        doc.status = doc.status === 'Active' ? 'Inactive' : 'Active';
        await doc.save();
        return res.json({ success: true, data: normalizeDoc(doc) });
      });
    } catch (error) {
      next(error);
    }
  }
);

router.delete(
  '/menus/:id',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      return await runInTenantScope(tenantId, async () => {
        const deleted = await MenuConfig.findOneAndDelete({ _id: req.params.id, tenantId });
        if (!deleted) return res.status(404).json({ success: false, error: 'Menu not found.' });
        return res.json({ success: true, deletedId: String(deleted._id) });
      });
    } catch (error) {
      next(error);
    }
  }
);

// =========================================================================
// MODIFIERS
// =========================================================================
router.post(
  '/modifiers',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_CREATE),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      const { name, required = false, minSelect = 0, maxSelect = 1, options = [] } = req.body || {};
      const cleanName = String(name || '').trim();
      if (!cleanName) {
        return res.status(400).json({ success: false, error: 'Modifier group name is required.' });
      }
      if (!Array.isArray(options) || options.length === 0) {
        return res.status(400).json({ success: false, error: 'At least one modifier option is required.' });
      }
      return await runInTenantScope(tenantId, async () => {
        const created = await ModifierGroup.create({
          tenantId,
          name: cleanName,
          required: Boolean(required),
          minSelect: Number(minSelect) || 0,
          maxSelect: Number(maxSelect) || options.length,
          options: options.map((o) => ({
            name: String(o.name || '').trim(),
            price: Number(o.price) || 0,
          })),
          status: 'Active',
        });
        return res.status(201).json({ success: true, data: normalizeDoc(created) });
      });
    } catch (error) {
      next(error);
    }
  }
);

router.patch(
  '/modifiers/:id/status',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      return await runInTenantScope(tenantId, async () => {
        const doc = await ModifierGroup.findOne({ _id: req.params.id, tenantId });
        if (!doc) return res.status(404).json({ success: false, error: 'Modifier group not found.' });
        doc.status = doc.status === 'Active' ? 'Inactive' : 'Active';
        await doc.save();
        return res.json({ success: true, data: normalizeDoc(doc) });
      });
    } catch (error) {
      next(error);
    }
  }
);

router.delete(
  '/modifiers/:id',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      return await runInTenantScope(tenantId, async () => {
        const deleted = await ModifierGroup.findOneAndDelete({ _id: req.params.id, tenantId });
        if (!deleted) return res.status(404).json({ success: false, error: 'Modifier group not found.' });
        return res.json({ success: true, deletedId: String(deleted._id) });
      });
    } catch (error) {
      next(error);
    }
  }
);

// =========================================================================
// DISCOUNTS & CHARGES
// =========================================================================
router.post(
  '/discounts',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_CREATE),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      const {
        title,
        type = 'Discount',
        calculation = 'Percentage',
        value = 0,
        appliesTo = 'All Items',
        minOrderAmount = 0,
      } = req.body || {};
      const cleanTitle = String(title || '').trim();
      if (!cleanTitle) {
        return res.status(400).json({ success: false, error: 'Title is required.' });
      }
      return await runInTenantScope(tenantId, async () => {
        const created = await DiscountRule.create({
          tenantId,
          title: cleanTitle,
          type: type === 'Charge' ? 'Charge' : 'Discount',
          calculation: calculation === 'Fixed Amount' ? 'Fixed Amount' : 'Percentage',
          value: Number(value) || 0,
          appliesTo: String(appliesTo || 'All Items').trim(),
          minOrderAmount: Number(minOrderAmount) || 0,
          status: 'Active',
        });
        return res.status(201).json({ success: true, data: normalizeDoc(created) });
      });
    } catch (error) {
      next(error);
    }
  }
);

router.patch(
  '/discounts/:id/status',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      return await runInTenantScope(tenantId, async () => {
        const doc = await DiscountRule.findOne({ _id: req.params.id, tenantId });
        if (!doc) return res.status(404).json({ success: false, error: 'Rule not found.' });
        doc.status = doc.status === 'Active' ? 'Inactive' : 'Active';
        await doc.save();
        return res.json({ success: true, data: normalizeDoc(doc) });
      });
    } catch (error) {
      next(error);
    }
  }
);

router.delete(
  '/discounts/:id',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      return await runInTenantScope(tenantId, async () => {
        const deleted = await DiscountRule.findOneAndDelete({ _id: req.params.id, tenantId });
        if (!deleted) return res.status(404).json({ success: false, error: 'Rule not found.' });
        return res.json({ success: true, deletedId: String(deleted._id) });
      });
    } catch (error) {
      next(error);
    }
  }
);

// =========================================================================
// PRICE BOOK
// =========================================================================
router.put(
  '/price-book/:productId',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res, next) => {
    try {
      if (!requireDbReady(res)) return;
      const tenantId = resolveTenantContext(req);
      const { productId } = req.params;
      const { price1, price2, saleRate, status, online } = req.body || {};

      return await runInTenantScope(tenantId, async () => {
        const entry = await PriceBookEntry.findOneAndUpdate(
          { tenantId, productId: String(productId) },
          {
            $set: {
              tenantId,
              productId: String(productId),
              ...(price1 !== undefined && { price1: price1 === '' ? null : Number(price1) }),
              ...(price2 !== undefined && { price2: price2 === '' ? null : Number(price2) }),
              ...(saleRate !== undefined && { saleRate: saleRate === '' ? null : Number(saleRate) }),
              ...(status !== undefined && { status: status === 'Inactive' ? 'Inactive' : 'Active' }),
              ...(online !== undefined && { online: Boolean(online) }),
            },
          },
          { upsert: true, new: true }
        );

        let updatedProduct = null;
        if (saleRate !== undefined && saleRate !== '' && mongoose.Types.ObjectId.isValid(productId)) {
          const parsedRate = Number(saleRate);
          if (Number.isFinite(parsedRate) && parsedRate >= 0) {
            updatedProduct = await Product.findOneAndUpdate(
              { _id: productId, tenantId },
              { $set: { price: parsedRate } },
              { new: true }
            );
          }
        }

        return res.json({
          success: true,
          data: normalizeDoc(entry),
          product: updatedProduct ? normalizeDoc(updatedProduct) : null,
        });
      });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
