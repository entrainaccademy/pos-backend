import express from 'express';
import http from 'http';
import cors from 'cors';
import compression from 'compression';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { connectDB } from './config/db.js';
import { assertJwtConfiguration } from './config/jwtConfig.js';
import { initSocketServer } from './realtime/socketServer.js';
import healthRoutes from './routes/healthRoutes.js';
import productRoutes from './routes/productRoutes.js';
import recipeRoutes from './routes/recipeRoutes.js';
import masterDataRoutes from './routes/masterDataRoutes.js';
import orderRoutes from './routes/orderRoutes.js';
import authRoutes, { initPlatformRegistry } from './routes/authRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import managerRoutes from './routes/managerRoutes.js';
import settingRoutes from './routes/settingRoutes.js';
import userRoutes from './routes/userRoutes.js';
import superAdminRoutes from './routes/superAdminRoutes.js';
import billingRoutes from './routes/billingRoutes.js';
import supportRoutes from './routes/supportRoutes.js';
import tableRoutes from './routes/tableRoutes.js';
import publicRoutes from './routes/publicRoutes.js';
import { attachTenantScope } from './middleware/tenantMiddleware.js';
import { requireProductionDatabase } from './middleware/dbSafetyMiddleware.js';
import { notFoundHandler, errorHandler } from './middleware/errorHandler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables from backend/.env (or root .env as fallback)
// Never load production credentials from .env while running under the isolated test harness (NODE_ENV=test)
if (process.env.NODE_ENV !== 'test') {
  dotenv.config({ path: path.resolve(__dirname, '../.env') });
  dotenv.config();
}

const app = express();
const PORT = process.env.PORT || 5000;

// Setup allowed client origins for CORS (supports Vercel, localhost, and custom domains)
const defaultOrigins = ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:5174'];
const clientUrls = process.env.CLIENT_URL
  ? process.env.CLIENT_URL.split(',').map((u) => u.trim().replace(/\/$/, ''))
  : defaultOrigins;

// Global Middleware
app.use(
  compression({
    threshold: 1024,
    filter: (req, res) => {
      if (req.path?.startsWith('/socket.io')) return false;
      return compression.filter(req, res);
    },
  })
);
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
app.use(express.json({ limit: '10mb' }));
app.use('/api', requireProductionDatabase);
app.use(attachTenantScope);

// API Root Index
app.get('/', (req, res) => {
  res.json({
    message: 'POS Platform Backend API',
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
app.use('/api/manager', managerRoutes);
app.use('/api/products', productRoutes);
app.use('/api/recipes', recipeRoutes);
app.use('/api/master', masterDataRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/settings', settingRoutes);
app.use('/api/users', userRoutes);
app.use('/api/superadmin', superAdminRoutes);
app.use('/api/billing', billingRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/tables', tableRoutes);
app.use('/api/public', publicRoutes);

// Serve Frontend static assets & SPA routes (/admin, /manager, /cashier, /orders) in production
const frontendDist = path.resolve(__dirname, '../../frontend/dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) {
      return next();
    }
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
}

// Error Handling Middleware
app.use(notFoundHandler);
app.use(errorHandler);

const httpServer = http.createServer(app);
initSocketServer(httpServer);

// Start Server (only if executed directly, e.g. node src/server.js, not when imported by test suites)
const isDirectExecution =
  process.argv[1] &&
  (process.argv[1].endsWith('server.js') ||
    fileURLToPath(import.meta.url) === path.resolve(process.argv[1]));

if (isDirectExecution) {
  const startServer = async () => {
    // No fallback secret exists: a missing, weak or example JWT_SECRET must stop the server before it accepts traffic
    try {
      assertJwtConfiguration();
    } catch (err) {
      console.error(`[STARTUP] ${err.message} Generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`);
      process.exit(1);
    }

    const dbConnected = await connectDB();
    if (dbConnected) {
      await initPlatformRegistry();
      console.log('[MULTI-TENANT] Platform Master initialized successfully.');
    }

    httpServer.listen(PORT, () => {
      console.log(`POS Platform backend + Socket.IO running on http://localhost:${PORT}`);
    });

    httpServer.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        const fallbackPort = Number(PORT) + 1;
        console.warn(`[WARN] Port ${PORT} is occupied or reserved by OS. Falling back to port ${fallbackPort}...`);
        httpServer.listen(fallbackPort, () => {
          console.log(`POS Platform backend + Socket.IO running on http://localhost:${fallbackPort}`);
        });
      } else {
        console.error('Server error:', err);
      }
    });
  };

  startServer();
}

export { httpServer };
export default app;
