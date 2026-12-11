import mongoose from 'mongoose';
import Product from '../models/Product.js';
import Recipe, { memoryRecipes } from '../models/Recipe.js';
import InventoryTransaction, {
  memoryInventoryTransactions,
  saveTransactionsToDisk,
} from '../models/InventoryTransaction.js';
import { memoryProducts } from '../routes/productRoutes.js';
import {
  convertQuantity,
  normalizeUnit,
  roundStock,
} from '../utils/unitConversion.js';

export class InsufficientStockError extends Error {
  constructor(message, shortages = []) {
    super(message);
    this.name = 'InsufficientStockError';
    this.statusCode = 400;
    this.shortages = shortages;
  }
}

export class InventoryValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'InventoryValidationError';
    this.statusCode = statusCode;
  }
}

function buildTenantQuery(tenantId, extra = {}) {
  if (tenantId) {
    return { tenantId, ...extra };
  }
  return { ...extra };
}

function matchMemoryTenant(doc, tenantId) {
  if (!tenantId) return true;
  return !doc.tenantId || String(doc.tenantId) === String(tenantId);
}

/**
 * Validates stock availability for all items (recipes & direct products) in an order,
 * performs atomic stock deductions with compensating rollback on race condition,
 * and records InventoryTransaction + Product.stockHistory logs.
 * Works identically in MongoDB and in-memory fallback mode.
 */
