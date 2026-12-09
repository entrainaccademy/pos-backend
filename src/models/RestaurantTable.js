import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

const restaurantTableSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: [true, 'Tenant ID is required'],
      default: 'shop_laban_01',
    },
    name: {
      type: String,
      required: [true, 'Table name or number is required'],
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
    tableCode: {
      type: String,
      default: '',
      trim: true,
    },
    section: {
      type: String,
      default: 'Main Area',
      trim: true,
    },
    capacity: {
      type: Number,
      default: 4,
      min: [1, 'Table capacity must be at least 1 seat'],
      max: [50, 'Table capacity cannot exceed 50'],
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    status: {
      type: String,
      enum: ['Available', 'Occupied', 'Reserved'],
      default: 'Available',
    },
    currentOrderId: {
      type: String,
      default: null,
    },
    currentOrderNumber: {
      type: String,
      default: '',
      trim: true,
    },
    occupiedAt: {
      type: Date,
      default: null,
    },
    isMergedPrimary: {
      type: Boolean,
      default: false,
    },
    mergedWithTableId: {
      type: String,
      default: null,
    },
    mergedTableIds: {
      type: [String],
      default: [],
    },
    mergedTableNames: {
      type: [String],
      default: [],
    },
    mergedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

restaurantTableSchema.index({ tenantId: 1, normalizedName: 1 }, { unique: true });
restaurantTableSchema.index({ tenantId: 1, isActive: 1, section: 1, createdAt: 1, name: 1 });
restaurantTableSchema.index({ tenantId: 1, isActive: 1, status: 1 });
restaurantTableSchema.index({ tenantId: 1, section: 1, isActive: 1 });
restaurantTableSchema.index({ tenantId: 1, mergedWithTableId: 1 }, { sparse: true });

export { restaurantTableSchema };
const RestaurantTable = createTenantModelProxy('RestaurantTable', restaurantTableSchema);
export default RestaurantTable;
