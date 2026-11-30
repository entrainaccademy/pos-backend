import express from 'express';
import mongoose from 'mongoose';
import Setting from '../models/Setting.js';
import { verifyAdmin, requirePermission, decodeAuthToken } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import { logActivity } from '../models/ActivityLog.js';

const router = express.Router();

// Fallback in-memory settings store
export const memorySettings = {
  tenantId: 'shop_laban_01',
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
  paperSize: '80mm',
  showGstin: true,
  showAddress: true,
  showPhone: true,
  showTokenOnReceipt: true,
  showFooterNote: true,
};

// Helper to fetch current effective settings
export async function getEffectiveSettings(tenantId = 'shop_laban_01') {
  if (mongoose.connection.readyState === 1) {
    try {
      let doc = await Setting.findOne({ tenantId });
      if (!doc) {
        doc = await Setting.create({ ...memorySettings, tenantId });
      }
      return doc.toObject();
    } catch (err) {
      console.warn('Failed to fetch settings from MongoDB, using fallback:', err.message);
    }
  }
  return { ...memorySettings, tenantId };
}

// GET /api/settings - Retrieve store, billing, tax and print settings
router.get('/', async (req, res, next) => {
  try {
    const authUser = decodeAuthToken(req);
    const tenantId = authUser?.role === 'superadmin' ? (req.query.shopId || 'shop_laban_01') : (authUser?.tenantId || 'shop_laban_01');
    const settings = await getEffectiveSettings(tenantId);
    return res.status(200).json({
      success: true,
      data: settings,
    });
  } catch (error) {
    next(error);
  }
});

// PUT /api/settings - Update store settings (Admin only)
router.put('/', requirePermission(PERMISSIONS.SETTINGS_MANAGE), async (req, res, next) => {
  try {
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

    if (paperSize !== undefined && !['58mm', '80mm'].includes(paperSize)) {
      return res.status(400).json({
        success: false,
        error: 'Paper size must be either "58mm" or "80mm".',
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
      updatedAt: new Date().toISOString(),
    };

    const authUser = req.user || decodeAuthToken(req);
    const tenantId = authUser?.role === 'superadmin' ? (req.query.shopId || req.body.tenantId || 'shop_laban_01') : (authUser?.tenantId || 'shop_laban_01');

    if (mongoose.connection.readyState === 1) {
      let doc = await Setting.findOne({ tenantId });
      if (!doc) {
        doc = await Setting.create({ ...memorySettings, ...updatePayload, tenantId });
      } else {
        Object.assign(doc, updatePayload);
        await doc.save();
      }

      // Also update in-memory cache
      Object.assign(memorySettings, doc.toObject());

      await logActivity(req, 'SETTINGS_UPDATED', 'Setting', `Updated store & billing configuration (Business: ${updatePayload.businessName || doc.businessName})`, {
        metadata: { businessName: doc.businessName, gstRate: doc.gstRate },
      });

      return res.status(200).json({
        success: true,
        message: 'Settings updated successfully in database',
        data: doc,
      });
    }

    // In-memory update
    Object.assign(memorySettings, updatePayload);

    await logActivity(req, 'SETTINGS_UPDATED', 'Setting', `Updated store & billing configuration (memory)`, {
      metadata: { businessName: memorySettings.businessName, gstRate: memorySettings.gstRate },
    });

    return res.status(200).json({
      success: true,
      source: 'memory-fallback',
      message: 'Settings updated successfully (memory)',
      data: memorySettings,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