export async function validateAndDeductOrderStock({
  items = [],
  tenantId,
  orderId = null,
  orderNumber = '',
  staffName = 'Cashier',
  session = null,
}) {
  if (!tenantId) {
    throw new InventoryValidationError('A verified tenant is required for stock deduction.', 400);
  }
  if (!Array.isArray(items) || items.length === 0) {
    return { deductedMovements: [], transactions: [] };
  }

  const useDb = mongoose.connection.readyState === 1;
  // `session` (explicit, never implicit) makes EVERY database operation of this deduction part of the caller's transaction (reads, the
  // atomic stock updates, stock history and ledger rows). When it is given, a failure aborts the whole transaction, so no manual
  // compensation runs. Callers that pass no session behave exactly as before.
  const sessionOptions = session ? { session } : {};

  // Step 1: Collect movements & aggregate deductions per productId and per variantKey
  const rawMovements = [];
  const aggregatedByProductId = new Map(); // productIdStr -> { product, totalNeeded }
  const variantDeductionsMap = new Map(); // `${productIdStr}::${varNameLower}` -> { product, variant, totalNeeded }
  const productCache = new Map(); // productIdStr -> Product doc / mem obj

  const loadProductById = async (productId) => {
    const idStr = String(productId);
    if (productCache.has(idStr)) return productCache.get(idStr);
    if (useDb) {
      if (!mongoose.Types.ObjectId.isValid(idStr)) return null;
      const prod = await Product.findOne(buildTenantQuery(tenantId, { _id: productId }), null, sessionOptions);
      if (prod) productCache.set(idStr, prod);
      return prod;
    }
    const mem = memoryProducts.find(
      (p) => (String(p._id) === idStr || String(p.id) === idStr) && matchMemoryTenant(p, tenantId)
    );
    if (mem) productCache.set(idStr, mem);
    return mem || null;
  };

  const findProductByName = async (name) => {
    const cleanName = String(name || '').trim();
    if (!cleanName) return null;
    if (useDb) {
      return Product.findOne(
        buildTenantQuery(tenantId, {
          name: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        }),
        null,
        sessionOptions
      );
    }
    return (
      memoryProducts.find(
        (p) =>
          String(p.name || '').trim().toLowerCase() === cleanName.toLowerCase() &&
          matchMemoryTenant(p, tenantId)
      ) || null
    );
  };

  const loadRecipeForItem = async (item) => {
    if (item.recipeId) {
      if (useDb) {
        if (!mongoose.Types.ObjectId.isValid(String(item.recipeId))) return null;
        return Recipe.findOne(buildTenantQuery(tenantId, { _id: item.recipeId }), null, sessionOptions);
      }
      return (
        memoryRecipes.find(
          (r) =>
            (String(r._id) === String(item.recipeId) || String(r.id) === String(item.recipeId)) &&
            matchMemoryTenant(r, tenantId)
        ) || null
      );
    }
    const normName = String(item.name || '').trim().toLowerCase();
    if (item.itemType === 'recipe' || !item.product) {
      if (useDb) {
        return Recipe.findOne(buildTenantQuery(tenantId, { normalizedName: normName }), null, sessionOptions);
      }
      return (
        memoryRecipes.find(
          (r) =>
            String(r.dishName || '').trim().toLowerCase() === normName &&
            matchMemoryTenant(r, tenantId)
        ) || null
      );
    }
    return null;
  };

  for (const item of items) {
    const soldQty = Number(item.quantity) || 0;
    if (soldQty <= 0) {
      throw new InventoryValidationError(`Invalid quantity for item "${item.name}"`, 400);
    }

    const recipeDoc = await loadRecipeForItem(item);
    if ((item.recipeId || item.itemType === 'recipe') && !recipeDoc) {
      throw new InventoryValidationError(
        `Recipe "${item.name}" was not found for this shop`,
        400
      );
    }

    if (recipeDoc) {
      if (recipeDoc.status !== 'Active' || recipeDoc.isAvailable === false) {
        throw new InventoryValidationError(
          `Recipe "${recipeDoc.dishName}" is currently not available for sale`,
          400
        );
      }
      if (!Array.isArray(recipeDoc.ingredients) || recipeDoc.ingredients.length === 0) {
        throw new InventoryValidationError(
          `Recipe "${recipeDoc.dishName}" has no configured ingredients`,
          400
        );
      }

      for (const ing of recipeDoc.ingredients) {
        const prod = await loadProductById(ing.productId);
        if (!prod) {
          throw new InventoryValidationError(
            `Ingredient "${ing.ingredientName}" in recipe "${recipeDoc.dishName}" no longer exists in inventory`,
            400
          );
        }

        const inventoryUnit = normalizeUnit(prod.unit || 'piece');
        const perUnitQty = convertQuantity(ing.quantity, ing.unit, inventoryUnit);
        const totalIngredientNeeded = roundStock(perUnitQty * soldQty);
        const pidStr = String(prod._id || prod.id);

        const existing = aggregatedByProductId.get(pidStr) || {
          product: prod,
          totalNeeded: 0,
        };
        existing.totalNeeded = roundStock(existing.totalNeeded + totalIngredientNeeded);
        aggregatedByProductId.set(pidStr, existing);

        rawMovements.push({
          productId: prod._id || prod.id,
          ingredientName: prod.name,
          recipeId: recipeDoc._id || recipeDoc.id,
          recipeName: recipeDoc.dishName,
          soldItemName: recipeDoc.dishName,
          soldQuantity: soldQty,
          deductedQuantity: totalIngredientNeeded,
          perUnitQuantity: perUnitQty,
          restoredQuantity: 0,
          unit: inventoryUnit,
          transactionType: 'Recipe Sale',
          trackStock: prod.trackStock !== false,
        });
      }
    } else {
      // Block selling placeholder category entries directly
      if (item.itemType === 'category' || item.isCategory === true) {
        throw new InventoryValidationError(
          `"${item.name}" is a category and cannot be sold as an item`,
          400
        );
      }

      // Standard or Variant direct product sale
      let prod = null;
      if (item.product) {
        prod = await loadProductById(item.product);
        if (!prod) {
          throw new InventoryValidationError(
            `Item "${item.name}" is no longer available`,
            400
          );
        }
      }
      if (!prod && item.name) {
        prod = await findProductByName(item.name);
        if (!prod && item.name.includes(' - ')) {
          const baseGuess = item.name.split(' - ')[0].trim();
          prod = await findProductByName(baseGuess);
        }
        if (prod) productCache.set(String(prod._id || prod.id), prod);
      }

      if (!prod) continue;
      if (prod.isAvailable === false || prod.status === 'Inactive' || prod.isDeleted) {
        throw new InventoryValidationError(
          `Item "${prod.name}" is currently not available for sale`,
          400
        );
      }
      if (prod.itemType === 'category' || prod.isCategory === true) {
        throw new InventoryValidationError(
          `"${prod.name}" is a category and cannot be sold as an item`,
          400
        );
      }

      // Check variant-level inventory & pricing rules when item is a Variants product
      if (prod.itemType === 'variants' && Array.isArray(prod.variants) && prod.variants.length > 0) {
        const reqVarId = String(item.variantId || '').trim();
        const reqVarSku = String(item.variantSku || '').trim().toLowerCase();
        let reqVarName = String(item.variantName || item.variant || '').trim().toLowerCase();
        if (!reqVarName && item.name && item.name.includes(' - ')) {
          reqVarName = item.name.split(' - ').slice(1).join(' - ').trim().toLowerCase();
        }

        const matchedVar = prod.variants.find((v) => {
          if (reqVarId && v._id && String(v._id) === reqVarId) return true;
          if (reqVarSku && v.sku && String(v.sku).trim().toLowerCase() === reqVarSku) return true;
          if (reqVarName && String(v.name || '').trim().toLowerCase() === reqVarName) return true;
          return false;
        });

        if (!matchedVar) {
          throw new InventoryValidationError(
            `Please select a valid variant for "${prod.name}" before selling`,
            400
          );
        }

        if (matchedVar.isAvailable === false) {
          throw new InventoryValidationError(
            `Variant "${prod.name} - ${matchedVar.name}" is currently not available for sale`,
            400
          );
        }

        // Preserve recipe-based ingredient deduction if variant links a recipe
        if (matchedVar.recipeId) {
          const varRecipe = await loadRecipeForItem({ recipeId: matchedVar.recipeId, name: `${prod.name} - ${matchedVar.name}` });
          if (varRecipe && Array.isArray(varRecipe.ingredients) && varRecipe.ingredients.length > 0) {
            for (const ing of varRecipe.ingredients) {
              const ingProd = await loadProductById(ing.productId);
              if (!ingProd) {
                throw new InventoryValidationError(
                  `Ingredient "${ing.ingredientName}" in variant "${prod.name} - ${matchedVar.name}" no longer exists`,
                  400
                );
              }
              const inventoryUnit = normalizeUnit(ingProd.unit || 'piece');
              const perUnitQty = convertQuantity(ing.quantity, ing.unit, inventoryUnit);
              const totalIngredientNeeded = roundStock(perUnitQty * soldQty);
              const pidStr = String(ingProd._id || ingProd.id);

              const existing = aggregatedByProductId.get(pidStr) || { product: ingProd, totalNeeded: 0 };
              existing.totalNeeded = roundStock(existing.totalNeeded + totalIngredientNeeded);
              aggregatedByProductId.set(pidStr, existing);

              rawMovements.push({
                productId: ingProd._id || ingProd.id,
                ingredientName: ingProd.name,
                variantId: String(matchedVar._id || ''),
                variantName: matchedVar.name,
                recipeId: varRecipe._id || varRecipe.id,
                recipeName: varRecipe.dishName,
                soldItemName: `${prod.name} - ${matchedVar.name}`,
                soldQuantity: soldQty,
                deductedQuantity: totalIngredientNeeded,
                perUnitQuantity: perUnitQty,
                restoredQuantity: 0,
                unit: inventoryUnit,
                transactionType: 'Recipe Sale',
                trackStock: ingProd.trackStock !== false,
              });
            }
            continue;
          }
        }

        if (prod.trackStock !== false) {
          const pidStr = String(prod._id || prod.id);
          const vKey = `${pidStr}::${String(matchedVar.name).trim().toLowerCase()}`;
          const totalNeeded = roundStock(soldQty);
          const inventoryUnit = normalizeUnit(prod.unit || 'piece');

          const existingVar = variantDeductionsMap.get(vKey) || {
            product: prod,
            variant: matchedVar,
            totalNeeded: 0,
          };
          existingVar.totalNeeded = roundStock(existingVar.totalNeeded + totalNeeded);
          variantDeductionsMap.set(vKey, existingVar);

          rawMovements.push({
            productId: prod._id || prod.id,
            ingredientName: `${prod.name} - ${matchedVar.name}`,
            variantId: String(matchedVar._id || ''),
            variantName: matchedVar.name,
            recipeId: undefined,
            recipeName: '',
            soldItemName: `${prod.name} - ${matchedVar.name}`,
            soldQuantity: soldQty,
            deductedQuantity: totalNeeded,
            perUnitQuantity: 1,
            restoredQuantity: 0,
            unit: inventoryUnit,
            transactionType: 'Product Sale',
            trackStock: true,
          });
        }
        continue;
      }

      if (prod.trackStock !== false) {
        const pidStr = String(prod._id || prod.id);
        const totalNeeded = roundStock(soldQty);
        const inventoryUnit = normalizeUnit(prod.unit || 'piece');

        const existing = aggregatedByProductId.get(pidStr) || {
          product: prod,
          totalNeeded: 0,
        };
        existing.totalNeeded = roundStock(existing.totalNeeded + totalNeeded);
        aggregatedByProductId.set(pidStr, existing);

        rawMovements.push({
          productId: prod._id || prod.id,
          ingredientName: prod.name,
          variantId: '',
          variantName: '',
          recipeId: undefined,
          recipeName: '',
          soldItemName: prod.name,
          soldQuantity: soldQty,
          deductedQuantity: totalNeeded,
          perUnitQuantity: 1,
          restoredQuantity: 0,
          unit: inventoryUnit,
          transactionType: 'Product Sale',
          trackStock: true,
        });
      }
    }
  }

  // Step 2: Validate ALL aggregated requirements BEFORE any mutation
  const shortages = [];
  for (const [, entry] of aggregatedByProductId.entries()) {
    const { product, totalNeeded } = entry;
    if (product.trackStock === false) continue;
    const available = roundStock(Number(product.stockQuantity ?? 0));
    if (available + 1e-6 < totalNeeded) {
      const unitLabel = normalizeUnit(product.unit || 'piece');
      shortages.push({
        productId: String(product._id || product.id),
        ingredientName: product.name,
        required: totalNeeded,
        available,
        unit: unitLabel,
      });
    }
  }

  for (const [, vEntry] of variantDeductionsMap.entries()) {
    const { product, variant, totalNeeded } = vEntry;
    if (product.trackStock === false) continue;
    const available = roundStock(Number(variant.stockQuantity ?? 0));
    if (available + 1e-6 < totalNeeded) {
      const unitLabel = normalizeUnit(product.unit || 'piece');
      shortages.push({
        productId: String(product._id || product.id),
        variantName: variant.name,
        ingredientName: `${product.name} - ${variant.name}`,
        required: totalNeeded,
        available,
        unit: unitLabel,
      });
    }
  }

  if (shortages.length > 0) {
    const summaryText = shortages
      .map(
        (s) =>
          `${s.ingredientName} (required ${s.required} ${s.unit}, available ${s.available} ${s.unit})`
      )
      .join('; ');
    throw new InsufficientStockError(
      `Insufficient inventory stock: ${summaryText}`,
      shortages
    );
  }

  // Step 3: Atomic conditional stock deductions with rollback compensation
  const appliedDeductions = [];
  const appliedVariantDeductions = [];
  const preStockMap = new Map();

  if (useDb) {
    try {
      for (const [pidStr, entry] of aggregatedByProductId.entries()) {
        const { product, totalNeeded } = entry;
        if (product.trackStock === false || totalNeeded <= 0) continue;

        const updated = await Product.findOneAndUpdate(
          buildTenantQuery(tenantId, {
            _id: product._id,
            stockQuantity: { $gte: roundStock(totalNeeded - 1e-6) },
          }),
          {
            $inc: { stockQuantity: -totalNeeded },
          },
          { new: true, ...sessionOptions }
        );

        if (!updated) {
          const fresh = await Product.findOne(buildTenantQuery(tenantId, { _id: product._id }), null, sessionOptions);
          const freshAvail = roundStock(fresh?.stockQuantity || 0);
          const unitLabel = normalizeUnit(product.unit || 'piece');
          throw new InsufficientStockError(
            `Insufficient inventory stock for ${product.name} (required ${totalNeeded} ${unitLabel}, available ${freshAvail} ${unitLabel})`,
            [
              {
                productId: pidStr,
                ingredientName: product.name,
                required: totalNeeded,
                available: freshAvail,
                unit: unitLabel,
              },
            ]
          );
        }

        const exactNewStock = roundStock(Math.max(0, updated.stockQuantity));
        const computedPrevStock = roundStock(exactNewStock + totalNeeded);
        preStockMap.set(pidStr, computedPrevStock);

        // The quantity was already changed atomically by the $inc above and is NEVER written again here: an absolute write of a value
        // read earlier would overwrite a sale, rollback or restoration that landed in between. Availability follows the CURRENT stored
        // stock: only a product whose stored stock is 0 or less is marked unavailable (an already unavailable product is left alone).
        if (exactNewStock <= 0) {
          await Product.updateOne(
            buildTenantQuery(tenantId, { _id: product._id, stockQuantity: { $lte: 0 }, isAvailable: { $ne: false } }),
            { $set: { isAvailable: false } },
            sessionOptions
          );
        }

        appliedDeductions.push({
          productId: product._id,
          amount: totalNeeded,
          previousStock: computedPrevStock,
        });
      }

      // Atomic variant-level stock deductions
      for (const [vKey, vEntry] of variantDeductionsMap.entries()) {
        const { product, variant, totalNeeded } = vEntry;
        if (product.trackStock === false || totalNeeded <= 0) continue;

        const updated = await Product.findOneAndUpdate(
          buildTenantQuery(tenantId, {
            _id: product._id,
            variants: {
              $elemMatch: {
                name: variant.name,
                stockQuantity: { $gte: roundStock(totalNeeded - 1e-6) },
              },
            },
          }),
          {
            // variant and aggregate quantity change together in this one atomic update (the aggregate is never recomputed from a stale document)
            $inc: {
              'variants.$.stockQuantity': -totalNeeded,
              stockQuantity: -totalNeeded,
            },
          },
          { new: true, ...sessionOptions }
        );

        if (!updated) {
          const fresh = await Product.findOne(buildTenantQuery(tenantId, { _id: product._id }), null, sessionOptions);
          const freshVar = (fresh?.variants || []).find(
            (v) => String(v.name || '').trim().toLowerCase() === String(variant.name || '').trim().toLowerCase()
          );
          const freshAvail = roundStock(freshVar?.stockQuantity || 0);
          const unitLabel = normalizeUnit(product.unit || 'piece');
          throw new InsufficientStockError(
            `Insufficient stock for ${product.name} - ${variant.name} (required ${totalNeeded} ${unitLabel}, available ${freshAvail} ${unitLabel})`,
            [
              {
                productId: String(product._id),
                variantName: variant.name,
                ingredientName: `${product.name} - ${variant.name}`,
                required: totalNeeded,
                available: freshAvail,
                unit: unitLabel,
              },
            ]
          );
        }

        const updatedVar = (updated.variants || []).find(
          (v) => String(v.name || '').trim().toLowerCase() === String(variant.name || '').trim().toLowerCase()
        );
        const exactVarNew = roundStock(Math.max(0, updatedVar?.stockQuantity || 0));
        const computedVarPrev = roundStock(exactVarNew + totalNeeded);
        preStockMap.set(vKey, computedVarPrev);

        appliedVariantDeductions.push({
          productId: product._id,
          variantName: variant.name,
          amount: totalNeeded,
          previousStock: computedVarPrev,
        });
      }
    } catch (err) {
      // Inside a caller's transaction the abort rolls every deduction back; compensating here would duplicate that.
      if (session) throw err;
      for (const applied of appliedDeductions) {
        await Product.updateOne(buildTenantQuery(tenantId, { _id: applied.productId }), {
          $inc: { stockQuantity: applied.amount },
          $set: { isAvailable: true },
        }).catch(() => {});
      }
      for (const appliedVar of appliedVariantDeductions) {
        await Product.updateOne(
          buildTenantQuery(tenantId, {
            _id: appliedVar.productId,
            'variants.name': appliedVar.variantName,
          }),
          {
            $inc: {
              'variants.$.stockQuantity': appliedVar.amount,
              stockQuantity: appliedVar.amount,
            },
          }
        ).catch(() => {});
      }
      throw err;
    }
  } else {
    // In-memory atomic deduction (all validated above)
    for (const [pidStr, entry] of aggregatedByProductId.entries()) {
      const { product, totalNeeded } = entry;
      if (product.trackStock === false || totalNeeded <= 0) continue;
      const prev = roundStock(Number(product.stockQuantity ?? 0));
      const next = roundStock(Math.max(0, prev - totalNeeded));
      preStockMap.set(pidStr, prev);
      product.stockQuantity = next;
      product.stock = next;
      if (next <= 0) product.isAvailable = false;
    }

    for (const [vKey, vEntry] of variantDeductionsMap.entries()) {
      const { product, variant, totalNeeded } = vEntry;
      if (product.trackStock === false || totalNeeded <= 0) continue;
      const prev = roundStock(Number(variant.stockQuantity ?? 0));
      const next = roundStock(Math.max(0, prev - totalNeeded));
      preStockMap.set(vKey, prev);
      variant.stockQuantity = next;
      product.stockQuantity = roundStock(
        (product.variants || []).reduce((sum, v) => sum + Math.max(0, Number(v.stockQuantity || 0)), 0)
      );
    }
  }

  // Step 4: Record sequential InventoryTransaction & Product.stockHistory logs
  const runningStockMap = new Map(preStockMap);
  const createdTransactions = [];
  const persistedMovements = [];

  for (const mv of rawMovements) {
    if (!mv.trackStock || mv.deductedQuantity <= 0) continue;
    const pidStr = String(mv.productId);
    const mapKey = mv.variantName && mv.transactionType === 'Product Sale'
      ? `${pidStr}::${String(mv.variantName).trim().toLowerCase()}`
      : pidStr;
    const prevStock = roundStock(runningStockMap.get(mapKey) ?? 0);
    const nextStock = roundStock(Math.max(0, prevStock - mv.deductedQuantity));
    runningStockMap.set(mapKey, nextStock);

    const reasonText =
      mv.transactionType === 'Recipe Sale'
        ? `Order ${orderNumber} - ${mv.soldQuantity}x ${mv.recipeName}`
        : `Order ${orderNumber} - ${mv.soldQuantity}x ${mv.soldItemName}`;

    const historyEntry = {
      type: mv.transactionType,
      quantity: -mv.deductedQuantity,
      previousStock: prevStock,
      newStock: nextStock,
      unit: mv.unit,
      recipeName: mv.recipeName || '',
      orderNumber: orderNumber || '',
      reason: reasonText,
      staff: staffName || 'Cashier',
      createdAt: new Date(),
    };

    const txPayload = {
      tenantId,
      productId: mv.productId,
      ingredientName: mv.ingredientName,
      previousStock: prevStock,
      deductedQuantity: -mv.deductedQuantity,
      quantityChanged: -mv.deductedQuantity,
      remainingStock: nextStock,
      unit: mv.unit,
      recipeId: mv.recipeId || undefined,
      recipeName: mv.recipeName || '',
      orderId: orderId || undefined,
      orderNumber: orderNumber || '',
      transactionType: mv.transactionType,
      reason: reasonText,
      staff: staffName || 'Cashier',
    };

    if (useDb) {
      await Product.updateOne(
        buildTenantQuery(tenantId, { _id: mv.productId }),
        {
          $push: {
            stockHistory: {
              $each: [historyEntry],
              $slice: -100,
            },
          },
        },
        sessionOptions
      );
      const tx = session ? (await InventoryTransaction.create([txPayload], sessionOptions))[0] : await InventoryTransaction.create(txPayload);
      createdTransactions.push(tx);
    } else {
      const memProd = productCache.get(pidStr);
      if (memProd) {
        if (!Array.isArray(memProd.stockHistory)) memProd.stockHistory = [];
        memProd.stockHistory.push(historyEntry);
      }
      const memTx = {
        _id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        ...txPayload,
        createdAt: new Date().toISOString(),
      };
      memoryInventoryTransactions.unshift(memTx);
      saveTransactionsToDisk();
      createdTransactions.push(memTx);
    }

    persistedMovements.push({
      productId: mv.productId,
      ingredientName: mv.ingredientName,
      variantId: mv.variantId || '',
      variantName: mv.variantName || '',
      recipeId: mv.recipeId || undefined,
      recipeName: mv.recipeName || '',
      soldItemName: mv.soldItemName,
      soldQuantity: mv.soldQuantity,
      deductedQuantity: mv.deductedQuantity,
      perUnitQuantity: mv.perUnitQuantity,
      restoredQuantity: 0,
      unit: mv.unit,
    });
  }

  return {
    deductedMovements: persistedMovements,
    transactions: createdTransactions,
  };
}

