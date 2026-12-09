import express from 'express';
import mongoose from 'mongoose';
import { getTenantDb } from '../config/tenantDbManager.js';
import { isActiveShopStatus, readShopRecordFresh, resolveRegisteredTenant } from '../config/tenantRegistry.js';

const router = express.Router();

// Uniform refusal for every "cannot serve this shop" case, so the endpoint cannot be used to probe which shops exist
const notFound = (res) => res.status(404).json({ success: false, code: 'SHOP_NOT_FOUND', error: 'Menu not available.' });

const MAX_MENU_ITEMS = 1000;

// ---------------------------------------------------------------------------------------------
// Public product image policy
// Existing sources: product/category uploads are PNG or JPEG data URLs (UI limit: 64 KB, 256x256 px) and pasted
// image URLs (https or site-relative). The public menu only passes through values that are safe and bounded;
// anything else is omitted (the stored value is never modified, and the backend never fetches URLs).
//   - inline: data:image/(png|jpeg|webp);base64,<valid base64>, at most 128 KB in total (2x the UI upload limit)
//   - URL: https:// only, at most 2048 characters, no credentials, no whitespace/control characters
//   - site-relative: a single leading '/', at most 512 characters, no '..', no '//' or backslashes
//   - never: http://, javascript:, SVG or any other data type, protocol-relative URLs
// ---------------------------------------------------------------------------------------------
export const PUBLIC_IMAGE_MAX_INLINE_CHARS = 128 * 1024;
export const PUBLIC_IMAGE_MAX_URL_CHARS = 2048;
export const PUBLIC_IMAGE_MAX_PATH_CHARS = 512;
const INLINE_IMAGE = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_URL_CHARS = /[\s\u0000-\u001f\u007f<>"'`\\]/;

export function toPublicImage(value) {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  if (!v) return '';
  if (v.startsWith('data:')) {
    if (v.length > PUBLIC_IMAGE_MAX_INLINE_CHARS) return '';
    return INLINE_IMAGE.test(v) ? v : '';
  }
  if (FORBIDDEN_URL_CHARS.test(v)) return '';
  if (v.startsWith('https://')) {
    if (v.length > PUBLIC_IMAGE_MAX_URL_CHARS) return '';
    try {
      const u = new URL(v);
      return u.protocol === 'https:' && !u.username && !u.password && u.hostname ? v : '';
    } catch {
      return '';
    }
  }
  if (v.startsWith('/') && !v.startsWith('//')) {
    return v.length <= PUBLIC_IMAGE_MAX_PATH_CHARS && !v.includes('..') ? v : '';
  }
  return '';
}

// Explicit field allowlists: only these properties are ever copied into a public response
const PRODUCT_PROJECTION = { name: 1, price: 1, category: 1, description: 1, image: 1, isAvailable: 1, dietaryTags: 1 };
// Receipt display settings (showAddress/showPhone...) are NOT consent for internet publication, so contact details
// are never read: the public shop block is identifier, business name and logo only.
const SETTINGS_PROJECTION = { businessName: 1, logoUrl: 1 };

const toPublicItem = (p) => ({
  id: String(p._id),
  name: p.name,
  price: p.price,
  category: p.category,
  description: p.description || '',
  image: toPublicImage(p.image),
  isAvailable: p.isAvailable !== false,
  dietaryTags: Array.isArray(p.dietaryTags) ? p.dietaryTags.filter((t) => typeof t === 'string') : [],
});

const toPublicShop = (shopId, shopRecord, settings) => ({
  id: shopId,
  name: (settings && settings.businessName) || shopRecord.name || '',
  logoUrl: toPublicImage(settings && settings.logoUrl),
});

/**
 * GET /api/public/shops/:shopId/menu
 * Read-only public menu for one registered shop whose CURRENT status is exactly 'active'. The status is read fresh
 * from the platform registry on every request (no authorization cache). No authentication, no tenant selection
 * from headers or query, no writes: it never creates a database, collection or record.
 */
router.get('/shops/:shopId/menu', async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'Menu temporarily unavailable.' });
    }
    const shop = await readShopRecordFresh(req.params.shopId);
    if (!shop || !isActiveShopStatus(shop.status)) return notFound(res);
    // Make sure the shop is part of the (existence-only) tenant registry cache before opening its database handle
    if (!(await resolveRegisteredTenant(shop.shopId))) return notFound(res);

    // Native collection access on an already-registered tenant: no model initialisation, no implicit collection creation
    const db = getTenantDb(shop.shopId);
    const [settings, products] = await Promise.all([
      db.collection('settings').findOne({}, { projection: SETTINGS_PROJECTION }),
      db
        .collection('products')
        .find({ tenantId: shop.shopId, itemType: { $ne: 'category' } }, { projection: PRODUCT_PROJECTION })
        .sort({ category: 1, name: 1 })
        .limit(MAX_MENU_ITEMS)
        .toArray(),
    ]);

    res.set('Cache-Control', 'public, max-age=30');
    return res.status(200).json({
      success: true,
      shop: toPublicShop(shop.shopId, shop, settings),
      count: products.length,
      data: products.map(toPublicItem),
    });
  } catch (error) {
    if (error?.code === 'DATABASE_UNAVAILABLE') {
      return res.status(503).json({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'Menu temporarily unavailable.' });
    }
    return next(error);
  }
});

export default router;
