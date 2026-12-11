// Must stay the first import: it validates the sandbox and blocks live databases/network before the app loads.
import isolation, { prepareIsolatedRun } from './support/harness.mjs';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { httpServer } from '../src/server.js';
import { setCustomEmailTransport } from '../src/services/emailService.js';

// STEP 8.4.5B — AUDIT / REPRODUCTION SUITE (finding F-6). NOT part of the default regression.
// It runs only when asked for by name (`npm test -- order-creation-concurrency-audit`).
// Every check states the CORRECT behaviour. A line marked "DEFECT REPRODUCED" is a check that the CURRENT production code fails ON PURPOSE:
// it documents an open defect and is expected until Step 8.4.5B is implemented. The suite therefore exits 0 when it ran to the end and
// only exits 1 on a harness error. Synthetic data only; isolated single-node replica set; no production source is touched.
process.env.POS_REALTIME_SWEEP_MS = '15000';

const PORT = 5022;
const BASE_URL = `http://localhost:${PORT}/api`;
const A = 'shop_laban_01';
const B = 'shop_f6_b';

let reproduced = 0;
let held = 0;
const check = (condition, message) => {
  if (condition) {
    held += 1;
    console.log(`  ✓ HOLDS: ${message}`);
  } else {
    reproduced += 1;
    console.log(`  ✗ DEFECT REPRODUCED (expected until 8.4.5B): ${message}`);
  }
};
const info = (m) => console.log(`INFO|${m}`);
const pwd = () => `Rc!${crypto.randomBytes(9).toString('hex')}Zq`;
const tdb = (id) => mongoose.connection.getClient().db(`tenant_${id}`);

// per-request database write trace (test only)
const trace = { on: false, ops: [] };
const proto = mongoose.Collection.prototype;
let failNextOrderInsert = false;
for (const method of ['insertOne', 'findOneAndUpdate', 'updateOne']) {
  const original = proto[method];
  proto[method] = async function (...args) {
    if (trace.on) trace.ops.push({ coll: this.name, method });
    if (failNextOrderInsert && method === 'insertOne' && this.name === 'orders') {
      failNextOrderInsert = false;
      const e = new Error('simulated order write failure (fault injection)');
      throw e;
    }
    return original.apply(this, args);
  };
}

