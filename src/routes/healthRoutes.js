import express from 'express';
import mongoose from 'mongoose';

const router = express.Router();

// GET /api/health
router.get('/', (req, res) => {
  const isDbConnected = mongoose.connection.readyState === 1;

  res.status(200).json({
    status: 'ok',
    service: 'dessert-shop-pos-backend',
    database: isDbConnected ? 'connected' : 'disconnected (memory-fallback active)',
    storageMode: isDbConnected ? 'mongodb-atlas' : 'in-memory-fallback',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

export default router;
