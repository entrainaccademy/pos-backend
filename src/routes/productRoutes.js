import express from 'express';
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import InventoryTransaction, { memoryInventoryTransactions } from '../models/InventoryTransaction.js';
import { verifyAdmin, requirePermission, decodeAuthToken } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import { logActivity } from '../models/ActivityLog.js';
import { tenantStorage } from '../config/tenantDbManager.js';
import { normalizeUnit, roundStock } from '../utils/unitConversion.js';
import { SOCKET_EVENTS, emitToTenant } from '../realtime/socketServer.js';

const router = express.Router();

function resolveProductTenantId(req) {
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

async function runInProductTenantScope(tenantId, fn) {
  const existing = tenantStorage.getStore();
  if (existing && existing.tenantId === tenantId) {
    return fn();
  }
  return tenantStorage.run({ tenantId }, fn);
}

function buildAutoVariantSku(baseName, baseSku, varName, index, usedSkus) {
  const prefix =
    (baseSku && String(baseSku).trim()) ||
    `${String(baseName || 'ITM')
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 3) || 'ITM'}-001`;
  const varCode =
    String(varName || 'V')
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 3) || `V${index + 1}`;
  let candidate = `${prefix}-${varCode}`;
  let counter = 2;
  while (usedSkus.has(candidate.toUpperCase())) {
    candidate = `${prefix}-${varCode}${counter}`;
    counter += 1;
  }
  return candidate;
}

function validateAndNormalizeVariants({ itemType, variants, baseName = '', baseSku = '' }) {
  if (itemType !== 'variants') {
    return { variants: Array.isArray(variants) ? variants : [], minPrice: null, totalStock: null };
  }

  if (!Array.isArray(variants) || variants.length === 0) {
    return { error: 'At least one variant is required when Item Type is set to Variants.' };
  }

  const seenNames = new Set();
  const usedSkus = new Set();
  const normalized = [];

  for (let i = 0; i < variants.length; i += 1) {
    const raw = variants[i] || {};
    const cleanName = String(raw.name || '').trim();
    if (!cleanName) {
      return { error: `Variant at row ${i + 1} is missing a Variant Name.` };
    }

    const nameKey = cleanName.toLowerCase();
    if (seenNames.has(nameKey)) {
      return { error: `Duplicate variant name "${cleanName}" is not allowed within the same item.` };
    }
    seenNames.add(nameKey);

    const vPrice = Number(raw.price);
    if (isNaN(vPrice) || vPrice <= 0) {
      return { error: `Selling price for variant "${cleanName}" must be greater than zero.` };
    }

    const rawStock = raw.stockQuantity !== undefined ? raw.stockQuantity : raw.stock;
    const vStock = rawStock === undefined || rawStock === '' ? 0 : Number(rawStock);
    if (isNaN(vStock) || vStock < 0) {
      return { error: `Stock quantity for variant "${cleanName}" cannot be negative.` };
    }

    const rawMrp = raw.mrp !== undefined && raw.mrp !== '' ? Number(raw.mrp) : vPrice;
    if (isNaN(rawMrp) || rawMrp < 0) {
      return { error: `MRP for variant "${cleanName}" cannot be negative.` };
    }

    let cleanSku = String(raw.sku || '').trim();
    if (!cleanSku) {
      cleanSku = buildAutoVariantSku(baseName, baseSku, cleanName, i, usedSkus);
    }
    usedSkus.add(cleanSku.toUpperCase());

    normalized.push({
      ...(raw._id && mongoose.Types.ObjectId.isValid(String(raw._id)) ? { _id: raw._id } : {}),
      name: cleanName,
      sku: cleanSku,
      price: vPrice,
      mrp: rawMrp,
      cost: Math.max(0, Number(raw.cost) || 0),
      stockQuantity: vStock,
      barcode: String(raw.barcode || '').trim(),
      ...(raw.recipeId && mongoose.Types.ObjectId.isValid(String(raw.recipeId)) ? { recipeId: raw.recipeId } : {}),
      isAvailable: raw.isAvailable !== undefined ? Boolean(raw.isAvailable) : true,
    });
  }

  const minPrice = Math.min(...normalized.map((v) => v.price));
  const totalStock = normalized.reduce((sum, v) => sum + Number(v.stockQuantity || 0), 0);

  return { variants: normalized, minPrice, totalStock };
}

// Fallback in-memory catalog when MongoDB connection is disconnected (starts clean with no dummy items)
export let memoryProducts = [];

// Auto-seeding helper (No-op for clean multi-tenant architecture)
export const seedInitialProductsIfEmpty = async () => {};

