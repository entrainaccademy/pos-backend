// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun, seedLegacyFixtures } from './test/support/harness.mjs';
import fs from 'node:fs';
import { LEGACY_PASSWORDS } from './test/support/fixtures.mjs';
import path from 'node:path';
import app from './src/server.js';

const TEST_PORT = 5005;
const BASE_URL = `http://localhost:${TEST_PORT}/api`;

async function runTests() {
  console.log('--- STARTING DESSERT SHOP POS E2E VERIFICATION (WITH ADMIN & AUTH) ---');

  await prepareIsolatedRun();
  const server = app.listen(TEST_PORT, () => {
    console.log(`Test server running on port ${TEST_PORT}`);
  });
  await new Promise((resolve) => server.once('listening', resolve));
  await seedLegacyFixtures(BASE_URL);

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
    // 1. Health Check
    console.log('\n[1] Checking GET /api/health...');
    const healthRes = await fetch(`${BASE_URL}/health`);
    assert(healthRes.status === 200, 'Health endpoint returns HTTP 200');
    const healthData = await healthRes.json();
    assert(healthData.status === 'ok', 'Status is "ok"');
    console.log(`    Database status: ${healthData.database}`);

    // 2. Admin Authentication
    console.log('\n[2] Checking Admin Login & Route Protection...');
    const adminEmail = process.env.ADMIN_EMAIL || 'labanadmin@gmail.com';
    const adminPassword = process.env.ADMIN_INITIAL_PASSWORD;

    // Test bad login
    const badLoginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: 'WrongPassword123' }),
    });
    assert(badLoginRes.status === 401, 'Bad password rejected with HTTP 401');

    // Test successful admin login
    const loginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    assert(loginRes.status === 200, `Admin logged in successfully (${adminEmail})`);
    const loginData = await loginRes.json();
    assert(!!loginData.token, 'Received valid JWT token');
    const adminToken = loginData.token;

    // Phase 4 RBAC: order routes require an authenticated Cashier; log the legacy cashier in once up front.
    const cashierSessionRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'cashier@nexpos.com', password: LEGACY_PASSWORDS.cashier }),
    });
    assert(cashierSessionRes.status === 200, 'Legacy cashier fixture can log in (needed for Phase 4 order routes)');
    const cashierAuth = { Authorization: `Bearer ${(await cashierSessionRes.json()).token}` };
    const adminAuth = { Authorization: `Bearer ${adminToken}` };

    // Test protected /api/auth/me
    const meRes = await fetch(`${BASE_URL}/auth/me`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert(meRes.status === 200, 'Session verified via /api/auth/me');

    // 2.1 Manager PIN login is TEMPORARILY DISABLED (Step 8.4.2) until the per-staff PIN redesign (Step 8.5).
    // Previously: invalid PIN -> 401, valid PIN -> 200 + admin token. Now neither may ever yield credentials.
    console.log('\n[2.1] Checking Manager PIN Login is disabled and never issues credentials (POST /api/auth/pin-login)...');
    const wrongPinRes = await fetch(`${BASE_URL}/auth/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '9999' }),
    });
    const wrongPinBody = await wrongPinRes.json();
    assert(wrongPinRes.status === 503 && wrongPinBody.code === 'PIN_LOGIN_DISABLED', 'Invalid PIN is refused: PIN login is disabled (HTTP 503)');

    const validPinRes = await fetch(`${BASE_URL}/auth/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: process.env.MANAGER_PIN }),
    });
    const pinData = await validPinRes.json();
    assert(validPinRes.status === 503 && pinData.code === 'PIN_LOGIN_DISABLED', 'Even the configured manager PIN is refused: PIN login is disabled (HTTP 503)');
    assert(!pinData.token && !wrongPinBody.token && !pinData.admin && !pinData.user && !pinData.sessionId, 'PIN endpoint never returns a token, user or session');

    // 3. Admin Product Creation & Authorization Protection
    console.log('\n[3] Checking Protected Product Creation (POST /api/products)...');
    const newProductPayload = {
      name: 'Pistachio Kunafa Delight',
      category: 'Dessert',
      price: 250,
      description: 'Golden spun pastry filled with sweet cheese and topped with crushed pistachios.',
      icon: '🥮',
      isAvailable: true,
      popular: true,
    };

    // Attempt without token -> should fail 401
    const unauthProdRes = await fetch(`${BASE_URL}/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newProductPayload),
    });
    assert(unauthProdRes.status === 401, 'Unauthorized product creation rejected with HTTP 401');

    // Attempt with admin token -> should succeed 201
    const createProdRes = await fetch(`${BASE_URL}/products`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify(newProductPayload),
    });
    assert(createProdRes.status === 201, 'Admin created product with HTTP 201');
    const createProdData = await createProdRes.json();
    assert(createProdData.data.name === 'Pistachio Kunafa Delight', 'Created product name matches');
    const newProdId = createProdData.data._id;

    // 4. Product Catalog Verification
    console.log('\n[4] Checking GET /api/products (Loading Products from Backend)...');
    // Step 8.4.1: the internal catalog (cost, stock, SKU...) requires a signed-in staff member. Previously anonymous (HTTP 200).
    const anonCatalogRes = await fetch(`${BASE_URL}/products`);
    assert(anonCatalogRes.status === 401, 'Anonymous catalog request is refused with HTTP 401 (internal data is not public)');
    const prodRes = await fetch(`${BASE_URL}/products`, { headers: adminAuth });
    assert(prodRes.status === 200, 'Products endpoint returns HTTP 200 for a signed-in staff member');
    const prodData = await prodRes.json();
    assert(prodData.success === true, 'Products response has success: true');
    assert(Array.isArray(prodData.data) && prodData.data.length >= 17, `Loaded ${prodData.data.length} products (includes newly created Kunafa)`);

    const kunafaInCatalog = prodData.data.find((p) => p.name === 'Pistachio Kunafa Delight');
    assert(!!kunafaInCatalog, 'Newly added item appears in cashier catalog');

    // 5. Takeaway Order Creation after Payment Confirmation
    console.log('\n[5] Checking POST /api/orders (Takeaway + UPI Payment)...');
    const takeawayPayload = {
      serviceType: 'Takeaway',
      tableNumber: null,
      items: [
        { name: 'Pistachio Kunafa Delight', category: 'Dessert', price: 250, quantity: 1, total: 250 },
        { name: 'Iced Caramel Macchiato', category: 'Drink', price: 160, quantity: 1, total: 160 },
      ],
      subtotal: 410,
      discount: 41,
      discountPercent: 10,
      tax: 18.45,
      taxRate: 5,
      total: 387,
      paymentMethod: 'UPI',
      cashTendered: null,
      changeDue: null,
      kitchenNotes: 'Pack kunafa warm',
    };

    const order1Res = await fetch(`${BASE_URL}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...cashierAuth },
      body: JSON.stringify(takeawayPayload),
    });

    assert(order1Res.status === 201, 'Order created successfully with HTTP 201');
    const order1Data = await order1Res.json();
    assert(order1Data.success === true, 'Order response has success: true');
    const savedOrder1 = order1Data.data;

    assert(!!savedOrder1.orderNumber, `Generated unique order number: ${savedOrder1.orderNumber}`);
    assert(!!savedOrder1.pickupToken, `Generated pickup token: ${savedOrder1.pickupToken}`);
    assert(savedOrder1.serviceType === 'Takeaway', 'Saved order type is "Takeaway"');
    assert(savedOrder1.paymentMethod === 'UPI', 'Payment method is "UPI"');
    assert(savedOrder1.paymentStatus === 'PAID', 'Payment status is "PAID"');
    assert(savedOrder1.total === 387, 'Total bill calculation matches: ₹387');
    assert(savedOrder1.items.length === 2, 'Contains 2 items with quantities');

    // 6. Dine In Order Creation (with Table Number)
    console.log('\n[6] Checking POST /api/orders (Dine In Table 4 + Cash Payment)...');
    const dineInPayload = {
      serviceType: 'Dine in',
      tableNumber: 'T-4',
      items: [
        { name: 'Sizzling Brownie Sundae', category: 'Dessert', price: 240, quantity: 1, total: 240 },
      ],
      subtotal: 240,
      discount: 0,
      tax: 12,
      taxRate: 5,
      total: 252,
      paymentMethod: 'Cash',
      cashTendered: 500,
      changeDue: 248,
      kitchenNotes: 'Extra hot sizzling fudge',
    };

    const order2Res = await fetch(`${BASE_URL}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...cashierAuth },
      body: JSON.stringify(dineInPayload),
    });

    assert(order2Res.status === 201, 'Dine In order created with HTTP 201');
    const order2Data = await order2Res.json();
    const savedOrder2 = order2Data.data;
    assert(savedOrder2.serviceType === 'Dine in', 'Saved order type is "Dine in"');
    assert(savedOrder2.tableNumber === 'T-4', 'Saved table number is "T-4"');
    // Phase 4/5 table-order model: dine-in orders are settled later, so the backend records 'Pending' (orderRoutes.js)
    assert(savedOrder2.paymentMethod === 'Pending', 'Dine-in payment method is "Pending" until the table bill is settled');

    // Sequential order numbers and KOT numbering (existing behaviour, must stay unchanged)
    const orderSeq = (n) => Number(String(n).match(/(\d+)$/)?.[1]);
    assert(
      orderSeq(savedOrder2.orderNumber) === orderSeq(savedOrder1.orderNumber) + 1,
      `Order numbers are sequential (${savedOrder1.orderNumber} -> ${savedOrder2.orderNumber})`
    );
    assert(
      savedOrder2.kotRecords?.[0]?.kotNumber === `KOT-${savedOrder2.orderNumber}-1`,
      `Dine-in order receives first KOT number KOT-${savedOrder2.orderNumber}-1`
    );

    // 7. Validations
    console.log('\n[7] Checking Validation on Orders...');
    const emptyOrderRes = await fetch(`${BASE_URL}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...cashierAuth },
      body: JSON.stringify({ serviceType: 'Takeaway', items: [], paymentMethod: 'UPI' }),
    });
    assert(emptyOrderRes.status === 400, 'Empty cart rejected with HTTP 400 Bad Request');

    // 8. Fetch Order by Order Number & List History
    console.log('\n[8] Checking GET /api/orders/:orderNumber and /api/orders...');
    const fetchOrderRes = await fetch(`${BASE_URL}/orders/${savedOrder1.orderNumber}`, { headers: cashierAuth });
    assert(fetchOrderRes.status === 200, `Found order by orderNumber (${savedOrder1.orderNumber})`);

    const allOrdersRes = await fetch(`${BASE_URL}/orders`, { headers: cashierAuth });
    assert(allOrdersRes.status === 200, 'Order history returned HTTP 200');
    const allOrdersData = await allOrdersRes.json();
    assert(Array.isArray(allOrdersData.data) && allOrdersData.data.length >= 2, `History contains ${allOrdersData.data.length} orders`);

    // 9. Edit Product & Availability Toggle (Admin Protected)
    console.log('\n[9] Checking PUT /api/products/:id and PATCH toggle...');
    const unauthEdit = await fetch(`${BASE_URL}/products/${newProdId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Kunafa Updated', category: 'Dessert', price: 290 }),
    });
    assert(unauthEdit.status === 401, 'Unauthorized product edit rejected with HTTP 401');

    const authEdit = await fetch(`${BASE_URL}/products/${newProdId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: 'Crispy Cheese Kunafa Deluxe',
        category: 'Dessert',
        price: 310,
        description: 'Warm shredded pastry with molten akkawi cheese & orange blossom syrup.',
        icon: '🥮',
        isAvailable: true,
      }),
    });
    assert(authEdit.status === 200, 'Admin successfully updated product (HTTP 200)');
    const authEditData = await authEdit.json();
    assert(authEditData.data.price === 310, 'Updated price is ₹310');

    const toggleRes = await fetch(`${BASE_URL}/products/${newProdId}/toggle-availability`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert(toggleRes.status === 200, 'Admin toggled product availability');

    // 10. Admin Stats Endpoint (GET /api/admin/stats)
    console.log('\n[10] Checking GET /api/admin/stats...');
    const unauthStats = await fetch(`${BASE_URL}/admin/stats`);
    assert(unauthStats.status === 401, 'Unauthorized admin stats access rejected with HTTP 401');

    const authStats = await fetch(`${BASE_URL}/admin/stats`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert(authStats.status === 200, 'Admin stats returned HTTP 200');
    const statsData = await authStats.json();
    assert(statsData.data.totalOrders >= 2, `Stats reports total orders >= 2 (${statsData.data.totalOrders})`);
    assert(statsData.data.totalSales > 0, `Stats reports total sales: ₹${statsData.data.totalSales}`);
    assert(statsData.data.paymentStats.UPI.count >= 1, 'Payment stats includes UPI breakdown');

    // 11. Filtered Orders (GET /api/orders?serviceType=Takeaway)
    console.log('\n[11] Checking Filtered GET /api/orders...');
    const filteredTakeawayRes = await fetch(`${BASE_URL}/orders?serviceType=Takeaway`, { headers: cashierAuth });
    assert(filteredTakeawayRes.status === 200, 'Filter by serviceType=Takeaway returned HTTP 200');
    const filteredTakeawayData = await filteredTakeawayRes.json();
    assert(
      filteredTakeawayData.data.every((o) => o.serviceType === 'Takeaway'),
      'All returned orders have serviceType "Takeaway"'
    );

    // 12. Settings API (GET /api/settings, PUT /api/settings)
    console.log('\n[12] Checking Store Settings API...');
    // Step 8.4.1: internal settings require a signed-in staff member. Previously anonymous (HTTP 200).
    const anonSettingsRes = await fetch(`${BASE_URL}/settings`);
    assert(anonSettingsRes.status === 401, 'Anonymous settings request is refused with HTTP 401');
    const getSettingsRes = await fetch(`${BASE_URL}/settings`, { headers: adminAuth });
    assert(getSettingsRes.status === 200, 'GET /api/settings returns HTTP 200 for a signed-in staff member');
    const settingsData = await getSettingsRes.json();
    assert(!!settingsData.data.businessName, `Settings has businessName: "${settingsData.data.businessName}"`);

    // Unauthorized update rejected 401
    const unauthSetting = await fetch(`${BASE_URL}/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ businessName: 'Hacked Store' }),
    });
    assert(unauthSetting.status === 401, 'Unauthorized settings update rejected with HTTP 401');

    // Authorized update
    const updateSettingRes = await fetch(`${BASE_URL}/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        businessName: 'NexPOS Artisan Desserts',
        gstEnabled: true,
        gstRate: 5,
        taxPricingType: 'exclusive',
        paperSize: '80mm',
        receiptFooter: 'Best Laban & Waffles in Town! Visit Again.',
      }),
    });
    assert(updateSettingRes.status === 200, 'Authorized settings update returned HTTP 200');
    const updatedSettings = await updateSettingRes.json();
    assert(
      updatedSettings.data.businessName === 'NexPOS Artisan Desserts',
      'Settings saved updated business name'
    );

    // 13. Inventory Summary API (GET /api/products/inventory)
    console.log('\n[13] Checking GET /api/products/inventory...');
    const inventoryRes = await fetch(`${BASE_URL}/products/inventory`, { headers: adminAuth });
    assert(inventoryRes.status === 200, 'GET /api/products/inventory returns HTTP 200');
    const inventoryData = await inventoryRes.json();
    assert(inventoryData.data.length > 0, `Inventory returned ${inventoryData.data.length} items`);
    assert(inventoryData.summary.totalStockUnits > 0, `Total stock units counted: ${inventoryData.summary.totalStockUnits}`);

    // 14. Stock Adjustment (POST /api/products/:id/adjust-stock)
    console.log('\n[14] Checking Stock Adjustment Flow...');
    const targetProduct = inventoryData.data[0];
    const initialStock = Number(targetProduct.stockQuantity ?? 50);

    // Adjust: Add stock
    const adjustRes = await fetch(`${BASE_URL}/products/${targetProduct.id || targetProduct._id}/adjust-stock`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        adjustmentType: 'added',
        quantity: 15,
        reason: 'Morning delivery batch',
        staff: 'Test Admin',
      }),
    });
    assert(adjustRes.status === 200, 'Stock addition returned HTTP 200');
    const adjustedData = await adjustRes.json();
    assert(
      adjustedData.data.stockQuantity === initialStock + 15,
      `Stock increased correctly: ${initialStock} -> ${adjustedData.data.stockQuantity}`
    );
    assert(
      adjustedData.data.stockHistory.some((h) => h.type === 'added' && h.reason === 'Morning delivery batch'),
      'Stock movement history log recorded addition'
    );

    // 15. Stock Deduction on Order Creation & Snapshot Billing Preservation
    console.log('\n[15] Checking POS Order Stock Deduction & Billing Snapshot...');
    const stockBeforeOrder = adjustedData.data.stockQuantity;
    const orderStockRes = await fetch(`${BASE_URL}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...cashierAuth },
      body: JSON.stringify({
        serviceType: 'Takeaway',
        paymentMethod: 'UPI',
        items: [
          {
            name: targetProduct.name,
            price: targetProduct.price,
            quantity: 2,
          },
        ],
        subtotal: targetProduct.price * 2,
        total: targetProduct.price * 2 + 10,
      }),
    });
    assert(orderStockRes.status === 201, 'Order created successfully (HTTP 201)');
    const orderStockData = await orderStockRes.json();
    assert(orderStockData.data.stockDeducted === true, 'Order marked as stockDeducted: true');
    assert(
      orderStockData.data.billingDetails?.businessName === 'NexPOS Artisan Desserts',
      `Order captured current snapshot business name: "${orderStockData.data.billingDetails?.businessName}"`
    );

    // Verify product stock was decremented by 2
    const verifyProdRes = await fetch(`${BASE_URL}/products`, { headers: adminAuth });
    const allProds = await verifyProdRes.json();
    const checkedProd = allProds.data.find(
      (p) => (p._id || p.id) === (targetProduct.id || targetProduct._id)
    );
    assert(
      checkedProd.stockQuantity === stockBeforeOrder - 2,
      `Product stock deducted by 2: ${stockBeforeOrder} -> ${checkedProd.stockQuantity}`
    );
    // Phase 5 projection: the product list intentionally omits the heavy stockHistory array
    assert(checkedProd.stockHistory === undefined, 'Product list omits stockHistory (Phase 5 projection)');

    // 16. Manager Authentication & Role Verification
    console.log('\n[16] Checking Dedicated Manager Login (POST /api/auth/login)...');
    const mgrLoginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'manager@nexpos.com', password: LEGACY_PASSWORDS.manager }),
    });
    assert(mgrLoginRes.status === 200, 'Manager logged in successfully (manager@nexpos.com)');
    const mgrData = await mgrLoginRes.json();
    assert(mgrData.role === 'manager', 'Returned user role is "manager"');
    assert(!!mgrData.token, 'Received valid Manager JWT token');
    const managerToken = mgrData.token;

    // 17. Manager Dashboard Stats API
    console.log('\n[17] Checking GET /api/manager/stats...');
    const statsRes = await fetch(`${BASE_URL}/manager/stats`, {
      headers: { Authorization: `Bearer ${managerToken}` },
    });
    assert(statsRes.status === 200, 'Manager stats endpoint returns HTTP 200');
    const mgrStatsData = await statsRes.json();
    assert(mgrStatsData.data && mgrStatsData.data.kpis, 'Stats returns KPI metrics');
    assert(typeof mgrStatsData.data.kpis.todaySales === 'number', 'KPIs includes todaySales');
    assert(Array.isArray(mgrStatsData.data.charts.weeklySales), 'Charts includes weeklySales array');

    // 18. Manager Complete Sales Reports
    console.log('\n[18] Checking GET /api/manager/reports...');
    const repRes = await fetch(`${BASE_URL}/manager/reports?type=daily_sales`, {
      headers: { Authorization: `Bearer ${managerToken}` },
    });
    assert(repRes.status === 200, 'Manager reports endpoint returns HTTP 200');
    const repData = await repRes.json();
    assert(repData.summary && typeof repData.summary.grossSales === 'number', 'Report summary has gross sales');
    assert(Array.isArray(repData.rows), 'Report has rows array');

    // 19. Staff Management APIs
    console.log('\n[19] Checking Staff Management APIs (GET/POST /api/manager/staff)...');
    const staffListRes = await fetch(`${BASE_URL}/manager/staff`, {
      headers: { Authorization: `Bearer ${managerToken}` },
    });
    assert(staffListRes.status === 200, 'GET /api/manager/staff returns HTTP 200');
    const staffList = await staffListRes.json();
    assert(Array.isArray(staffList.data), 'Staff list returned array');

    const newStaffRes = await fetch(`${BASE_URL}/manager/staff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerToken}` },
      body: JSON.stringify({
        name: 'Karan Mehra',
        role: 'Supervisor',
        phone: '+91 91234 56789',
        salary: 28000,
        assignedShift: 'Full Day',
      }),
    });
    assert(newStaffRes.status === 201, 'POST /api/manager/staff creates new staff (HTTP 201)');
    const createdStaff = await newStaffRes.json();
    assert(createdStaff.data.staffId && createdStaff.data.name === 'Karan Mehra', 'Created staff details match');

    // 20. Expense Management APIs
    console.log('\n[20] Checking Expense Management APIs (GET/POST /api/manager/expenses)...');
    const newExpRes = await fetch(`${BASE_URL}/manager/expenses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerToken}` },
      body: JSON.stringify({
        title: 'Fresh Laban Milk Gallons',
        category: 'Raw Materials',
        amount: 1800,
        paymentMethod: 'UPI',
        notes: 'Cold storage refill',
      }),
    });
    assert(newExpRes.status === 201, 'POST /api/manager/expenses records expense (HTTP 201)');

    const expListRes = await fetch(`${BASE_URL}/manager/expenses`, {
      headers: { Authorization: `Bearer ${managerToken}` },
    });
    assert(expListRes.status === 200, 'GET /api/manager/expenses returns HTTP 200');

    // 21. Shift & Cash Management
    console.log('\n[21] Checking Shift & Cash Management APIs (GET /api/manager/shifts/current)...');
    const shiftRes = await fetch(`${BASE_URL}/manager/shifts/current`, {
      headers: { Authorization: `Bearer ${managerToken}` },
    });
    assert(shiftRes.status === 200, 'GET /api/manager/shifts/current returns HTTP 200');

    // 22. Cashier Login & Token Validation
    console.log('\n[22] Checking Cashier Login & Token Validation (POST /api/auth/login)...');
    const cashierLoginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'cashier@nexpos.com', password: LEGACY_PASSWORDS.cashier }),
    });
    assert(cashierLoginRes.status === 200, 'Cashier logged in successfully (cashier@nexpos.com)');
    const cashierData = await cashierLoginRes.json();
    assert(cashierData.role === 'cashier', 'Returned user role is "cashier"');
    assert(!!cashierData.token, 'Received valid Cashier JWT token');
    const cashierToken = cashierData.token;

    // 23. Cashier Role Access Control & Restrictions
    console.log('\n[23] Checking Cashier Access Restrictions (Forbidden Endpoints)...');
    // Cashier cannot update store settings
    const cashierSettingsRes = await fetch(`${BASE_URL}/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
      body: JSON.stringify({ businessName: 'Hacked Store Name' }),
    });
    assert(cashierSettingsRes.status === 403, 'Cashier cannot update settings (HTTP 403 Forbidden)');

    // Cashier cannot access user management
    const cashierUsersRes = await fetch(`${BASE_URL}/users`, {
      headers: { Authorization: `Bearer ${cashierToken}` },
    });
    assert(cashierUsersRes.status === 403, 'Cashier cannot view users (HTTP 403 Forbidden)');

    // Cashier cannot create users
    const cashierCreateUserRes = await fetch(`${BASE_URL}/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
      body: JSON.stringify({ name: 'Illegal User', email: 'illegal@nexpos.com', password: 'Password123' }),
    });
    assert(cashierCreateUserRes.status === 403, 'Cashier cannot create users (HTTP 403 Forbidden)');

    // Cashier cannot access manager stats
    const cashierStatsRes = await fetch(`${BASE_URL}/manager/stats`, {
      headers: { Authorization: `Bearer ${cashierToken}` },
    });
    assert(cashierStatsRes.status === 403, 'Cashier cannot access manager stats (HTTP 403 Forbidden)');

    // 24. Admin User Management CRUD & Hierarchy Safeguards
    console.log('\n[24] Checking Admin User Management CRUD & Hierarchy Safeguards...');
    // Create new cashier user as admin
    const testStaffEmail = `teststaff_${Date.now()}@nexpos.com`;
    const createStaffRes = await fetch(`${BASE_URL}/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'Test Staff A',
        email: testStaffEmail,
        password: 'StaffPass@2026',
        role: 'cashier',
        phone: '+91 99887 76655',
        branch: 'Main Branch - Indiranagar',
      }),
    });
    assert(createStaffRes.status === 201, 'Admin can create new user account (HTTP 201 Created)');
    const createdStaffData = await createStaffRes.json();
    const createdStaffId = createdStaffData.data._id;
    assert(!!createdStaffId, 'Created user has valid ID');

    // Hierarchy safeguard: Manager cannot create admin account
    const mgrCreateAdminRes = await fetch(`${BASE_URL}/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerToken}` },
      body: JSON.stringify({
        name: 'Rogue Admin',
        email: 'rogue@nexpos.com',
        password: 'RoguePass@2026',
        role: 'admin',
      }),
    });
    assert(mgrCreateAdminRes.status === 403, 'Manager cannot create Admin account (HTTP 403 Forbidden)');

    // Admin updates user details
    const updateUserRes = await fetch(`${BASE_URL}/users/${createdStaffId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'Test Staff A Updated',
        phone: '+91 99887 76655',
        jobRole: 'Senior Cashier',
      }),
    });
    assert(updateUserRes.status === 200, 'Admin can update user details (HTTP 200 OK)');

    // 25. Live Account Status Invalidation (Deactivation blocks active tokens)
    console.log('\n[25] Checking Live Account Status Invalidation (Deactivated Accounts Blocked)...');
    // First, login with the created test staff to get an active token
    const testStaffLoginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: testStaffEmail, password: 'StaffPass@2026' }),
    });
    assert(testStaffLoginRes.status === 200, 'Test staff logged in successfully and obtained token');
    const testStaffTokenData = await testStaffLoginRes.json();
    const testStaffToken = testStaffTokenData.token;

    // Verify token works on /api/auth/me
    const activeStaffMeRes = await fetch(`${BASE_URL}/auth/me`, {
      headers: { Authorization: `Bearer ${testStaffToken}` },
    });
    assert(activeStaffMeRes.status === 200, 'Active staff token verifies via /api/auth/me');

    // Admin deactivates test staff account
    const deactRes = await fetch(`${BASE_URL}/users/${createdStaffId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ status: 'inactive' }),
    });
    assert(deactRes.status === 200, 'Admin deactivates test staff account (HTTP 200)');

    // Now, test that the previously active token is immediately rejected because user is inactive!
    const deactStaffMeRes = await fetch(`${BASE_URL}/auth/me`, {
      headers: { Authorization: `Bearer ${testStaffToken}` },
    });
    assert(deactStaffMeRes.status === 403, 'Deactivated user token is immediately rejected on protected route (HTTP 403 Forbidden)');

    // Also attempt new login with deactivated user
    const deactLoginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: testStaffEmail, password: 'StaffPass@2026' }),
    });
    assert(deactLoginRes.status === 403, 'Login attempt for deactivated account rejected (HTTP 403 Forbidden)');

    // 26. Price Modification Protection & Activity Audit Log Query
    console.log('\n[26] Checking Granular Price Protection & Activity Audit Logs...');
    // Create a manager without prices:edit permission to test price lock
    const restrictedMgrEmail = `restr_mgr_${Date.now()}@nexpos.com`;
    const createRestrMgrRes = await fetch(`${BASE_URL}/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'Restricted Manager',
        email: restrictedMgrEmail,
        password: 'MgrPass@2026',
        role: 'manager',
        permissions: {
          canEditPrices: false,
        },
      }),
    });
    assert(createRestrMgrRes.status === 201, 'Created manager without price edit permission');

    const restrMgrLoginRes = await fetch(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: restrictedMgrEmail, password: 'MgrPass@2026' }),
    });
    const restrMgrData = await restrMgrLoginRes.json();
    const restrMgrToken = restrMgrData.token;

    // Fetch existing product
    const prodsRes = await fetch(`${BASE_URL}/products`, { headers: adminAuth });
    const prodsData = await prodsRes.json();
    const testProduct = prodsData.data && prodsData.data.length > 0 ? prodsData.data[0] : null;
    assert(!!testProduct, 'Found existing product to test price modification');

    // Restricted manager attempts to edit price -> should fail with 403
    const editPriceRes = await fetch(`${BASE_URL}/products/${testProduct._id || testProduct.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restrMgrToken}` },
      body: JSON.stringify({
        name: testProduct.name,
        category: testProduct.category,
        price: testProduct.price + 50,
      }),
    });
    assert(editPriceRes.status === 403, 'Manager without prices:edit cannot change price (HTTP 403 Forbidden)');

    // Admin queries activity logs
    const logsRes = await fetch(`${BASE_URL}/users/activity-logs?limit=50`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert(logsRes.status === 200, 'Admin can query activity logs (GET /api/users/activity-logs)');
    const logsData = await logsRes.json();
    assert(Array.isArray(logsData.data), 'Activity logs data is an array');
    assert(logsData.data.length > 0, 'Activity logs has recorded events');

    // Verify sanitized logs (no password fields in details or metadata)
    const hasRawPassword = logsData.data.some(
      (log) => JSON.stringify(log).includes('StaffPass@2026') || JSON.stringify(log).includes('MgrPass@2026')
    );
    assert(!hasRawPassword, 'Activity logs strictly sanitize passwords (no credentials logged)');

    // 27. Sandbox integrity: nothing escaped the isolated environment
    console.log('\n[27] Checking test sandbox integrity...');
    assert(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted during the run');
    assert(
      fs.existsSync(path.join(isolation.dataDir, 'orders_cache.json')),
      'Order cache was written to the isolated temp directory (not the real backend/data)'
    );

    console.log('\n-------------------------------------------------');
    if (allPassed) {
      console.log('>>> ALL VERIFICATION CHECKS PASSED SUCCESSFULLY! <<<');
    } else {
      console.error('>>> SOME CHECKS FAILED! <<<');
    }
  } catch (err) {
    console.error('Unexpected test error:', err);
  } finally {
    server.close();
    process.exit(allPassed ? 0 : 1);
  }
}

runTests().catch((err) => {
  console.error('E2E harness error:', err);
  process.exit(1);
});
