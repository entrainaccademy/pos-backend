import mongoose from 'mongoose';
import { orderItemSchema } from './OrderItem.js';

const orderSchema = new mongoose.Schema(
  {
    orderNumber: {
      type: String,
      required: [true, 'Order number is required'],
      unique: true,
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
    tableNumber: {
      type: String,
      default: null,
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
    total: {
      type: Number,
      required: [true, 'Total is required'],
      min: [0, 'Total cannot be negative'],
    },
    paymentMethod: {
      type: String,
      required: [true, 'Payment method is required'],
      enum: {
        values: ['UPI', 'Cash', 'Card'],
        message: '{VALUE} is not supported. Use "UPI", "Cash", or "Card".',
      },
    },
    paymentStatus: {
      type: String,
      enum: ['PAID', 'PENDING', 'CANCELLED'],
      default: 'PAID',
    },
    orderStatus: {
      type: String,
      enum: ['CONFIRMED', 'PREPARING', 'READY', 'COMPLETED', 'CANCELLED'],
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
  },
  {
    timestamps: true,
  }
);

// Helper to generate a sequential unique order number & pickup token
orderSchema.statics.generateNextIdentifiers = async function () {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const todayCount = await this.countDocuments({
    createdAt: { $gte: startOfDay },
  });

  const nextSeq = todayCount + 1;
  const totalCount = await this.countDocuments();
  let candidateNum = 1000 + totalCount + 1;
  let orderNumber = `LBN-${candidateNum}`;

  // Ensure unique order number without collisions
  while (await this.exists({ orderNumber })) {
    candidateNum += 1;
    orderNumber = `LBN-${candidateNum}`;
  }

  const pickupToken = `Token #${String((nextSeq % 99) || 1).padStart(2, '0')}`;

  return { orderNumber, pickupToken };
};

const Order = mongoose.model('Order', orderSchema);
export default Order;