// GET /api/products/transactions - Inventory transaction history (Recipe sales, refunds, cancellations, adjustments)
router.get('/transactions', async (req, res, next) => {
  try {
    const authUser = decodeAuthToken(req);
    const queryTenantId =
      authUser?.role === 'superadmin'
        ? (req.query.shopId || authUser?.tenantId || 'shop_laban_01')
        : (authUser?.tenantId || req.tenantId || req.headers['x-tenant-id'] || 'shop_laban_01');

    const { type, productId, orderNumber, search, limit = 200 } = req.query;

    if (mongoose.connection.readyState === 1) {
      return await tenantStorage.run({ tenantId: queryTenantId }, async () => {
        const filter = { tenantId: queryTenantId };
        if (type && type !== 'ALL') {
          filter.transactionType = type;
        }
        if (productId && mongoose.Types.ObjectId.isValid(String(productId))) {
          filter.productId = productId;
        }
        if (orderNumber) {
          filter.orderNumber = { $regex: String(orderNumber).trim(), $options: 'i' };
        }
        if (search && String(search).trim()) {
          const rx = new RegExp(String(search).trim(), 'i');
          filter.$or = [
            { ingredientName: rx },
            { recipeName: rx },
            { orderNumber: rx },
            { reason: rx },
          ];
        }

        const transactions = await InventoryTransaction.find(filter)
          .sort({ createdAt: -1 })
          .limit(Math.min(Number(limit) || 200, 500))
          .lean();

        return res.json({
          success: true,
          count: transactions.length,
          transactions,
        });
      });
    }

    let memList = memoryInventoryTransactions.filter(
      (tx) => !tx.tenantId || String(tx.tenantId) === String(queryTenantId)
    );
    if (type && type !== 'ALL') memList = memList.filter((t) => t.transactionType === type);
    if (productId) memList = memList.filter((t) => String(t.productId) === String(productId));
    if (orderNumber) {
      const qOrd = String(orderNumber).trim().toLowerCase();
      memList = memList.filter((t) => String(t.orderNumber || '').toLowerCase().includes(qOrd));
    }
    if (search && String(search).trim()) {
      const q = String(search).trim().toLowerCase();
      memList = memList.filter(
        (t) =>
          String(t.ingredientName || '').toLowerCase().includes(q) ||
          String(t.recipeName || '').toLowerCase().includes(q) ||
          String(t.orderNumber || '').toLowerCase().includes(q)
      );
    }
    return res.json({
      success: true,
      count: memList.length,
      transactions: memList.slice(0, Math.min(Number(limit) || 200, 500)),
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/products/inventory - Get products with computed stock stats
router.get('/inventory', async (req, res, next) => {
  try {
    const queryTenantId = resolveProductTenantId(req);
    const inventoryFilter = queryTenantId ? { tenantId: queryTenantId } : {};

    let products = [];
    if (mongoose.connection.readyState === 1) {
      products = await runInProductTenantScope(queryTenantId, () =>
        Product.find(inventoryFilter).select('-__v').sort({ category: 1, name: 1 }).lean()
      );
    } else {
      products = memoryProducts.filter(
        (p) => !queryTenantId || String(p.tenantId) === String(queryTenantId)
      );
    }

    const totalItems = products.length;
    let inStock = 0;
    let lowStock = 0;
    let outOfStock = 0;
    let totalStockUnits = 0;

    const enriched = products.map((p) => {
      const prod = p.toObject ? p.toObject() : { ...p };
      const qty = Number(prod.stockQuantity ?? 50);
      const threshold = Number(prod.lowStockAlert ?? 10);
      const tracking = prod.trackStock !== false;

      let stockStatus = 'In Stock';
      if (!prod.isAvailable) {
        stockStatus = 'Out of Stock';
      } else if (tracking) {
        if (qty <= 0) {
          stockStatus = 'Out of Stock';
        } else if (qty <= threshold) {
          stockStatus = 'Low Stock';
        }
      }

      if (stockStatus === 'Out of Stock') outOfStock += 1;
      else if (stockStatus === 'Low Stock') lowStock += 1;
      else inStock += 1;

      if (tracking) {
        totalStockUnits += Math.max(0, qty);
      }

      return {
        ...prod,
        stockStatus,
      };
    });

    res.status(200).json({
      success: true,
      data: enriched,
      summary: {
        totalItems,
        inStock,
        lowStock,
        outOfStock,
        totalStockUnits,
      },
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/products - List all products with optional filters
router.get('/', async (req, res, next) => {
  try {
    const { category, isAvailable, search, posOnly } = req.query;
    const isPosOnly = String(posOnly || '').toLowerCase() === 'true';
    const queryTenantId = resolveProductTenantId(req);

    if (mongoose.connection.readyState === 1) {
      return await runInProductTenantScope(queryTenantId, async () => {
        const filter = {};
        if (queryTenantId) {
          filter.tenantId = queryTenantId;
        }
        if (category && category !== 'All') {
          filter.category = category;
        }
        if (isPosOnly) {
          filter.isAvailable = true;
          filter.itemType = { $ne: 'category' };
        } else if (isAvailable !== undefined) {
          filter.isAvailable = isAvailable === 'true';
        }
        if (search) {
          filter.name = { $regex: search, $options: 'i' };
        }

        const products = await Product.find(filter)
          .select('-stockHistory -__v')
          .sort({ category: 1, name: 1 })
          .lean();
        return res.status(200).json({
          success: true,
          source: 'mongodb',
          count: products.length,
          data: products,
        });
      });
    }

    // In-memory fallback
    let list = memoryProducts.filter(
      (p) => !queryTenantId || (p.tenantId || 'shop_laban_01') === queryTenantId
    );
    if (category && category !== 'All') {
      list = list.filter((p) => p.category === category);
    }
    if (isPosOnly) {
      list = list.filter((p) => p.isAvailable !== false && p.itemType !== 'category');
    } else if (isAvailable !== undefined) {
      list = list.filter((p) => String(p.isAvailable) === isAvailable);
    }
    if (search) {
      list = list.filter((p) => p.name.toLowerCase().includes(search.toLowerCase()));
    }

    res.status(200).json({
      success: true,
      source: 'memory-fallback',
      count: list.length,
      data: list,
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/products - Add a new product (Admin or authorized Manager)
router.post('/', requirePermission(PERMISSIONS.PRODUCTS_CREATE), async (req, res, next) => {
  try {
    const {
      name,
      category,
      price,
      description,
      icon,
      isAvailable,
      popular,
      trackStock,
      stockQuantity,
      lowStockAlert,
      itemType = 'standard',
      sku = '',
      barcode = '',
      mrp = 0,
      hsn = '',
      brand = '',
      unit = 'NOS',
      minRetailPrice = 0,
      cost = 0,
      openInventory = 0,
      reorderPoint = 0,
      saleGst = '5%',
      purchaseGst = '5%',
      image = '',
      isFavorite = false,
      openItem = false,
      weighingScale = false,
      trackSerial = false,
      isService = false,
      dietaryTags = [],
      variants = [],
      compositeItems = [],
      modifiers = [],
    } = req.body;

    // Validation
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Product name is required and must be text.',
      });
    }

    if (!category || typeof category !== 'string' || !category.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Product category is required.',
      });
    }

    if (itemType === 'variants') {
      if (price !== undefined && (typeof Number(price) !== 'number' || isNaN(Number(price)) || Number(price) < 0)) {
        return res.status(400).json({
          success: false,
          error: 'Product price must be a valid non-negative number.',
        });
      }
    } else if (price === undefined || typeof price !== 'number' || price < 0) {
      return res.status(400).json({
        success: false,
        error: 'Product price is required and must be a non-negative number.',
      });
    }

    const variantValidation = validateAndNormalizeVariants({
      itemType,
      variants,
      baseName: name,
      baseSku: sku,
    });
    if (variantValidation.error) {
      return res.status(400).json({
        success: false,
        error: variantValidation.error,
      });
    }

    const normalizedVariants = variantValidation.variants;
    const effectivePrice =
      itemType === 'variants' && variantValidation.minPrice !== null
        ? (Number(price) > 0 ? Number(price) : variantValidation.minPrice)
        : Number(price);

    const trackStockVal = trackStock !== undefined ? Boolean(trackStock) : true;
    const stockQtyVal =
      itemType === 'variants' && variantValidation.totalStock !== null
        ? variantValidation.totalStock
        : stockQuantity !== undefined
          ? Math.max(0, Number(stockQuantity) || 0)
          : 50;
    const lowStockVal = lowStockAlert !== undefined ? Math.max(0, Number(lowStockAlert) || 0) : 10;
    const staffName = req.user?.name || req.admin?.username || 'Admin Staff';
    const productTenantId =
      req.user?.role === 'superadmin'
        ? req.body?.tenantId || 'shop_laban_01'
        : req.user?.tenantId || 'shop_laban_01';

    if (mongoose.connection.readyState === 1) {
      const existingProduct = await Product.findOne({
        name: { $regex: new RegExp(`^${name.trim()}$`, 'i') },
        tenantId: productTenantId,
      });

      if (existingProduct) {
        return res.status(409).json({
          success: false,
          error: `A product with the name "${name.trim()}" already exists.`,
        });
      }

      if (sku && sku.trim()) {
        const existingSku = await Product.findOne({
          sku: sku.trim(),
          tenantId: productTenantId,
        });
        if (existingSku) {
          return res.status(409).json({
            success: false,
            error: `An item with SKU "${sku.trim()}" already exists.`,
          });
        }
      }

      const newProduct = await Product.create({
        tenantId: productTenantId,
        name: name.trim(),
        category: category.trim(),
        price: effectivePrice,
        description: description ? description.trim() : '',
        icon: icon || (category === 'Drink' ? '🥤' : '🍰'),
        isAvailable: isAvailable !== undefined ? Boolean(isAvailable) : true,
        popular: popular !== undefined ? Boolean(popular) : false,
        trackStock: trackStockVal,
        stockQuantity: stockQtyVal,
        lowStockAlert: lowStockVal,
        itemType,
        sku: sku ? sku.trim() : '',
        barcode: barcode ? barcode.trim() : '',
        mrp: Number(mrp) || effectivePrice,
        hsn: hsn ? hsn.trim() : '',
        brand: brand ? brand.trim() : '',
        unit: unit || 'NOS',
        minRetailPrice: Number(minRetailPrice) || 0,
        cost: Number(cost) || 0,
        openInventory: Number(openInventory) || stockQtyVal,
        reorderPoint: Number(reorderPoint) || lowStockVal,
        saleGst: String(saleGst || '5%'),
        purchaseGst: String(purchaseGst || '5%'),
        image: image || '',
        isFavorite: Boolean(isFavorite),
        openItem: Boolean(openItem),
        weighingScale: Boolean(weighingScale),
        trackSerial: Boolean(trackSerial),
        isService: Boolean(isService),
        dietaryTags: Array.isArray(dietaryTags) ? dietaryTags : [],
        variants: normalizedVariants,
        compositeItems: Array.isArray(compositeItems) ? compositeItems : [],
        modifiers: Array.isArray(modifiers) ? modifiers : [],
        stockHistory: [
          {
            type: 'added',
            quantity: stockQtyVal,
            previousStock: 0,
            newStock: stockQtyVal,
            reason: 'Initial stock',
            staff: staffName,
            createdAt: new Date(),
          },
        ],
      });

      await logActivity(req, 'PRODUCT_CREATED', 'Product', `Added new menu item: ${newProduct.name} (₹${newProduct.price})`, {
        targetId: newProduct._id,
        targetName: newProduct.name,
        metadata: { category: newProduct.category, price: newProduct.price },
      });

      emitToTenant(productTenantId, SOCKET_EVENTS.MENU_ITEM_CREATED, {
        itemId: String(newProduct._id),
        name: newProduct.name,
        category: newProduct.category,
        type: 'product',
        isAvailable: newProduct.isAvailable !== false,
      });

      return res.status(201).json({
        success: true,
        source: 'mongodb',
        message: 'Product added successfully',
        data: newProduct,
      });
    }

    // In-memory addition
    const existingMemName = memoryProducts.find(
      (p) => (p.tenantId || 'shop_laban_01') === productTenantId && p.name.toLowerCase() === name.trim().toLowerCase()
    );
    if (existingMemName) {
      return res.status(409).json({
        success: false,
        error: `A product with the name "${name.trim()}" already exists.`,
      });
    }

    if (sku && sku.trim()) {
      const existingMemSku = memoryProducts.find(
        (p) => (p.tenantId || 'shop_laban_01') === productTenantId && p.sku === sku.trim()
      );
      if (existingMemSku) {
        return res.status(409).json({
          success: false,
          error: `An item with SKU "${sku.trim()}" already exists.`,
        });
      }
    }

    const newProduct = {
      _id: `prod_${Date.now()}`,
      tenantId: productTenantId,
      name: name.trim(),
      category: category.trim(),
      price: effectivePrice,
      description: description ? description.trim() : '',
      icon: icon || (category === 'Drink' ? '🥤' : '🍰'),
      isAvailable: isAvailable !== undefined ? Boolean(isAvailable) : true,
      popular: popular !== undefined ? Boolean(popular) : false,
      trackStock: trackStockVal,
      stockQuantity: stockQtyVal,
      lowStockAlert: lowStockVal,
      itemType,
      sku: sku ? sku.trim() : '',
      barcode: barcode ? barcode.trim() : '',
      mrp: Number(mrp) || effectivePrice,
      hsn: hsn ? hsn.trim() : '',
      brand: brand ? brand.trim() : '',
      unit: unit || 'NOS',
      minRetailPrice: Number(minRetailPrice) || 0,
      cost: Number(cost) || 0,
      openInventory: Number(openInventory) || stockQtyVal,
      reorderPoint: Number(reorderPoint) || lowStockVal,
      saleGst: String(saleGst || '5%'),
      purchaseGst: String(purchaseGst || '5%'),
      image: image || '',
      isFavorite: Boolean(isFavorite),
      openItem: Boolean(openItem),
      weighingScale: Boolean(weighingScale),
      trackSerial: Boolean(trackSerial),
      isService: Boolean(isService),
      dietaryTags: Array.isArray(dietaryTags) ? dietaryTags : [],
      variants: normalizedVariants,
      compositeItems: Array.isArray(compositeItems) ? compositeItems : [],
      modifiers: Array.isArray(modifiers) ? modifiers : [],
      stockHistory: [
        {
          type: 'added',
          quantity: stockQtyVal,
          previousStock: 0,
          newStock: stockQtyVal,
          reason: 'Initial stock',
          staff: staffName,
          createdAt: new Date().toISOString(),
        },
      ],
      createdAt: new Date().toISOString(),
    };

    memoryProducts.push(newProduct);

    await logActivity(req, 'PRODUCT_CREATED', 'Product', `Added new menu item: ${newProduct.name} (₹${newProduct.price})`, {
      targetId: newProduct._id,
      targetName: newProduct.name,
      metadata: { category: newProduct.category, price: newProduct.price },
    });

    emitToTenant(productTenantId, SOCKET_EVENTS.MENU_ITEM_CREATED, {
      itemId: String(newProduct._id),
      name: newProduct.name,
      category: newProduct.category,
      type: 'product',
      isAvailable: newProduct.isAvailable !== false,
    });

    res.status(201).json({
      success: true,
      source: 'memory-fallback',
      message: 'Product added successfully',
      data: newProduct,
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/products/seed - Seed starter products if catalog is empty (Admin Only)
router.post('/seed', requirePermission(PERMISSIONS.PRODUCTS_CREATE), async (req, res, next) => {
  try {
    if (mongoose.connection.readyState === 1) {
      const existingCount = await Product.countDocuments();
      if (existingCount > 0) {
        return res.status(200).json({
          success: true,
          message: `Database already contains ${existingCount} products. Seeding skipped.`,
        });
      }

      const inserted = await Product.insertMany(
        memoryProducts.map(({ _id, ...rest }) => rest)
      );

      return res.status(201).json({
        success: true,
        message: `Successfully seeded ${inserted.length} default products to MongoDB`,
        data: inserted,
      });
    }

    res.status(200).json({
      success: true,
      source: 'memory-fallback',
      message: `In-memory catalog contains ${memoryProducts.length} default products`,
      data: memoryProducts,
    });
  } catch (error) {
    next(error);
  }
});

// PUT /api/products/:id - Edit an existing food item (Requires products:edit, and prices:edit if price changed)
router.put('/:id', requirePermission(PERMISSIONS.PRODUCTS_EDIT), async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      name,
      category,
      price,
      description,
      icon,
      isAvailable,
      popular,
      trackStock,
      stockQuantity,
      lowStockAlert,
      itemType,
      sku,
      barcode,
      mrp,
      hsn,
      brand,
      unit,
      minRetailPrice,
      cost,
      openInventory,
      reorderPoint,
      saleGst,
      purchaseGst,
      image,
      isFavorite,
      openItem,
      weighingScale,
      trackSerial,
      isService,
      dietaryTags,
      variants,
      compositeItems,
      modifiers,
    } = req.body;

    if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
      return res.status(400).json({
        success: false,
        error: 'Product name cannot be empty.',
      });
    }

    if (category !== undefined && (typeof category !== 'string' || !category.trim())) {
      return res.status(400).json({
        success: false,
        error: 'Product category cannot be empty.',
      });
    }

    if (price !== undefined && (typeof price !== 'number' || price < 0)) {
      return res.status(400).json({
        success: false,
        error: 'Valid non-negative price is required.',
      });
    }

    const staffName = req.user?.name || req.admin?.username || 'Staff';
    const tenantFilter =
      req.user?.role === 'superadmin'
        ? {}
        : { tenantId: req.user?.tenantId || 'shop_laban_01' };

    if (mongoose.connection.readyState === 1 && mongoose.Types.ObjectId.isValid(id)) {
      const existing = await Product.findOne({ _id: id, ...tenantFilter });
      if (!existing) {
        return res.status(404).json({
          success: false,
          error: `Product with ID "${id}" was not found in this shop.`,
        });
      }
      if (existing) {
        const effectiveItemType = itemType !== undefined ? itemType : (existing.itemType || 'standard');
        const nextName = name !== undefined ? name.trim() : existing.name;
        const nextSku = sku !== undefined ? sku.trim() : existing.sku;
        const rawIncomingVariants = variants !== undefined ? variants : existing.variants;

        let validatedVariantPack = null;
        if (effectiveItemType === 'variants' && (variants !== undefined || itemType === 'variants')) {
          validatedVariantPack = validateAndNormalizeVariants({
            itemType: effectiveItemType,
            variants: rawIncomingVariants,
            baseName: nextName,
            baseSku: nextSku,
          });
          if (validatedVariantPack.error) {
            return res.status(400).json({
              success: false,
              error: validatedVariantPack.error,
            });
          }
        }

        // Enforce separate permission check for price changes!
        let targetPrice = price !== undefined ? Number(price) : Number(existing.price);
        if (effectiveItemType === 'variants' && validatedVariantPack?.minPrice !== null && (!price || Number(price) <= 0)) {
          targetPrice = validatedVariantPack.minPrice;
        }
        const existingPrice = Number(existing.price);
        if (targetPrice !== existingPrice) {
          const userPermissions = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
          const canEditPrices = req.user?.role === 'admin' || userPermissions.includes(PERMISSIONS.PRICES_EDIT);
          if (!canEditPrices) {
            return res.status(403).json({
              success: false,
              error: 'Forbidden. You do not have the required permission: [prices:edit] to modify product pricing.',
            });
          }
        }

        const updateData = {
          name: nextName,
          category: category !== undefined ? category.trim() : existing.category,
          price: targetPrice,
          description: description !== undefined ? description.trim() : existing.description,
          icon: icon || existing.icon,
          isAvailable: isAvailable !== undefined ? Boolean(isAvailable) : existing.isAvailable,
          popular: popular !== undefined ? Boolean(popular) : existing.popular,
        };

        if (trackStock !== undefined) updateData.trackStock = Boolean(trackStock);
        if (lowStockAlert !== undefined) updateData.lowStockAlert = Math.max(0, Number(lowStockAlert));
        if (itemType !== undefined) updateData.itemType = itemType;
        if (sku !== undefined) updateData.sku = nextSku;
        if (barcode !== undefined) updateData.barcode = barcode.trim();
        if (mrp !== undefined) updateData.mrp = Number(mrp) || targetPrice;
        if (hsn !== undefined) updateData.hsn = hsn.trim();
        if (brand !== undefined) updateData.brand = brand.trim();
        if (unit !== undefined) updateData.unit = unit;
        if (minRetailPrice !== undefined) updateData.minRetailPrice = Number(minRetailPrice);
        if (cost !== undefined) updateData.cost = Number(cost);
        if (openInventory !== undefined) updateData.openInventory = Number(openInventory);
        if (reorderPoint !== undefined) updateData.reorderPoint = Number(reorderPoint);
        if (saleGst !== undefined) updateData.saleGst = String(saleGst);
        if (purchaseGst !== undefined) updateData.purchaseGst = String(purchaseGst);
        if (image !== undefined) updateData.image = image;
        if (isFavorite !== undefined) updateData.isFavorite = Boolean(isFavorite);
        if (openItem !== undefined) updateData.openItem = Boolean(openItem);
        if (weighingScale !== undefined) updateData.weighingScale = Boolean(weighingScale);
        if (trackSerial !== undefined) updateData.trackSerial = Boolean(trackSerial);
        if (isService !== undefined) updateData.isService = Boolean(isService);
        if (dietaryTags !== undefined) updateData.dietaryTags = Array.isArray(dietaryTags) ? dietaryTags : [];
        if (validatedVariantPack) {
          updateData.variants = validatedVariantPack.variants;
          updateData.stockQuantity = validatedVariantPack.totalStock;
        } else if (variants !== undefined) {
          updateData.variants = Array.isArray(variants) ? variants : [];
        }
        if (compositeItems !== undefined) updateData.compositeItems = Array.isArray(compositeItems) ? compositeItems : [];
        if (modifiers !== undefined) updateData.modifiers = Array.isArray(modifiers) ? modifiers : [];

        if (stockQuantity !== undefined && effectiveItemType !== 'variants') {
          const newQty = Math.max(0, Number(stockQuantity));
          const prevQty = Number(existing.stockQuantity ?? 0);
          if (newQty !== prevQty) {
            updateData.stockQuantity = newQty;
            existing.stockHistory.push({
              type: 'corrected',
              quantity: Math.abs(newQty - prevQty),
              previousStock: prevQty,
              newStock: newQty,
              reason: 'Product edited by staff',
              staff: staffName,
              createdAt: new Date(),
            });
            updateData.stockHistory = existing.stockHistory;
          }
        }

        const updatedProduct = await Product.findByIdAndUpdate(id, updateData, { new: true, runValidators: true });

        // Audit log
        if (targetPrice !== existingPrice) {
          await logActivity(req, 'PRICE_CHANGED', 'Product', `Price changed for ${updatedProduct.name}: ₹${existingPrice} -> ₹${targetPrice}`, {
            targetId: String(updatedProduct._id),
            targetName: updatedProduct.name,
            metadata: { previousPrice: existingPrice, newPrice: targetPrice },
          });
        } else {
          await logActivity(req, 'PRODUCT_UPDATED', 'Product', `Updated product details for ${updatedProduct.name}`, {
            targetId: String(updatedProduct._id),
            targetName: updatedProduct.name,
          });
        }

        const putTenantId = updatedProduct.tenantId || resolveProductTenantId(req);
        emitToTenant(putTenantId, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
          itemId: String(updatedProduct._id),
          name: updatedProduct.name,
          category: updatedProduct.category,
          type: 'product',
          isAvailable: updatedProduct.isAvailable !== false,
        });
        if (isAvailable !== undefined || (stockQuantity !== undefined && updatedProduct.trackStock)) {
          emitToTenant(putTenantId, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
            itemId: String(updatedProduct._id),
            name: updatedProduct.name,
            type: 'product',
            isAvailable: updatedProduct.isAvailable !== false,
          });
        }

        return res.status(200).json({
          success: true,
          source: 'mongodb',
          message: 'Product updated successfully',
          data: updatedProduct,
        });
      }
    }

    // In-memory update or fallback
    const userTenant = req.user?.role === 'superadmin' ? null : (req.user?.tenantId || 'shop_laban_01');
    const productIndex = memoryProducts.findIndex(
      (p) =>
        (p._id === id || p.id === id) &&
        (!userTenant || (p.tenantId || 'shop_laban_01') === userTenant)
    );
    if (productIndex === -1) {
      return res.status(404).json({
        success: false,
        error: `Product with ID "${id}" was not found in storage.`,
      });
    }

    const existingMem = memoryProducts[productIndex];
    const targetPrice = price !== undefined ? Number(price) : Number(existingMem.price);
    const existingPrice = Number(existingMem.price);
    if (targetPrice !== existingPrice) {
      const userPermissions = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
      const canEditPrices = req.user?.role === 'admin' || userPermissions.includes(PERMISSIONS.PRICES_EDIT);
      if (!canEditPrices) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden. You do not have the required permission: [prices:edit] to modify product pricing.',
        });
      }
    }

    const prevQty = Number(existingMem.stockQuantity ?? 0);
    const newQty = stockQuantity !== undefined ? Math.max(0, Number(stockQuantity)) : prevQty;

    if (!existingMem.stockHistory) existingMem.stockHistory = [];
    if (stockQuantity !== undefined && newQty !== prevQty) {
      existingMem.stockHistory.push({
        type: 'corrected',
        quantity: Math.abs(newQty - prevQty),
        previousStock: prevQty,
        newStock: newQty,
        reason: 'Product edited by staff',
        staff: staffName,
        createdAt: new Date().toISOString(),
      });
    }

    memoryProducts[productIndex] = {
      ...existingMem,
      name: name !== undefined ? name.trim() : existingMem.name,
      category: category !== undefined ? category.trim() : existingMem.category,
      price: targetPrice,
      description: description !== undefined ? description.trim() : existingMem.description,
      icon: icon || existingMem.icon,
      isAvailable: isAvailable !== undefined ? Boolean(isAvailable) : existingMem.isAvailable,
      popular: popular !== undefined ? Boolean(popular) : existingMem.popular,
      trackStock: trackStock !== undefined ? Boolean(trackStock) : (existingMem.trackStock ?? true),
      stockQuantity: newQty,
      lowStockAlert: lowStockAlert !== undefined ? Math.max(0, Number(lowStockAlert)) : (existingMem.lowStockAlert ?? 10),
      mrp: mrp !== undefined ? Number(mrp) : existingMem.mrp,
      hsn: hsn !== undefined ? hsn.trim() : existingMem.hsn,
      brand: brand !== undefined ? brand.trim() : existingMem.brand,
      unit: unit !== undefined ? unit : existingMem.unit,
      minRetailPrice: minRetailPrice !== undefined ? Number(minRetailPrice) : existingMem.minRetailPrice,
      cost: cost !== undefined ? Number(cost) : existingMem.cost,
      openInventory: openInventory !== undefined ? Number(openInventory) : existingMem.openInventory,
      reorderPoint: reorderPoint !== undefined ? Number(reorderPoint) : existingMem.reorderPoint,
      saleGst: saleGst !== undefined ? String(saleGst) : existingMem.saleGst,
      purchaseGst: purchaseGst !== undefined ? String(purchaseGst) : existingMem.purchaseGst,
      image: image !== undefined ? image : existingMem.image,
      isFavorite: isFavorite !== undefined ? Boolean(isFavorite) : existingMem.isFavorite,
      openItem: openItem !== undefined ? Boolean(openItem) : existingMem.openItem,
      weighingScale: weighingScale !== undefined ? Boolean(weighingScale) : existingMem.weighingScale,
      trackSerial: trackSerial !== undefined ? Boolean(trackSerial) : existingMem.trackSerial,
      isService: isService !== undefined ? Boolean(isService) : existingMem.isService,
      dietaryTags: dietaryTags !== undefined ? (Array.isArray(dietaryTags) ? dietaryTags : []) : existingMem.dietaryTags,
      variants: variants !== undefined ? (Array.isArray(variants) ? variants : []) : existingMem.variants,
      compositeItems: compositeItems !== undefined ? (Array.isArray(compositeItems) ? compositeItems : []) : existingMem.compositeItems,
      modifiers: modifiers !== undefined ? (Array.isArray(modifiers) ? modifiers : []) : existingMem.modifiers,
      stockHistory: existingMem.stockHistory,
      updatedAt: new Date().toISOString(),
    };

    if (targetPrice !== existingPrice) {
      await logActivity(req, 'PRICE_CHANGED', 'Product', `Price changed for ${name}: ₹${existingPrice} -> ₹${targetPrice}`, {
        targetId: id,
        targetName: name,
        metadata: { previousPrice: existingPrice, newPrice: targetPrice },
      });
    } else {
      await logActivity(req, 'PRODUCT_UPDATED', 'Product', `Updated product details for ${name}`, {
        targetId: id,
        targetName: name,
      });
    }

    const memPutTenant = memoryProducts[productIndex].tenantId || resolveProductTenantId(req);
    emitToTenant(memPutTenant, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
      itemId: String(memoryProducts[productIndex]._id || id),
      name: memoryProducts[productIndex].name,
      category: memoryProducts[productIndex].category,
      type: 'product',
      isAvailable: memoryProducts[productIndex].isAvailable !== false,
    });
    if (isAvailable !== undefined || stockQuantity !== undefined) {
      emitToTenant(memPutTenant, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
        itemId: String(memoryProducts[productIndex]._id || id),
        name: memoryProducts[productIndex].name,
        type: 'product',
        isAvailable: memoryProducts[productIndex].isAvailable !== false,
      });
    }

    res.status(200).json({
      success: true,
      source: 'memory-fallback',
      message: 'Product updated successfully (memory)',
      data: memoryProducts[productIndex],
    });
  } catch (error) {
    next(error);
  }
});

// DELETE /api/products/:id - Delete a product (Admin or authorized Manager)
router.delete('/:id', requirePermission(PERMISSIONS.PRODUCTS_EDIT), async (req, res, next) => {
  try {
    const { id } = req.params;
    const tenantFilter =
      req.user?.role === 'superadmin'
        ? {}
        : { tenantId: req.user?.tenantId || 'shop_laban_01' };

    if (mongoose.connection.readyState === 1 && mongoose.Types.ObjectId.isValid(id)) {
      const deleted = await Product.findOneAndDelete({ _id: id, ...tenantFilter });
      if (!deleted) {
        return res.status(404).json({
          success: false,
          error: `Product with ID "${id}" was not found.`,
        });
      }

      await logActivity(req, 'PRODUCT_DELETED', 'Product', `Deleted item: ${deleted.name}`, {
        targetId: deleted._id,
        targetName: deleted.name,
      });

      const delTenant = deleted.tenantId || tenantFilter.tenantId || resolveProductTenantId(req);
      emitToTenant(delTenant, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
        itemId: String(deleted._id),
        name: deleted.name,
        type: 'product',
        deleted: true,
      });
      emitToTenant(delTenant, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
        itemId: String(deleted._id),
        name: deleted.name,
        type: 'product',
        isAvailable: false,
        deleted: true,
      });

      return res.status(200).json({
        success: true,
        message: `Product "${deleted.name}" deleted successfully.`,
        data: deleted,
      });
    }

    // In-memory fallback
    const idx = memoryProducts.findIndex((p) => String(p._id) === String(id) || String(p.id) === String(id));
    if (idx !== -1) {
      const removed = memoryProducts.splice(idx, 1)[0];
      const memDelTenant = removed.tenantId || tenantFilter.tenantId || resolveProductTenantId(req);
      emitToTenant(memDelTenant, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
        itemId: String(id),
        name: removed.name,
        type: 'product',
        deleted: true,
      });
      emitToTenant(memDelTenant, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
        itemId: String(id),
        name: removed.name,
        type: 'product',
        isAvailable: false,
        deleted: true,
      });
      return res.status(200).json({
        success: true,
        message: `Product "${removed.name}" deleted successfully.`,
        data: removed,
      });
    }

    return res.status(404).json({
      success: false,
      error: `Product with ID "${id}" was not found.`,
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/products/:id/adjust-stock - Record stock movement (added, damaged, wasted, corrected)
router.post('/:id/adjust-stock', requirePermission(PERMISSIONS.STOCK_MANAGE), async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      adjustmentType: rawAdjType,
      type: legacyType,
      quantity: rawQty,
      quantityChange: legacyQtyChange,
      targetQuantity,
      reason,
      staff,
    } = req.body;

    const adjustmentType = rawAdjType || legacyType || (Number(legacyQtyChange) < 0 ? 'wasted' : 'added');
    const quantity =
      rawQty !== undefined
        ? rawQty
        : legacyQtyChange !== undefined
          ? Math.abs(Number(legacyQtyChange))
          : undefined;

    const allowedTypes = ['added', 'damaged', 'wasted', 'corrected', 'restocked'];
    if (!adjustmentType || !allowedTypes.includes(adjustmentType)) {
      return res.status(400).json({
        success: false,
        error: `Invalid adjustmentType. Allowed values: ${allowedTypes.join(', ')}.`,
      });
    }

    const qtyNum = Number(quantity);
    if (isNaN(qtyNum) || qtyNum < 0) {
      return res.status(400).json({
        success: false,
        error: 'Adjustment quantity must be a non-negative number.',
      });
    }

    const staffName = staff || req.user?.name || req.admin?.username || 'Staff';
    const noteReason = reason ? String(reason).trim() : `Manual ${adjustmentType} adjustment`;
    const tenantFilter =
      req.user?.role === 'superadmin'
        ? {}
        : { tenantId: req.user?.tenantId || 'shop_laban_01' };

    if (mongoose.connection.readyState === 1 && mongoose.Types.ObjectId.isValid(id)) {
      const product = await Product.findOne({ _id: id, ...tenantFilter });
      if (!product) {
        return res.status(404).json({ success: false, error: 'Product not found in this shop.' });
      }

      const prevStock = Number(product.stockQuantity ?? 0);
      let newStock = prevStock;

      if (adjustmentType === 'added' || adjustmentType === 'restocked') {
        newStock = prevStock + qtyNum;
      } else if (adjustmentType === 'damaged' || adjustmentType === 'wasted') {
        newStock = Math.max(0, prevStock - qtyNum);
      } else if (adjustmentType === 'corrected') {
        newStock = targetQuantity !== undefined ? Math.max(0, Number(targetQuantity)) : Math.max(0, qtyNum);
      }

      product.stockQuantity = newStock;
      if (product.trackStock) {
        if (newStock === 0) {
          product.isAvailable = false;
        } else if (newStock > 0 && prevStock === 0 && !product.isAvailable) {
          product.isAvailable = true;
        }
      }

      const movementDelta = adjustmentType === 'corrected' ? Math.abs(newStock - prevStock) : qtyNum;

      product.stockHistory.push({
        type: adjustmentType,
        quantity: movementDelta,
        previousStock: prevStock,
        newStock,
        reason: noteReason,
        staff: staffName,
        createdAt: new Date(),
      });

      await product.save();

      // Record unified InventoryTransaction entry
      const txSignedDelta = roundStock(newStock - prevStock);
      await InventoryTransaction.create({
        tenantId: product.tenantId || req.user?.tenantId || 'shop_laban_01',
        productId: product._id,
        ingredientName: product.name,
        previousStock: roundStock(prevStock),
        deductedQuantity: txSignedDelta,
        quantityChanged: txSignedDelta,
        remainingStock: roundStock(newStock),
        unit: normalizeUnit(product.unit || 'piece'),
        transactionType:
          adjustmentType === 'added' || adjustmentType === 'restocked'
            ? 'Purchase'
            : adjustmentType === 'damaged' || adjustmentType === 'wasted'
              ? 'Wastage'
              : 'Manual Adjustment',
        reason: noteReason || `Manual adjustment (${adjustmentType})`,
        staff: staff || req.user?.name || 'Admin',
      }).catch(() => {});

      await logActivity(req, 'STOCK_ADJUSTED', 'Product', `Stock ${adjustmentType} for ${product.name} (Δ: ${movementDelta}, new stock: ${newStock})`, {
        targetId: String(product._id),
        targetName: product.name,
        metadata: { adjustmentType, quantity: movementDelta, previousStock: prevStock, newStock, reason: noteReason },
      });

      const stockTenant = product.tenantId || tenantFilter.tenantId || resolveProductTenantId(req);
      emitToTenant(stockTenant, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
        itemId: String(product._id),
        name: product.name,
        stockQuantity: product.stockQuantity,
        isAvailable: product.isAvailable !== false,
        type: 'product',
      });
      if (product.trackStock && (newStock === 0 || prevStock === 0)) {
        emitToTenant(stockTenant, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
          itemId: String(product._id),
          name: product.name,
          isAvailable: product.isAvailable !== false,
          type: 'product',
        });
      }

      return res.status(200).json({
        success: true,
        source: 'mongodb',
        message: `Stock updated successfully (${adjustmentType}: ${qtyNum})`,
        data: product,
      });
    }

    // In-memory fallback
    const product = memoryProducts.find((p) => p._id === id || p.id === id);
    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found.' });
    }

    const prevStock = Number(product.stockQuantity ?? 0);
    let newStock = prevStock;

    if (adjustmentType === 'added' || adjustmentType === 'restocked') {
      newStock = prevStock + qtyNum;
    } else if (adjustmentType === 'damaged' || adjustmentType === 'wasted') {
      newStock = Math.max(0, prevStock - qtyNum);
    } else if (adjustmentType === 'corrected') {
      newStock = targetQuantity !== undefined ? Math.max(0, Number(targetQuantity)) : Math.max(0, qtyNum);
    }

    product.stockQuantity = newStock;
    if (product.trackStock) {
      if (newStock === 0) {
        product.isAvailable = false;
      } else if (newStock > 0 && prevStock === 0 && !product.isAvailable) {
        product.isAvailable = true;
      }
    }

    if (!product.stockHistory) product.stockHistory = [];
    const movementDelta = adjustmentType === 'corrected' ? Math.abs(newStock - prevStock) : qtyNum;

    product.stockHistory.push({
      type: adjustmentType,
      quantity: movementDelta,
      previousStock: prevStock,
      newStock,
      reason: noteReason,
      staff: staffName,
      createdAt: new Date().toISOString(),
    });

    await logActivity(req, 'STOCK_ADJUSTED', 'Product', `Stock ${adjustmentType} for ${product.name} (Δ: ${movementDelta}, new stock: ${newStock})`, {
      targetId: id,
      targetName: product.name,
      metadata: { adjustmentType, quantity: movementDelta, previousStock: prevStock, newStock, reason: noteReason },
    });

    const memStockTenant = product.tenantId || resolveProductTenantId(req);
    emitToTenant(memStockTenant, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
      itemId: String(product._id || id),
      name: product.name,
      stockQuantity: product.stockQuantity,
      isAvailable: product.isAvailable !== false,
      type: 'product',
    });
    if (product.trackStock && (newStock === 0 || prevStock === 0)) {
      emitToTenant(memStockTenant, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
        itemId: String(product._id || id),
        name: product.name,
        isAvailable: product.isAvailable !== false,
        type: 'product',
      });
    }

    return res.status(200).json({
      success: true,
      source: 'memory-fallback',
      message: `Stock updated successfully (${adjustmentType}: ${qtyNum})`,
      data: product,
    });
  } catch (error) {
    next(error);
  }
});

