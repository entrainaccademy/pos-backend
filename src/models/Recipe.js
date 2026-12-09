import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';
import { getDataDir } from '../config/paths.js';
import { SUPPORTED_RECIPE_UNITS } from '../utils/unitConversion.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = getDataDir();
const RECIPES_CACHE_FILE = path.join(DATA_DIR, 'recipes_cache.json');

const recipeIngredientSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Product',
      required: [true, 'Ingredient inventory item is required'],
    },
    ingredientName: {
      type: String,
      required: [true, 'Ingredient name is required'],
      trim: true,
    },
    quantity: {
      type: Number,
      required: [true, 'Ingredient quantity is required'],
      min: [0.0001, 'Ingredient quantity must be greater than 0'],
    },
    unit: {
      type: String,
      enum: SUPPORTED_RECIPE_UNITS,
      required: [true, 'Measurement unit is required'],
      default: 'g',
    },
  },
  { _id: false }
);

const recipeSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: [true, 'Tenant ID is required'],
      default: 'shop_laban_01',
    },
    dishName: {
      type: String,
      required: [true, 'Recipe name is required'],
      trim: true,
      maxlength: [140, 'Recipe name cannot exceed 140 characters'],
    },
    normalizedName: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      default: function () {
        return this.dishName ? String(this.dishName).trim().toLowerCase() : '';
      },
    },
    category: {
      type: String,
      required: [true, 'Category is required'],
      trim: true,
      default: 'Main Course',
    },
    sellingPrice: {
      type: Number,
      required: [true, 'Selling price is required'],
      min: [0, 'Selling price cannot be negative'],
    },
    image: {
      type: String,
      default: '',
      trim: true,
    },
    instructions: {
      type: String,
      default: '',
      trim: true,
      maxlength: [2000, 'Preparation instructions cannot exceed 2000 characters'],
    },
    status: {
      type: String,
      enum: ['Active', 'Inactive'],
      default: 'Active',
    },
    ingredients: {
      type: [recipeIngredientSchema],
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length > 0,
        message: 'At least one inventory ingredient is required',
      },
    },
    calculatedCost: {
      type: Number,
      default: 0,
      min: 0,
    },
    createdBy: {
      type: String,
      default: 'Admin',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

recipeSchema.index(
  { tenantId: 1, normalizedName: 1 },
  { unique: true }
);
recipeSchema.index({ tenantId: 1, status: 1, createdAt: -1 });
recipeSchema.index({ tenantId: 1, createdAt: -1 });

recipeSchema.pre('validate', function () {
  if (this.dishName) {
    this.normalizedName = this.dishName.trim().toLowerCase();
  }
});

export const memoryRecipes = [];

function loadRecipesFromDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(RECIPES_CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(RECIPES_CACHE_FILE, 'utf-8'));
      if (Array.isArray(parsed)) {
        memoryRecipes.length = 0;
        memoryRecipes.push(...parsed);
      }
    }
  } catch (err) {
    console.warn('[RECIPE_CACHE] Failed to load recipes cache:', err.message);
  }
}

export function saveRecipesToDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(RECIPES_CACHE_FILE, JSON.stringify(memoryRecipes, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[RECIPE_CACHE] Failed to save recipes cache:', err.message);
  }
}

loadRecipesFromDisk();

const Recipe = createTenantModelProxy('Recipe', recipeSchema);

export default Recipe;