const STOCK_DECIMALS = 4;

/**
 * Atomically credits stock back to a product (or one of its variants) and appends the matching stockHistory entry in ONE
 * update, so that
 *   - a concurrent sale or another restoration is never overwritten (the new quantity is computed from the CURRENT stored value,
 *     never from an earlier read), and
 *   - the history entry records the REAL previous and resulting quantities of that exact update.
 * Returns { previousStock, newStock } as stored (for the variant when one is given), or null when no document matched.
 * The caller writes the inventory ledger row from these values. The caller's session, when given, makes it part of its transaction.
 */
async function creditStockAtomically({ filter, qty, historyEntry, variantName = null, session = null }) {
  const round = (expr) => ({ $round: [expr, STOCK_DECIMALS] });
  const currentTotal = { $ifNull: ['$stockQuantity', 0] };
  const newTotal = round({ $add: [currentTotal, qty] });
  const stage = { isAvailable: true };
  let previousExpr = currentTotal;
  let newExpr = newTotal;
  if (variantName) {
    const matching = { $arrayElemAt: [{ $filter: { input: { $ifNull: ['$variants', []] }, as: 'v', cond: { $eq: ['$$v.name', variantName] } } }, 0] };
    previousExpr = { $let: { vars: { m: matching }, in: { $ifNull: ['$$m.stockQuantity', 0] } } };
    newExpr = round({ $add: [previousExpr, qty] });
    stage.variants = {
      $map: {
        input: { $ifNull: ['$variants', []] },
        as: 'v',
        in: {
          $cond: [
            { $eq: ['$$v.name', variantName] },
            { $mergeObjects: ['$$v', { stockQuantity: round({ $add: [{ $ifNull: ['$$v.stockQuantity', 0] }, qty] }) }] },
            '$$v',
          ],
        },
      },
    };
  }
  stage.stockQuantity = newTotal;
  stage.stockHistory = {
    $slice: [
      {
        $concatArrays: [
          { $ifNull: ['$stockHistory', []] },
          [{ $mergeObjects: [{ $literal: historyEntry }, { previousStock: previousExpr, newStock: newExpr }] }],
        ],
      },
      -100,
    ],
  };
  const after = await Product.findOneAndUpdate(filter, [{ $set: stage }], {
    new: true,
    updatePipeline: true,
    projection: { stockQuantity: 1, variants: 1 },
    ...(session ? { session } : {}),
  });
  if (!after) return null;
  const stored = variantName ? (after.variants || []).find((v) => v.name === variantName)?.stockQuantity : after.stockQuantity;
  const newStock = roundStock(stored || 0);
  return { previousStock: roundStock(newStock - qty), newStock };
}

