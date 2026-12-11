# HTTP route authorization matrix (Step 8.4.5)

Generated from the live Express route table (131 non-wildcard routes), the route-source middleware chains, and the observed results of `test/security-integration.test.mjs`. **Observed** behaviour is recorded as found; it is not an endorsement of intended business permissions (those belong to Step 8.4.7).

## Routes reachable without logging in (10: 9 intentionally public + 1 disabled endpoint)

### 9 intentionally public routes

| Method | Path | Observed anonymous status | Nature |
|---|---|---|---|
| GET | `/` | 200 | Site root / static shell |
| GET | `/api/health/` | 200 | Health check (no data) |
| POST | `/api/auth/login` | 400 | Pre-authentication flow (login, activation, reset); validates its own token/credentials |
| GET | `/api/auth/activate-account/verify` | 400 | Pre-authentication flow (login, activation, reset); validates its own token/credentials |
| POST | `/api/auth/activate-account` | 400 | Pre-authentication flow (login, activation, reset); validates its own token/credentials |
| POST | `/api/auth/reset-password` | 400 | Pre-authentication flow (login, activation, reset); validates its own token/credentials |
| GET | `/api/auth/reset-password/verify` | 400 | Pre-authentication flow (login, activation, reset); validates its own token/credentials |
| POST | `/api/auth/reset-password/confirm` | 400 | Pre-authentication flow (login, activation, reset); validates its own token/credentials |
| GET | `/api/public/shops/:shopId/menu` | 200 | Public menu (approved fields only, active shops only) |

### The disabled manager-PIN endpoint (not a public feature)

| Method | Path | Observed anonymous status | Nature |
|---|---|---|---|
| POST | `/api/auth/pin-login` | 503 | Disabled manager-PIN endpoint: always refuses (503), never authenticates |

Every other route answered an anonymous request with **401** (121 of 121); none answered 2xx, and none answered with a server error. The only anonymous 5xx in the whole table is the deliberately disabled PIN login (503).

## Routes outside the table

- **Wildcard static fallback (`GET *`)**: serves the frontend shell only; it is excluded from the 131 counted routes and is not a data endpoint.
- **Unmatched paths** (`GET /api/definitely-not-a-route`, `GET /api/manager/definitely-not-a-route`): 404 anonymously, never 2xx/5xx.
- **Unsupported methods** on existing paths (`DELETE /api/auth/login`, `PUT /api/health`, `PATCH /api/auth/me`): 404, never 2xx/5xx. `POST /api/products/seed` anonymously: 401. (`TRACE` cannot be issued by the test HTTP client.)

## Per-route matrix

Columns: auth = authentication; tenant ctx = how tenant identity is established; role/permission = middleware found in the route source; roles observed = HTTP status per role for GET routes (shopadmin, admin, manager, cashier, waiter, kitchen, accountant, inventory, storekeeper, superadmin) using dummy identifiers; covered by = test files that reference the path.

