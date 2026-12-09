import mongoose from 'mongoose';
import { orderItemSchema } from './OrderItem.js';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

const orderSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: [true, 'Tenant ID is required'],
      default: 'shop_laban_01',
    },
    orderNumber: {
      type: String,
      required: [true, 'Order number is required'],
      trim: true,
      uppercase: true,
    },
    pickupToken: {
      type: String,
      required: [true, 'Pickup token is required'],
      trim: true,
    },
    serviceType: {
      type: String,
      required: [true, 'Service type is required'],
      enum: {
        values: ['Takeaway', 'Dine in'],
        message: '{VALUE} is not a valid service type. Use "Takeaway" or "Dine in".',
      },
    },
    tableId: {
      type: String,
      default: null,
      trim: true,
    },
    tableNumber: {
      type: String,
      default: null,
      trim: true,
    },
    tableNames: {
      type: [String],
      default: [],
    },
    billNumber: {
      type: String,
      default: '',
      trim: true,
    },
    items: {
      type: [orderItemSchema],
      validate: {
        validator: function (val) {
          return Array.isArray(val) && val.length > 0;
        },
        message: 'Order must contain at least one item.',
      },
    },
    subtotal: {
      type: Number,
      required: [true, 'Subtotal is required'],
      min: [0, 'Subtotal cannot be negative'],
    },
    discount: {
      type: Number,
      default: 0,
      min: [0, 'Discount cannot be negative'],
    },
    discountPercent: {
      type: Number,
      default: 0,
      min: [0, 'Discount percent cannot be negative'],
    },
    tax: {
      type: Number,
      required: [true, 'Tax is required'],
      min: [0, 'Tax cannot be negative'],
    },
    taxRate: {
      type: Number,
      default: 5,
    },
    taxPricingType: {
      type: String,
      enum: ['exclusive', 'inclusive'],
      default: 'exclusive',
    },
    gstEnabled: {
      type: Boolean,
      default: true,
    },
    stockDeducted: {
      type: Boolean,
      default: false,
    },
    stockRestored: {
      type: Boolean,
      default: false,
    },
    idempotencyKey: {
      type: String,
      required: false,
      trim: true,
    },
    refundedAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    deductedMovements: [
      {
        productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
        ingredientName: { type: String, default: '' },
        variantId: { type: String, default: '' },
        variantName: { type: String, default: '' },
        recipeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Recipe', required: false },
        recipeName: { type: String, default: '' },
        soldItemName: { type: String, default: '' },
        soldQuantity: { type: Number, default: 1 },
        deductedQuantity: { type: Number, default: 0 }, // total deducted in product inventory unit
        perUnitQuantity: { type: Number, default: 0 }, // per sold item qty in product inventory unit
        restoredQuantity: { type: Number, default: 0 },
        unit: { type: String, default: 'piece' },
      },
    ],
    billingDetails: {
      businessName: { type: String, default: 'NexPOS' },
      address: { type: String, default: '' },
      phone: { type: String, default: '' },
      gstin: { type: String, default: '' },
      receiptFooter: { type: String, default: '' },
      paperSize: { type: String, default: '80mm' },
    },
    total: {
      type: Number,
      required: [true, 'Total is required'],
      min: [0, 'Total cannot be negative'],
    },
    paymentMethod: {
      type: String,
      required: [true, 'Payment method is required'],
      enum: {
        values: ['UPI', 'Cash', 'Card', 'Pending'],
        message: '{VALUE} is not supported. Use "UPI", "Cash", "Card", or "Pending".',
      },
    },
    paymentStatus: {
      type: String,
      enum: ['PAID', 'PENDING', 'CANCELLED', 'REFUNDED', 'PARTIALLY_REFUNDED'],
      default: 'PAID',
    },
    orderStatus: {
      type: String,
      enum: [
        'PENDING',
        'CONFIRMED',
        'PREPARING',
        'READY',
        'SERVED',
        'BILLED',
        'COMPLETED',
        'CANCELLED',
        'REFUNDED',
        'PARTIALLY_REFUNDED',
      ],
      default: 'CONFIRMED',
    },
    cashTendered: {
      type: Number,
      default: null,
    },
    changeDue: {
      type: Number,
      default: null,
    },
    kitchenNotes: {
      type: String,
      default: '',
      trim: true,
    },
    kotRecords: [
      {
        kotNumber: { type: String, required: true },
        printedAt: { type: Date, default: Date.now },
        notes: { type: String, default: '' },
        addedBy: { type: String, default: 'Cashier' },
        items: [
          {
            name: { type: String, required: true },
            category: { type: String, default: '' },
            price: { type: Number, default: 0 },
            quantity: { type: Number, required: true, min: 1 },
            total: { type: Number, default: 0 },
            notes: { type: String, default: '' },
          },
        ],
      },
    ],
    transferHistory: [
      {
        fromTableId: { type: String, default: null },
        fromTableName: { type: String, default: '' },
        toTableId: { type: String, default: null },
        toTableName: { type: String, default: '' },
        transferredAt: { type: Date, default: Date.now },
        transferredBy: { type: String, default: 'Cashier' },
      },
    ],
    mergedFromOrders: [
      {
        orderId: { type: String, default: '' },
        orderNumber: { type: String, default: '' },
        tableId: { type: String, default: null },
        tableNumber: { type: String, default: '' },
        total: { type: Number, default: 0 },
        mergedAt: { type: Date, default: Date.now },
      },
    ],
    mergedIntoOrderId: {
      type: String,
      default: null,
    },
    mergedIntoOrderNumber: {
      type: String,
      default: '',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

// Compound indexes for multi-tenant querying & performance
orderSchema.index({ tenantId: 1, orderNumber: 1 }, { unique: true });
orderSchema.index({ tenantId: 1, createdAt: -1 });
orderSchema.index({ tenantId: 1, paymentStatus: 1 });
orderSchema.index({ tenantId: 1, serviceType: 1, orderStatus: 1, createdAt: -1 });
orderSchema.index({ tenantId: 1, tableId: 1, orderStatus: 1 });
orderSchema.index({ tenantId: 1, idempotencyKey: 1 }, { sparse: true });

// Helper to generate a sequential unique order number & pickup token per tenant
orderSchema.statics.generateNextIdentifiers = async function (tenantId = 'shop_laban_01') {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const todayCount = await this.countDocuments({
    tenantId,
    createdAt: { $gte: startOfDay },
  });

  const nextSeq = todayCount + 1;
  const totalCount = await this.countDocuments({ tenantId });
  let candidateNum = 1000 + totalCount + 1;
  let orderNumber = `LBN-${candidateNum}`;

  // Ensure unique order number without collisions within this tenant
  while (await this.exists({ tenantId, orderNumber })) {
    candidateNum += 1;
    orderNumber = `LBN-${candidateNum}`;
  }

  const pickupToken = `Token #${String((nextSeq % 99) || 1).padStart(2, '0')}`;

  return { orderNumber, pickupToken };
};

export { orderSchema };
const Order = createTenantModelProxy('Order', orderSchema);
export default Order;
