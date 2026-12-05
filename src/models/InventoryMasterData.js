import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

// 1. Supplier
const supplierSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    name: { type: String, required: [true, 'Supplier name is required'], trim: true },
    category: { type: String, default: 'Dairy & Milk', trim: true },
    contactPerson: { type: String, default: '', trim: true },
    contact: { type: String, default: '', trim: true },
    email: { type: String, default: '', trim: true, lowercase: true },
    address: { type: String, default: '', trim: true },
    gstin: { type: String, default: '', trim: true, uppercase: true },
    leadTime: { type: String, default: '24 Hours', trim: true },
    balanceDue: { type: Number, default: 0 },
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
  },
  { timestamps: true }
);
supplierSchema.index({ tenantId: 1, name: 1 });

// 2. Purchase Return
const purchaseReturnSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    returnNumber: { type: String, required: true, trim: true, uppercase: true },
    originalPo: { type: String, default: '', trim: true, uppercase: true },
    supplierName: { type: String, required: true, trim: true },
    returnDate: { type: String, default: () => new Date().toISOString().split('T')[0] },
    itemName: { type: String, required: true, trim: true },
    quantity: { type: Number, required: true, min: 0.0001 },
    unit: { type: String, default: 'KG', trim: true },
    refundAmount: { type: Number, default: 0, min: 0 },
    reason: { type: String, default: 'Damaged / Defective', trim: true },
    status: { type: String, enum: ['PENDING_CREDIT', 'CREDITED', 'CANCELLED'], default: 'PENDING_CREDIT' },
    notes: { type: String, default: '', trim: true },
    recordedBy: { type: String, default: 'Manager', trim: true },
  },
  { timestamps: true }
);
purchaseReturnSchema.index({ tenantId: 1, createdAt: -1 });

// 3. Stock Transfer
const stockTransferSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    transferNumber: { type: String, required: true, trim: true, uppercase: true },
    date: { type: String, default: () => new Date().toISOString().split('T')[0] },
    source: { type: String, required: true, trim: true },
    destination: { type: String, required: true, trim: true },
    items: [
      {
        itemName: { type: String, required: true, trim: true },
        quantity: { type: Number, required: true, min: 0.0001 },
        unit: { type: String, default: 'PCS', trim: true },
      },
    ],
    dispatchedBy: { type: String, default: 'Store Manager', trim: true },
    status: { type: String, enum: ['IN_TRANSIT', 'COMPLETED', 'CANCELLED'], default: 'IN_TRANSIT' },
    notes: { type: String, default: '', trim: true },
  },
  { timestamps: true }
);
stockTransferSchema.index({ tenantId: 1, createdAt: -1 });

export const Supplier = createTenantModelProxy('Supplier', supplierSchema);
export const PurchaseReturn = createTenantModelProxy('PurchaseReturn', purchaseReturnSchema);
export const StockTransfer = createTenantModelProxy('StockTransfer', stockTransferSchema);
