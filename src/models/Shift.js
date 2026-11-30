import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

const shiftSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    shiftNumber: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
    },
    cashierName: {
      type: String,
      required: true,
      trim: true,
      default: 'Counter Cashier',
    },
    cashierId: {
      type: String,
      default: 'STF-01',
    },
    startTime: {
      type: Date,
      default: Date.now,
    },
    endTime: {
      type: Date,
      default: null,
    },
    status: {
      type: String,
      enum: ['OPEN', 'CLOSED'],
      default: 'OPEN',
    },
    openingCash: {
      type: Number,
      default: 2000,
      min: [0, 'Opening cash cannot be negative'],
    },
    cashSales: {
      type: Number,
      default: 0,
    },
    cashRefunds: {
      type: Number,
      default: 0,
    },
    cashExpenses: {
      type: Number,
      default: 0,
    },
    cashDepositsWithdrawals: {
      type: Number,
      default: 0,
    },
    expectedCash: {
      type: Number,
      default: 2000,
    },
    actualCash: {
      type: Number,
      default: 2000,
    },
    cashDifference: {
      type: Number,
      default: 0,
    },
    notes: {
      type: String,
      default: '',
      trim: true,
    },
    approvedBy: {
      type: String,
      default: 'Manager',
      trim: true,
    },
    branch: {
      type: String,
      default: 'Main Branch - Indiranagar',
    },
  },
  {
    timestamps: true,
  }
);

shiftSchema.index({ tenantId: 1, shiftNumber: 1 }, { unique: true });
shiftSchema.index({ tenantId: 1, status: 1 });

export { shiftSchema };
const Shift = createTenantModelProxy('Shift', shiftSchema);
export default Shift;
