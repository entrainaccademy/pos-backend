import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

// 1. Category
const categorySchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    name: {
      type: String,
      required: [true, 'Category name is required'],
      trim: true,
    },
    normalizedName: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      default: function () {
        return this.name ? String(this.name).trim().toLowerCase() : '';
      },
    },
    displayOrder: { type: Number, default: 1 },
    image: { type: String, default: '', trim: true },
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
  },
  { timestamps: true }
);
categorySchema.index({ tenantId: 1, normalizedName: 1 }, { unique: true });

// 2. Unit
const unitSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    name: {
      type: String,
      required: [true, 'Unit name is required'],
      trim: true,
    },
    normalizedName: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      default: function () {
        return this.name ? String(this.name).trim().toLowerCase() : '';
      },
    },
    uomCode: { type: String, required: true, trim: true, uppercase: true },
    decimalPlaces: { type: Number, default: 0, min: 0, max: 4 },
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
  },
  { timestamps: true }
);
unitSchema.index({ tenantId: 1, normalizedName: 1 }, { unique: true });

// 3. Brand
const brandSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    name: {
      type: String,
      required: [true, 'Brand name is required'],
      trim: true,
    },
    normalizedName: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      default: function () {
        return this.name ? String(this.name).trim().toLowerCase() : '';
      },
    },
    subtitle: { type: String, default: '', trim: true },
    logo: { type: String, default: '', trim: true },
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
  },
  { timestamps: true }
);
brandSchema.index({ tenantId: 1, normalizedName: 1 }, { unique: true });

// 4. Menu Configuration
const menuConfigSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    name: { type: String, required: [true, 'Menu name is required'], trim: true },
    itemsCount: { type: Number, default: 0 },
    delivery: { type: Boolean, default: true },
    takeaway: { type: Boolean, default: true },
    online: { type: Boolean, default: true },
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
  },
  { timestamps: true }
);
menuConfigSchema.index({ tenantId: 1, name: 1 });

// 5. Modifier Group
const modifierGroupSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    name: { type: String, required: [true, 'Modifier group name is required'], trim: true },
    required: { type: Boolean, default: false },
    minSelect: { type: Number, default: 0, min: 0 },
    maxSelect: { type: Number, default: 1, min: 1 },
    options: [
      {
        name: { type: String, required: true, trim: true },
        price: { type: Number, default: 0, min: 0 },
      },
    ],
    itemsCount: { type: Number, default: 0 },
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
  },
  { timestamps: true }
);
modifierGroupSchema.index({ tenantId: 1, name: 1 });

// 6. Discount & Charge Rules
const discountRuleSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    title: { type: String, required: [true, 'Title is required'], trim: true },
    type: { type: String, enum: ['Discount', 'Charge'], default: 'Discount' },
    calculation: { type: String, enum: ['Percentage', 'Fixed Amount'], default: 'Percentage' },
    value: { type: Number, required: true, min: 0 },
    appliesTo: { type: String, default: 'All Items', trim: true },
    minOrderAmount: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
  },
  { timestamps: true }
);
discountRuleSchema.index({ tenantId: 1, title: 1 });

// 7. Price Book Entry
const priceBookEntrySchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    productId: { type: String, required: true, trim: true },
    price1: { type: Number, default: null },
    price2: { type: Number, default: null },
    saleRate: { type: Number, default: null },
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
    online: { type: Boolean, default: true },
  },
  { timestamps: true }
);
priceBookEntrySchema.index({ tenantId: 1, productId: 1 }, { unique: true });

export const Category = createTenantModelProxy('Category', categorySchema);
export const Unit = createTenantModelProxy('Unit', unitSchema);
export const Brand = createTenantModelProxy('Brand', brandSchema);
export const MenuConfig = createTenantModelProxy('MenuConfig', menuConfigSchema);
export const ModifierGroup = createTenantModelProxy('ModifierGroup', modifierGroupSchema);
export const DiscountRule = createTenantModelProxy('DiscountRule', discountRuleSchema);
export const PriceBookEntry = createTenantModelProxy('PriceBookEntry', priceBookEntrySchema);
