import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

const expenseSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: [true, 'Tenant ID is required'],
      default: 'shop_laban_01',
      index: true,
    },
    title: {
      type: String,
      required: [true, 'Expense title is required'],
      trim: true,
    },
    category: {
      type: String,
      required: true,
      enum: [
        'Staff Salary',
        'Rent',
        'Electricity',
        'Water',
        'Raw Materials',
        'Maintenance',
        'Transportation',
        'Packaging',
        'Marketing',
        'Other Expenses',
      ],
      default: 'Other Expenses',
    },
    amount: {
      type: Number,
      required: [true, 'Amount is required'],
      min: [0, 'Expense amount cannot be negative'],
    },
    paymentMethod: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank Transfer', 'Card'],
      default: 'Cash',
    },
    date: {
      type: Date,
      default: Date.now,
    },
    receiptUrl: {
      type: String,
      default: '',
      trim: true,
    },
    notes: {
      type: String,
      default: '',
      trim: true,
    },
    status: {
      type: String,
      enum: ['Approved', 'Pending', 'Rejected'],
      default: 'Approved',
    },
    recordedBy: {
      type: String,
      default: 'Manager',
      trim: true,
    },
    branch: {
      type: String,
      default: 'Main Branch - Indiranagar',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

expenseSchema.index({ tenantId: 1, date: -1, category: 1 });
expenseSchema.index({ tenantId: 1, createdAt: -1 });

export { expenseSchema };
const Expense = createTenantModelProxy('Expense', expenseSchema);
export default Expense;
