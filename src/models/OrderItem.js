import mongoose from 'mongoose';

export const orderItemSchema = new mongoose.Schema({
  product: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Product',
    required: false,
  },
  recipeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Recipe',
    required: false,
  },
  itemType: {
    type: String,
    enum: ['product', 'recipe'],
    default: 'product',
  },
  name: {
    type: String,
    required: [true, 'Item name is required'],
    trim: true,
  },
  variantId: {
    type: String,
    default: '',
    trim: true,
  },
  variantName: {
    type: String,
    default: '',
    trim: true,
  },
  variantSku: {
    type: String,
    default: '',
    trim: true,
  },
  variant: {
    type: String,
    default: '',
    trim: true,
  },
  category: {
    type: String,
    trim: true,
    required: false,
  },
  refundedQuantity: {
    type: Number,
    default: 0,
    min: 0,
  },
  price: {
    type: Number,
    required: [true, 'Item price is required'],
    min: [0, 'Item price cannot be negative'],
  },
  quantity: {
    type: Number,
    required: [true, 'Item quantity is required'],
    min: [1, 'Quantity must be at least 1'],
    default: 1,
  },
  total: {
    type: Number,
    required: [true, 'Line item total is required'],
    min: [0, 'Line item total cannot be negative'],
  },
  notes: {
    type: String,
    default: '',
    trim: true,
  },
});

const OrderItem = mongoose.model('OrderItem', orderItemSchema);
export default OrderItem;
