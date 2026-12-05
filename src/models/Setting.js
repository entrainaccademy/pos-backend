import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

const settingSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: [true, 'Tenant ID is required'],
      default: 'shop_laban_01',
    },
    // Business & Billing
    businessName: {
      type: String,
      default: 'NexPOS',
      trim: true,
    },
    address: {
      type: String,
      default: 'Shop 4, Ground Floor, Food Street, Indiranagar, Bengaluru, Karnataka 560038',
      trim: true,
    },
    phone: {
      type: String,
      default: '+91 98765 43210',
      trim: true,
    },
    email: {
      type: String,
      default: 'orders@nexpos.com',
      trim: true,
    },
    gstin: {
      type: String,
      default: '29ABCDE1234F1Z5',
      trim: true,
    },
    logoUrl: {
      type: String,
      default: '',
      trim: true,
    },
    receiptFooter: {
      type: String,
      default: 'Thank you for choosing NexPOS! Visit again.',
      trim: true,
    },

    // Tax Settings
    gstEnabled: {
      type: Boolean,
      default: true,
    },
    gstRate: {
      type: Number,
      default: 5,
      min: [0, 'GST rate cannot be negative'],
      max: [100, 'GST rate cannot exceed 100%'],
    },
    taxPricingType: {
      type: String,
      enum: ['exclusive', 'inclusive'],
      default: 'exclusive',
    },

    // Printing Settings
    paperSize: {
      type: String,
      enum: ['58mm', '80mm', '88mm'],
      default: '88mm',
    },
    showGstin: {
      type: Boolean,
      default: true,
    },
    showAddress: {
      type: Boolean,
      default: true,
    },
    showPhone: {
      type: Boolean,
      default: true,
    },
    showTokenOnReceipt: {
      type: Boolean,
      default: true,
    },
    showFooterNote: {
      type: Boolean,
      default: true,
    },

    // Table-Based Ordering Setting (default OFF per tenant)
    enableTableBasedOrdering: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
  }
);

settingSchema.index({ tenantId: 1 }, { unique: true });

export { settingSchema };
const Setting = createTenantModelProxy('Setting', settingSchema);
export default Setting;
