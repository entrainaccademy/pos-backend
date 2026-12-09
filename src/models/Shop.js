import mongoose from 'mongoose';
import { getMasterModel } from '../config/tenantDbManager.js';

const shopSchema = new mongoose.Schema(
  {
    shopId: {
      type: String,
      required: [true, 'Shop ID is required'],
      unique: true,
      lowercase: true,
      trim: true,
    },
    databaseName: {
      type: String,
      default: function () {
        return 'tenant_' + String(this.shopId || '').toLowerCase().trim().replace(/[^a-z0-9_-]/g, '_');
      },
    },
    name: {
      type: String,
      required: [true, 'Shop name is required'],
      trim: true,
    },
    branch: {
      type: String,
      default: 'Main Branch',
      trim: true,
    },
    address: {
      type: String,
      default: '',
      trim: true,
    },
    phone: {
      type: String,
      default: '',
      trim: true,
    },
    email: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
    },
    gstin: {
      type: String,
      default: '',
      trim: true,
    },
    status: {
      type: String,
      enum: ['active', 'inactive'],
      default: 'active',
      index: true,
    },
    shopAdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    shopAdminEmail: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
    },
    plan: {
      type: String,
      enum: ['Starter', 'Standard', 'Enterprise'],
      default: 'Standard',
    },
    registrationEmailStatus: {
      type: String,
      enum: ['pending', 'sent', 'failed'],
      default: 'pending',
    },
    registrationEmailSentAt: {
      type: Date,
      default: null,
    },
    registrationEmailError: {
      type: String,
      default: '',
      trim: true,
    },
    registrationEmailAttempts: {
      type: Number,
      default: 0,
    },
    registrationEmailMessageId: {
      type: String,
      default: '',
      trim: true,
    },
    activationCompletedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

shopSchema.index({ status: 1, createdAt: -1 });
shopSchema.index({ shopAdminEmail: 1 });

// Clean in-memory fallback shops store (starts clean as required by Requirement 7)
export const memoryShops = [];

export { shopSchema };
const Shop = mongoose.models.Shop || mongoose.model('Shop', shopSchema);
export default Shop;
