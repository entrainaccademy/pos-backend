import express from 'express';
import mongoose from 'mongoose';
import Recipe, { memoryRecipes, saveRecipesToDisk } from '../models/Recipe.js';
import Product from '../models/Product.js';
import { memoryProducts } from './productRoutes.js';
import {
  authenticateUser,
  decodeAuthToken,
  requirePermission,
} from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import { tenantStorage } from '../config/tenantDbManager.js';
import {
  SUPPORTED_RECIPE_UNITS,
  areUnitsCompatible,
  convertQuantity,
  normalizeUnit,
  roundStock,
} from '../utils/unitConversion.js';
import { SOCKET_EVENTS, emitToTenant } from '../realtime/socketServer.js';

const router = express.Router();

function resolveTenantContext(req) {
  const authUser = req.user || decodeAuthToken(req);
  if (authUser?.role === 'superadmin') {
    return req.query?.shopId || req.body?.tenantId || authUser?.tenantId || 'shop_laban_01';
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

/**
 * Validates and enriches recipe ingredients against live inventory Products (DB or memory).
 */
async function validateAndNormalizeIngredients(rawIngredients, tenantId, inventoryByIdMap, useDb) {
  if (!Array.isArray(rawIngredients) || rawIngredients.length === 0) {
    const err = new Error('Please add at least one inventory ingredient to this recipe.');
    err.statusCode = 400;
    throw err;
  }

  const normalizedIngredients = [];
  let calculatedCost = 0;

  for (const row of rawIngredients) {
    const productId = row.productId || row.inventoryProductId || row._id;
    const rawName = String(row.ingredientName || row.name || '').trim();
    const qty = Number(row.quantity ?? row.qty ?? 0);
    const unit = normalizeUnit(row.unit || 'g');

    if (!SUPPORTED_RECIPE_UNITS.includes(unit)) {
      const err = new Error(
        `Unsupported measurement unit "${row.unit}". Supported units: ${SUPPORTED_RECIPE_UNITS.join(', ')}.`
      );
      err.statusCode = 400;
      throw err;
    }

    if (!Number.isFinite(qty) || qty <= 0) {
      const err = new Error(
        `Quantity for ingredient "${rawName || productId}" must be greater than 0.`
      );
      err.statusCode = 400;
      throw err;
    }

    let prod = null;
    if (productId) {
      prod = inventoryByIdMap.get(String(productId)) || null;
      if (!prod && useDb && mongoose.Types.ObjectId.isValid(String(productId))) {
        prod = await Product.findOne({ _id: productId, tenantId });
      }
    }
    if (!prod && rawName) {
      if (useDb) {
        prod = await Product.findOne({
          tenantId,
          name: { $regex: new RegExp(`^${rawName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        });
      } else {
        prod = Array.from(inventoryByIdMap.values()).find(
          (p) => String(p.name || '').trim().toLowerCase() === rawName.toLowerCase()
        );
      }
    }

    if (!prod) {
      const err = new Error(
        `Ingredient "${rawName || productId}" was not found in inventory. Create it in Inventory first.`
      );
      err.statusCode = 400;
      throw err;
    }

    const invUnit = normalizeUnit(prod.unit || 'piece');
    if (!areUnitsCompatible(unit, invUnit)) {
      const err = new Error(
        `Unit mismatch for "${prod.name}": recipe uses "${unit}" but inventory tracks "${prod.name}" in "${prod.unit || invUnit}".`
      );
      err.statusCode = 400;
      throw err;
    }

    const convertedPerServing = convertQuantity(qty, unit, invUnit);
    calculatedCost += Number(prod.cost || 0) * convertedPerServing;

    normalizedIngredients.push({
      productId: prod._id || prod.id,
      ingredientName: prod.name,
      quantity: roundStock(qty),
      unit,
    });
  }

  return {
    normalizedIngredients,
    calculatedCost: Math.round(calculatedCost * 100) / 100,
  };
}

/**
 * Attaches live inventory stock counts, maxServings, and POS availability to each recipe.
 */
function enrichRecipeWithInventory(recipeObj, productByIdMap) {
  const ingList = Array.isArray(recipeObj.ingredients) ? recipeObj.ingredients : [];
  let maxServings = null;
  let allIngredientsPresent = ingList.length > 0;
  let liveCost = 0;

  const enrichedIngredients = ingList.map((ing) => {
    const prod = productByIdMap.get(String(ing.productId));
    if (!prod) {
      allIngredientsPresent = false;
      maxServings = 0;
      return {
        ...ing,
        inventoryFound: false,
        availableStock: 0,
        inventoryUnit: ing.unit,
        requiredInInventoryUnit: ing.quantity,
        servingsPossible: 0,
      };
    }

    const invUnit = normalizeUnit(prod.unit || 'piece');
    let requiredInInvUnit = ing.quantity;
    try {
      requiredInInvUnit = convertQuantity(ing.quantity, ing.unit, invUnit);
    } catch {
      requiredInInvUnit = ing.quantity;
    }

    const availableStock = roundStock(prod.stockQuantity || 0);
    const trackStock = prod.trackStock !== false;
    const servingsPossible =
      !trackStock || requiredInInvUnit <= 0
        ? null
        : Math.floor((availableStock + 1e-9) / requiredInInvUnit);

    if (trackStock && servingsPossible !== null) {
      maxServings = maxServings === null ? servingsPossible : Math.min(maxServings, servingsPossible);
    }

    liveCost += Number(prod.cost || 0) * requiredInInvUnit;

    return {
      ...ing,
      ingredientName: prod.name || ing.ingredientName,
      inventoryFound: true,
      availableStock,
      inventoryUnit: prod.unit || invUnit,
      normalizedInventoryUnit: invUnit,
      trackStock,
      requiredInInventoryUnit: requiredInInvUnit,
      servingsPossible,
    };
  });

  const effectiveCost = Math.round((liveCost || recipeObj.calculatedCost || 0) * 100) / 100;
  const sellingPrice = Number(recipeObj.sellingPrice || 0);
  const profitMargin = Math.round((sellingPrice - effectiveCost) * 100) / 100;
  const foodCostPercent =
    sellingPrice > 0 ? Math.round((effectiveCost / sellingPrice) * 1000) / 10 : 0;

  const isActive = recipeObj.status === 'Active';
  const hasEnoughStock = maxServings === null || maxServings > 0;
  const isAvailable = isActive && allIngredientsPresent && hasEnoughStock;

  return {
    ...recipeObj,
    id: String(recipeObj._id || recipeObj.id),
    ingredients: enrichedIngredients,
    calculatedCost: effectiveCost,
    profitMargin,
    foodCostPercent,
    maxServings,
    isAvailable,
  };
}

async function getTenantInventoryMap(tenantId, useDb) {
  if (useDb) {
    const prods = await Product.find({ tenantId })
      .select('_id name unit cost stockQuantity trackStock')
      .lean();
    return new Map(prods.map((p) => [String(p._id), p]));
  }
  const prods = memoryProducts.filter(
    (p) => !p.tenantId || String(p.tenantId) === String(tenantId)
  );
  return new Map(prods.map((p) => [String(p._id || p.id), p]));
}

/**
 * GET /api/recipes
 */
router.get('/', async (req, res) => {
  try {
    const tenantId = resolveTenantContext(req);
    const { status, category, search } = req.query;
    const useDb = mongoose.connection.readyState === 1;

    if (useDb) {
      return await runInTenantScope(tenantId, async () => {
        const filter = { tenantId };
        if (status && ['Active', 'Inactive'].includes(status)) filter.status = status;
        if (category && category !== 'ALL') filter.category = category;
        if (search && String(search).trim()) {
          filter.dishName = { $regex: String(search).trim(), $options: 'i' };
        }

        const [recipes, prodMap] = await Promise.all([
          Recipe.find(filter).sort({ createdAt: -1 }).lean(),
          getTenantInventoryMap(tenantId, true),
        ]);

        const enriched = recipes.map((r) => enrichRecipeWithInventory(r, prodMap));
        return res.json({ success: true, count: enriched.length, recipes: enriched });
      });
    }

    let list = memoryRecipes.filter((r) => String(r.tenantId) === String(tenantId));
    if (status && ['Active', 'Inactive'].includes(status)) list = list.filter((r) => r.status === status);
    if (category && category !== 'ALL') list = list.filter((r) => r.category === category);
    if (search && String(search).trim()) {
      const q = String(search).trim().toLowerCase();
      list = list.filter((r) => String(r.dishName || '').toLowerCase().includes(q));
    }

    const prodMap = await getTenantInventoryMap(tenantId, false);
    const enriched = list.map((r) => enrichRecipeWithInventory(r, prodMap));
    return res.json({ success: true, count: enriched.length, recipes: enriched });
  } catch (error) {
    console.error('Error fetching recipes:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to fetch recipes' });
  }
});

/**
 * GET /api/recipes/:id
 */
router.get('/:id', async (req, res) => {
  try {
    const tenantId = resolveTenantContext(req);
    const { id } = req.params;
    const useDb = mongoose.connection.readyState === 1;

    if (useDb) {
      return await runInTenantScope(tenantId, async () => {
        if (!mongoose.Types.ObjectId.isValid(id)) {
          return res.status(400).json({ success: false, error: 'Invalid recipe ID' });
        }
        const [recipe, prodMap] = await Promise.all([
          Recipe.findOne({ _id: id, tenantId }).lean(),
          getTenantInventoryMap(tenantId, true),
        ]);
        if (!recipe) return res.status(404).json({ success: false, error: 'Recipe not found' });
        return res.json({ success: true, recipe: enrichRecipeWithInventory(recipe, prodMap) });
      });
    }

    const found = memoryRecipes.find(
      (r) => String(r._id) === String(id) && String(r.tenantId) === String(tenantId)
    );
    if (!found) return res.status(404).json({ success: false, error: 'Recipe not found' });
    const prodMap = await getTenantInventoryMap(tenantId, false);
    return res.json({ success: true, recipe: enrichRecipeWithInventory(found, prodMap) });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Failed to load recipe' });
  }
});

/**
 * POST /api/recipes
 */
router.post(
  '/',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_CREATE),
  async (req, res) => {
    try {
      const tenantId = resolveTenantContext(req);
      const {
        dishName,
        name,
        category = 'Main Course',
        sellingPrice,
        price,
        image = '',
        instructions = '',
        status = 'Active',
        ingredients = [],
      } = req.body || {};

      const resolvedName = String(dishName || name || '').trim();
      const resolvedPrice = Number(sellingPrice ?? price ?? 0);

      if (!resolvedName) {
        return res.status(400).json({ success: false, error: 'Recipe name is required.' });
      }
      if (!Number.isFinite(resolvedPrice) || resolvedPrice < 0) {
        return res.status(400).json({ success: false, error: 'Valid selling price is required.' });
      }

      const useDb = mongoose.connection.readyState === 1;

      if (useDb) {
        return await runInTenantScope(tenantId, async () => {
          const normalizedName = resolvedName.toLowerCase();
          const duplicate = await Recipe.findOne({ tenantId, normalizedName });
          if (duplicate) {
            return res.status(409).json({
              success: false,
              error: `A recipe named "${duplicate.dishName}" already exists.`,
            });
          }

          const prodMap = await getTenantInventoryMap(tenantId, true);
          const { normalizedIngredients, calculatedCost } =
            await validateAndNormalizeIngredients(ingredients, tenantId, prodMap, true);

          const created = await Recipe.create({
            tenantId,
            dishName: resolvedName,
            normalizedName,
            category: String(category || 'Main Course').trim(),
            sellingPrice: resolvedPrice,
            image: String(image || '').trim(),
            instructions: String(instructions || '').trim(),
            status: status === 'Inactive' ? 'Inactive' : 'Active',
            ingredients: normalizedIngredients,
            calculatedCost,
            createdBy: req.user?.name || req.user?.email || 'Admin',
          });

          const enrichedCreated = enrichRecipeWithInventory(created.toObject(), prodMap);
          emitToTenant(tenantId, SOCKET_EVENTS.MENU_ITEM_CREATED, {
            itemId: String(created._id),
            name: created.dishName,
            type: 'recipe',
            isAvailable: created.status === 'Active',
          });
          return res.status(201).json({
            success: true,
            message: `Recipe "${created.dishName}" created and saved to database.`,
            recipe: enrichedCreated,
          });
        });
      }

      // Memory fallback (with identical duplicate & unit validation!)
      const dupMem = memoryRecipes.find(
        (r) =>
          String(r.tenantId) === String(tenantId) &&
          String(r.dishName).trim().toLowerCase() === resolvedName.toLowerCase()
      );
      if (dupMem) {
        return res.status(409).json({
          success: false,
          error: `A recipe named "${dupMem.dishName}" already exists.`,
        });
      }

      const prodMap = await getTenantInventoryMap(tenantId, false);
      const { normalizedIngredients, calculatedCost } =
        await validateAndNormalizeIngredients(ingredients, tenantId, prodMap, false);

      const memId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const memDoc = {
        _id: memId,
        id: memId,
        tenantId,
        dishName: resolvedName,
        normalizedName: resolvedName.toLowerCase(),
        category: String(category || 'Main Course').trim(),
        sellingPrice: resolvedPrice,
        image: String(image || '').trim(),
        instructions: String(instructions || '').trim(),
        status: status === 'Inactive' ? 'Inactive' : 'Active',
        ingredients: normalizedIngredients,
        calculatedCost,
        createdAt: new Date().toISOString(),
      };
      memoryRecipes.unshift(memDoc);
      saveRecipesToDisk();
      emitToTenant(tenantId, SOCKET_EVENTS.MENU_ITEM_CREATED, {
        itemId: String(memDoc._id),
        name: memDoc.dishName,
        type: 'recipe',
        isAvailable: memDoc.status === 'Active',
      });
      return res.status(201).json({
        success: true,
        message: `Recipe "${memDoc.dishName}" saved.`,
        recipe: enrichRecipeWithInventory(memDoc, prodMap),
      });
    } catch (error) {
      const status = error.statusCode || (error.code === 11000 ? 409 : 400);
      return res.status(status).json({
        success: false,
        error:
          error.code === 11000
            ? 'A recipe with this name already exists.'
            : error.message || 'Failed to create recipe.',
      });
    }
  }
);

/**
 * PUT /api/recipes/:id
 */
router.put(
  '/:id',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res) => {
    try {
      const tenantId = resolveTenantContext(req);
      const { id } = req.params;
      const {
        dishName,
        name,
        category,
        sellingPrice,
        price,
        image,
        instructions,
        status,
        ingredients,
      } = req.body || {};

      const useDb = mongoose.connection.readyState === 1;

      if (useDb) {
        if (!mongoose.Types.ObjectId.isValid(id)) {
          return res.status(400).json({ success: false, error: 'Invalid recipe ID' });
        }

        return await runInTenantScope(tenantId, async () => {
          const existing = await Recipe.findOne({ _id: id, tenantId });
          if (!existing) return res.status(404).json({ success: false, error: 'Recipe not found' });

          if (dishName !== undefined || name !== undefined) {
            const nextName = String(dishName ?? name ?? '').trim();
            if (!nextName) {
              return res.status(400).json({ success: false, error: 'Recipe name cannot be empty.' });
            }
            const nextNorm = nextName.toLowerCase();
            const duplicate = await Recipe.findOne({
              tenantId,
              normalizedName: nextNorm,
              _id: { $ne: existing._id },
            });
            if (duplicate) {
              return res.status(409).json({
                success: false,
                error: `Another recipe named "${duplicate.dishName}" already exists.`,
              });
            }
            existing.dishName = nextName;
            existing.normalizedName = nextNorm;
          }

          if (category !== undefined) existing.category = String(category || 'Main Course').trim();
          if (sellingPrice !== undefined || price !== undefined) {
            const nextPrice = Number(sellingPrice ?? price);
            if (!Number.isFinite(nextPrice) || nextPrice < 0) {
              return res.status(400).json({ success: false, error: 'Invalid selling price.' });
            }
            existing.sellingPrice = nextPrice;
          }
          if (image !== undefined) existing.image = String(image || '').trim();
          if (instructions !== undefined) existing.instructions = String(instructions || '').trim();
          if (status !== undefined) existing.status = status === 'Inactive' ? 'Inactive' : 'Active';

          const prodMap = await getTenantInventoryMap(tenantId, true);
          if (ingredients !== undefined) {
            const { normalizedIngredients, calculatedCost } =
              await validateAndNormalizeIngredients(ingredients, tenantId, prodMap, true);
            existing.ingredients = normalizedIngredients;
            existing.calculatedCost = calculatedCost;
          }

          await existing.save();
          emitToTenant(tenantId, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
            itemId: String(existing._id),
            name: existing.dishName,
            type: 'recipe',
            isAvailable: existing.status === 'Active',
          });
          if (status !== undefined) {
            emitToTenant(tenantId, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
              itemId: String(existing._id),
              name: existing.dishName,
              type: 'recipe',
              isAvailable: existing.status === 'Active',
            });
          }
          return res.json({
            success: true,
            message: `Recipe "${existing.dishName}" updated.`,
            recipe: enrichRecipeWithInventory(existing.toObject(), prodMap),
          });
        });
      }

      const idx = memoryRecipes.findIndex(
        (r) => String(r._id) === String(id) && String(r.tenantId) === String(tenantId)
      );
      if (idx === -1) return res.status(404).json({ success: false, error: 'Recipe not found' });

      const prodMap = await getTenantInventoryMap(tenantId, false);
      let normalizedIngs = memoryRecipes[idx].ingredients;
      let calculatedCost = memoryRecipes[idx].calculatedCost;

      if (ingredients !== undefined) {
        const resIng = await validateAndNormalizeIngredients(ingredients, tenantId, prodMap, false);
        normalizedIngs = resIng.normalizedIngredients;
        calculatedCost = resIng.calculatedCost;
      }

      memoryRecipes[idx] = {
        ...memoryRecipes[idx],
        ...(dishName !== undefined ? { dishName: String(dishName).trim(), normalizedName: String(dishName).trim().toLowerCase() } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(sellingPrice !== undefined ? { sellingPrice: Number(sellingPrice) } : {}),
        ...(image !== undefined ? { image } : {}),
        ...(instructions !== undefined ? { instructions } : {}),
        ...(status !== undefined ? { status } : {}),
        ingredients: normalizedIngs,
        calculatedCost,
      };
      saveRecipesToDisk();
      emitToTenant(tenantId, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
        itemId: String(memoryRecipes[idx]._id),
        name: memoryRecipes[idx].dishName,
        type: 'recipe',
        isAvailable: memoryRecipes[idx].status === 'Active',
      });
      if (status !== undefined) {
        emitToTenant(tenantId, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
          itemId: String(memoryRecipes[idx]._id),
          name: memoryRecipes[idx].dishName,
          type: 'recipe',
          isAvailable: memoryRecipes[idx].status === 'Active',
        });
      }

      return res.json({
        success: true,
        message: 'Recipe updated.',
        recipe: enrichRecipeWithInventory(memoryRecipes[idx], prodMap),
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        success: false,
        error: error.message || 'Failed to update recipe.',
      });
    }
  }
);

/**
 * PATCH /api/recipes/:id/status
 */
router.patch(
  '/:id/status',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res) => {
    try {
      const tenantId = resolveTenantContext(req);
      const { id } = req.params;
      const requestedStatus = req.body?.status;
      const useDb = mongoose.connection.readyState === 1;

      if (useDb) {
        if (!mongoose.Types.ObjectId.isValid(id)) {
          return res.status(400).json({ success: false, error: 'Invalid recipe ID' });
        }

        return await runInTenantScope(tenantId, async () => {
          const existing = await Recipe.findOne({ _id: id, tenantId });
          if (!existing) return res.status(404).json({ success: false, error: 'Recipe not found' });

          existing.status =
            requestedStatus && ['Active', 'Inactive'].includes(requestedStatus)
              ? requestedStatus
              : existing.status === 'Active'
                ? 'Inactive'
                : 'Active';
          await existing.save();
          emitToTenant(tenantId, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
            itemId: String(existing._id),
            name: existing.dishName,
            type: 'recipe',
            isAvailable: existing.status === 'Active',
          });
          emitToTenant(tenantId, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
            itemId: String(existing._id),
            name: existing.dishName,
            type: 'recipe',
            isAvailable: existing.status === 'Active',
          });

          const prodMap = await getTenantInventoryMap(tenantId, true);
          return res.json({
            success: true,
            message: `Recipe "${existing.dishName}" marked as ${existing.status}.`,
            recipe: enrichRecipeWithInventory(existing.toObject(), prodMap),
          });
        });
      }

      const idx = memoryRecipes.findIndex(
        (r) => String(r._id) === String(id) && String(r.tenantId) === String(tenantId)
      );
      if (idx === -1) return res.status(404).json({ success: false, error: 'Recipe not found' });

      const nextStatus =
        requestedStatus && ['Active', 'Inactive'].includes(requestedStatus)
          ? requestedStatus
          : memoryRecipes[idx].status === 'Active'
            ? 'Inactive'
            : 'Active';
      memoryRecipes[idx].status = nextStatus;
      saveRecipesToDisk();
      emitToTenant(tenantId, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
        itemId: String(memoryRecipes[idx]._id),
        name: memoryRecipes[idx].dishName,
        type: 'recipe',
        isAvailable: nextStatus === 'Active',
      });
      emitToTenant(tenantId, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
        itemId: String(memoryRecipes[idx]._id),
        name: memoryRecipes[idx].dishName,
        type: 'recipe',
        isAvailable: nextStatus === 'Active',
      });

      const prodMap = await getTenantInventoryMap(tenantId, false);
      return res.json({
        success: true,
        message: `Recipe marked as ${nextStatus}.`,
        recipe: enrichRecipeWithInventory(memoryRecipes[idx], prodMap),
      });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message || 'Status update failed' });
    }
  }
);

/**
 * DELETE /api/recipes/:id
 */
router.delete(
  '/:id',
  authenticateUser,
  requirePermission(PERMISSIONS.PRODUCTS_EDIT),
  async (req, res) => {
    try {
      const tenantId = resolveTenantContext(req);
      const { id } = req.params;

      if (mongoose.connection.readyState === 1) {
        if (!mongoose.Types.ObjectId.isValid(id)) {
          return res.status(400).json({ success: false, error: 'Invalid recipe ID' });
        }

        return await runInTenantScope(tenantId, async () => {
          const deleted = await Recipe.findOneAndDelete({ _id: id, tenantId });
          if (!deleted) return res.status(404).json({ success: false, error: 'Recipe not found' });
          emitToTenant(tenantId, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
            itemId: String(deleted._id),
            name: deleted.dishName,
            type: 'recipe',
            deleted: true,
          });
          emitToTenant(tenantId, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
            itemId: String(deleted._id),
            name: deleted.dishName,
            type: 'recipe',
            isAvailable: false,
            deleted: true,
          });
          return res.json({
            success: true,
            message: `Recipe "${deleted.dishName}" deleted.`,
            deletedId: String(deleted._id),
          });
        });
      }

      const idx = memoryRecipes.findIndex(
        (r) => String(r._id) === String(id) && String(r.tenantId) === String(tenantId)
      );
      if (idx === -1) return res.status(404).json({ success: false, error: 'Recipe not found' });
      const [removed] = memoryRecipes.splice(idx, 1);
      saveRecipesToDisk();
      emitToTenant(tenantId, SOCKET_EVENTS.MENU_ITEM_UPDATED, {
        itemId: String(id),
        name: removed.dishName,
        type: 'recipe',
        deleted: true,
      });
      emitToTenant(tenantId, SOCKET_EVENTS.MENU_AVAILABILITY_CHANGED, {
        itemId: String(id),
        name: removed.dishName,
        type: 'recipe',
        isAvailable: false,
        deleted: true,
      });

      return res.json({
        success: true,
        message: `Recipe "${removed.dishName}" deleted.`,
        deletedId: id,
      });
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message || 'Delete failed' });
    }
  }
);

export default router;