// PATCH /api/products/:id/toggle-availability - Quick toggle stock/availability
router.patch('/:id/toggle-availability', requirePermission(PERMISSIONS.PRODUCTS_EDIT), async (req, res, next) => {
  try {
    const { id } = req.params;
    const tenantFilter =
      req.user?.role === 'superadmin'
        ? {}
        : { tenantId: req.user?.tenantId || 'shop_laban_01' };

    if (mongoose.connection.readyState === 1 && mongoose.Types.ObjectId.isValid(id)) {
      const product = await Product.findOne({ _id: id, ...tenantFilter });
      if (product) {
        product.isAvailable = !product.isAvailable;
        await product.save();

        await logActivity(req, 'AVAILABILITY_TOGGLED', 'Product', `Toggled availability for ${product.name} to ${product.isAvailable ? 'In Stock' : 'Out of Stock'}`, {
          targetId: String(product._id),
          targetName: product.name,
          metadata: { isAvailable: product.isAvailable },
        });

        const togTenant = product.tenantId || tenantFilter.tenantId || resolveProductTenantId(req);
        emitToTenant(togTenant, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
          itemId: String(product._id),
          name: product.name,
          type: 'product',
          isAvailable: product.isAvailable !== false,
        });
        emitToTenant(togTenant, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
          itemId: String(product._id),
          name: product.name,
          type: 'product',
          isAvailable: product.isAvailable !== false,
        });

        return res.status(200).json({
          success: true,
          source: 'mongodb',
          message: `Product is now ${product.isAvailable ? 'available' : 'unavailable'}`,
          data: product,
        });
      }
    }

    const userTenant = req.user?.role === 'superadmin' ? null : (req.user?.tenantId || 'shop_laban_01');
    const product = memoryProducts.find(
      (p) =>
        (p._id === id || p.id === id) &&
        (!userTenant || (p.tenantId || 'shop_laban_01') === userTenant)
    );
    if (!product) {
      return res.status(404).json({
        success: false,
        error: `Product with ID "${id}" was not found in this shop.`,
      });
    }

    product.isAvailable = !product.isAvailable;

    await logActivity(req, 'AVAILABILITY_TOGGLED', 'Product', `Toggled availability for ${product.name} to ${product.isAvailable ? 'In Stock' : 'Out of Stock'}`, {
      targetId: id,
      targetName: product.name,
      metadata: { isAvailable: product.isAvailable },
    });

    const memTogTenant = product.tenantId || resolveProductTenantId(req);
    emitToTenant(memTogTenant, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
      itemId: String(product._id || id),
      name: product.name,
      type: 'product',
      isAvailable: product.isAvailable !== false,
    });
    emitToTenant(memTogTenant, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
      itemId: String(product._id || id),
      name: product.name,
      type: 'product',
      isAvailable: product.isAvailable !== false,
    });

    res.status(200).json({
      success: true,
      source: 'memory-fallback',
      message: `Product is now ${product.isAvailable ? 'available' : 'unavailable'}`,
      data: product,
    });
  } catch (error) {
    next(error);
  }
});

