import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

const purchaseSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: [true, 'Tenant ID is required'],
      default: 'shop_laban_01',
    },
    invoiceNumber: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
    },
    supplierName: {
      type: String,
      required: true,
      trim: true,
    },
    supplierContact: {
      type: String,
      default: '',
      trim: true,
    },
    items: [
      {
        itemName: { type: String, required: true },
        category: { type: String, default: 'Raw Materials' },
        quantity: { type: Number, required: true, min: 0 },
        unit: { type: String, default: 'kg' },
        unitCost: { type: Number, required: true, min: 0 },
        totalCost: { type: Number, required: true, min: 0 },
      },
    ],
    subtotal: {
      type: Number,
      default: 0,
      min: 0,
    },
    tax: {
      type: Number,
      default: 0,
      min: 0,
    },
    discount: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    status: {
      type: String,
      enum: ['Draft', 'Pending', 'Received', 'Cancelled'],
      default: 'Pending',
    },
    paymentStatus: {
      type: String,
      enum: ['PAID', 'PENDING', 'PARTIAL'],
      default: 'PAID',
    },
    purchaseDate: {
      type: Date,
      default: Date.now,
    },
    expectedDelivery: {
      type: Date,
      default: null,
    },
    notes: {
      type: String,
      default: '',
      trim: true,
    },
    receivedBy: {
      type: String,
      default: 'Manager',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

purchaseSchema.index({ tenantId: 1, invoiceNumber: 1 });
purchaseSchema.index({ tenantId: 1, purchaseDate: -1 });
purchaseSchema.index({ tenantId: 1, createdAt: -1 });

export { purchaseSchema };
const Purchase = createTenantModelProxy('Purchase', purchaseSchema);
export default Purchase;
