import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

const productSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: [true, 'Tenant ID is required'],
      default: 'shop_laban_01',
    },
    name: {
      type: String,
      required: [true, 'Product name is required'],
      trim: true,
    },
    category: {
      type: String,
      required: [true, 'Product category is required'],
      trim: true,
    },
    itemType: {
      type: String,
      enum: ['standard', 'variants', 'composite'],
      default: 'standard',
    },
    sku: {
      type: String,
      trim: true,
      default: '',
    },
    barcode: {
      type: String,
      trim: true,
      default: '',
    },
    mrp: {
      type: Number,
      default: 0,
    },
    hsn: {
      type: String,
      trim: true,
      default: '',
    },
    brand: {
      type: String,
      trim: true,
      default: '',
    },
    unit: {
      type: String,
      trim: true,
      default: 'NOS',
    },
    minRetailPrice: {
      type: Number,
      default: 0,
    },
    cost: {
      type: Number,
      default: 0,
    },
    openInventory: {
      type: Number,
      default: 0,
    },
    reorderPoint: {
      type: Number,
      default: 0,
    },
    saleGst: {
      type: String,
      default: '5%',
    },
    purchaseGst: {
      type: String,
      default: '5%',
    },
    image: {
      type: String,
      default: '',
    },
    isFavorite: {
      type: Boolean,
      default: false,
    },
    openItem: {
      type: Boolean,
      default: false,
    },
    weighingScale: {
      type: Boolean,
      default: false,
    },
    trackSerial: {
      type: Boolean,
      default: false,
    },
    isService: {
      type: Boolean,
      default: false,
    },
    dietaryTags: [
      {
        type: String,
        trim: true,
      },
    ],
    variants: [
      {
        name: { type: String, trim: true, required: true },
        sku: { type: String, trim: true, default: '' },
        price: { type: Number, default: 0, min: 0 },
        mrp: { type: Number, default: 0, min: 0 },
        cost: { type: Number, default: 0 },
        stockQuantity: { type: Number, default: 0, min: 0 },
        barcode: { type: String, default: '' },
        recipeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Recipe', required: false },
        isAvailable: { type: Boolean, default: true },
      },
    ],
    compositeItems: [
      {
        productId: { type: String },
        name: { type: String },
        quantity: { type: Number, default: 1 },
        cost: { type: Number, default: 0 },
      },
    ],
    modifiers: [
      {
        id: { type: String },
        name: { type: String },
        price: { type: Number, default: 0 },
        isRequired: { type: Boolean, default: false },
      },
    ],
    price: {
      type: Number,
      required: [true, 'Product price is required'],
      min: [0, 'Price cannot be negative'],
    },
    description: {
      type: String,
      trim: true,
      default: '',
    },
    icon: {
      type: String,
      default: '🍰',
      trim: true,
    },
    isAvailable: {
      type: Boolean,
      default: true,
    },
    popular: {
      type: Boolean,
      default: false,
    },
    trackStock: {
      type: Boolean,
      default: true,
    },
    stockQuantity: {
      type: Number,
      default: 50,
      min: [0, 'Stock cannot be negative'],
    },
    lowStockAlert: {
      type: Number,
      default: 10,
      min: [0, 'Low stock alert threshold cannot be negative'],
    },
    stockHistory: [
      {
        type: {
          type: String,
          enum: [
            'added',
            'damaged',
            'wasted',
            'corrected',
            'sold',
            'restocked',
            'Recipe Sale',
            'Product Sale',
            'Recipe Refund',
            'Order Cancellation',
            'Stock Restoration',
          ],
          default: 'added',
        },
        quantity: {
          type: Number,
          required: true,
        },
        previousStock: {
          type: Number,
          default: 0,
        },
        newStock: {
          type: Number,
          default: 0,
        },
        unit: {
          type: String,
          default: '',
          trim: true,
        },
        recipeName: {
          type: String,
          default: '',
          trim: true,
        },
        orderNumber: {
          type: String,
          default: '',
          trim: true,
        },
        reason: {
          type: String,
          default: '',
          trim: true,
        },
        staff: {
          type: String,
          default: 'Admin',
          trim: true,
        },
        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
  },
  {
    timestamps: true,
  }
);

productSchema.index({ tenantId: 1, category: 1, name: 1 });
productSchema.index({ tenantId: 1, isAvailable: 1, category: 1, name: 1 });
productSchema.index({ tenantId: 1, category: 1, isAvailable: 1 });
productSchema.index({ tenantId: 1, name: 1 });
productSchema.index({ tenantId: 1, sku: 1 }, { sparse: true });

export { productSchema };
const Product = createTenantModelProxy('Product', productSchema);
export default Product;
