import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

const wastageSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: [true, 'Tenant ID is required'],
      default: 'shop_laban_01',
      index: true,
    },
    productId: {
      type: String,
      default: '',
    },
    productName: {
      type: String,
      required: true,
      trim: true,
    },
    category: {
      type: String,
      default: 'Dessert',
    },
    quantity: {
      type: Number,
      required: true,
      min: 0,
    },
    unit: {
      type: String,
      default: 'portion',
    },
    estimatedCost: {
      type: Number,
      default: 0,
      min: 0,
    },
    reason: {
      type: String,
      enum: ['damaged', 'expired', 'preparation_waste', 'spill', 'other'],
      default: 'damaged',
    },
    notes: {
      type: String,
      default: '',
      trim: true,
    },
    recordedBy: {
      type: String,
      default: 'Manager',
      trim: true,
    },
    date: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
  }
);

wastageSchema.index({ tenantId: 1, date: -1, productName: 1 });
wastageSchema.index({ tenantId: 1, createdAt: -1 });

export { wastageSchema };
const Wastage = createTenantModelProxy('Wastage', wastageSchema);
export default Wastage;
