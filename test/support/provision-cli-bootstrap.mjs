// Test-only preload for running the REAL provisioning command (src/scripts/provisionSuperAdmin.js) as a separate process.
// The isolation guard refuses to start if MONGODB_URI is present, so the guard is installed first and the URI is then set
// to the one isolated mongod the test runner created (the guard still blocks every other database and all other network).
import './isolation.mjs';

process.env.MONGODB_URI = process.env.POS_TEST_MONGO_URI;