| Method | Path | Class | Anonymous (observed) | Authentication | Tenant context | Role / permission middleware | Roles observed (GET only) | Referenced by |
|---|---|---|---|---|---|---|---|---|
| GET | `/` | public | 200 | none (public) | attachTenantScope (verified user/Super Admin selection) | — | — | activity-log-roles, activity-log, auth-bypass, cancellation-standalone, cancellation-transaction, credential-security, isolation, refund-authorization, refund-failure-recovery, run-tests, security-integration, session-security, tenant-context, tenant-corrections, test-e2e, test-multitenant |
| GET | `/api/health/` | public | 200 | none (public) | attachTenantScope (verified user/Super Admin selection) | — | — | security-integration, session-security, tenant-corrections, test-e2e, test-multitenant |
| POST | `/api/auth/pin-login` | public | 503 | none (public) | attachTenantScope (verified user/Super Admin selection) | — | not exercised (non-GET) | auth-bypass, security-integration, tenant-context, test-e2e |
| POST | `/api/auth/login` | public | 400 | none (public) | attachTenantScope (verified user/Super Admin selection) | — | not exercised (non-GET) | activity-log-roles, activity-log, auth-bypass, cancellation-standalone, cancellation-transaction, credential-security, isolation, refund-authorization, refund-failure-recovery, security-integration, session-security, tenant-context, tenant-corrections, test-e2e, test-multitenant |
| POST | `/api/auth/change-password` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | security-integration, session-security |
| GET | `/api/auth/me` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:200 accountant:200 inventory:200 storekeeper:200 admin:200 superadmin:200 | auth-bypass, isolation, security-integration, session-security, tenant-context, tenant-corrections, test-e2e |
| POST | `/api/auth/logout` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | auth-bypass, refund-authorization, security-integration, session-security |
| GET | `/api/auth/activate-account/verify` | public | 400 | none (public) | attachTenantScope (verified user/Super Admin selection) | — | — | security-integration |
| POST | `/api/auth/activate-account` | public | 400 | none (public) | attachTenantScope (verified user/Super Admin selection) | — | not exercised (non-GET) | credential-security, security-integration |
| POST | `/api/auth/reset-password` | public | 400 | none (public) | attachTenantScope (verified user/Super Admin selection) | — | not exercised (non-GET) | isolation, security-integration, session-security, tenant-context |
| GET | `/api/auth/reset-password/verify` | public | 400 | none (public) | attachTenantScope (verified user/Super Admin selection) | — | — | security-integration |
| POST | `/api/auth/reset-password/confirm` | public | 400 | none (public) | attachTenantScope (verified user/Super Admin selection) | — | not exercised (non-GET) | security-integration, session-security |
| GET | `/api/admin/stats` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyAdmin | shopadmin:200 manager:403 cashier:403 waiter:403 kitchen:403 accountant:403 inventory:403 storekeeper:403 admin:200 superadmin:403 | auth-bypass, test-e2e, test-multitenant |
| GET | `/api/manager/stats` | protected | 401 | yes (enforced; see observed) | attachTenantScope (verified user/Super Admin selection) | verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin', 'accountant']) | shopadmin:200 manager:200 cashier:403 waiter:403 kitchen:403 accountant:200 inventory:403 storekeeper:403 admin:200 superadmin:403 | auth-bypass, tenant-corrections, test-e2e |
| GET | `/api/manager/reports` | protected | 401 | yes (enforced; see observed) | attachTenantScope (verified user/Super Admin selection) | verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin', 'accountant']) | shopadmin:200 manager:200 cashier:403 waiter:403 kitchen:403 accountant:200 inventory:403 storekeeper:403 admin:200 superadmin:403 | test-e2e |
| GET | `/api/manager/staff` | protected | 401 | yes (enforced; see observed) | attachTenantScope (verified user/Super Admin selection) | verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']) | shopadmin:200 manager:200 cashier:403 waiter:403 kitchen:403 accountant:403 inventory:403 storekeeper:403 admin:200 superadmin:403 | auth-bypass, tenant-corrections, test-e2e |
| POST | `/api/manager/staff` | protected | 401 | yes (enforced; see observed) | attachTenantScope (verified user/Super Admin selection) | verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']) | not exercised (non-GET) | auth-bypass, tenant-corrections, test-e2e |
| PUT | `/api/manager/staff/:id` | protected | 401 | yes (enforced; see observed) | attachTenantScope (verified user/Super Admin selection) | verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']) | not exercised (non-GET) | auth-bypass, tenant-corrections, test-e2e |
| DELETE | `/api/manager/staff/:id` | protected | 401 | yes (enforced; see observed) | attachTenantScope (verified user/Super Admin selection) | verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']) | not exercised (non-GET) | auth-bypass, tenant-corrections, test-e2e |
| GET | `/api/manager/attendance` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:403 accountant:403 inventory:200 storekeeper:403 admin:200 superadmin:403 | — |
| POST | `/api/manager/attendance/clock-in` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | — |
| POST | `/api/manager/attendance/clock-out` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | — |
| GET | `/api/manager/expenses` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:403 accountant:403 inventory:200 storekeeper:403 admin:200 superadmin:403 | tenant-corrections, test-e2e |
| POST | `/api/manager/expenses` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | tenant-corrections, test-e2e |
| DELETE | `/api/manager/expenses/:id` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | tenant-corrections, test-e2e |
| GET | `/api/manager/shifts/current` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:403 accountant:403 inventory:200 storekeeper:403 admin:200 superadmin:403 | tenant-corrections, test-e2e |
| POST | `/api/manager/shifts/open` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | tenant-corrections |
| POST | `/api/manager/shifts/close` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | tenant-corrections |
| GET | `/api/manager/purchases` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:403 accountant:403 inventory:200 storekeeper:403 admin:200 superadmin:403 | tenant-corrections |
| POST | `/api/manager/purchases` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | tenant-corrections |
| PUT | `/api/manager/purchases/:id` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | tenant-corrections |
| DELETE | `/api/manager/purchases/:id` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | tenant-corrections |
| GET | `/api/manager/wastages` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:403 accountant:403 inventory:200 storekeeper:403 admin:200 superadmin:403 | tenant-corrections |
| POST | `/api/manager/wastages` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | tenant-corrections |
| POST | `/api/manager/orders/:id/cancel` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | — |
| GET | `/api/manager/notifications` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:403 accountant:403 inventory:200 storekeeper:403 admin:200 superadmin:403 | — |
| GET | `/api/manager/suppliers` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:403 accountant:403 inventory:200 storekeeper:403 admin:200 superadmin:403 | tenant-corrections |
| POST | `/api/manager/suppliers` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | tenant-corrections |
| DELETE | `/api/manager/suppliers/:id` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | tenant-corrections |
| GET | `/api/manager/purchase-returns` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:403 accountant:403 inventory:200 storekeeper:403 admin:200 superadmin:403 | — |
| POST | `/api/manager/purchase-returns` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | — |
| PATCH | `/api/manager/purchase-returns/:id/status` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | — |
| GET | `/api/manager/stock-transfers` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:403 accountant:403 inventory:200 storekeeper:403 admin:200 superadmin:403 | — |
| POST | `/api/manager/stock-transfers` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | — |
| PATCH | `/api/manager/stock-transfers/:id/status` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | verifyManager | not exercised (non-GET) | — |
| GET | `/api/products/transactions` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.STOCK_VIEW) | shopadmin:200 manager:200 cashier:403 waiter:403 kitchen:403 accountant:403 inventory:200 storekeeper:403 admin:200 superadmin:403 | tenant-context |
| GET | `/api/products/inventory` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.STOCK_VIEW) | shopadmin:200 manager:200 cashier:403 waiter:403 kitchen:403 accountant:403 inventory:200 storekeeper:403 admin:200 superadmin:403 | tenant-context, test-e2e |
| GET | `/api/products/` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | — | activity-log-roles, auth-bypass, cancellation-standalone, cancellation-transaction, isolation, refund-authorization, refund-failure-recovery, security-integration, session-security, tenant-context, tenant-corrections, test-e2e |
| POST | `/api/products/` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_CREATE) | not exercised (non-GET) | activity-log-roles, auth-bypass, cancellation-standalone, cancellation-transaction, isolation, refund-authorization, refund-failure-recovery, security-integration, session-security, tenant-context, tenant-corrections, test-e2e |
| POST | `/api/products/seed` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_CREATE) | not exercised (non-GET) | security-integration |
| PUT | `/api/products/:id` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | activity-log-roles, auth-bypass, cancellation-standalone, cancellation-transaction, isolation, refund-authorization, refund-failure-recovery, security-integration, session-security, tenant-context, tenant-corrections, test-e2e |
| DELETE | `/api/products/:id` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | activity-log-roles, auth-bypass, cancellation-standalone, cancellation-transaction, isolation, refund-authorization, refund-failure-recovery, security-integration, session-security, tenant-context, tenant-corrections, test-e2e |
| POST | `/api/products/:id/adjust-stock` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.STOCK_MANAGE) | not exercised (non-GET) | — |
| PATCH | `/api/products/:id/toggle-availability` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | — |
| GET | `/api/recipes/` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | — | tenant-context, tenant-corrections |
| GET | `/api/recipes/:id` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | shopadmin:404 manager:404 cashier:404 waiter:404 kitchen:404 accountant:404 inventory:404 storekeeper:404 admin:404 superadmin:403 | tenant-context, tenant-corrections |
| POST | `/api/recipes/` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_CREATE) | not exercised (non-GET) | tenant-context, tenant-corrections |
| PUT | `/api/recipes/:id` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | tenant-context, tenant-corrections |
| PATCH | `/api/recipes/:id/status` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | — |
| DELETE | `/api/recipes/:id` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | tenant-context, tenant-corrections |
| GET | `/api/master/all` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:200 accountant:200 inventory:200 storekeeper:200 admin:200 superadmin:403 | tenant-context, tenant-corrections |
| GET | `/api/master/categories` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:200 accountant:200 inventory:200 storekeeper:200 admin:200 superadmin:403 | tenant-context, tenant-corrections |
| POST | `/api/master/categories` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_CREATE) | not exercised (non-GET) | tenant-context, tenant-corrections |
| PATCH | `/api/master/categories/:id/status` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | — |
| DELETE | `/api/master/categories/:id` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | tenant-context, tenant-corrections |
| GET | `/api/master/units` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:200 accountant:200 inventory:200 storekeeper:200 admin:200 superadmin:403 | tenant-context, tenant-corrections |
| POST | `/api/master/units` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_CREATE) | not exercised (non-GET) | tenant-context, tenant-corrections |
| DELETE | `/api/master/units/:id` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | tenant-context, tenant-corrections |
| GET | `/api/master/brands` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:200 accountant:200 inventory:200 storekeeper:200 admin:200 superadmin:403 | tenant-context, tenant-corrections |
| POST | `/api/master/brands` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_CREATE) | not exercised (non-GET) | tenant-context, tenant-corrections |
| DELETE | `/api/master/brands/:id` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | tenant-context, tenant-corrections |
| POST | `/api/master/menus` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_CREATE) | not exercised (non-GET) | — |
| PATCH | `/api/master/menus/:id/status` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | — |
| DELETE | `/api/master/menus/:id` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | — |
| POST | `/api/master/modifiers` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_CREATE) | not exercised (non-GET) | — |
| PATCH | `/api/master/modifiers/:id/status` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | — |
| DELETE | `/api/master/modifiers/:id` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | — |
| POST | `/api/master/discounts` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_CREATE) | not exercised (non-GET) | — |
| PATCH | `/api/master/discounts/:id/status` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | — |
| DELETE | `/api/master/discounts/:id` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | — |
| PUT | `/api/master/price-book/:productId` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | requirePermission(PERMISSIONS.PRODUCTS_EDIT) | not exercised (non-GET) | — |
| POST | `/api/orders/` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | auth-bypass, cancellation-standalone, cancellation-transaction, refund-authorization, refund-failure-recovery, security-integration, tenant-corrections, test-e2e |
| GET | `/api/orders/` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | — | auth-bypass, cancellation-standalone, cancellation-transaction, refund-authorization, refund-failure-recovery, security-integration, tenant-corrections, test-e2e |
| GET | `/api/orders/:orderNumber` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | shopadmin:404 manager:404 cashier:404 waiter:404 kitchen:404 accountant:404 inventory:403 storekeeper:403 admin:404 superadmin:403 | auth-bypass, cancellation-standalone, cancellation-transaction, refund-authorization, refund-failure-recovery, security-integration, tenant-corrections, test-e2e |
| POST | `/api/orders/:id/cancel` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| POST | `/api/orders/:id/refund` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| POST | `/api/orders/:id/add-items` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| PATCH | `/api/orders/:id/status` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| POST | `/api/orders/merge` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| POST | `/api/orders/:id/settle` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| GET | `/api/settings/` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | — | activity-log-roles, auth-bypass, tenant-context, tenant-corrections, test-e2e |
| PUT | `/api/settings/` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | activity-log-roles, auth-bypass, tenant-context, tenant-corrections, test-e2e |
| GET | `/api/users/profile` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:200 accountant:200 inventory:200 storekeeper:200 admin:200 superadmin:200 | — |
| PUT | `/api/users/profile` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| GET | `/api/users/sessions` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:200 accountant:200 inventory:200 storekeeper:200 admin:200 superadmin:200 | session-security |
| POST | `/api/users/sessions/logout/:sessionId` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | session-security |
| POST | `/api/users/sessions/logout-other` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | session-security |
| POST | `/api/users/sessions/logout-all` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | session-security |
| GET | `/api/users/roles` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | requirePermission(PERMISSIONS.ROLES_VIEW) | shopadmin:200 manager:200 cashier:403 waiter:403 kitchen:403 accountant:403 inventory:403 storekeeper:403 admin:200 superadmin:200 | — |
| GET | `/api/users/` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | requirePermission(PERMISSIONS.USERS_VIEW) | — | activity-log-roles, activity-log, auth-bypass, cancellation-standalone, cancellation-transaction, credential-security, isolation, refund-authorization, refund-failure-recovery, security-integration, session-security, tenant-context, tenant-corrections, test-e2e |
| POST | `/api/users/` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | requirePermission(PERMISSIONS.USERS_MANAGE) | not exercised (non-GET) | activity-log-roles, activity-log, auth-bypass, cancellation-standalone, cancellation-transaction, credential-security, isolation, refund-authorization, refund-failure-recovery, security-integration, session-security, tenant-context, tenant-corrections, test-e2e |
| PUT | `/api/users/:id` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | requirePermission(PERMISSIONS.USERS_MANAGE) | not exercised (non-GET) | activity-log-roles, activity-log, auth-bypass, cancellation-standalone, cancellation-transaction, credential-security, isolation, refund-authorization, refund-failure-recovery, security-integration, session-security, tenant-context, tenant-corrections, test-e2e |
| PATCH | `/api/users/:id/status` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | requirePermission(PERMISSIONS.USERS_MANAGE) | not exercised (non-GET) | — |
| POST | `/api/users/:id/reset-password` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | requirePermission(PERMISSIONS.USERS_MANAGE) | not exercised (non-GET) | — |
| POST | `/api/users/:id/resend-welcome-email` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | requirePermission(PERMISSIONS.USERS_MANAGE) | not exercised (non-GET) | — |
| POST | `/api/users/:id/resend-activation-email` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | requirePermission(PERMISSIONS.USERS_MANAGE) | not exercised (non-GET) | — |
| GET | `/api/users/activity-logs` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | requirePermission(PERMISSIONS.ACTIVITY_LOGS_VIEW) | shopadmin:200 manager:403 cashier:403 waiter:403 kitchen:403 accountant:403 inventory:403 storekeeper:403 admin:200 superadmin:200 | auth-bypass, test-e2e |
| GET | `/api/superadmin/stats` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | Super Admin only (router-level guard; observed 403 for every tenant role) | shopadmin:403 manager:403 cashier:403 waiter:403 kitchen:403 accountant:403 inventory:403 storekeeper:403 admin:403 superadmin:200 | activity-log-roles, auth-bypass, isolation, tenant-context, test-multitenant |
| GET | `/api/superadmin/shops` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | Super Admin only (router-level guard; observed 403 for every tenant role) | shopadmin:403 manager:403 cashier:403 waiter:403 kitchen:403 accountant:403 inventory:403 storekeeper:403 admin:403 superadmin:200 | activity-log-roles, activity-log, credential-security, isolation, refund-authorization, security-integration, session-security, tenant-context, tenant-corrections, test-multitenant |
| POST | `/api/superadmin/shops` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | Super Admin only (router-level guard; observed 403 for every tenant role) | not exercised (non-GET) | activity-log-roles, activity-log, credential-security, isolation, refund-authorization, security-integration, session-security, tenant-context, tenant-corrections, test-multitenant |
| PUT | `/api/superadmin/shops/:id` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | Super Admin only (router-level guard; observed 403 for every tenant role) | not exercised (non-GET) | activity-log-roles, activity-log, credential-security, isolation, refund-authorization, security-integration, session-security, tenant-context, tenant-corrections, test-multitenant |
| PATCH | `/api/superadmin/shops/:id/status` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | Super Admin only (router-level guard; observed 403 for every tenant role) | not exercised (non-GET) | — |
| POST | `/api/superadmin/shops/:id/reset-admin-password` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | Super Admin only (router-level guard; observed 403 for every tenant role) | not exercised (non-GET) | — |
| POST | `/api/superadmin/shops/:id/resend-registration-email` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | Super Admin only (router-level guard; observed 403 for every tenant role) | not exercised (non-GET) | — |
| GET | `/api/superadmin/shops/:id/staff` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | Super Admin only (router-level guard; observed 403 for every tenant role) | shopadmin:403 manager:403 cashier:403 waiter:403 kitchen:403 accountant:403 inventory:403 storekeeper:403 admin:403 superadmin:404 | — |
| GET | `/api/superadmin/shops/:id/performance` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | Super Admin only (router-level guard; observed 403 for every tenant role) | shopadmin:403 manager:403 cashier:403 waiter:403 kitchen:403 accountant:403 inventory:403 storekeeper:403 admin:403 superadmin:404 | — |
| GET | `/api/billing/subscription` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:200 accountant:200 inventory:200 storekeeper:200 admin:200 superadmin:200 | — |
| POST | `/api/billing/upgrade` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| GET | `/api/billing/invoices` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:200 accountant:200 inventory:200 storekeeper:200 admin:200 superadmin:200 | — |
| GET | `/api/billing/invoices/:id/download` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | shopadmin:404 manager:404 cashier:404 waiter:404 kitchen:404 accountant:404 inventory:404 storekeeper:404 admin:404 superadmin:404 | — |
| GET | `/api/support/tickets` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | shopadmin:200 manager:200 cashier:200 waiter:200 kitchen:200 accountant:200 inventory:200 storekeeper:200 admin:200 superadmin:200 | — |
| POST | `/api/support/tickets` | protected | 401 | yes (route middleware) | attachTenantScope (verified user/Super Admin selection) | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| GET | `/api/tables/` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | — | auth-bypass, cancellation-standalone, cancellation-transaction, refund-authorization, refund-failure-recovery, security-integration, tenant-context, tenant-corrections |
| POST | `/api/tables/` | protected | 401 | yes (enforced; see observed) | requireTenantContext + attachTenantScope | verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']) | not exercised (non-GET) | auth-bypass, cancellation-standalone, cancellation-transaction, refund-authorization, refund-failure-recovery, security-integration, tenant-context, tenant-corrections |
| POST | `/api/tables/transfer` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| POST | `/api/tables/merge` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| POST | `/api/tables/unmerge` | protected | 401 | yes (route middleware) | requireTenantContext + attachTenantScope | none beyond authentication (handler-level checks may apply) | not exercised (non-GET) | — |
| PUT | `/api/tables/:id` | protected | 401 | yes (enforced; see observed) | requireTenantContext + attachTenantScope | verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']) | not exercised (non-GET) | auth-bypass, cancellation-standalone, cancellation-transaction, refund-authorization, refund-failure-recovery, security-integration, tenant-context, tenant-corrections |
| PATCH | `/api/tables/:id/toggle` | protected | 401 | yes (enforced; see observed) | requireTenantContext + attachTenantScope | verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']) | not exercised (non-GET) | — |
| DELETE | `/api/tables/:id` | protected | 401 | yes (enforced; see observed) | requireTenantContext + attachTenantScope | verifyRoles(['manager', 'admin', 'shopadmin', 'superadmin']) | not exercised (non-GET) | auth-bypass, cancellation-standalone, cancellation-transaction, refund-authorization, refund-failure-recovery, security-integration, tenant-context, tenant-corrections |
| GET | `/api/public/shops/:shopId/menu` | public | 200 | none (public) | attachTenantScope (verified user/Super Admin selection) | — | — | — |

