import express from 'express';
import mongoose from 'mongoose';
import { authenticateUser } from '../middleware/authMiddleware.js';
import { getTenantDb } from '../config/tenantDbManager.js';
import { logActivity } from '../models/ActivityLog.js';

const router = express.Router();

// Fallback in-memory tickets store (starts clean)
const memoryTickets = [];

// GET /api/support/tickets - List support tickets
router.get('/tickets', authenticateUser, async (req, res, next) => {
  try {
    const tenantId = req.user.tenantId;

    if (mongoose.connection.readyState === 1 && tenantId) {
      try {
        const tenantDb = getTenantDb(tenantId);
        const tickets = await tenantDb
          .collection('support_tickets')
          .find({})
          .sort({ createdAt: -1 })
          .toArray();

        if (tickets && tickets.length > 0) {
          return res.status(200).json({
            success: true,
            count: tickets.length,
            data: tickets,
          });
        }
      } catch (dbErr) {
        console.warn('[SUPPORT] Database read note:', dbErr.message);
      }
    }

    return res.status(200).json({
      success: true,
      count: memoryTickets.length,
      data: memoryTickets,
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/support/tickets - Submit new support ticket
router.post('/tickets', authenticateUser, async (req, res, next) => {
  try {
    const { subject, category, priority = 'Medium', description, attachment } = req.body;

    if (!subject || !subject.trim()) {
      return res.status(400).json({ success: false, error: 'Subject is required.' });
    }

    if (!description || !description.trim()) {
      return res.status(400).json({ success: false, error: 'Ticket description is required.' });
    }

    const ticketId = 'TICK-' + Math.floor(1000 + Math.random() * 9000);
    const newTicket = {
      ticketId,
      subject: subject.trim(),
      category: category || 'General Inquiry',
      priority,
      description: description.trim(),
      attachment: attachment || null,
      status: 'Open',
      submittedBy: req.user.name || 'Store User',
      userEmail: req.user.email,
      tenantId: req.user.tenantId || 'shop_main',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    if (mongoose.connection.readyState === 1 && req.user.tenantId) {
      try {
        const tenantDb = getTenantDb(req.user.tenantId);
        await tenantDb.collection('support_tickets').insertOne(newTicket);
      } catch (dbErr) {
        console.warn('[SUPPORT] Database save note:', dbErr.message);
      }
    }

    memoryTickets.unshift(newTicket);

    await logActivity(
      req,
      'SUPPORT_TICKET_CREATED',
      'Support',
      `Submitted support ticket [${ticketId}]: "${newTicket.subject}"`
    );

    return res.status(201).json({
      success: true,
      message: 'Support ticket submitted successfully. Our team will respond shortly.',
      data: newTicket,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
