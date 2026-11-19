import express from 'express';
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import { verifyAdmin } from '../middleware/authMiddleware.js';

const router = express.Router();

// Fallback in-memory catalog when MongoDB connection is not yet ready or IP is unwhitelisted
let memoryProducts = [
  { _id: 'des-1', name: 'Belgian Chocolate Waffle', category: 'Dessert', price: 180, description: 'Crispy waffle with warm Belgian dark chocolate drizzle.', icon: '🧇', popular: true, isAvailable: true },
  { _id: 'des-2', name: 'Nutella Cheesecake Slice', category: 'Dessert', price: 220, description: 'Rich New York cheesecake with toasted hazelnut Nutella swirl.', icon: '🍰', popular: true, isAvailable: true },
  { _id: 'des-3', name: 'Red Velvet Pastry', category: 'Dessert', price: 140, description: 'Crimson velvet sponge with cream cheese frosting.', icon: '🧁', popular: false, isAvailable: true },
  { _id: 'des-4', name: 'Sizzling Brownie Sundae', category: 'Dessert', price: 240, description: 'Hot walnut brownie with vanilla ice cream & sizzling fudge.', icon: '🍨', popular: true, isAvailable: true },
  { _id: 'des-5', name: 'Mango Passion Fruit Mousse', category: 'Dessert', price: 190, description: 'Silky tropical fruit mousse with Alphonso mango pulp.', icon: '🥭', popular: false, isAvailable: true },
  { _id: 'des-6', name: 'Pistachio Baklava (3 pcs)', category: 'Dessert', price: 160, description: 'Flaky golden filo pastry with honey and crushed pistachios.', icon: '🥮', popular: false, isAvailable: true },
  { _id: 'des-7', name: 'Classic Tiramisu Cup', category: 'Dessert', price: 210, description: 'Espresso-soaked ladyfingers with whipped mascarpone cream.', icon: '🍮', popular: true, isAvailable: true },
  { _id: 'des-8', name: 'Churros & Dulce de Leche', category: 'Dessert', price: 170, description: 'Cinnamon sugar crullers with artisanal caramel dip.', icon: '🥖', popular: false, isAvailable: true },
  { _id: 'drk-1', name: 'Iced Caramel Macchiato', category: 'Drink', price: 160, description: 'Espresso poured over chilled vanilla milk and caramel drizzle.', icon: '🧋', popular: true, isAvailable: true },
  { _id: 'drk-2', name: 'Biscoff Thickshake', category: 'Drink', price: 190, description: 'Thick shake blended with Lotus Biscoff cookie spread.', icon: '🥤', popular: true, isAvailable: true },
  { _id: 'drk-3', name: 'Signature Hot Chocolate', category: 'Drink', price: 170, description: 'Rich melted dark chocolate with toasted marshmallows.', icon: '☕', popular: true, isAvailable: true },
  { _id: 'drk-4', name: 'Berry Bliss Sparkling Soda', category: 'Drink', price: 130, description: 'Sparkling tonic with muddled strawberries and mint.', icon: '🍹', popular: false, isAvailable: true },
  { _id: 'drk-5', name: 'Matcha Iced Latte', category: 'Drink', price: 180, description: 'Whisked ceremonial Japanese green tea with oat milk.', icon: '🍵', popular: false, isAvailable: true },
  { _id: 'drk-6', name: 'Peach & Citrus Iced Tea', category: 'Drink', price: 120, description: 'Brewed black tea with sweet peach and lemon slice.', icon: '🍑', popular: false, isAvailable: true },
  { _id: 'drk-7', name: 'Cold Brew on the Rocks', category: 'Drink', price: 150, description: '16-hour slow steeped single-origin coffee served chilled.', icon: '🧊', popular: false, isAvailable: true },
  { _id: 'drk-8', name: 'Mango Colada Frappe', category: 'Drink', price: 190, description: 'Blended mango crush with coconut cream & whipped vanilla.', icon: '🥭', popular: true, isAvailable: true },
];