## Every tested GET route and what each status means

A **2xx** means authorization succeeded AND a resource was returned. **401/403** means authorization was refused. **404/400** means authorization succeeded but the request used a dummy identifier, so no resource was retrieved (this is *not* a denial).

| GET route | shopadmin | manager | cashier | waiter | kitchen | accountant | inventory | storekeeper | admin | superadmin |
|---|---|---|---|---|---|---|---|---|---|---|
| `/api/auth/me` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
| `/api/admin/stats` | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 200 | 403 |
| `/api/manager/stats` | 200 | 200 | 403 | 403 | 403 | 200 | 403 | 403 | 200 | 403 |
| `/api/manager/reports` | 200 | 200 | 403 | 403 | 403 | 200 | 403 | 403 | 200 | 403 |
| `/api/manager/staff` | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 200 | 403 |
| `/api/manager/attendance` | 200 | 200 | 200 | 200 | 403 | 403 | 200 | 403 | 200 | 403 |
| `/api/manager/expenses` | 200 | 200 | 200 | 200 | 403 | 403 | 200 | 403 | 200 | 403 |
| `/api/manager/shifts/current` | 200 | 200 | 200 | 200 | 403 | 403 | 200 | 403 | 200 | 403 |
| `/api/manager/purchases` | 200 | 200 | 200 | 200 | 403 | 403 | 200 | 403 | 200 | 403 |
| `/api/manager/wastages` | 200 | 200 | 200 | 200 | 403 | 403 | 200 | 403 | 200 | 403 |
| `/api/manager/notifications` | 200 | 200 | 200 | 200 | 403 | 403 | 200 | 403 | 200 | 403 |
| `/api/manager/suppliers` | 200 | 200 | 200 | 200 | 403 | 403 | 200 | 403 | 200 | 403 |
| `/api/manager/purchase-returns` | 200 | 200 | 200 | 200 | 403 | 403 | 200 | 403 | 200 | 403 |
| `/api/manager/stock-transfers` | 200 | 200 | 200 | 200 | 403 | 403 | 200 | 403 | 200 | 403 |
| `/api/products/transactions` | 200 | 200 | 403 | 403 | 403 | 403 | 200 | 403 | 200 | 403 |
| `/api/products/inventory` | 200 | 200 | 403 | 403 | 403 | 403 | 200 | 403 | 200 | 403 |
| `/api/products` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 403 |
| `/api/recipes` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 403 |
| `/api/recipes/:id` | 404 | 404 | 404 | 404 | 404 | 404 | 404 | 404 | 404 | 403 |
| `/api/master/all` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 403 |
| `/api/master/categories` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 403 |
| `/api/master/units` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 403 |
| `/api/master/brands` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 403 |
| `/api/orders` | 200 | 200 | 200 | 200 | 200 | 200 | 403 | 403 | 200 | 403 |
| `/api/orders/:orderNumber` | 404 | 404 | 404 | 404 | 404 | 404 | 403 | 403 | 404 | 403 |
| `/api/settings` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 403 |
| `/api/users/profile` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
| `/api/users/sessions` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
| `/api/users/roles` | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 200 | 200 |
| `/api/users` | 200 | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 200 | 200 |
| `/api/users/activity-logs` | 200 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 200 | 200 |
| `/api/superadmin/stats` | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 200 |
| `/api/superadmin/shops` | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 200 |
| `/api/superadmin/shops/:id/staff` | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| `/api/superadmin/shops/:id/performance` | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 404 |
| `/api/billing/subscription` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
| `/api/billing/invoices` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
| `/api/billing/invoices/:id/download` | 404 | 404 | 404 | 404 | 404 | 404 | 404 | 404 | 404 | 404 |
| `/api/support/tickets` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
| `/api/tables` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 403 |