/**
 * Restores deducted inventory for either full order cancellation/refund or partial item refund.
 * Guards strictly against duplicate restoration.
 * Works identically in MongoDB and in-memory fallback mode.
 */
export async function restoreOrderStock({
  order,
  tenantId = null,
  refundItems = null,
  staffName = 'Manager',
  reason = 'Order Cancelled',
  transactionType = null,
  session = null,
}) {
  if (!order) {
    throw new InventoryValidationError('Order not found', 404);
  }

  const useDb = mongoose.connection.readyState === 1;
  const effectiveTenant = tenantId || order.tenantId;
  // `session` (explicit, never implicit) makes every database write of this restoration part of the caller's transaction.
  // Callers that pass no session behave exactly as before.
  const sessionOptions = session ? { session } : {};
  const createLedgerEntry = (payload) => (session ? InventoryTransaction.create([payload], sessionOptions) : InventoryTransaction.create(payload));
  if (!effectiveTenant) {
    throw new InventoryValidationError('A verified tenant is required for stock restoration.', 400);
  }

  if (order.stockRestored) {
    throw new InventoryValidationError(
      `Inventory stock has already been restored for order ${order.orderNumber}`,
      400
    );
  }

  const isPartialRequest = Array.isArray(refundItems) && refundItems.length > 0;
  const restoredDetails = [];
  let additionalRefundAmount = 0;

  const restoreRequestsByItem = [];

  if (!isPartialRequest) {
    (order.items || []).forEach((it, idx) => {
      const remainingQty = Math.max(0, Number(it.quantity || 0) - Number(it.refundedQuantity || 0));
      if (remainingQty > 0) {
        restoreRequestsByItem.push({
          orderItemIndex: idx,
          orderItem: it,
          qtyToRestore: remainingQty,
        });
      }
    });
  } else {
    for (const reqItem of refundItems) {
      const reqQty = Number(reqItem.quantity || 0);
      if (reqQty <= 0) continue;

      const idx = (order.items || []).findIndex((it) => {
        if (reqItem.itemId && it._id && String(it._id) === String(reqItem.itemId)) return true;
        if (reqItem.recipeId && it.recipeId && String(it.recipeId) === String(reqItem.recipeId)) {
          return true;
        }
        return (
          String(it.name || '').trim().toLowerCase() ===
          String(reqItem.name || '').trim().toLowerCase()
        );
      });

      if (idx === -1) {
        throw new InventoryValidationError(
          `Item "${reqItem.name || reqItem.itemId}" not found on order ${order.orderNumber}`,
          400
        );
      }

      const targetItem = order.items[idx];
      const alreadyRefunded = Number(targetItem.refundedQuantity || 0);
      const refundableQty = Number(targetItem.quantity || 0) - alreadyRefunded;
      if (reqQty > refundableQty) {
        throw new InventoryValidationError(
          `Cannot refund ${reqQty}x ${targetItem.name}: only ${refundableQty} remaining refundable`,
          400
        );
      }

      restoreRequestsByItem.push({
        orderItemIndex: idx,
        orderItem: targetItem,
        qtyToRestore: reqQty,
      });
    }
  }

  if (restoreRequestsByItem.length === 0) {
    throw new InventoryValidationError(
      `No refundable items remaining on order ${order.orderNumber}`,
      400
    );
  }

  const movements = Array.isArray(order.deductedMovements) ? order.deductedMovements : [];

  const loadProd = async (productId, name) => {
    if (useDb) {
      if (productId && mongoose.Types.ObjectId.isValid(String(productId))) {
        const p = await Product.findOne(buildTenantQuery(effectiveTenant, { _id: productId })).session(session);
        if (p) return p;
      }
      if (name) {
        return Product.findOne(buildTenantQuery(effectiveTenant, { name: String(name).trim() })).session(session);
      }
      return null;
    }
    if (productId) {
      const p = memoryProducts.find(
        (m) =>
          (String(m._id) === String(productId) || String(m.id) === String(productId)) &&
          matchMemoryTenant(m, effectiveTenant)
      );
      if (p) return p;
    }
    if (name) {
      return (
        memoryProducts.find(
          (m) =>
            String(m.name || '').trim().toLowerCase() === String(name).trim().toLowerCase() &&
            matchMemoryTenant(m, effectiveTenant)
        ) || null
      );
    }
    return null;
  };

  for (const reqEntry of restoreRequestsByItem) {
    const { orderItem, qtyToRestore } = reqEntry;
    const itemNameLower = String(orderItem.name || '').trim().toLowerCase();

    const unitPrice = Number(orderItem.price || 0);
    additionalRefundAmount = roundStock(additionalRefundAmount + unitPrice * qtyToRestore);

    const matchingMovements = movements.filter((mv) => {
      if (orderItem.recipeId && mv.recipeId) {
        return String(mv.recipeId) === String(orderItem.recipeId);
      }
      return String(mv.soldItemName || '').trim().toLowerCase() === itemNameLower;
    });

    if (matchingMovements.length > 0) {
      for (const mv of matchingMovements) {
        const remainingMovementQty = roundStock(
          Math.max(0, Number(mv.deductedQuantity || 0) - Number(mv.restoredQuantity || 0))
        );
        if (remainingMovementQty <= 0) continue;

        const targetQty = roundStock(
          Math.min(remainingMovementQty, Number(mv.perUnitQuantity || 0) * qtyToRestore)
        );
        if (targetQty <= 0) continue;

        const prod = await loadProd(mv.productId, mv.ingredientName);
        if (!prod) continue;

        const isVariantRestore = Boolean(mv.variantName && !mv.recipeId && prod.itemType === 'variants');
        const matchedRestoreVar = isVariantRestore
          ? (prod.variants || []).find(
              (v) => String(v.name || '').trim().toLowerCase() === String(mv.variantName || '').trim().toLowerCase()
            )
          : null;

        let prevStock = roundStock(
          matchedRestoreVar ? matchedRestoreVar.stockQuantity || 0 : prod.stockQuantity || 0
        );
        let newStock = roundStock(prevStock + targetQty);
        const unit = mv.unit || normalizeUnit(prod.unit || 'piece');
        const txType =
          transactionType ||
          (isPartialRequest
            ? mv.recipeName
              ? 'Recipe Refund'
              : 'Stock Restoration'
            : 'Order Cancellation');

        const reasonMsg = `${reason} (${order.orderNumber} - ${qtyToRestore}x ${
          mv.recipeName || mv.soldItemName
        })`;

        const historyEntry = {
          type: txType,
          quantity: targetQty,
          previousStock: prevStock,
          newStock,
          unit,
          recipeName: mv.recipeName || '',
          orderNumber: order.orderNumber || '',
          reason: reasonMsg,
          staff: staffName || 'Manager',
          createdAt: new Date(),
        };

        const txPayload = {
          tenantId: effectiveTenant,
          productId: prod._id || prod.id,
          ingredientName: mv.variantName ? `${prod.name} - ${mv.variantName}` : prod.name,
          previousStock: prevStock,
          deductedQuantity: targetQty,
          quantityChanged: targetQty,
          remainingStock: newStock,
          unit,
          recipeId: mv.recipeId || undefined,
          recipeName: mv.recipeName || '',
          orderId: order._id,
          orderNumber: order.orderNumber || '',
          transactionType: txType,
          reason: reasonMsg,
          staff: staffName || 'Manager',
        };

        if (useDb) {
          // one atomic update: stock, availability and the history entry with its real previous / resulting quantities
          const applied = await creditStockAtomically({
            filter: matchedRestoreVar
              ? buildTenantQuery(effectiveTenant, { _id: prod._id, 'variants.name': matchedRestoreVar.name })
              : buildTenantQuery(effectiveTenant, { _id: prod._id }),
            qty: targetQty,
            historyEntry,
            variantName: matchedRestoreVar ? matchedRestoreVar.name : null,
            session,
          });
          if (applied) {
            prevStock = applied.previousStock;
            newStock = applied.newStock;
            txPayload.previousStock = prevStock;
            txPayload.remainingStock = newStock;
          }
          await createLedgerEntry(txPayload);
        } else {
          if (matchedRestoreVar) {
            matchedRestoreVar.stockQuantity = newStock;
            prod.stockQuantity = roundStock(
              (prod.variants || []).reduce((sum, v) => sum + Math.max(0, Number(v.stockQuantity || 0)), 0)
            );
          } else {
            prod.stockQuantity = newStock;
            prod.stock = newStock;
          }
          prod.isAvailable = true;
          if (!Array.isArray(prod.stockHistory)) prod.stockHistory = [];
          prod.stockHistory.push(historyEntry);
          memoryInventoryTransactions.unshift({
            _id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            ...txPayload,
            createdAt: new Date().toISOString(),
          });
          saveTransactionsToDisk();
        }

        mv.restoredQuantity = roundStock(Number(mv.restoredQuantity || 0) + targetQty);
        restoredDetails.push({
          ingredientName: prod.name,
          restoredQuantity: targetQty,
          unit,
          previousStock: prevStock,
          newStock,
          recipeName: mv.recipeName || '',
        });
      }
    } else if (order.stockDeducted) {
      const prod = await loadProd(orderItem.product, orderItem.name);
      if (prod && prod.trackStock !== false) {
        let prevStock = roundStock(prod.stockQuantity || 0);
        let newStock = roundStock(prevStock + qtyToRestore);
        const unit = normalizeUnit(prod.unit || 'piece');
        const txType =
          transactionType || (isPartialRequest ? 'Stock Restoration' : 'Order Cancellation');

        const historyEntry = {
          type: txType,
          quantity: qtyToRestore,
          previousStock: prevStock,
          newStock,
          unit,
          orderNumber: order.orderNumber || '',
          reason: `${reason} (${order.orderNumber})`,
          staff: staffName || 'Manager',
          createdAt: new Date(),
        };

        const txPayload = {
          tenantId: effectiveTenant,
          productId: prod._id || prod.id,
          ingredientName: prod.name,
          previousStock: prevStock,
          deductedQuantity: qtyToRestore,
          quantityChanged: qtyToRestore,
          remainingStock: newStock,
          unit,
          orderId: order._id,
          orderNumber: order.orderNumber || '',
          transactionType: txType,
          reason: `${reason} (${order.orderNumber})`,
          staff: staffName || 'Manager',
        };

        if (useDb) {
          const applied = await creditStockAtomically({
            filter: buildTenantQuery(effectiveTenant, { _id: prod._id }),
            qty: qtyToRestore,
            historyEntry,
            session,
          });
          if (applied) {
            prevStock = applied.previousStock;
            newStock = applied.newStock;
            txPayload.previousStock = prevStock;
            txPayload.remainingStock = newStock;
          }
          await createLedgerEntry(txPayload);
        } else {
          prod.stockQuantity = newStock;
          prod.stock = newStock;
          prod.isAvailable = true;
          if (!Array.isArray(prod.stockHistory)) prod.stockHistory = [];
          prod.stockHistory.push(historyEntry);
          memoryInventoryTransactions.unshift({
            _id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            ...txPayload,
            createdAt: new Date().toISOString(),
          });
          saveTransactionsToDisk();
        }

        restoredDetails.push({
          ingredientName: prod.name,
          restoredQuantity: qtyToRestore,
          unit,
          previousStock: prevStock,
          newStock,
          recipeName: '',
        });
      }
    }

    orderItem.refundedQuantity = Number(orderItem.refundedQuantity || 0) + qtyToRestore;
  }

  const allItemsRefunded = (order.items || []).every(
    (it) => Number(it.refundedQuantity || 0) >= Number(it.quantity || 0)
  );

  if (allItemsRefunded) {
    order.stockRestored = true;
  }

  if (!isPartialRequest && allItemsRefunded) {
    order.refundedAmount = Number(order.total || 0);
  } else {
    const sub = Number(order.subtotal || 0);
    const ratio = sub > 0 ? Number(order.total || 0) / sub : 1;
    const scaledRefund = Math.round(additionalRefundAmount * ratio * 100) / 100;
    order.refundedAmount = Math.min(
      Number(order.total || 0),
      Math.round((Number(order.refundedAmount || 0) + scaledRefund) * 100) / 100
    );
  }

  return {
    restoredMovements: restoredDetails,
    refundedAmount: order.refundedAmount,
    allItemsRefunded,
    alreadyRestored: false,
  };
}
