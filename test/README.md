# Isolated test harness

`npm test` runs three suites, each against its own throw-away MongoDB and its own temporary cache/backup folders.
It never reads `.env`, never uses production credentials and cannot reach any database or network except the
temporary instance it creates.

| Suite | File |
|---|---|
| Isolation and tenant isolation | `test/isolation.test.mjs` |
| E2E (auth, RBAC, orders, billing, inventory, KOT, staff, settings) | `test-e2e.mjs` |
| Multi-tenant and super admin | `test-multitenant.mjs` |

## First-time setup

`mongodb-memory-server` needs a `mongod` binary. The test run deliberately never downloads one
(`MONGOMS_RUNTIME_DOWNLOAD=false`). Install it once with `npm install` (the package postinstall downloads it) or
`npm rebuild mongodb-memory-server`.

## How isolation works

1. **Runner (`test/run-tests.mjs`)** creates `<os temp>/pos-test-<id>-*/{data,backups,mongo}`, starts a `mongod` bound to
   `127.0.0.1` with its data directory in that folder, and spawns each suite with an environment built from scratch
   (only what Node needs to start, plus generated test values: random `JWT_SECRET`, admin/super-admin passwords,
   manager PIN; empty email key; **no `MONGODB_URI`**). The parent environment is not inherited.
2. **Guard (`test/support/isolation.mjs`)** is the first import of every suite and runs before any `src/` module:
   - refuses to run unless `NODE_ENV=test` and every runner variable is present and sane;
   - rejects the known fallback/example JWT secrets;
   - **database allow-list:** patches `mongoose.Connection#openUri` and `MongoClient#connect` so only
     `mongodb://127.0.0.1:<runner port>` (no SRV, no credentials, single host) can be opened;
   - **network allow-list:** patches `net.Socket#connect` and `fetch` so every outbound connection is blocked unless it
     is loopback to the runner's mongod port or the suites' app ports. This covers HTTP, HTTPS, raw TCP and TLS;
   - records every blocked attempt; suites assert none came from the application.
3. **Harness (`test/support/harness.mjs`)** connects to the runner's instance, verifies its identity through the
   server's own data directory (`getCmdLineOpts`), routes all outgoing email to an in-memory outbox
   (`setCustomEmailTransport`), runs the platform/default-tenant migration and seeds the legacy fixtures.
4. **Fixtures (`test/support/fixtures.mjs`)** hold the 18 legacy menu items and prices, 6 tables and the legacy
   manager/cashier logins the E2E script was written against, created through the real API.
5. After the suites, the runner hashes the real `backend/data` and `backend/backups` folders (before and after) and
   fails the run if anything changed.

Running a suite directly (`node test-e2e.mjs`) is refused by the guard.

## Application changes made for isolation (all inert in production)

| File | Change | Why |
|---|---|---|
| `src/config/paths.js` (new) | `getDataDir()` / `getBackupDir()`. Default is unchanged (`backend/data`, `backend/backups`); `POS_DATA_DIR` / `POS_BACKUP_DIR` may override. Under `NODE_ENV=test` the override is mandatory and must be inside the OS temp folder and outside the project. | Cache and backup locations were hard-coded relative to the source tree. |
| `src/routes/orderRoutes.js` | `DATA_DIR = getDataDir()` | Orders cache path |
| `src/models/Recipe.js` | `DATA_DIR = getDataDir()` | Recipes cache path |
| `src/models/InventoryTransaction.js` | `DATA_DIR = getDataDir()` | Inventory transaction cache path |
| `src/scripts/migrateMultiTenant.js` | Backup dir from `getBackupDir()`; `.env` loaded only when `NODE_ENV !== 'test'` | Migration backups must not land in `backend/backups`; no production credentials in tests |
| `src/server.js` | `.env` loaded only when `NODE_ENV !== 'test'` | Production credentials must never be loaded by tests |
| `package.json` | `test` script runs the runner; adds `mongodb-memory-server` as a devDependency | Standard test command |

No route, model schema, billing, inventory-deduction, KOT-numbering or tenant-scoping logic was changed.

## Frontend smoke test (manual, reproducible procedure)

The browser smoke test is not part of `npm test` (the frontend repository has no test runner and
`puppeteer-core` is deliberately not a dependency). It was run for Step 8.4.2 as follows. It uses only synthetic
accounts, a temporary database and loopback networking. Never point it at a real deployment or a real `.env`.

**1. Isolated backend.** Start the backend exactly as the test runner does: a temporary `mongod` on `127.0.0.1`, a
scrubbed environment (`NODE_ENV=test`, generated `JWT_SECRET` and passwords, temp cache/backup folders, empty email
key), `test/support/isolation.mjs` loaded first, then `prepareIsolatedRun()` and
`seedLegacyFixtures()` from `test/support/harness.mjs`, listening on `127.0.0.1:5005`
(`POS_TEST_APP_PORTS=5005`). Create one synthetic waiter and one kitchen user through the API. All passwords are
random or the public test fixtures in `test/support/fixtures.mjs`.

