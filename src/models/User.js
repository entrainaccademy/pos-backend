import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import { createTenantModelProxy, getMasterModel } from '../config/tenantDbManager.js';

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
      default: 'Store User',
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
    },
    password: {
      type: String,
      required: [true, 'Password hash is required'],
    },
    role: {
      type: String,
      enum: [
        'superadmin',
        'shopadmin',
        'admin',
        'manager',
        'cashier',
        'waiter',
        'kitchen',
        'accountant',
        'inventory',
        'storekeeper',
        'staff',
      ],
      default: 'cashier',
      index: true,
    },
    tenantId: {
      type: String,
      default: null, // null for platform superadmin, string (e.g. 'labanwala') for tenant accounts
      index: true,
    },
    databaseName: {
      type: String,
      default: null, // e.g. 'tenant_labanwala'
    },
    shopName: {
      type: String,
      default: '',
      trim: true,
    },
    phone: {
      type: String,
      default: '',
      trim: true,
    },
    jobRole: {
      type: String,
      default: 'Staff',
      trim: true,
    },
    branch: {
      type: String,
      default: 'Main Branch',
      trim: true,
    },
    status: {
      type: String,
      enum: ['active', 'inactive', 'pending_activation'],
      default: 'active',
    },
    activationTokenHash: {
      type: String,
      default: null,
      index: true,
    },
    activationTokenExpiresAt: {
      type: Date,
      default: null,
    },
    activationTokenUsedAt: {
      type: Date,
      default: null,
    },
    activatedAt: {
      type: Date,
      default: null,
    },
    resetTokenHash: {
      type: String,
      default: null,
      index: true,
    },
    resetTokenExpiresAt: {
      type: Date,
      default: null,
    },
    resetTokenUsedAt: {
      type: Date,
      default: null,
    },
    lastResetEmailSentAt: {
      type: Date,
      default: null,
    },
    passwordUpdatedAt: {
      type: Date,
      default: null,
    },
    welcomeEmailStatus: {
      type: String,
      enum: ['none', 'pending', 'sent', 'failed'],
      default: 'none',
    },
    welcomeEmailSentAt: {
      type: Date,
      default: null,
    },
    activationEmailStatus: {
      type: String,
      enum: ['none', 'pending', 'sent', 'failed'],
      default: 'none',
    },
    activationEmailSentAt: {
      type: Date,
      default: null,
    },
    lastEmailError: {
      type: String,
      default: '',
    },
    emailAttempts: {
      type: Number,
      default: 0,
    },
    lastOnboardingEmailSentAt: {
      type: Date,
      default: null,
    },
    salary: {
      type: Number,
      default: 0,
    },
    joiningDate: {
      type: Date,
      default: Date.now,
    },
    permissions: {
      canManageExpenses: { type: Boolean, default: true },
      canEditPrices: { type: Boolean, default: true },
      canApproveRefunds: { type: Boolean, default: true },
      canManageStaff: { type: Boolean, default: true },
      canViewReports: { type: Boolean, default: true },
      canEditSettings: { type: Boolean, default: false },
      maxRefundLimit: { type: Number, default: 2000 },
      maxDiscountLimit: { type: Number, default: 20 },
    },
    lastLogin: {
      type: Date,
      default: null,
    },
    avatar: {
      type: String,
      default: '',
    },
    activeSessions: [
      {
        sessionId: { type: String, required: true },
        device: { type: String, default: 'Desktop' },
        browser: { type: String, default: 'Chrome' },
        os: { type: String, default: 'Windows' },
        ip: { type: String, default: '127.0.0.1' },
        location: { type: String, default: 'Main Office' },
        lastActive: { type: Date, default: Date.now },
        loginDate: { type: Date, default: Date.now },
      },
    ],
    loginHistory: [
      {
        timestamp: { type: Date, default: Date.now },
        ip: { type: String, default: '127.0.0.1' },
        userAgent: { type: String, default: '' },
        status: { type: String, default: 'success' },
      },
    ],
  },
  {
    timestamps: true,
  }
);

userSchema.methods.comparePassword = async function (candidatePassword) {
  return bcrypt.compare(candidatePassword, this.password);
};

userSchema.statics.hashPassword = async function (plainPassword) {
  const salt = await bcrypt.genSalt(10);
  return bcrypt.hash(plainPassword, salt);
};

userSchema.index({ tenantId: 1, role: 1, status: 1 });
userSchema.index({ email: 1 }, { unique: true });

// In-memory users store: ONLY Platform Super Admin, NO demo tenant accounts
export const memoryUsers = [
  {
    _id: 'usr_super_1',
    name: 'Platform Super Admin',
    email: process.env.SUPER_ADMIN_EMAIL || 'superadmin@posplatform.com',
    password: bcrypt.hashSync(process.env.SUPER_ADMIN_INITIAL_PASSWORD || 'PlatformMaster@2026', 10),
    role: 'superadmin',
    tenantId: null, // Global platform scope
    databaseName: 'platform_master',
    phone: '+91 99999 00000',
    jobRole: 'Platform Owner',
    branch: 'Platform Head Office',
    status: 'active',
    salary: 0,
    permissions: {},
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    lastLogin: new Date(),
    avatar: '',
    activeSessions: [],
    loginHistory: [],
  },
];

export { userSchema };
export const MasterUser = getMasterModel('User', userSchema);
const User = createTenantModelProxy('User', userSchema);
export default User;
