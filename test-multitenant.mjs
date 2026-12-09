// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './test/support/harness.mjs';
import app from './src/server.js';

const TEST_PORT = 5006;
const BASE_URL = `http://localhost:${TEST_PORT}/api`;

async function runMultiTenantVerification() {
  console.log('\n======================================================');
  console.log('🧪 RUNNING MULTI-TENANT & SUPER ADMIN E2E TEST SUITE');
  console.log('======================================================\n');

  await prepareIsolatedRun();
  const server = app.listen(TEST_PORT, () => {
    console.log(`Test server running on port ${TEST_PORT}`);
  });
  await new Promise((resolve) => server.once('listening', resolve));

  let allPassed = true;
  const assert = (condition, message) => {
    if (condition) {
      console.log(`  ✓ PASS: ${message}`);
    } else {
      console.error(`  ✗ FAIL: ${message}`);
      allPassed = false;
    }
  };

  try {
    // 1. Health check
    console.log('[1] Checking GET /api/health...');
    const healthRes = await fetch(`${BASE_URL}/health`);
    assert(healthRes.status === 200, 'Health endpoint responds with HTTP 200');

    // 2. Super Admin Login
    console.log('\n[2] Checking Super Admin Login with Platform Credentials...');
    const superEmail = process.env.SUPER_ADMIN_EMAIL || 'superadmin@posplatform.com';
    const superPass = process.env.SUPER_ADMIN_INITIAL_PASSWORD || 'PlatformMaster@2026';

    const badSuperLogin = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: superEmail, password: 'WrongPassword@999' }),
    });
    assert(badSuperLogin.status === 401, 'Bad superadmin password correctly rejected with HTTP 401');

    const superLoginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: superEmail, password: superPass }),
    });
    assert(superLoginRes.status === 200, `Super Admin logged in successfully (${superEmail})`);
    const superLoginData = await superLoginRes.json();
    assert(superLoginData.role === 'superadmin', 'User role is "superadmin"');
    assert(!!superLoginData.token, 'Received valid JWT token for Super Admin');
    const superToken = superLoginData.token;

    // 3. Super Admin Protected Stats
    console.log('\n[3] Checking GET /api/superadmin/stats...');
    const statsRes = await fetch(`${BASE_URL}/superadmin/stats`, {
      headers: { Authorization: `Bearer ${superToken}` },
    });
    assert(statsRes.status === 200, 'Super Admin stats endpoint returns HTTP 200');
    const statsData = await statsRes.json();
    assert(statsData.data.totalShops >= 1, `Total registered shops count >= 1 (found ${statsData.data.totalShops})`);
    console.log('    Platform Stats:', statsData.data);

    // 4. Super Admin List Shops
    console.log('\n[4] Checking GET /api/superadmin/shops...');
    const shopsRes = await fetch(`${BASE_URL}/superadmin/shops`, {
      headers: { Authorization: `Bearer ${superToken}` },
    });
    assert(shopsRes.status === 200, 'List shops returns HTTP 200');
    const shopsData = await shopsRes.json();
    assert(Array.isArray(shopsData.data), 'Returns an array of shops');
    const defaultShop = shopsData.data.find((s) => s.shopId === 'shop_laban_01');
    assert(!!defaultShop, 'Default master shop [shop_laban_01] is present in registered shops');

    // 5. Create a New Tenant Shop via Super Admin
    console.log('\n[5] Checking POST /api/superadmin/shops (Tenant Provisioning)...');
    const newShopId = `shop_test_${Date.now()}`;
    const newAdminEmail = `admin_${Date.now()}@testbranch.com`;
    const newAdminPass = 'BranchAdmin@2026';

    const createShopRes = await fetch(`${BASE_URL}/superadmin/shops`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${superToken}`,
      },
      body: JSON.stringify({
        shopId: newShopId,
        name: 'NexPOS - Koramangala Test',
        branch: 'Koramangala 5th Block',
        phone: '+91 98888 77777',
        email: newAdminEmail,
        plan: 'Enterprise',
        adminName: 'Branch Store Administrator',
        adminEmail: newAdminEmail,
        adminPassword: newAdminPass,
      }),
    });
    assert(createShopRes.status === 201, `New tenant shop created successfully (${newShopId})`);

    // 6. Login as the newly created Shop Admin
    console.log('\n[6] Checking Shop Admin Login for newly created tenant...');
    const shopAdminLoginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: newAdminEmail, password: newAdminPass }),
    });
    assert(shopAdminLoginRes.status === 200, 'Newly created Shop Admin logged in successfully');
    const shopAdminData = await shopAdminLoginRes.json();
    assert(shopAdminData.role === 'shopadmin', 'New account has role "shopadmin"');
    assert(shopAdminData.tenantId === newShopId, `Shop Admin is strictly bound to tenant [${newShopId}]`);
    const shopAdminToken = shopAdminData.token;

    // 7. Security: Verify Shop Admin CANNOT access Super Admin routes
    console.log('\n[7] Checking Security: Shop Admin blocked from Super Admin routes...');
    const forbiddenRes = await fetch(`${BASE_URL}/superadmin/stats`, {
      headers: { Authorization: `Bearer ${shopAdminToken}` },
    });
    assert(forbiddenRes.status === 403, 'Shop Admin strictly blocked from Super Admin stats (HTTP 403 Forbidden)');

    // 8. Existing Shop Admin (labanadmin@gmail.com) login check
    console.log('\n[8] Checking Existing Shop Admin Login (labanadmin@gmail.com)...');
    const existingAdminEmail = process.env.ADMIN_EMAIL || 'labanadmin@gmail.com';
    const existingAdminPass = process.env.ADMIN_INITIAL_PASSWORD || 'LabanAdmin@2026';

    const existingLoginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: existingAdminEmail, password: existingAdminPass }),
    });
    assert(existingLoginRes.status === 200, `Existing admin logged in successfully (${existingAdminEmail})`);
    const existingData = await existingLoginRes.json();
    assert(existingData.tenantId === 'shop_laban_01', 'Existing admin belongs to default shop [shop_laban_01]');

    // 9. Deactivation Safeguard: Deactivate new shop and verify login is blocked
    console.log('\n[9] Checking Shop Deactivation Lockout...');
    const deactRes = await fetch(`${BASE_URL}/superadmin/shops/${newShopId}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${superToken}`,
      },
      body: JSON.stringify({ status: 'inactive' }),
    });
    assert(deactRes.status === 200, 'Shop deactivated by Super Admin');

    // Attempt action by deactivated shop staff (must be blocked with 403)
    const blockedActionRes = await fetch(`${BASE_URL}/admin/stats`, {
      headers: { Authorization: `Bearer ${shopAdminToken}` },
    });
    assert(blockedActionRes.status === 403, 'Deactivated shop staff strictly blocked from performing actions (HTTP 403 Forbidden)');

    // Attempt new login by deactivated shop staff (must also be rejected with 403)
    const blockedLoginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: newAdminEmail, password: newAdminPass }),
    });
    assert(blockedLoginRes.status === 403, 'Deactivated shop staff blocked from logging in (HTTP 403 Forbidden)');

    console.log('\n[10] Checking test sandbox integrity...');
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted during the run');
    assert(isolation.emails.length > 0, `Tenant provisioning emails were captured in the in-memory outbox (${isolation.emails.length}), none sent`);

    console.log('\n======================================================');
    if (allPassed) {
      console.log('✓ ALL MULTI-TENANT VERIFICATION TESTS PASSED (100%)');
    } else {
      console.error('✗ SOME MULTI-TENANT TESTS FAILED');
    }
    console.log('======================================================\n');
  } catch (err) {
    console.error('Test execution error:', err);
    allPassed = false;
  } finally {
    server.close();
    process.exit(allPassed ? 0 : 1);
  }
}

runMultiTenantVerification().catch((err) => {
  console.error('Multi-tenant harness error:', err);
  process.exit(1);
});
