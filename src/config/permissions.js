/**
 * Central Permission Registry for NexPOS Platform
 */

export const PERMISSIONS = {
  // Platform & Super Admin Management
  SHOPS_VIEW: 'shops:view',
  SHOPS_CREATE: 'shops:create',
  SHOPS_MANAGE: 'shops:manage',
  PLATFORM_REPORTS: 'platform:reports',

  // User Management & RBAC (Shop Admin & Super Admin)
  USERS_VIEW: 'users:view',
  USERS_MANAGE: 'users:manage',
  ROLES_VIEW: 'roles:view',
  ROLES_ASSIGN: 'roles:assign',
  ACTIVITY_LOGS_VIEW: 'activity_logs:view',

  // Products & Menu Catalog
  PRODUCTS_VIEW: 'products:view',
  PRODUCTS_CREATE: 'products:create',
  PRODUCTS_EDIT: 'products:edit',
  PRODUCTS_DELETE: 'products:delete',
  PRICES_EDIT: 'prices:edit',

  // Inventory, Stock & Suppliers
  STOCK_VIEW: 'stock:view',
  STOCK_MANAGE: 'stock:manage',
  PURCHASES_MANAGE: 'purchases:manage',
  WASTAGE_MANAGE: 'wastage:manage',
  INVENTORY_MANAGE: 'inventory:manage',

  // Orders, Billing & POS Counter
  ORDERS_CREATE: 'orders:create',
  ORDERS_VIEW: 'orders:view',
  ORDERS_CANCEL: 'orders:cancel',
  ORDERS_REFUND_APPROVE: 'orders:refund_approve',
  DISCOUNTS_APPLY: 'discounts:apply',
  DISCOUNTS_APPROVE_LARGE: 'discounts:approve_large',

  // Specialized Roles (Waiter & Kitchen Display System)
  WAITER_ACCESS: 'waiter:access',
  ORDERS_ASSIGNED: 'orders:assigned',
  KITCHEN_ACCESS: 'kitchen:access',
  ORDERS_STATUS_UPDATE: 'orders:status_update',

  // Payments, Accounting & Invoicing
  PAYMENTS_PROCESS: 'payments:process',
  INVOICES_PRINT: 'invoices:print',
  ACCOUNTING_VIEW: 'accounting:view',
  FINANCES_MANAGE: 'finances:manage',

  // Shifts & Cash Reconciliation
  SHIFTS_MANAGE_OWN: 'shifts:manage_own',
  SHIFTS_MONITOR_ALL: 'shifts:monitor_all',

  // Staff & Operations
  STAFF_VIEW: 'staff:view',
  STAFF_MANAGE: 'staff:manage',

  // Reports
  REPORTS_OPERATIONAL: 'reports:operational',
  REPORTS_SALES: 'reports:sales',
  REPORTS_PROFIT_CONFIDENTIAL: 'reports:profit_confidential',

  // Business & Store Settings
  SETTINGS_VIEW: 'settings:view',
  SETTINGS_MANAGE: 'settings:manage',
};

// Platform-level permissions that only Super Admin can possess
export const PLATFORM_ONLY_PERMISSIONS = [
  PERMISSIONS.SHOPS_CREATE,
  PERMISSIONS.SHOPS_MANAGE,
  PERMISSIONS.PLATFORM_REPORTS,
];

// Default permission sets for each role
export const ROLE_DEFAULT_PERMISSIONS = {
  superadmin: Object.values(PERMISSIONS),

  // Shop Admin (and legacy admin alias) has all shop-level permissions
  shopadmin: Object.values(PERMISSIONS).filter((p) => !PLATFORM_ONLY_PERMISSIONS.includes(p)),
  admin: Object.values(PERMISSIONS), // keep full backward-compatibility for existing tests

  manager: [
    PERMISSIONS.PRODUCTS_VIEW,
    PERMISSIONS.PRODUCTS_CREATE,
    PERMISSIONS.PRODUCTS_EDIT,
    PERMISSIONS.STOCK_VIEW,
    PERMISSIONS.STOCK_MANAGE,
    PERMISSIONS.PURCHASES_MANAGE,
    PERMISSIONS.WASTAGE_MANAGE,
    PERMISSIONS.INVENTORY_MANAGE,
    PERMISSIONS.ORDERS_CREATE,
    PERMISSIONS.ORDERS_VIEW,
    PERMISSIONS.ORDERS_CANCEL,
    PERMISSIONS.ORDERS_REFUND_APPROVE,
    PERMISSIONS.DISCOUNTS_APPLY,
    PERMISSIONS.DISCOUNTS_APPROVE_LARGE,
    PERMISSIONS.PAYMENTS_PROCESS,
    PERMISSIONS.INVOICES_PRINT,
    PERMISSIONS.WAITER_ACCESS,
    PERMISSIONS.KITCHEN_ACCESS,
    PERMISSIONS.SHIFTS_MANAGE_OWN,
    PERMISSIONS.SHIFTS_MONITOR_ALL,
    PERMISSIONS.STAFF_VIEW,
    PERMISSIONS.STAFF_MANAGE,
    PERMISSIONS.USERS_VIEW,
    PERMISSIONS.USERS_MANAGE,
    PERMISSIONS.ROLES_VIEW,
    PERMISSIONS.REPORTS_OPERATIONAL,
    PERMISSIONS.REPORTS_SALES,
    PERMISSIONS.SETTINGS_VIEW,
  ],

  cashier: [
    PERMISSIONS.PRODUCTS_VIEW,
    PERMISSIONS.PRODUCTS_CREATE,
    PERMISSIONS.PRODUCTS_EDIT,
    PERMISSIONS.PRICES_EDIT,
    PERMISSIONS.ORDERS_CREATE,
    PERMISSIONS.ORDERS_VIEW,
    PERMISSIONS.DISCOUNTS_APPLY,
    PERMISSIONS.PAYMENTS_PROCESS,
    PERMISSIONS.INVOICES_PRINT,
    PERMISSIONS.SHIFTS_MANAGE_OWN,
    PERMISSIONS.SETTINGS_VIEW,
  ],

  waiter: [
    PERMISSIONS.WAITER_ACCESS,
    PERMISSIONS.PRODUCTS_VIEW,
    PERMISSIONS.ORDERS_CREATE,
    PERMISSIONS.ORDERS_VIEW,
    PERMISSIONS.ORDERS_ASSIGNED,
    PERMISSIONS.SETTINGS_VIEW,
  ],

  kitchen: [
    PERMISSIONS.KITCHEN_ACCESS,
    PERMISSIONS.ORDERS_VIEW,
    PERMISSIONS.ORDERS_STATUS_UPDATE,
  ],

  accountant: [
    PERMISSIONS.ACCOUNTING_VIEW,
    PERMISSIONS.FINANCES_MANAGE,
    PERMISSIONS.ORDERS_VIEW,
    PERMISSIONS.REPORTS_OPERATIONAL,
    PERMISSIONS.REPORTS_SALES,
    PERMISSIONS.REPORTS_PROFIT_CONFIDENTIAL,
    PERMISSIONS.SETTINGS_VIEW,
  ],

  inventory: [
    PERMISSIONS.INVENTORY_MANAGE,
    PERMISSIONS.STOCK_VIEW,
    PERMISSIONS.STOCK_MANAGE,
    PERMISSIONS.PURCHASES_MANAGE,
    PERMISSIONS.WASTAGE_MANAGE,
    PERMISSIONS.PRODUCTS_VIEW,
    PERMISSIONS.SETTINGS_VIEW,
  ],

  staff: [
    PERMISSIONS.PRODUCTS_VIEW,
    PERMISSIONS.SETTINGS_VIEW,
  ],
};

