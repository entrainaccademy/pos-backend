import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import Admin from '../models/Admin.js';
import { verifyAdmin } from '../middleware/authMiddleware.js';

const router = express.Router();

// Fallback in-memory admin store
let memoryAdmin = null;

export const initAdminAccount = async () => {
  const adminEmail = (process.env.ADMIN_EMAIL || 'labanadmin@gmail.com').toLowerCase().trim();
  const initialPassword = process.env.ADMIN_INITIAL_PASSWORD || 'LabanAdmin@2026';

  try {
    const hashedPassword = await bcrypt.hash(initialPassword, 10);

    // Initialize in-memory admin fallback
    memoryAdmin = {
      _id: 'admin_root',
      email: adminEmail,
      password: hashedPassword,
      role: 'admin',
    };

    // If MongoDB is connected, ensure admin exists in database
    if (mongoose.connection.readyState === 1) {
      const existing = await Admin.findOne({ email: adminEmail });
      if (!existing) {
        await Admin.create({
          email: adminEmail,
          password: hashedPassword,
          role: 'admin',
        });
        console.log(`[AUTH] Admin account initialized in MongoDB for ${adminEmail}`);
      } else {
        // Synchronize password with current environment variable if changed
        const isMatch = await bcrypt.compare(initialPassword, existing.password);
        if (!isMatch) {
          existing.password = hashedPassword;
          await existing.save();
          console.log(`[AUTH] Admin password updated in MongoDB from environment for ${adminEmail}`);
        }
      }
    }
  } catch (err) {
    console.warn('Admin account initialization warning:', err.message);
  }
};

// Re-run admin initialization as soon as MongoDB connection opens or reconnects
mongoose.connection.on('connected', () => {
  initAdminAccount();
});

// POST /api/auth/pin-login - Quick counter manager unlock with 4-digit PIN
router.post('/pin-login', async (req, res, next) => {
  try {
    const { pin } = req.body;
    const defaultPin = process.env.MANAGER_PIN || '1234';

    if (!pin || String(pin).trim() !== String(defaultPin).trim()) {
      return res.status(401).json({
        success: false,
        error: 'Invalid 4-digit Manager PIN. Default PIN is 1234.',
      });
    }

    const jwtSecret = process.env.JWT_SECRET || 'laban_pos_fallback_jwt_secret';
    const token = jwt.sign(
      {
        id: 'manager_counter',
        email: 'counter@thelabanwala.pos',
        role: 'admin',
      },
      jwtSecret,
      { expiresIn: '24h' }
    );

    res.status(200).json({
      success: true,
      message: 'Manager PIN verified successfully',
      token,
      admin: {
        email: 'counter@thelabanwala.pos',
        role: 'admin',
        name: 'Counter Manager',
      },
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/auth/login
router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Please provide both email and password.',
      });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const defaultAdminEmail = (process.env.ADMIN_EMAIL || 'labanadmin@gmail.com').toLowerCase().trim();
    const defaultAdminPassword = process.env.ADMIN_INITIAL_PASSWORD || 'LabanAdmin@2026';

    let adminRecord = null;

    if (mongoose.connection.readyState === 1) {
      adminRecord = await Admin.findOne({ email: normalizedEmail });

      // Auto-seed: If MongoDB is connected but the admin record wasn't seeded yet
      if (!adminRecord && normalizedEmail === defaultAdminEmail) {
        const hashedPassword = await bcrypt.hash(defaultAdminPassword, 10);
        adminRecord = await Admin.create({
          email: normalizedEmail,
          password: hashedPassword,
          role: 'admin',
        });
        console.log(`[AUTH] Admin account auto-created in MongoDB on first login: ${normalizedEmail}`);
      }
    } else {
      if (memoryAdmin && memoryAdmin.email === normalizedEmail) {
        adminRecord = memoryAdmin;
      }
    }

    // Fallback to in-memory admin if database record wasn't found
    if (!adminRecord && memoryAdmin && memoryAdmin.email === normalizedEmail) {
      adminRecord = memoryAdmin;
    }

    if (!adminRecord) {
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password.',
      });
    }

    // Verify hashed password
    let isMatch = await bcrypt.compare(password, adminRecord.password);

    // If password mismatch, but matches environment variable for the default admin, auto-sync and allow
    if (!isMatch && normalizedEmail === defaultAdminEmail && password === defaultAdminPassword) {
      const newHash = await bcrypt.hash(defaultAdminPassword, 10);
      if (mongoose.connection.readyState === 1 && typeof adminRecord.save === 'function') {
        adminRecord.password = newHash;
        await adminRecord.save();
        console.log(`[AUTH] Admin password re-synchronized with environment for ${normalizedEmail}`);
      } else if (memoryAdmin) {
        memoryAdmin.password = newHash;
      }
      isMatch = true;
    }

    if (!isMatch) {
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password.',
      });
    }

    // Generate JWT Token
    const jwtSecret = process.env.JWT_SECRET || 'laban_pos_fallback_jwt_secret';
    const token = jwt.sign(
      {
        id: adminRecord._id,
        email: adminRecord.email,
        role: adminRecord.role || 'admin',
      },
      jwtSecret,
      { expiresIn: '24h' }
    );

    res.status(200).json({
      success: true,
      message: 'Admin login successful',
      token,
      admin: {
        email: adminRecord.email,
        role: adminRecord.role || 'admin',
      },
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/auth/me - Verify session
router.get('/me', verifyAdmin, (req, res) => {
  res.status(200).json({
    success: true,
    admin: req.admin,
  });
});

export default router;
