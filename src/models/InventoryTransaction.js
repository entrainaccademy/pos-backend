import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';
import { getDataDir } from '../config/paths.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = getDataDir();
const TX_CACHE_FILE = path.join(DATA_DIR, 'inventory_transactions_cache.json');

const inventoryTransactionSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: [true, 'Tenant ID is required'],
      default: 'shop_laban_01',
    },
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Product',
      required: true,
    },
    ingredientName: {
      type: String,
      required: true,
      trim: true,
    },
    previousStock: {
      type: Number,
      required: true,
    },
    deductedQuantity: {
      type: Number,
      required: true, // negative for deductions, positive for restorations/additions
    },
    quantityChanged: {
      type: Number,
      required: true,
    },
    remainingStock: {
      type: Number,
      required: true,
    },
    unit: {
      type: String,
      required: true,
      trim: true,
    },
    recipeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Recipe',
      required: false,
    },
    recipeName: {
      type: String,
      default: '',
      trim: true,
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      required: false,
    },
    orderNumber: {
      type: String,
      default: '',
      trim: true,
    },
    transactionType: {
      type: String,
      enum: [
        'Recipe Sale',
        'Product Sale',
        'Recipe Refund',
        'Order Cancellation',
        'Stock Restoration',
        'Manual Adjustment',
        'Purchase',
        'Wastage',
      ],
      required: true,
    },
    reason: {
      type: String,
      default: '',
      trim: true,
    },
    staff: {
      type: String,
      default: 'System',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

inventoryTransactionSchema.index({ tenantId: 1, createdAt: -1 });
inventoryTransactionSchema.index({ tenantId: 1, orderNumber: 1 });
inventoryTransactionSchema.index({ tenantId: 1, orderId: 1 }, { sparse: true });
inventoryTransactionSchema.index({ tenantId: 1, productId: 1, createdAt: -1 });
inventoryTransactionSchema.index({ tenantId: 1, transactionType: 1, createdAt: -1 });

export const memoryInventoryTransactions = [];

function loadTransactionsFromDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(TX_CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(TX_CACHE_FILE, 'utf-8'));
      if (Array.isArray(parsed)) {
        memoryInventoryTransactions.length = 0;
        memoryInventoryTransactions.push(...parsed);
      }
    }
  } catch (err) {
    console.warn('[TX_CACHE] Failed to load inventory transactions cache:', err.message);
  }
}

export function saveTransactionsToDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      TX_CACHE_FILE,
      JSON.stringify(memoryInventoryTransactions.slice(0, 1000), null, 2),
      'utf-8'
    );
  } catch (err) {
    console.warn('[TX_CACHE] Failed to save inventory transactions cache:', err.message);
  }
}

loadTransactionsFromDisk();

const InventoryTransaction = createTenantModelProxy(
  'InventoryTransaction',
  inventoryTransactionSchema
);

export default InventoryTransaction;