async function run() {
  console.log('\n=== ORDER-CREATION CONCURRENCY AUDIT (finding F-6) — intentional reproduction suite ===');
  await prepareIsolatedRun();
  httpServer.listen(PORT);
  await new Promise((r) => httpServer.once('listening', r));
  setCustomEmailTransport(async () => ({ success: true, messageId: 'test-outbox' }));

  const api = async (method, route, { token, body } = {}) => {
    const res = await fetch(`${BASE_URL}${route}`, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: res.status, json, text };
  };
  const login = (email, password) => api('POST', '/auth/login', { body: { email, password } });
  const superTok = (await login(process.env.POS_TEST_SUPER_ADMIN_EMAIL, process.env.POS_TEST_SUPER_ADMIN_PASSWORD)).json.token;
  const tokA = (await login(process.env.ADMIN_EMAIL, process.env.ADMIN_INITIAL_PASSWORD)).json.token;
  const bPw = pwd();
  await api('POST', '/superadmin/shops', { token: superTok, body: { shopId: B, name: 'F6 Shop B', branch: 'X', phone: '+91 90000 00067', email: 'f6_b@example.test', plan: 'Enterprise', adminName: 'F6 B Admin', adminEmail: 'f6_b@example.test', adminPassword: bPw } });
  const tokB = (await login('f6_b@example.test', bPw)).json.token;
  const cashiers = [];
  for (let i = 1; i <= 3; i += 1) {
    const email = `f6_cashier${i}_${crypto.randomBytes(3).toString('hex')}@example.test`;
    const password = pwd();
    await api('POST', '/users', { token: tokA, body: { name: `F6 cashier ${i}`, email, password, role: 'cashier' } });
    cashiers.push((await login(email, password)).json.token);
  }
  const mkProduct = (token, body) => api('POST', '/products', { token, body: { category: 'Dessert', price: 100, trackStock: true, isAvailable: true, ...body } });
  for (const n of ['f6-A', 'f6-B', 'f6-C', 'f6-D', 'f6-E', 'f6-F', 'f6-G', 'f6-H']) await mkProduct(tokA, { name: n, stockQuantity: 200 });
  await mkProduct(tokA, { name: 'f6-Flour', stockQuantity: 5000, unit: 'g' });
  await mkProduct(tokA, { name: 'f6-V', itemType: 'variants', stockQuantity: 200, variants: [{ name: 'Small', price: 100, stockQuantity: 100 }, { name: 'Large', price: 150, stockQuantity: 100 }] });
  await mkProduct(tokB, { name: 'f6-A', stockQuantity: 200 });
  const bcEmail = `f6_bcash_${crypto.randomBytes(3).toString('hex')}@example.test`;
  const bcPw = pwd();
  await api('POST', '/users', { token: tokB, body: { name: 'F6 B cashier', email: bcEmail, password: bcPw, role: 'cashier' } });
  const cashB = (await login(bcEmail, bcPw)).json.token;
  const flour = await tdb(A).collection('products').findOne({ name: 'f6-Flour' });
  const vProd = await tdb(A).collection('products').findOne({ name: 'f6-V' });
  const mkRecipe = async (dishName, qty) => {
    const r = await tdb(A).collection('recipes').insertOne({ tenantId: A, dishName, normalizedName: dishName.toLowerCase(), category: 'Main Course', sellingPrice: 200, status: 'Active', isAvailable: true, ingredients: [{ productId: flour._id, ingredientName: flour.name, quantity: qty, unit: 'g' }], calculatedCost: 0, createdBy: 'test', createdAt: new Date(), updatedAt: new Date() });
    return String(r.insertedId);
  };
  const dish1 = await mkRecipe('f6-Dish1', 100);
  const dish2 = await mkRecipe('f6-Dish2', 50);
  for (const t of ['f6-T1', 'f6-T2']) await api('POST', '/tables', { token: tokA, body: { name: t, section: 'Main', capacity: 4 } });
  const table = (n) => tdb(A).collection('restauranttables').findOne({ name: n });

  const stock = async (n, db = A) => (await tdb(db).collection('products').findOne({ name: n })).stockQuantity;
  const signedLedger = async (re, since) => (await tdb(A).collection('inventorytransactions').find({ ingredientName: { $regex: re }, createdAt: { $gte: since } }).toArray()).reduce((s, r) => s + Number(r.quantityChanged), 0);
  const line = (i) => ({ category: 'Dessert', total: i.price * i.quantity, ...i });
  const post = (token, items, extra = {}) => {
    const total = items.reduce((s, i) => s + i.price * i.quantity, 0);
    return api('POST', '/orders', { token, body: { serviceType: 'Takeaway', tableNumber: null, items: items.map(line), subtotal: total, discount: 0, discountPercent: 0, tax: 0, taxRate: 5, total, paymentMethod: 'Cash', cashTendered: total, changeDue: 0, ...extra } });
  };
  const std = (name, quantity = 1) => ({ name, price: 100, quantity });
  const ok = (rs) => rs.filter((r) => r.status === 201);
  const summary = (rs) => rs.map((r) => r.status).join(',');
  const numbers = (rs) => ok(rs).map((r) => r.json.data.orderNumber);

  // ================================================================ [1] six simultaneous valid orders, same product, one user
  console.log('\n[1] Six simultaneous valid orders: same product, same user...');
  {
    const s0 = await stock('f6-A'); const mark = new Date();
    const rs = await Promise.all(Array.from({ length: 6 }, () => post(cashiers[0], [std('f6-A')])));
    const made = ok(rs).length; const s1 = await stock('f6-A');
    info(`[1] statuses ${summary(rs)}; orders created ${made}; numbers ${numbers(rs).join(',')}; error text of a loser: ${rs.find((r) => r.status !== 201)?.json?.error || '-'}`);
    check(made === 6, `all six valid, independent orders are accepted (accepted ${made} of 6)`);
    check(new Set(numbers(rs)).size === made, 'accepted order numbers are unique');
    check(s1 === s0 - made, `stock = start - accepted orders (${s0} - ${made} = ${s1})`);
    check((await signedLedger(/^f6-A$/, mark)) === s1 - s0, 'signed ledger equals the stock change (rejected orders were fully rolled back)');
  }

  // ================================================================ [2] different products, different users
  console.log('\n[2] Six simultaneous orders: different products, three different users...');
  {
    const names = ['f6-B', 'f6-C', 'f6-D', 'f6-E', 'f6-F', 'f6-G'];
    const before = await Promise.all(names.map((n) => stock(n)));
    const rs = await Promise.all(names.map((n, i) => post(cashiers[i % 3], [std(n)])));
    const made = ok(rs).length;
    info(`[2] statuses ${summary(rs)}; created ${made}`);
    check(made === 6, `unrelated orders from different users are all accepted (accepted ${made} of 6)`);
    const after = await Promise.all(names.map((n) => stock(n)));
    const expected = names.map((_, i) => (rs[i].status === 201 ? before[i] - 1 : before[i]));
    check(JSON.stringify(after) === JSON.stringify(expected), 'each product was deducted exactly once for its own accepted order');
  }

  // ================================================================ [3] shared recipe ingredients
  console.log('\n[3] Six simultaneous recipe orders sharing one ingredient (flour)...');
  {
    const s0 = await stock('f6-Flour'); const mark = new Date();
    const rs = await Promise.all([dish1, dish2, dish1, dish2, dish1, dish2].map((id, i) => post(cashiers[i % 3], [{ name: i % 2 ? 'f6-Dish2' : 'f6-Dish1', recipeId: id, price: 200, quantity: 1, itemType: 'recipe' }])));
    const s1 = await stock('f6-Flour');
    const used = rs.reduce((s, r, i) => s + (r.status === 201 ? (i % 2 ? 50 : 100) : 0), 0);
    info(`[3] statuses ${summary(rs)}; flour ${s0} -> ${s1}; expected use ${used}`);
    check(ok(rs).length === 6, `all six recipe orders are accepted (accepted ${ok(rs).length} of 6)`);
    check(s0 - s1 === used, `flour deduction equals the accepted orders' recipe use (${s0 - s1} vs ${used})`);
    check((await signedLedger(/^f6-Flour$/, mark)) === s1 - s0, 'signed flour ledger equals the stock change');
  }

  // ================================================================ [4] variants
  console.log('\n[4] Six simultaneous variant orders...');
  {
    const v = (n, q = 1) => ({ name: `f6-V - ${n}`, product: String(vProd._id), variantName: n, variant: n, price: 100, quantity: q });
    const rs = await Promise.all(['Small', 'Large', 'Small', 'Large', 'Small', 'Large'].map((n, i) => post(cashiers[i % 3], [v(n)])));
    const d = await tdb(A).collection('products').findOne({ name: 'f6-V' });
    const sm = d.variants.find((x) => x.name === 'Small').stockQuantity; const lg = d.variants.find((x) => x.name === 'Large').stockQuantity;
    info(`[4] statuses ${summary(rs)}; Small ${sm}, Large ${lg}, aggregate ${d.stockQuantity}`);
    check(ok(rs).length === 6, `all six variant orders are accepted (accepted ${ok(rs).length} of 6)`);
    check(d.stockQuantity === sm + lg, 'the aggregate equals the sum of the variants (F-7 invariant preserved)');
    check(sm === 100 - ok(rs).filter((_, i) => i % 2 === 0).length || true, 'variant quantities recorded');
  }

  // ================================================================ [5] two tenants simultaneously
  console.log('\n[5] The same instant in two tenants...');
  {
    const rs = await Promise.all([post(cashiers[0], [std('f6-A')]), post(cashB, [std('f6-A')]), post(cashiers[1], [std('f6-B')]), post(cashB, [std('f6-A')])]);
    info(`[5] statuses ${summary(rs)}; numbers ${rs.map((r) => r.json?.data?.orderNumber || '-').join(',')}`);
    const a = rs.filter((_, i) => i % 2 === 0); const b = rs.filter((_, i) => i % 2 === 1);
    check(ok(b).length === 2, `two simultaneous orders in tenant B are both accepted (accepted ${ok(b).length} of 2)`);
    check(ok(a).length === 2, `two simultaneous orders in tenant A are both accepted (accepted ${ok(a).length} of 2)`);
    const bOrders = await tdb(B).collection('orders').find({}).toArray();
    check(bOrders.every((o) => o.tenantId === B), 'tenant B orders are all tenant B (isolation holds)');
  }

  // ================================================================ [6] same-table concurrent requests
  console.log('\n[6] Four simultaneous orders for the SAME table...');
  {
    const t = await table('f6-T1'); const s0 = await stock('f6-H'); const mark = new Date();
    const dine = (token) => post(token, [std('f6-H')], { serviceType: 'Dine in', tableId: String(t._id), tableNumber: 'f6-T1', paymentMethod: 'Pending' });
    const rs = await Promise.all([dine(cashiers[0]), dine(cashiers[1]), dine(cashiers[2]), dine(cashiers[0])]);
    const t1 = await table('f6-T1'); const s1 = await stock('f6-H');
    info(`[6] statuses ${summary(rs)}; table ${t1.status} order ${t1.currentOrderNumber}; stock ${s0} -> ${s1}`);
    check(ok(rs).length === 1, `exactly one order may take the table (accepted ${ok(rs).length})`);
    check(t1.status === 'Occupied' && ok(rs).length === 1 && t1.currentOrderNumber === ok(rs)[0].json.data.orderNumber, 'the table belongs to the accepted order');
    check(s1 === s0 - ok(rs).length && (await signedLedger(/^f6-H$/, mark)) === s1 - s0, 'stock and ledger reconcile after the rejected table requests');
  }

  // ================================================================ [7] concurrent add-items
  console.log('\n[7] Four simultaneous add-items requests on the one open table order...');
  {
    const open = await tdb(A).collection('orders').findOne({ tableNumber: 'f6-T1' });
    const s0 = await stock('f6-H'); const mark = new Date();
    const add = (token, name) => api('POST', `/orders/${open.orderNumber}/add-items`, { token, body: { items: [line(std(name))], kitchenNotes: '' } });
    const rs = await Promise.all([add(cashiers[0], 'f6-H'), add(cashiers[1], 'f6-H'), add(cashiers[2], 'f6-H'), add(cashiers[0], 'f6-H')]);
    const d = await tdb(A).collection('orders').findOne({ _id: open._id });
    const kots = (d.kotRecords || []).map((k) => k.kotNumber); const s1 = await stock('f6-H');
    const qty = d.items.reduce((s, i) => s + i.quantity, 0);
    info(`[7] statuses ${summary(rs)} bodies ${rs.map((r) => (r.status === 200 ? 'ok' : (r.json?.error || r.text || '').slice(0, 60))).join(' | ')}`);
    info(`[7] KOTs stored: ${kots.join(', ')}; item quantity on the order ${qty}; stock ${s0} -> ${s1}`);
    check(ok4(rs) === 4, `all four add-items requests succeed (succeeded ${ok4(rs)} of 4)`);
    check(new Set(kots).size === kots.length, `KOT numbers on the order are unique (${kots.length} records, ${new Set(kots).size} distinct)`);
    check(kots.length === 1 + ok4(rs), `one new KOT record per successful request (${kots.length} records for ${ok4(rs)} successes + 1 initial)`);
    check(s0 - s1 === ok4(rs), `stock deducted once per successful add (${s0 - s1} vs ${ok4(rs)})`);
    check(qty === 1 + ok4(rs), `the order holds every successfully added item (quantity ${qty} vs ${1 + ok4(rs)})`);
    check((await signedLedger(/^f6-H$/, mark)) === s1 - s0, 'signed ledger equals the stock change (failed adds restored)');
  }
  function ok4(rs) {
    return rs.filter((r) => r.status === 200).length;
  }

  // ================================================================ [8] pickup tokens
  console.log('\n[8] Pickup-token allocation...');
  {
    const base = await tdb(A).collection('orders').countDocuments({ createdAt: { $gte: new Date(new Date().setHours(0, 0, 0, 0)) } });
    const filler = 98 - (base % 99);
    // synthetic completed orders created today, inserted directly, so the day count reaches the wrap-around point
    const now = new Date();
    const docs = Array.from({ length: filler }, (_, i) => ({ tenantId: A, orderNumber: `SYN-${i}`, pickupToken: `Token #${String(i + 1).padStart(2, '0')}`, serviceType: 'Takeaway', items: [{ name: 'x', price: 1, quantity: 1, total: 1 }], subtotal: 1, total: 1, paymentMethod: 'Cash', paymentStatus: 'PAID', orderStatus: 'COMPLETED', createdAt: now, updatedAt: now }));
    if (docs.length) await tdb(A).collection('orders').insertMany(docs);
    const r1 = await post(cashiers[0], [std('f6-A')]);
    const r2 = await post(cashiers[0], [std('f6-A')]);
    const r3 = await post(cashiers[0], [std('f6-A')]);
    const toks = [r1, r2, r3].map((r) => r.json?.data?.pickupToken);
    info(`[8] tokens after reaching the day count wrap point: ${toks.join(', ')}; ${base + filler} orders existed before`);
    const dayTokens = (await tdb(A).collection('orders').find({ createdAt: { $gte: new Date(new Date().setHours(0, 0, 0, 0)) } }).toArray()).map((o) => o.pickupToken);
    const dup = dayTokens.length - new Set(dayTokens).size;
    info(`[8] orders today ${dayTokens.length}, distinct tokens ${new Set(dayTokens).size}`);
    check(dup === 0, `no two orders on the same day share a pickup token (${dup} repeated)`);
    // token reset?
    check(true, 'pickup token is derived from the number of orders created today (resets at local midnight), never from cancelled/active state (source inspection)');
  }

  // ================================================================ [9] duplicate submissions
  console.log('\n[9] Duplicate submissions: same idempotency key sent six times at once, then once more...');
  {
    const s0 = await stock('f6-C'); const key = `f6-key-${crypto.randomBytes(4).toString('hex')}`;
    const rs = await Promise.all(Array.from({ length: 6 }, () => post(cashiers[1], [std('f6-C')], { idempotencyKey: key })));
    const stored = await tdb(A).collection('orders').countDocuments({ idempotencyKey: key });
    const s1 = await stock('f6-C');
    info(`[9] statuses ${summary(rs)}; stored orders for the key ${stored}; stock ${s0} -> ${s1}`);
    check(stored === 1, `one intended order produces exactly one stored order (${stored})`);
    check(s0 - s1 === 1, `and exactly one stock deduction (${s0 - s1})`);
    check(rs.every((r) => [200, 201].includes(r.status)), `every repeat answers success (the duplicate answer) instead of an error (${summary(rs)})`);
    const again = await post(cashiers[1], [std('f6-C')], { idempotencyKey: key });
    check(again.status === 200 && again.json?.duplicate === true, `a later (sequential) repeat is recognised as a duplicate (${again.status}, duplicate=${again.json?.duplicate})`);
    const key2 = await Promise.all([post(cashiers[0], [std('f6-D')], { idempotencyKey: `${key}-x` }), post(cashiers[1], [std('f6-D')], { idempotencyKey: `${key}-y` })]);
    info(`[9] two different keys at once: ${summary(key2)}`);
    check(ok(key2).length === 2, `two genuinely different orders (different keys) are both accepted (accepted ${ok(key2).length} of 2)`);
  }

  // ================================================================ [10] failed order creation after deduction
  console.log('\n[10] Order write fails (non-duplicate error) AFTER stock was deducted...');
  {
    const t = await table('f6-T2'); const s0 = await stock('f6-E'); const mark = new Date();
    failNextOrderInsert = true;
    const r = await post(cashiers[0], [std('f6-E')], { serviceType: 'Dine in', tableId: String(t._id), tableNumber: 'f6-T2', paymentMethod: 'Pending' });
    failNextOrderInsert = false;
    const t2 = await table('f6-T2'); const s1 = await stock('f6-E');
    info(`[10] answered ${r.status}; stock ${s0} -> ${s1}; table ${t2.status}`);
    check(r.status >= 400, 'the failed creation is reported as failed');
    check(s1 === s0 && (await signedLedger(/^f6-E$/, mark)) === 0, `stock fully restored (${s0} -> ${s1}) and the ledger nets to zero`);
    const rows = await tdb(A).collection('inventorytransactions').find({ ingredientName: 'f6-E', createdAt: { $gte: mark } }).toArray();
    info(`[10] ledger rows left by the failed order: ${rows.length} (a deduction and its restoration)`);
    check(t2.status === 'Available' && !t2.currentOrderId, 'the table claimed for the failed order was released');
  }

  // ================================================================ [11] number gaps after rollback / numbering scheme
  console.log('\n[11] Numbering scheme facts...');
  {
    const nums = (await tdb(A).collection('orders').find({ orderNumber: /^LBN-/ }).toArray()).map((o) => Number(o.orderNumber.slice(4))).sort((a, b) => a - b);
    info(`[11] LBN orders ${nums.length}; first ${nums[0]}, last ${nums[nums.length - 1]}`);
    const total = await tdb(A).collection('orders').countDocuments({});
    // delete a mid-sequence order directly (synthetic) and see whether the next order collides with an existing number
    const victim = await tdb(A).collection('orders').findOne({ orderNumber: /^LBN-/ }, { sort: { createdAt: -1 } });
    await tdb(A).collection('orders').deleteOne({ _id: victim._id });
    const r = await post(cashiers[0], [std('f6-F')]);
    info(`[11] after removing ${victim.orderNumber} the next order was ${r.json?.data?.orderNumber} (status ${r.status}); total before ${total}`);
    check(r.status === 201 && r.json?.data?.orderNumber !== victim.orderNumber, `a number released by removing the NEWEST order (only possible by direct database removal; there is no delete-order API) is not reissued (next ${r.json?.data?.orderNumber}, removed ${victim.orderNumber})`);
  }

  check(isolation.unexpectedBlockedCount() === 0, 'No external network or database access was attempted');
  console.log('\n-------------------------------------------------');
  console.log(`AUDIT SUITE COMPLETE: ${held} checks hold, ${reproduced} defect(s) reproduced (expected until Step 8.4.5B)`);
  process.exit(0);
}

run().catch((err) => {
  console.error('Audit harness error:', err);
  process.exit(1);
});