**2. Frontend bundle.** Build the production bundle with the API address set at build time and a scratch output folder,
so the repository `.env` and `dist/` are not used:
`VITE_API_BASE_URL=http://localhost:5005/api npx vite build --outDir <scratch>/dist --emptyOutDir`.
Serve that folder with any static file server on `localhost:5180`.

**3. Browser.** Launch Chrome headless through `puppeteer-core`. Create a **separate browser context per scenario**
(one shared profile leaks tokens between portals and produces false failures). Intercept every request to the API
and record its `Authorization` header and path.

**4. Scenarios** (all must pass):

| Group | Check |
|---|---|
| A. Sessions, per portal (admin, manager, cashier, waiter, kitchen) | Log in through the API, place the token in `localStorage`, open the portal: it renders (page text present), no uncaught page errors, every API request carries only that user's token, no `/auth/pin-login` request, and the session survives a reload. |
| B. UI login | Open `/login`, fill the email and password fields, press **Sign In**: a portal token appears in storage and the app navigates to the portal. |
| C. Network interruption | (1) Signed out with the API aborted: no token is created, the app stays on the login screen, no PIN or demo request is made. (2) Signed in, then reload with the API aborted: the user's own token is kept, no other token appears, requests carry only that token. |
| D. Legacy token in storage | Put a former demo token in `localStorage` and open a portal: the API answers `401` on `/auth/me` and the app clears the token and returns to `/login`. |

**5. Manager PIN modal.** It is not mounted anywhere in the app, so render it in isolation (for example with `esbuild`
plus `react-dom/server`, defining `import.meta.env`) and confirm: the disabled notice is present, there is no keypad or
Unlock button, no default-PIN hint, the email/password sign-in button is present, and a closed modal renders nothing.

**6. Clean up.** Stop the processes you started (by PID), remove the temporary run folder, and confirm no `mongod`
process, no `pos-test-*` folder and no listener on ports 5005 and 5180 remain.

Last recorded result (Step 8.4.2): 44 passed, 0 failed.

## Requirements recorded for Step 8.4.5 (not yet implemented)

- Authentication tests over the real WebSocket transport (the current Socket.IO checks use long-polling).
- Socket.IO reconnection and session-recovery tests.
- Authentication coverage for all 11 roles.
- Smoke-test coverage for all eight portals.
- Expired, revoked and deactivated session behaviour.
- Network interruption and recovery regression.
- Full billing, KOT and inventory regression.

## Realtime authorization: cadence and limitations (Step 8.4.1)

- A WebSocket handshake verifies the live user, the registered shop and its current status. In production it is refused when
  the database is unreachable.
- One shared sweep (`POS_REALTIME_SWEEP_MS`, default 10 s) re-checks the status of every shop that has a connected socket
  with a single batched query per tick. It disconnects sockets of shops that are not exactly `active`, disconnects every
  socket (and suppresses tenant events) when the database is unreachable in production, and fails closed when the query
  errors. The timer exists only while an authenticated socket is connected.
- The 10 s interval is the **scheduled cadence plus query and scheduling time**, not a guaranteed maximum. The shop query has no
  timeout and no stall watchdog: a slow database delays revalidation for the length of the stall (verified with injected
  blocking). Overlapping sweeps are prevented.
- The sweep checks shop status and database availability only. It does not yet check individual user status, session
  revocation, token expiry, logout or password change for already-connected sockets.
- Single instance only. There is no push-based cross-instance invalidation.

## Recorded requirements (not yet implemented)

**Step 8.4.3 (implementation requirements)**
- Existing-socket authorization must account for individual live-user status, session revocation and token expiry.
- Deleted and deactivated users must lose existing realtime access within a defined, bounded authorization window.
- Logout and password-change invalidation must apply to existing realtime sessions.
- Database failures and stalled authorization checks must fail closed (query timeouts and a stall watchdog).
- Keep batched or shared revalidation where practical.

**Step 8.4.5 (verification):** actual WebSocket and polling transport tests, reconnection, session recovery and
existing-connection revocation tests, all 11 roles, all eight portals, expired/revoked/deactivated sessions, network
interruption and recovery, full billing/KOT/inventory regression.

**Step 8.4.7 (proposed, needs approval):** role permissions and sensitive-field protection: product cost visibility, recipe
preparation versus recipe cost, role-based projections, the 27 `verifyManager` routes, operational settings exposure, a full
endpoint-to-role matrix. Cashier, waiter and kitchen receive no cost data by default.

**Step 8.6:** public menu aggregate response size, pagination and rate limiting; unsafe regex searches.
**Step 8.8:** health endpoint liveness/readiness review; audit-failure monitoring.

**Deployment and data requirements (read-only, separate approval for any change):**
1. Assess historical shifts in non-default shops that may carry an incorrect `tenantId` (count per tenant database).
2. Verify production tenant identifiers match the accepted format (3-64 chars of `a-z 0-9 _ -`).
3. Verify every production shop has an explicit status of exactly `active` or `inactive`.
4. Verify registered shops and tenant databases are consistent.
5. Any historical record correction needs separate approval.
6. Single-instance deployment limitation; shared invalidation is required before multi-instance deployment.