| Role | retrieved (2xx) | denied (401/403) | authorized, no such resource (404/400) | other |
|---|---|---|---|---|
| shopadmin | 33 | 4 | 3 | 0 |
| manager | 31 | 6 | 3 | 0 |
| cashier | 24 | 13 | 3 | 0 |
| waiter | 24 | 13 | 3 | 0 |
| kitchen | 15 | 22 | 3 | 0 |
| accountant | 17 | 20 | 3 | 0 |
| inventory | 25 | 13 | 2 | 0 |
| storekeeper | 14 | 24 | 2 | 0 |
| admin | 33 | 4 | 3 | 0 |
| superadmin | 11 | 26 | 3 | 0 |

## Order cancellation (finding F-1 and its follow-ups)

Cancellation is a POST route, so it is not part of the GET-only role observations above. Both `POST /api/orders/:id/cancel` and `POST /api/manager/orders/:id/cancel` now share one cancellation permission rule (`canCancelOrders`: administrators, managers, or an explicit cancel/refund permission; `ORDER_CANCEL_DENIED` is audited), one refund-limit policy (`services/refundPolicy.js`: configured limit honoured including 0, missing means 2500, invalid values refused) and one cancellation service (`services/orderCancellationService.js`) that performs the whole cancellation (eligibility, refund limit, inventory restoration, ledger, order status, ownership-safe table release, strict success audit) in a single MongoDB transaction. Transactions require a replica set or sharded cluster; on a standalone database the cancellation answers 503 and changes nothing. Covered by `refund-authorization` (100 checks), `refund-failure-recovery` (56), `cancellation-transaction` (62) and `cancellation-standalone` (29).

