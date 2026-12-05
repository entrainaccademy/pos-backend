import express from 'express';
import mongoose from 'mongoose';
import Setting from '../models/Setting.js';
import { verifyAdmin, requirePermission, authenticateUser, decodeAuthToken } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import { logActivity } from '../models/ActivityLog.js';
import { tenantStorage } from '../config/tenantDbManager.js';

const router = express.Router();

// Immutable default settings template for newly provisioned shops (never mutated per-tenant)
const DEFAULT_SETTINGS = {
  businessName: 'NexPOS',
  address: 'Shop 4, Ground Floor, Food Street, Indiranagar, Bengaluru, Karnataka 560038',
  phone: '+91 98765 43210',
  email: 'orders@nexpos.com',
  gstin: '29ABCDE1234F1Z5',
  logoUrl: '',
  receiptFooter: 'Thank you for choosing NexPOS! Visit again.',
  gstEnabled: true,
  gstRate: 5,
  taxPricingType: 'exclusive',
  paperSize: '88mm',
  showGstin: true,
  showAddress: true,
  showPhone: true,
  showTokenOnReceipt: true,
  showFooterNote: true,
  enableTableBasedOrdering: false,
};

// Fallback in-memory settings keyed by tenantId when MongoDB is disconnected
export const memorySettings = { ...DEFAULT_SETTINGS, tenantId: 'shop_laban_01' };
const memorySettingsByTenant = new Map();

function getFallbackTenantSettings(tenantId = 'shop_laban_01') {
  if (!memorySettingsByTenant.has(tenantId)) {
    memorySettingsByTenant.set(tenantId, { ...DEFAULT_SETTINGS, tenantId });
  }
  return memorySettingsByTenant.get(tenantId);
}

async function runInTenantScope(tenantId, fn) {
  const existing = tenantStorage.getStore();
  if (existing && existing.tenantId === tenantId) {
    return fn();
  }
  return tenantStorage.run({ tenantId }, fn);
}

// Helper to fetch current effective settings
export async function getEffectiveSettings(tenantId = 'shop_laban_01') {
  if (mongoose.connection.readyState === 1) {
    try {
      return await runInTenantScope(tenantId, async () => {
        let doc = await Setting.findOne({ tenantId });
        if (!doc) {
          doc = await Setting.create({ ...DEFAULT_SETTINGS, tenantId });
        } else if (
          doc.paperSize === '80mm' &&
          doc.createdAt &&
          doc.updatedAt &&
          new Date(doc.createdAt).getTime() === new Date(doc.updatedAt).getTime()
        ) {
          // Auto-upgrade untouched legacy 80mm default to 88mm thermal roll specification
          doc.paperSize = '88mm';
          await doc.save();
        }
        return doc.toObject();
      });
    } catch (err) {
      console.warn('Failed to fetch settings from MongoDB, using fallback:', err.message);
    }
  }
  return { ...getFallbackTenantSettings(tenantId) };
}

// GET /api/settings - Retrieve store, billing, tax and print settings
router.get('/', async (req, res, next) => {
  try {
    const authUser = decodeAuthToken(req);
    const tenantId =
      authUser?.role === 'superadmin'
        ? (req.query.shopId || req.headers['x-tenant-id'] || 'shop_laban_01')
        : (authUser?.tenantId || req.headers['x-tenant-id'] || 'shop_laban_01');
    const settings = await getEffectiveSettings(tenantId);
    return res.status(200).json({
      success: true,
      data: settings,
    });
  } catch (error) {
    next(error);
  }
});

