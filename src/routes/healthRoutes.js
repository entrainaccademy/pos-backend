import express from 'express';
import mongoose from 'mongoose';
import { isProductionEnvironment } from '../config/db.js';

const router = express.Router();

// GET /api/health
router.get('/', (req, res) => {
  const isDbConnected = mongoose.connection.readyState === 1;
  const isProd = isProductionEnvironment();

  res.status(200).json({
    status: isDbConnected || !isProd ? 'ok' : 'degraded',
    service: 'pos-backend',
    database: isDbConnected
      ? 'connected'
      : isProd
        ? 'disconnected (production strict mode - mutations disabled)'
        : 'disconnected (memory-fallback active)',
    storageMode: isDbConnected
      ? 'mongodb-atlas'
      : isProd
        ? 'mongodb-required-unavailable'
        : 'in-memory-fallback',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

export default router;
