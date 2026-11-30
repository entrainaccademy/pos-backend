import express from 'express';
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import { verifyAdmin, requirePermission, decodeAuthToken } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import { logActivity } from '../models/ActivityLog.js';

const router = express.Router();

// Fallback in-memory catalog when MongoDB connection is not yet ready or IP is unwhitelisted
export let memoryProducts = [
  { _id: 'des-1', name: 'Belgian Chocolate Waffle', category: 'Dessert', price: 180, description: 'Crispy waffle with warm Belgian dark chocolate drizzle.', icon: '🧇', popular: true, isAvailable: true, trackStock: true, stockQuantity: 50, lowStockAlert: 10, stockHistory: [] },
  { _id: 'des-2', name: 'Nutella Cheesecake Slice', category: 'Dessert', price: 220, description: 'Rich New York cheesecake with toasted hazelnut Nutella swirl.', icon: '🍰', popular: true, isAvailable: true, trackStock: true, stockQuantity: 35, lowStockAlert: 10, stockHistory: [] },
  { _id: 'des-3', name: 'Red Velvet Pastry', category: 'Dessert', price: 140, description: 'Crimson velvet sponge with cream cheese frosting.', icon: '🧁', popular: false, isAvailable: true, trackStock: true, stockQuantity: 25, lowStockAlert: 8, stockHistory: [] },
  { _id: 'des-4', name: 'Sizzling Brownie Sundae', category: 'Dessert', price: 240, description: 'Hot walnut brownie with vanilla ice cream & sizzling fudge.', icon: '🍨', popular: true, isAvailable: true, trackStock: true, stockQuantity: 40, lowStockAlert: 10, stockHistory: [] },
  { _id: 'des-5', name: 'Mango Passion Fruit Mousse', category: 'Dessert', price: 190, description: 'Silky tropical fruit mousse with Alphonso mango pulp.', icon: '🥭', popular: false, isAvailable: true, trackStock: true, stockQuantity: 18, lowStockAlert: 10, stockHistory: [] },
  { _id: 'des-6', name: 'Pistachio Baklava (3 pcs)', category: 'Dessert', price: 160, description: 'Flaky golden filo pastry with honey and crushed pistachios.', icon: '🥮', popular: false, isAvailable: true, trackStock: true, stockQuantity: 8, lowStockAlert: 10, stockHistory: [] },
  { _id: 'des-7', name: 'Classic Tiramisu Cup', category: 'Dessert', price: 210, description: 'Espresso-soaked ladyfingers with whipped mascarpone cream.', icon: '🍮', popular: true, isAvailable: true, trackStock: true, stockQuantity: 30, lowStockAlert: 10, stockHistory: [] },
  { _id: 'des-8', name: 'Churros & Dulce de Leche', category: 'Dessert', price: 170, description: 'Cinnamon sugar crullers with artisanal caramel dip.', icon: '🥖', popular: false, isAvailable: true, trackStock: true, stockQuantity: 22, lowStockAlert: 10, stockHistory: [] },
  { _id: 'drk-1', name: 'Iced Caramel Macchiato', category: 'Drink', price: 160, description: 'Espresso poured over chilled vanilla milk and caramel drizzle.', icon: '🧋', popular: true, isAvailable: true, trackStock: true, stockQuantity: 60, lowStockAlert: 15, stockHistory: [] },
  { _id: 'drk-2', name: 'Biscoff Thickshake', category: 'Drink', price: 190, description: 'Thick shake blended with Lotus Biscoff cookie spread.', icon: '🥤', popular: true, isAvailable: true, trackStock: true, stockQuantity: 45, lowStockAlert: 12, stockHistory: [] },
  { _id: 'drk-3', name: 'Signature Hot Chocolate', category: 'Drink', price: 170, description: 'Rich melted dark chocolate with toasted marshmallows.', icon: '☕', popular: true, isAvailable: true, trackStock: true, stockQuantity: 50, lowStockAlert: 15, stockHistory: [] },
  { _id: 'drk-4', name: 'Berry Bliss Sparkling Soda', category: 'Drink', price: 130, description: 'Sparkling tonic with muddled strawberries and mint.', icon: '🍹', popular: false, isAvailable: true, trackStock: true, stockQuantity: 30, lowStockAlert: 10, stockHistory: [] },
  { _id: 'drk-5', name: 'Matcha Iced Latte', category: 'Drink', price: 180, description: 'Whisked ceremonial Japanese green tea with oat milk.', icon: '🍵', popular: false, isAvailable: true, trackStock: true, stockQuantity: 25, lowStockAlert: 10, stockHistory: [] },
  { _id: 'drk-6', name: 'Peach & Citrus Iced Tea', category: 'Drink', price: 120, description: 'Brewed black tea with sweet peach and lemon slice.', icon: '🍑', popular: false, isAvailable: true, trackStock: true, stockQuantity: 40, lowStockAlert: 10, stockHistory: [] },
  { _id: 'drk-7', name: 'Cold Brew on the Rocks', category: 'Drink', price: 150, description: '16-hour slow steeped single-origin coffee served chilled.', icon: '🧊', popular: false, isAvailable: true, trackStock: true, stockQuantity: 35, lowStockAlert: 10, stockHistory: [] },
  { _id: 'drk-8', name: 'Mango Colada Frappe', category: 'Drink', price: 190, description: 'Blended mango crush with coconut cream & whipped vanilla.', icon: '🥭', popular: true, isAvailable: true, trackStock: true, stockQuantity: 28, lowStockAlert: 10, stockHistory: [] },
];

