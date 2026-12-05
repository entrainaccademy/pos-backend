import express from 'express';
import mongoose from 'mongoose';
import Shop, { memoryShops } from '../models/Shop.js';
import { authenticateUser } from '../middleware/authMiddleware.js';
import { logActivity } from '../models/ActivityLog.js';

const router = express.Router();

const SAMPLE_INVOICES = [];

const AVAILABLE_PLANS = [
  {
    id: 'starter',
    name: 'Starter',
    price: 29,
    period: 'month',
    description: 'Perfect for small cafes and quick single-register counters.',
    features: [
      'Up to 2 POS Counter registers',
      'Up to 500 catalog items',
      'Standard sales receipts & reports',
      'Cash & Card payment methods',
      'Email support (24-48h SLA)',
    ],
    popular: false,
  },
  {
    id: 'professional',
    name: 'Professional',
    price: 59,
    period: 'month',
    description: 'Complete ERP & POS suite for growing restaurants and retail stores.',
    features: [
      'Unlimited POS registers & cashiers',
      'Full inventory & recipe tracking',
      'Purchase orders & stock transfers',
      'AI Menu parsing & smart insights',
      'Staff clock-in & role permissions',
      'Priority support (under 2h SLA)',
    ],
    popular: true,
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    price: 149,
    period: 'month',
    description: 'Advanced multi-branch chain management with custom integrations.',
    features: [
      'Multi-store central dashboard',
      'Custom ERP integrations & Webhooks',
      'Advanced audit trail & security compliance',
      'Dedicated account manager',
      '24/7 Phone & instant chat support',
    ],
    popular: false,
  },
];

// GET /api/billing/subscription - Subscription & plan details
router.get('/subscription', authenticateUser, async (req, res, next) => {
  try {
    const tenantId = req.user.tenantId;
    let shop = null;

    if (mongoose.connection.readyState === 1 && tenantId) {
      shop = await Shop.findOne({ shopId: tenantId }).lean();
    }
    if (!shop && tenantId) {
      shop = memoryShops.find((s) => s.shopId === tenantId);
    }

    const currentPlanName = shop?.plan || 'Professional';
    const currentPlanObj = AVAILABLE_PLANS.find(
      (p) => p.name.toLowerCase() === currentPlanName.toLowerCase()
    ) || AVAILABLE_PLANS[1];

    res.status(200).json({
      success: true,
      subscription: {
        shopId: tenantId || 'shop_main',
        shopName: shop?.name || req.user.shopName || 'NexPOS Store',
        plan: currentPlanName,
        planDetails: currentPlanObj,
        status: 'Active',
        isTrial: false,
        trialDaysRemaining: 0,
        startDate: '2026-01-01',
        expiryDate: '2027-01-01',
        nextBillingDate: '2026-04-01',
        amount: currentPlanObj.price,
        currency: 'USD',
        billingCycle: 'Monthly',
        paymentMethod: 'Mastercard ending in 4242',
        autoRenew: true,
      },
      availablePlans: AVAILABLE_PLANS,
      invoices: SAMPLE_INVOICES,
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/billing/upgrade - Upgrade or change subscription plan
router.post('/upgrade', authenticateUser, async (req, res, next) => {
  try {
    const { plan } = req.body;
    const tenantId = req.user.tenantId;

    if (!plan) {
      return res.status(400).json({ success: false, error: 'Target plan name is required.' });
    }

    const selectedPlan = AVAILABLE_PLANS.find(
      (p) => p.name.toLowerCase() === plan.toLowerCase() || p.id.toLowerCase() === plan.toLowerCase()
    );

    if (!selectedPlan) {
      return res.status(400).json({ success: false, error: 'Invalid plan selected.' });
    }

    if (mongoose.connection.readyState === 1 && tenantId) {
      await Shop.updateOne({ shopId: tenantId }, { $set: { plan: selectedPlan.name } });
    }
    const memShop = memoryShops.find((s) => s.shopId === tenantId);
    if (memShop) {
      memShop.plan = selectedPlan.name;
    }

    await logActivity(
      req,
      'SUBSCRIPTION_UPGRADE',
      'Billing',
      `Upgraded subscription plan to ${selectedPlan.name} for shop [${tenantId}]`
    );

    res.status(200).json({
      success: true,
      message: `Your subscription has been successfully updated to the ${selectedPlan.name} plan.`,
      plan: selectedPlan.name,
      planDetails: selectedPlan,
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/billing/invoices - Invoice history list
router.get('/invoices', authenticateUser, async (req, res, next) => {
  try {
    res.status(200).json({
      success: true,
      count: SAMPLE_INVOICES.length,
      data: SAMPLE_INVOICES,
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/billing/invoices/:id/download - Download invoice PDF representation
router.get('/invoices/:id/download', authenticateUser, (req, res) => {
  const { id } = req.params;
  const invoice = SAMPLE_INVOICES.find((i) => i.id === id);
  if (!invoice) {
    return res.status(404).json({ success: false, error: 'Invoice not found.' });
  }
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="${invoice.id}.json"`);
  res.send(JSON.stringify(invoice, null, 2));
});

export default router;
