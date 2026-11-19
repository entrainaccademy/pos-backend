import mongoose from 'mongoose';

export const orderItemSchema = new mongoose.Schema({
  product: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Product',
    required: false,
  },
  name: {
    type: String,
    required: [true, 'Item name is required'],
    trim: true,
  },
  category: {
    type: String,
    enum: ['Dessert', 'Drink'],
    required: false,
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
});

const OrderItem = mongoose.model('OrderItem', orderItemSchema);
export default OrderItem;