// Auto-seeding helper (No-op for clean multi-tenant architecture)
export const seedInitialProductsIfEmpty = async () => {};

// GET /api/products/inventory - Get products with computed stock stats
router.get('/inventory', async (req, res, next) => {
  try {
    const authUser = decodeAuthToken(req);
    const queryTenantId =
      authUser?.role === 'superadmin'
        ? (req.query.shopId || null)
        : (authUser?.tenantId || req.tenantId || null);
    const inventoryFilter = queryTenantId ? { tenantId: queryTenantId } : {};

    let products = [];
    if (mongoose.connection.readyState === 1) {
      products = await Product.find(inventoryFilter).sort({ category: 1, name: 1 });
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
    const { category, isAvailable, search } = req.query;

    if (mongoose.connection.readyState === 1) {
      const filter = {};
      const authUser = req.user || decodeAuthToken(req);
      const queryTenantId =
        authUser?.role === 'superadmin'
          ? req.query.shopId || null
          : authUser?.tenantId || req.tenantId || null;

      if (queryTenantId) {
        filter.tenantId = queryTenantId;
      }
      if (category && category !== 'All') {
        filter.category = category;
      }
      if (isAvailable !== undefined) {
        filter.isAvailable = isAvailable === 'true';
      }
      if (search) {
        filter.name = { $regex: search, $options: 'i' };
      }

      const products = await Product.find(filter).sort({ category: 1, name: 1 });
      return res.status(200).json({
        success: true,
        source: 'mongodb',
        count: products.length,
        data: products,
      });
    }

    // In-memory fallback
    const authUser = decodeAuthToken(req);
    const queryTenantId =
      authUser?.role === 'superadmin'
        ? req.query.shopId || null
        : authUser?.tenantId || 'shop_laban_01';

    let list = memoryProducts.filter(
      (p) => !queryTenantId || (p.tenantId || 'shop_laban_01') === queryTenantId
    );
    if (category && category !== 'All') {
      list = list.filter((p) => p.category === category);
    }
    if (isAvailable !== undefined) {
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

    if (price === undefined || typeof price !== 'number' || price < 0) {
      return res.status(400).json({
        success: false,
        error: 'Product price is required and must be a non-negative number.',
      });
    }

    const trackStockVal = trackStock !== undefined ? Boolean(trackStock) : true;
    const stockQtyVal = stockQuantity !== undefined ? Math.max(0, Number(stockQuantity) || 0) : 50;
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
        price,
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
        mrp: Number(mrp) || price,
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
        variants: Array.isArray(variants) ? variants : [],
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
      price,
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
      mrp: Number(mrp) || price,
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
      variants: Array.isArray(variants) ? variants : [],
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
        // Enforce separate permission check for price changes!
        const targetPrice = price !== undefined ? Number(price) : Number(existing.price);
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
          name: name !== undefined ? name.trim() : existing.name,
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
        if (sku !== undefined) updateData.sku = sku.trim();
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
        if (variants !== undefined) updateData.variants = Array.isArray(variants) ? variants : [];
        if (compositeItems !== undefined) updateData.compositeItems = Array.isArray(compositeItems) ? compositeItems : [];
        if (modifiers !== undefined) updateData.modifiers = Array.isArray(modifiers) ? modifiers : [];

        if (stockQuantity !== undefined) {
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
    const { adjustmentType, quantity, targetQuantity, reason, staff } = req.body;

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

      await logActivity(req, 'STOCK_ADJUSTED', 'Product', `Stock ${adjustmentType} for ${product.name} (Δ: ${movementDelta}, new stock: ${newStock})`, {
        targetId: String(product._id),
        targetName: product.name,
        metadata: { adjustmentType, quantity: movementDelta, previousStock: prevStock, newStock, reason: noteReason },
      });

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