// Helper to deduct stock idempotently when an order is paid
export async function deductStockForOrder(items, orderNumber = '', tenantId = 'shop_laban_01') {
  if (!Array.isArray(items) || items.length === 0) return;

  for (const item of items) {
    const qtyToDeduct = Number(item.quantity) || 1;
    const itemName = item.name ? String(item.name).trim() : '';
    if (!itemName) continue;

    if (mongoose.connection.readyState === 1) {
      try {
        const product = await Product.findOne({
          name: { $regex: new RegExp(`^${itemName}$`, 'i') },
          $or: [
            { tenantId },
            { tenantId: { $exists: false } },
            { tenantId: null },
            { tenantId: '' },
          ],
        });

        if (product && product.trackStock !== false) {
          const prev = Number(product.stockQuantity ?? product.stock ?? 50);
          const nextStock = Math.max(0, prev - qtyToDeduct);
          product.stockQuantity = nextStock;
          if (nextStock === 0) {
            product.isAvailable = false;
          }
          if (!product.stockHistory) product.stockHistory = [];
          product.stockHistory.push({
            type: 'sold',
            quantity: qtyToDeduct,
            previousStock: prev,
            newStock: nextStock,
            reason: orderNumber ? `Order ${orderNumber}` : 'POS Checkout sale',
            staff: 'POS Checkout',
            createdAt: new Date(),
          });
          await product.save();
        }
      } catch (err) {
        console.warn(`[STOCK] Error deducting stock for "${itemName}":`, err.message);
      }
    }

    // In-memory fallback
    const memProd = memoryProducts.find(
      (p) =>
        p.name &&
        p.name.toLowerCase() === itemName.toLowerCase() &&
        (!tenantId || !p.tenantId || p.tenantId === 'shop_laban_01' || p.tenantId === tenantId)
    );
    if (memProd && memProd.trackStock !== false) {
      const prev = Number(memProd.stockQuantity ?? memProd.stock ?? 50);
      const nextStock = Math.max(0, prev - qtyToDeduct);
      memProd.stockQuantity = nextStock;
      if (nextStock === 0) {
        memProd.isAvailable = false;
      }
      if (!memProd.stockHistory) memProd.stockHistory = [];
      memProd.stockHistory.push({
        type: 'sold',
        quantity: qtyToDeduct,
        previousStock: prev,
        newStock: nextStock,
        reason: orderNumber ? `Order ${orderNumber}` : 'POS Checkout sale',
        staff: 'POS Checkout',
        createdAt: new Date().toISOString(),
      });
    }
  }
}

export default router;
