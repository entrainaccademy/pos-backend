import mongoose from 'mongoose';
import { isProductionEnvironment } from '../config/db.js';

const SAFE_READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Production MongoDB Safety Guard:
 * Ensures production business-data mutations cannot silently succeed against
 * ephemeral in-memory fallback stores when MongoDB is disconnected.
 * Preserves local development and isolated offline test fallback behavior.
 */
export const requireProductionDatabase = (req, res, next) => {
  if (!isProductionEnvironment()) {
    return next();
  }

  if (mongoose.connection.readyState === 1) {
    return next();
  }

  if (SAFE_READ_METHODS.has(req.method)) {
    return next();
  }

  return res.status(503).json({
    success: false,
    code: 'DATABASE_UNAVAILABLE',
    error: 'Database connection is unavailable. Data modifications cannot be processed in production without MongoDB.',
  });
};