// PUT /api/settings - Update store settings (Admin, Shop Admin, Super Admin, or Manager)
router.put('/', authenticateUser, async (req, res, next) => {
  try {
    const userRole = String(req.user?.role || '').toLowerCase();
    const userPerms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
    const canUpdateSettings =
      ['admin', 'shopadmin', 'superadmin', 'manager'].includes(userRole) ||
      userPerms.includes(PERMISSIONS.SETTINGS_MANAGE);

    if (!canUpdateSettings) {
      return res.status(403).json({
        success: false,
        error: `Forbidden. You do not have the required permission: [${PERMISSIONS.SETTINGS_MANAGE}].`,
      });
    }

    const {
      businessName,
      address,
      phone,
      email,
      gstin,
      logoUrl,
      receiptFooter,
      gstEnabled,
      gstRate,
      taxPricingType,
      paperSize,
      showGstin,
      showAddress,
      showPhone,
      showTokenOnReceipt,
      showFooterNote,
      enableTableBasedOrdering,
    } = req.body;

    // Validation
    if (businessName !== undefined && (!businessName || !String(businessName).trim())) {
      return res.status(400).json({
        success: false,
        error: 'Business name cannot be empty.',
      });
    }

    if (gstRate !== undefined) {
      const rateNum = Number(gstRate);
      if (isNaN(rateNum) || rateNum < 0 || rateNum > 100) {
        return res.status(400).json({
          success: false,
          error: 'GST rate must be a valid percentage between 0 and 100.',
        });
      }
    }

    if (taxPricingType !== undefined && !['exclusive', 'inclusive'].includes(taxPricingType)) {
      return res.status(400).json({
        success: false,
        error: 'Tax pricing type must be either "exclusive" or "inclusive".',
      });
    }

    if (paperSize !== undefined && !['58mm', '80mm', '88mm'].includes(paperSize)) {
      return res.status(400).json({
        success: false,
        error: 'Paper size must be "58mm", "80mm", or "88mm".',
      });
    }

    const updatePayload = {
      ...(businessName !== undefined && { businessName: String(businessName).trim() }),
      ...(address !== undefined && { address: String(address).trim() }),
      ...(phone !== undefined && { phone: String(phone).trim() }),
      ...(email !== undefined && { email: String(email).trim() }),
      ...(gstin !== undefined && { gstin: String(gstin).trim().toUpperCase() }),
      ...(logoUrl !== undefined && { logoUrl: String(logoUrl).trim() }),
      ...(receiptFooter !== undefined && { receiptFooter: String(receiptFooter).trim() }),
      ...(gstEnabled !== undefined && { gstEnabled: Boolean(gstEnabled) }),
      ...(gstRate !== undefined && { gstRate: Number(gstRate) }),
      ...(taxPricingType !== undefined && { taxPricingType }),
      ...(paperSize !== undefined && { paperSize }),
      ...(showGstin !== undefined && { showGstin: Boolean(showGstin) }),
      ...(showAddress !== undefined && { showAddress: Boolean(showAddress) }),
      ...(showPhone !== undefined && { showPhone: Boolean(showPhone) }),
      ...(showTokenOnReceipt !== undefined && { showTokenOnReceipt: Boolean(showTokenOnReceipt) }),
      ...(showFooterNote !== undefined && { showFooterNote: Boolean(showFooterNote) }),
      ...(enableTableBasedOrdering !== undefined && { enableTableBasedOrdering: Boolean(enableTableBasedOrdering) }),
      updatedAt: new Date().toISOString(),
    };

    const authUser = req.user || decodeAuthToken(req);
    const tenantId =
      authUser?.role === 'superadmin'
        ? (req.query.shopId || req.body.tenantId || req.headers['x-tenant-id'] || 'shop_laban_01')
        : (authUser?.tenantId || req.headers['x-tenant-id'] || 'shop_laban_01');

    if (mongoose.connection.readyState === 1) {
      return await runInTenantScope(tenantId, async () => {
        let doc = await Setting.findOne({ tenantId });
        if (!doc) {
          doc = await Setting.create({ ...DEFAULT_SETTINGS, ...updatePayload, tenantId });
        } else {
          Object.assign(doc, updatePayload);
          await doc.save();
        }

        // Keep per-tenant fallback map updated without leaking across shops
        memorySettingsByTenant.set(tenantId, doc.toObject());
        if (tenantId === 'shop_laban_01') {
          Object.assign(memorySettings, doc.toObject());
        }

        await logActivity(req, 'SETTINGS_UPDATED', 'Setting', `Updated store & billing configuration (Business: ${updatePayload.businessName || doc.businessName})`, {
          metadata: { businessName: doc.businessName, gstRate: doc.gstRate },
        });

        return res.status(200).json({
          success: true,
          message: 'Settings updated successfully in database',
          data: doc,
        });
      });
    }

    // In-memory update (scoped by tenantId)
    const fallbackDoc = { ...getFallbackTenantSettings(tenantId), ...updatePayload, tenantId };
    memorySettingsByTenant.set(tenantId, fallbackDoc);
    if (tenantId === 'shop_laban_01') {
      Object.assign(memorySettings, fallbackDoc);
    }

    await logActivity(req, 'SETTINGS_UPDATED', 'Setting', `Updated store & billing configuration (memory)`, {
      metadata: { businessName: fallbackDoc.businessName, gstRate: fallbackDoc.gstRate },
    });

    return res.status(200).json({
      success: true,
      source: 'memory-fallback',
      message: 'Settings updated successfully (memory)',
      data: fallbackDoc,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