## Per-role totals and the 37-versus-38 observation

| Role | 2xx | 401/403 | other (404/400/…) | tested GET routes | 2xx+401/403 |
|---|---|---|---|---|---|
| shopadmin | 33 | 4 | 3 | 40 | 37 |
| manager | 31 | 6 | 3 | 40 | 37 |
| cashier | 24 | 13 | 3 | 40 | 37 |
| waiter | 24 | 13 | 3 | 40 | 37 |
| kitchen | 15 | 22 | 3 | 40 | 37 |
| accountant | 17 | 20 | 3 | 40 | 37 |
| inventory | 25 | 13 | 2 | 40 | 38 |
| storekeeper | 14 | 24 | 2 | 40 | 38 |
| admin | 33 | 4 | 3 | 40 | 37 |
| superadmin | 11 | 26 | 3 | 40 | 37 |

All roles were exercised on the same 40 protected GET routes, so every role has the same *tested* total. The "37 versus 38" figure compares only the **2xx + 401/403** columns; the remainder are routes that answered 404/400 because the dummy identifier does not exist. Inventory and Storekeeper have one route fewer in the "other" column because one route that answers 404/400 for the other roles answers 2xx or 403 for them:

- GET /api/orders/:orderNumber: inventory=403 storekeeper=403 cashier=404 manager=404

This is **observed** behaviour, recorded without reconciliation; whether those roles *should* reach that route is a Step 8.4.7 permission-review question.
