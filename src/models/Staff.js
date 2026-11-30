import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

const staffSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    staffId: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
    },
    name: {
      type: String,
      required: true,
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
      trim: true,
      lowercase: true,
    },
    role: {
      type: String,
      required: true,
      default: 'Cashier',
      trim: true,
    },
    joiningDate: {
      type: Date,
      default: Date.now,
    },
    salary: {
      type: Number,
      default: 20000,
    },
    status: {
      type: String,
      enum: ['active', 'inactive'],
      default: 'active',
    },
    assignedShift: {
      type: String,
      default: 'Morning (8am-4pm)',
      trim: true,
    },
    branch: {
      type: String,
      default: 'Main Branch - Indiranagar',
      trim: true,
    },
    permissions: {
      type: [String],
      default: ['pos_billing', 'view_orders'],
    },
  },
  {
    timestamps: true,
  }
);

staffSchema.index({ tenantId: 1, staffId: 1 }, { unique: true });
staffSchema.index({ tenantId: 1, status: 1 });

export { staffSchema };
const Staff = createTenantModelProxy('Staff', staffSchema);
export default Staff;
