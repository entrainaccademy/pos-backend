import http from 'http';
import app from './src/server.js';

const TEST_PORT = 5005;
const BASE_URL = `http://localhost:${TEST_PORT}/api`;

async function runTests() {
  console.log('--- STARTING DESSERT SHOP POS E2E VERIFICATION (WITH ADMIN & AUTH) ---');

  const server = app.listen(TEST_PORT, () => {
    console.log(`Test server running on port ${TEST_PORT}`);
  });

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
    const adminPassword = process.env.ADMIN_INITIAL_PASSWORD || 'LabanAdmin@2026';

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

    // Test protected /api/auth/me
    const meRes = await fetch(`${BASE_URL}/auth/me`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert(meRes.status === 200, 'Session verified via /api/auth/me');

    // 2.1 Test Counter Manager 4-Digit PIN Login (POST /api/auth/pin-login)
    console.log('\n[2.1] Checking Counter Manager PIN Login (POST /api/auth/pin-login)...');
    const wrongPinRes = await fetch(`${BASE_URL}/auth/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '9999' }),
    });
    assert(wrongPinRes.status === 401, 'Invalid PIN rejected with HTTP 401');

    const validPinRes = await fetch(`${BASE_URL}/auth/pin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '1234' }),
    });
    assert(validPinRes.status === 200, 'Valid PIN (1234) verified with HTTP 200');
    const pinData = await validPinRes.json();
    assert(!!pinData.token, 'Received valid JWT token for counter manager');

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
    const prodRes = await fetch(`${BASE_URL}/products`);
    assert(prodRes.status === 200, 'Products endpoint returns HTTP 200');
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
      headers: { 'Content-Type': 'application/json' },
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
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dineInPayload),
    });

    assert(order2Res.status === 201, 'Dine In order created with HTTP 201');
    const order2Data = await order2Res.json();
    const savedOrder2 = order2Data.data;
    assert(savedOrder2.serviceType === 'Dine in', 'Saved order type is "Dine in"');
    assert(savedOrder2.tableNumber === 'T-4', 'Saved table number is "T-4"');
    assert(savedOrder2.paymentMethod === 'Cash', 'Payment method is "Cash"');

    // 7. Validations
    console.log('\n[7] Checking Validation on Orders...');
    const emptyOrderRes = await fetch(`${BASE_URL}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serviceType: 'Takeaway', items: [], paymentMethod: 'UPI' }),
    });
    assert(emptyOrderRes.status === 400, 'Empty cart rejected with HTTP 400 Bad Request');

    // 8. Fetch Order by Order Number & List History
    console.log('\n[8] Checking GET /api/orders/:orderNumber and /api/orders...');
    const fetchOrderRes = await fetch(`${BASE_URL}/orders/${savedOrder1.orderNumber}`);
    assert(fetchOrderRes.status === 200, `Found order by orderNumber (${savedOrder1.orderNumber})`);

    const allOrdersRes = await fetch(`${BASE_URL}/orders`);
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
    const filteredTakeawayRes = await fetch(`${BASE_URL}/orders?serviceType=Takeaway`);
    assert(filteredTakeawayRes.status === 200, 'Filter by serviceType=Takeaway returned HTTP 200');
    const filteredTakeawayData = await filteredTakeawayRes.json();
    assert(
      filteredTakeawayData.data.every((o) => o.serviceType === 'Takeaway'),
      'All returned orders have serviceType "Takeaway"'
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

runTests();
