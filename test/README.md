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