/**
 * Resolves effective permissions array for a given user document
 */
export function resolveUserPermissions(user) {
  if (!user) return [];
  const role = String(user.role || 'staff').toLowerCase();

  if (role === 'superadmin' || role === 'admin') {
    return Object.values(PERMISSIONS);
  }

  if (role === 'shopadmin') {
    return Object.values(PERMISSIONS).filter((p) => !PLATFORM_ONLY_PERMISSIONS.includes(p));
  }

  const basePermissions = new Set(ROLE_DEFAULT_PERMISSIONS[role] || []);

  // Handle array-based permission lists
  if (Array.isArray(user.permissions)) {
    user.permissions.forEach((p) => {
      if (
        p === PERMISSIONS.USERS_MANAGE ||
        p === PERMISSIONS.ROLES_ASSIGN ||
        p === PERMISSIONS.SETTINGS_MANAGE ||
        PLATFORM_ONLY_PERMISSIONS.includes(p)
      ) {
        return;
      }
      basePermissions.add(p);
    });
    return Array.from(basePermissions);
  }

  // Map legacy/custom boolean permissions from user.permissions subdocument
  const custom = user.permissions || {};

  if (custom.canEditPrices) {
    basePermissions.add(PERMISSIONS.PRICES_EDIT);
  } else if (custom.canEditPrices === false) {
    basePermissions.delete(PERMISSIONS.PRICES_EDIT);
  }

  if (custom.canManageExpenses) {
    basePermissions.add(PERMISSIONS.WASTAGE_MANAGE);
    basePermissions.add(PERMISSIONS.PURCHASES_MANAGE);
  }

  if (custom.canApproveRefunds) {
    basePermissions.add(PERMISSIONS.ORDERS_REFUND_APPROVE);
    basePermissions.add(PERMISSIONS.ORDERS_CANCEL);
  } else if (custom.canApproveRefunds === false) {
    basePermissions.delete(PERMISSIONS.ORDERS_REFUND_APPROVE);
    basePermissions.delete(PERMISSIONS.ORDERS_CANCEL);
  }

  if (custom.canManageStaff) {
    basePermissions.add(PERMISSIONS.STAFF_MANAGE);
  } else if (custom.canManageStaff === false) {
    basePermissions.delete(PERMISSIONS.STAFF_MANAGE);
  }

  if (custom.canViewReports) {
    basePermissions.add(PERMISSIONS.REPORTS_OPERATIONAL);
    basePermissions.add(PERMISSIONS.REPORTS_SALES);
  } else if (custom.canViewReports === false) {
    basePermissions.delete(PERMISSIONS.REPORTS_OPERATIONAL);
    basePermissions.delete(PERMISSIONS.REPORTS_SALES);
  }

  if (custom.canEditSettings) {
    basePermissions.add(PERMISSIONS.SETTINGS_MANAGE);
  } else {
    // Non-admin can never have settings manage unless explicitly super admin
    basePermissions.delete(PERMISSIONS.SETTINGS_MANAGE);
  }

  // Explicit array of permission keys if provided
  if (Array.isArray(custom.permissionList)) {
    custom.permissionList.forEach((p) => {
      // Non-admins cannot be granted users:manage or settings:manage
      if (role !== 'admin' && (p === PERMISSIONS.USERS_MANAGE || p === PERMISSIONS.ROLES_ASSIGN || p === PERMISSIONS.SETTINGS_MANAGE)) {
        return;
      }
      basePermissions.add(p);
    });
  }

  return Array.from(basePermissions);
}
