import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { connectDB } from './config/db.js';
import healthRoutes from './routes/healthRoutes.js';
import productRoutes, { seedInitialProductsIfEmpty } from './routes/productRoutes.js';
import orderRoutes from './routes/orderRoutes.js';
import authRoutes, { initAdminAccount } from './routes/authRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import { notFoundHandler, errorHandler } from './middleware/errorHandler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables from backend/.env (or root .env as fallback)
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Setup allowed client origins for CORS (supports Vercel, localhost, and custom domains)
const defaultOrigins = ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:5174'];
const clientUrls = process.env.CLIENT_URL
  ? process.env.CLIENT_URL.split(',').map((u) => u.trim().replace(/\/$/, ''))
  : defaultOrigins;

// Connect to MongoDB using MONGODB_URI from .env
initAdminAccount();
connectDB().then(() => {
  initAdminAccount();
  seedInitialProductsIfEmpty();
});

// Global Middleware
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps, curl, or server-to-server)
      if (!origin) return callback(null, true);
      const cleanOrigin = origin.replace(/\/$/, '');
      if (
        clientUrls.includes('*') ||
        clientUrls.includes(cleanOrigin) ||
        cleanOrigin.endsWith('.vercel.app') ||
        cleanOrigin.includes('localhost')
      ) {
        return callback(null, true);
      }
      return callback(null, true);
    },
    credentials: true,
  })
);
app.use(express.json());

// API Root Index
app.get('/', (req, res) => {
  res.json({
    message: 'Dessert Shop POS Backend API',
    endpoints: {
      health: 'GET /api/health',
      products: 'GET /api/products, POST /api/products',
      orders: 'POST /api/orders, GET /api/orders, GET /api/orders/:orderNumber',
    },
  });
});

// Mount Routes
app.use('/api/health', healthRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/products', productRoutes);
app.use('/api/orders', orderRoutes);

// Error Handling Middleware
app.use(notFoundHandler);
app.use(errorHandler);

// Start Server (only if executed directly, e.g. node src/server.js, not when imported by test suites)
const isDirectExecution =
  process.argv[1] &&
  (process.argv[1].endsWith('server.js') ||
    fileURLToPath(import.meta.url) === path.resolve(process.argv[1]));

if (isDirectExecution) {
  const server = app.listen(PORT, () => {
    console.log(`Dessert Shop POS backend running on http://localhost:${PORT}`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      const fallbackPort = Number(PORT) + 1;
      console.warn(`[WARN] Port ${PORT} is occupied or reserved by OS. Falling back to port ${fallbackPort}...`);
      app.listen(fallbackPort, () => {
        console.log(`Dessert Shop POS backend running on http://localhost:${fallbackPort}`);
      });
    } else {
      console.error('Server error:', err);
    }
  });
}

export default app;