// Export auto-seeding helper to populate MongoDB with default items when empty
export const seedInitialProductsIfEmpty = async () => {
  if (mongoose.connection.readyState === 1) {
    try {
      const count = await Product.countDocuments();
      if (count === 0) {
        await Product.insertMany(memoryProducts.map(({ _id, ...rest }) => rest));
        console.log(`[CATALOG] Seeded ${memoryProducts.length} default products to MongoDB`);
      }
    } catch (err) {
      console.warn('Product auto-seed warning:', err.message);
    }
  }
};

// GET /api/products - List all products with optional filters
router.get('/', async (req, res, next) => {
  try {
    const { category, isAvailable, search } = req.query;

    if (mongoose.connection.readyState === 1) {
      // If collection is empty, auto-seed starter products
      await seedInitialProductsIfEmpty();

      const filter = {};
      if (category && ['Dessert', 'Drink'].includes(category)) {
        filter.category = category;
      }
      if (isAvailable !== undefined) {
        filter.isAvailable = isAvailable === 'true';
      }
      if (search) {
        filter.name = { $regex: search, $options: 'i' };
      }

      const products = await Product.find(filter).sort({ category: 1, name: 1 });
      return res.status(200).json({
        success: true,
        source: 'mongodb',
        count: products.length,
        data: products,
      });
    }

    // In-memory fallback
    let list = [...memoryProducts];
    if (category && ['Dessert', 'Drink'].includes(category)) {
      list = list.filter((p) => p.category === category);
    }
    if (isAvailable !== undefined) {
      list = list.filter((p) => String(p.isAvailable) === isAvailable);
    }
    if (search) {
      list = list.filter((p) => p.name.toLowerCase().includes(search.toLowerCase()));
    }

    res.status(200).json({
      success: true,
      source: 'memory-fallback',
      count: list.length,
      data: list,
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/products - Add a new product (Admin Only)
router.post('/', verifyAdmin, async (req, res, next) => {
  try {
    const { name, category, price, description, icon, isAvailable, popular } = req.body;

    // Validation
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Product name is required and must be text.',
      });
    }

    if (!category || !['Dessert', 'Drink'].includes(category)) {
      return res.status(400).json({
        success: false,
        error: 'Product category is required. Allowed values: "Dessert" or "Drink".',
      });
    }

    if (price === undefined || typeof price !== 'number' || price < 0) {
      return res.status(400).json({
        success: false,
        error: 'Product price is required and must be a non-negative number.',
      });
    }

    if (mongoose.connection.readyState === 1) {
      const existingProduct = await Product.findOne({
        name: { $regex: new RegExp(`^${name.trim()}$`, 'i') },
      });

      if (existingProduct) {
        return res.status(409).json({
          success: false,
          error: `A product with the name "${name.trim()}" already exists.`,
        });
      }

      const newProduct = await Product.create({
        name: name.trim(),
        category,
        price,
        description: description ? description.trim() : '',
        icon: icon || (category === 'Drink' ? '🥤' : '🍰'),
        isAvailable: isAvailable !== undefined ? Boolean(isAvailable) : true,
        popular: popular !== undefined ? Boolean(popular) : false,
      });

      return res.status(201).json({
        success: true,
        source: 'mongodb',
        message: 'Product added successfully',
        data: newProduct,
      });
    }

    // In-memory addition
    const newProduct = {
      _id: `prod_${Date.now()}`,
      name: name.trim(),
      category,
      price,
      description: description ? description.trim() : '',
      icon: icon || (category === 'Drink' ? '🥤' : '🍰'),
      isAvailable: isAvailable !== undefined ? Boolean(isAvailable) : true,
      popular: popular !== undefined ? Boolean(popular) : false,
      createdAt: new Date().toISOString(),
    };

    memoryProducts.push(newProduct);

    res.status(201).json({
      success: true,
      source: 'memory-fallback',
      message: 'Product added successfully',
      data: newProduct,
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/products/seed - Seed starter products if catalog is empty (Admin Only)
router.post('/seed', verifyAdmin, async (req, res, next) => {
  try {
    if (mongoose.connection.readyState === 1) {
      const existingCount = await Product.countDocuments();
      if (existingCount > 0) {
        return res.status(200).json({
          success: true,
          message: `Database already contains ${existingCount} products. Seeding skipped.`,
        });
      }

      const inserted = await Product.insertMany(
        memoryProducts.map(({ _id, ...rest }) => rest)
      );

      return res.status(201).json({
        success: true,
        message: `Successfully seeded ${inserted.length} default products to MongoDB`,
        data: inserted,
      });
    }

    res.status(200).json({
      success: true,
      source: 'memory-fallback',
      message: `In-memory catalog contains ${memoryProducts.length} default products`,
      data: memoryProducts,
    });
  } catch (error) {
    next(error);
  }
});

// PUT /api/products/:id - Edit an existing food item (Admin Only)
router.put('/:id', verifyAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, category, price, description, icon, isAvailable, popular } = req.body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Product name is required.',
      });
    }

    if (!category || !['Dessert', 'Drink'].includes(category)) {
      return res.status(400).json({
        success: false,
        error: 'Product category must be either "Dessert" or "Drink".',
      });
    }

    if (price === undefined || typeof price !== 'number' || price < 0) {
      return res.status(400).json({
        success: false,
        error: 'Valid non-negative price is required.',
      });
    }

    if (mongoose.connection.readyState === 1) {
      const updatedProduct = await Product.findByIdAndUpdate(
        id,
        {
          name: name.trim(),
          category,
          price: Number(price),
          description: description !== undefined ? description.trim() : '',
          icon: icon || (category === 'Drink' ? '🥤' : '🍰'),
          isAvailable: isAvailable !== undefined ? Boolean(isAvailable) : true,
          popular: popular !== undefined ? Boolean(popular) : false,
        },
        { new: true, runValidators: true }
      );

      if (!updatedProduct) {
        return res.status(404).json({
          success: false,
          error: `Product with ID "${id}" was not found.`,
        });
      }

      return res.status(200).json({
        success: true,
        source: 'mongodb',
        message: 'Product updated successfully',
        data: updatedProduct,
      });
    }

    // In-memory update
    const productIndex = memoryProducts.findIndex((p) => p._id === id);
    if (productIndex === -1) {
      return res.status(404).json({
        success: false,
        error: `Product with ID "${id}" was not found in storage.`,
      });
    }

    memoryProducts[productIndex] = {
      ...memoryProducts[productIndex],
      name: name.trim(),
      category,
      price: Number(price),
      description: description !== undefined ? description.trim() : '',
      icon: icon || memoryProducts[productIndex].icon,
      isAvailable: isAvailable !== undefined ? Boolean(isAvailable) : true,
      popular: popular !== undefined ? Boolean(popular) : false,
      updatedAt: new Date().toISOString(),
    };

    res.status(200).json({
      success: true,
      source: 'memory-fallback',
      message: 'Product updated successfully (memory)',
      data: memoryProducts[productIndex],
    });
  } catch (error) {
    next(error);
  }
});

// PATCH /api/products/:id/toggle-availability - Quick toggle stock/availability (Admin Only)
router.patch('/:id/toggle-availability', verifyAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;

    if (mongoose.connection.readyState === 1) {
      const product = await Product.findById(id);
      if (!product) {
        return res.status(404).json({
          success: false,
          error: `Product with ID "${id}" was not found.`,
        });
      }

      product.isAvailable = !product.isAvailable;
      await product.save();

      return res.status(200).json({
        success: true,
        source: 'mongodb',
        message: `Product is now ${product.isAvailable ? 'available' : 'unavailable'}`,
        data: product,
      });
    }

    const product = memoryProducts.find((p) => p._id === id);
    if (!product) {
      return res.status(404).json({
        success: false,
        error: `Product with ID "${id}" was not found.`,
      });
    }

    product.isAvailable = !product.isAvailable;
    res.status(200).json({
      success: true,
      source: 'memory-fallback',
      message: `Product is now ${product.isAvailable ? 'available' : 'unavailable'}`,
      data: product,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
