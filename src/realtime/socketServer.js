import { Server } from 'socket.io';
import mongoose from 'mongoose';
import { decodeAuthToken, getLiveUser, findShopStatusRecord, evaluateSession } from '../middleware/authMiddleware.js';
import { getTenantDb } from '../config/tenantDbManager.js';
import { ensureTenantRegistryFresh, normalizeTenantId, isActiveShopStatus, readShopRecordsFresh } from '../config/tenantRegistry.js';
import { isProductionEnvironment } from '../config/db.js';

let ioInstance = null;

// ---------------------------------------------------------------------------------------------
// Realtime authorization sweep (Steps 8.4.1 + 8.4.3)
//
// A handshake proves authorization only at connect time. One shared sweep re-validates EVERY connected socket on a
// fixed interval, using batched queries (never per socket, and none at all while no socket is connected):
//   - 1 query for the current status of all shops that have sockets (platform registry)
//   - 1 query per tenant database that has sockets: the live users of those sockets (existence, status, session list,
//     password-change time, tenant)
//   - 1 platform-registry query for super admins / users not found in their tenant database (only when needed)
// and applies the same rules as HTTP (evaluateSession): the user must exist and be active, the session must still exist
// and be younger than the maximum token lifetime, no password change after issue, tenant unchanged, shop explicitly
// 'active', token not expired. Offenders are disconnected; reconnection needs a full fresh handshake.
//
// Stalled / failing authorization checks fail closed:
//   - every query carries maxTimeMS (POS_REALTIME_QUERY_TIMEOUT_MS, default 3000, permitted 100-5000)
//   - a watchdog deadline (query timeout + a fixed 500 ms) bounds the whole sweep; on error or deadline every authenticated
//     socket is disconnected and tenant events are suppressed
//   - results that arrive after the deadline are ignored (they can never restore access)
//   - a running sweep skips new ticks (no overlap)
//   - freshness deadline: if no sweep has completed successfully within 2 x interval + query timeout + 1 s, protected
//     events are suppressed even if the timer itself is starved
//
// Intended bound for detecting an externally changed shop/user/session (defaults): interval 10 s + query/deadline
// 3.5 s = about 13.5 s (sweep interval permitted 1-15 s; freshness deadline never above 36 s); stalled or failing checks disconnect within the same bound. Assumptions: the event loop is not
// blocked, the timer fires, and the process is the one holding the socket. Timers: one interval timer while at least
// one authenticated socket is connected, plus one short-lived deadline timer while a sweep is running (cleared when it
// ends); nothing per socket. Single instance: every instance sweeps the shared database itself, but there is no
// push-based cross-instance invalidation (shared invalidation is required before multi-instance rollout).
// ---------------------------------------------------------------------------------------------
const DEFAULT_SWEEP_MS = 10 * 1000;
const DEFAULT_QUERY_TIMEOUT_MS = 3000;
const DEADLINE_MARGIN_MS = 500;
let sweepTimer = null;
let sweepRunning = false;
let realtimeSuspended = false;
let lastSweepOkAt = 0;
let sweepGeneration = 0;
const blockedTenants = new Set();
const sweepStats = {
  ticks: 0,
  shopQueries: 0,
  userQueries: 0,
  disconnected: 0,
  failures: 0,
  deadlineExpiries: 0,
  lateResultsIgnored: 0,
  lastTickAt: null,
  lastError: null,
};

// Approved bounds (ms). Out-of-range or malformed settings are NEVER clamped: they fall back to the secure default, so a
// misconfiguration can neither disable nor stretch the authorization window beyond these limits.
export const REALTIME_TIMING_LIMITS = Object.freeze({
  sweep: Object.freeze({ env: 'POS_REALTIME_SWEEP_MS', min: 1000, max: 15000, default: DEFAULT_SWEEP_MS }),
  queryTimeout: Object.freeze({ env: 'POS_REALTIME_QUERY_TIMEOUT_MS', min: 100, max: 5000, default: DEFAULT_QUERY_TIMEOUT_MS }),
  watchdogAllowance: DEADLINE_MARGIN_MS,
  maxFreshness: 36000,
});
const warnedTimingVars = new Set();
const warnInvalidTiming = (name) => {
  // Names the variable only, never the supplied value; once per variable so a periodic read cannot flood the log
  if (warnedTimingVars.has(name)) return;
  warnedTimingVars.add(name);
  console.warn(`[REALTIME] ${name} is invalid or outside the permitted range; using the secure default.`);
};
const readTimingSetting = ({ env, min, max, default: fallback }, source, warn) => {
  const raw = source[env];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  const n = /^\d{1,9}$/.test(text) ? Number(text) : NaN; // digits only: rejects sign, fraction, exponent, Infinity, text
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    warn(env);
    return fallback;
  }
  return n;
};
/** Resolves and validates the realtime timing settings (pure; `source` is process.env unless a test passes its own). */
export function resolveRealtimeTiming(source = process.env, warn = warnInvalidTiming) {
  const L = REALTIME_TIMING_LIMITS;
  let sweepMs = readTimingSetting(L.sweep, source, warn);
  let queryTimeoutMs = readTimingSetting(L.queryTimeout, source, warn);
  let freshnessMs = 2 * sweepMs + queryTimeoutMs + 1000;
  if (freshnessMs > L.maxFreshness) {
    // Unreachable with the bounds above; kept as a hard guard on the derived window
    sweepMs = L.sweep.default;
    queryTimeoutMs = L.queryTimeout.default;
    freshnessMs = 2 * sweepMs + queryTimeoutMs + 1000;
  }
  return { sweepMs, queryTimeoutMs, watchdogMs: queryTimeoutMs + L.watchdogAllowance, freshnessMs };
}
const sweepIntervalMs = () => resolveRealtimeTiming().sweepMs;
const queryTimeoutMs = () => resolveRealtimeTiming().queryTimeoutMs;
const freshnessDeadlineMs = () => resolveRealtimeTiming().freshnessMs;

const authenticatedSockets = () => (ioInstance ? [...ioInstance.of('/').sockets.values()].filter((s) => s.data?.user) : []);
const lowerTenant = (id) => String(id || '').trim().toLowerCase();

function dropSocket(sock, code, message) {
  try {
    sock.emit('realtime:error', { code, message });
    sock.disconnect(true);
    sweepStats.disconnected += 1;
  } catch {
    /* socket already closed */
  }
}

const USER_SWEEP_PROJECTION = { status: 1, role: 1, tenantId: 1, passwordUpdatedAt: 1, 'activeSessions.sessionId': 1, 'activeSessions.loginDate': 1 };
const asObjectId = (id) => (/^[0-9a-fA-F]{24}$/.test(String(id)) ? new mongoose.Types.ObjectId(String(id)) : null);

/** Batched read of the live users behind the connected sockets (see header comment for the query budget). */
async function readLiveUsers(sockets, maxTimeMS) {
  const found = new Map();
  let queries = 0;
  const byTenant = new Map();
  for (const s of sockets) {
    const u = s.data.user;
    if (u.role === 'superadmin' || !u.tenantId) continue;
    const key = lowerTenant(u.tenantId);
    if (!byTenant.has(key)) byTenant.set(key, { tenantId: u.tenantId, ids: new Set() });
    byTenant.get(key).ids.add(u.id);
  }
  await Promise.all(
    [...byTenant.values()].map(async ({ tenantId, ids }) => {
      const oids = [...ids].map(asObjectId).filter(Boolean);
      if (oids.length === 0) return;
      queries += 1;
      const rows = await getTenantDb(tenantId).collection('users').find({ _id: { $in: oids } }, { projection: USER_SWEEP_PROJECTION, maxTimeMS }).toArray();
      for (const r of rows) found.set(String(r._id), r);
    })
  );
  const missing = new Set(sockets.map((s) => s.data.user.id).filter((id) => !found.has(String(id))));
  const missingOids = [...missing].map(asObjectId).filter(Boolean);
  if (missingOids.length > 0) {
    queries += 1;
    const rows = await mongoose.connection
      .useDb('platform_master', { useCache: true })
      .collection('users')
      .find({ _id: { $in: missingOids } }, { projection: USER_SWEEP_PROJECTION, maxTimeMS })
      .toArray();
    for (const r of rows) found.set(String(r._id), r);
  }
  return { found, queries };
}

const suspendAndDropAll = (reason) => {
  realtimeSuspended = true;
  for (const s of authenticatedSockets()) dropSocket(s, 'AUTHORIZATION_UNAVAILABLE', reason || 'Authorization cannot be verified; please reconnect.');
};

export async function runRealtimeAuthorizationSweep() {
  if (!ioInstance || sweepRunning) return;
  sweepRunning = true;
  const generation = (sweepGeneration += 1);
  let deadlineTimer = null;
  let expired = false;
  try {
    const sockets = authenticatedSockets();
    sweepStats.ticks += 1;
    sweepStats.lastTickAt = Date.now();

    if (isProductionEnvironment() && mongoose.connection.readyState !== 1) {
      suspendAndDropAll();
      return;
    }
    if (mongoose.connection.readyState !== 1) return; // offline development mode: nothing to verify against

    const maxTimeMS = queryTimeoutMs();
    const tenantIds = [...new Set(sockets.filter((s) => s.data.user.role !== 'superadmin' && s.data.user.tenantId).map((s) => s.data.user.tenantId))];

    const work = (async () => {
      const shops = tenantIds.length ? await readShopRecordsFresh(tenantIds, { maxTimeMS }) : new Map();
      const users = await readLiveUsers(sockets, maxTimeMS);
      return { shops, users };
    })();
    work.catch(() => {}); // a result that arrives after the deadline must never surface as an unhandled rejection
    const deadline = new Promise((_, reject) => {
      deadlineTimer = setTimeout(() => {
        expired = true;
        reject(new Error('AUTHORIZATION_DEADLINE_EXCEEDED'));
      }, maxTimeMS + DEADLINE_MARGIN_MS);
    });
    const { shops, users } = await Promise.race([work, deadline]);
    if (expired || generation !== sweepGeneration) {
      sweepStats.lateResultsIgnored += 1;
      return;
    }
    if (tenantIds.length) sweepStats.shopQueries += 1;
    sweepStats.userQueries += users.queries;

    const now = Date.now();
    blockedTenants.clear();
    for (const id of tenantIds) {
      const rec = shops.get(lowerTenant(id));
      if (!rec || !isActiveShopStatus(rec.status)) blockedTenants.add(lowerTenant(id));
    }
    for (const sock of sockets) {
      const u = sock.data.user;
      const tenantBlocked = u.tenantId && blockedTenants.has(lowerTenant(u.tenantId));
      if (tenantBlocked) {
        dropSocket(sock, 'SHOP_NOT_ACTIVE', 'Shop access is no longer active.');
        continue;
      }
      if (u.exp && u.exp * 1000 <= now) {
        dropSocket(sock, 'TOKEN_EXPIRED', 'Your session has expired. Please sign in again.');
        continue;
      }
      const doc = users.found.get(String(u.id));
      if (!doc || doc.status === 'inactive' || doc.status === 'pending_activation' || (u.role !== 'superadmin' && lowerTenant(doc.tenantId) !== lowerTenant(u.tenantId))) {
        dropSocket(sock, 'ACCOUNT_REVOKED', 'Account access has been revoked.');
        continue;
      }
      const sessions = Array.isArray(doc.activeSessions) ? doc.activeSessions.filter((s) => s?.sessionId) : null;
      const live = {
        id: String(doc._id),
        role: doc.role,
        tenantId: doc.tenantId,
        activeSessionIds: sessions ? sessions.map((s) => s.sessionId) : null,
        activeSessions: sessions ? sessions.map((s) => ({ sessionId: s.sessionId, loginDate: s.loginDate || null })) : null,
        passwordUpdatedAt: doc.passwordUpdatedAt || null,
      };
      if (evaluateSession({ id: u.id, tenantId: u.tenantId, sessionId: u.sessionId, pwdAt: u.pwdAt, iat: u.iat }, live, { strict: true })) {
        dropSocket(sock, 'SESSION_REVOKED', 'Session terminated.');
        continue;
      }
      u.authorizedAt = now;
    }
    realtimeSuspended = false;
    lastSweepOkAt = now;
  } catch (err) {
    // Verification failed or stalled past the deadline: fail closed
    if (expired) sweepStats.deadlineExpiries += 1;
    sweepStats.failures += 1;
    sweepStats.lastError = String(err?.message || err).slice(0, 120);
    suspendAndDropAll();
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    sweepRunning = false;
  }
}

function startRealtimeSweep() {
  if (sweepTimer) return;
  lastSweepOkAt = Date.now();
  sweepTimer = setInterval(() => {
    runRealtimeAuthorizationSweep();
  }, sweepIntervalMs());
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
}

export function stopRealtimeSweep() {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

const maybeStopRealtimeSweep = () => {
  if (authenticatedSockets().length === 0) stopRealtimeSweep();
};

/** True while protected events may be delivered: not suspended and the last successful sweep is within the freshness deadline. */
const realtimeAuthorizationFresh = () => !realtimeSuspended && (!sweepTimer || Date.now() - lastSweepOkAt <= freshnessDeadlineMs());

/** Diagnostics for tests and operations: timers, cadence, deadlines, suspension and blocked tenants. */
export function getRealtimeSweepStats() {
  return {
    running: Boolean(sweepTimer),
    timers: sweepTimer ? 1 : 0,
    intervalMs: sweepTimer ? sweepIntervalMs() : null,
    queryTimeoutMs: queryTimeoutMs(),
    freshnessDeadlineMs: freshnessDeadlineMs(),
    suspended: realtimeSuspended,
    blockedTenants: [...blockedTenants],
    lastSweepOkAgoMs: lastSweepOkAt ? Date.now() - lastSweepOkAt : null,
    ...sweepStats,
  };
}

export const SOCKET_EVENTS = {
  // Order events
  ORDER_CREATED: 'order:created',
  ORDER_UPDATED: 'order:updated',
  ORDER_CANCELLED: 'order:cancelled',
  ORDER_COMPLETED: 'order:completed',
  // KOT events
  KOT_CREATED: 'kot:created',
  KOT_UPDATED: 'kot:updated',
  KOT_CANCELLED: 'kot:cancelled',
  // Table events
  TABLE_CREATED: 'table:created',
  TABLE_UPDATED: 'table:updated',
  TABLE_STATUS_CHANGED: 'table:statusChanged',
  // Menu events
  MENU_ITEM_CREATED: 'menu:itemCreated',
  MENU_ITEM_UPDATED: 'menu:itemUpdated',
  MENU_AVAILABILITY_CHANGED: 'menu:availabilityChanged',
};

export function getTenantRoomName(tenantId) {
  const clean = String(tenantId || '').trim();
  if (!clean) return null;
  return `tenant:${clean}`;
}

function resolveAllowedOrigins() {
  const defaultOrigins = ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:5174'];
  const clientUrls = process.env.CLIENT_URL
    ? process.env.CLIENT_URL.split(',').map((u) => u.trim().replace(/\/$/, ''))
    : defaultOrigins;

  return (origin, callback) => {
    if (!origin) return callback(null, true);
    const cleanOrigin = origin.replace(/\/$/, '');
    if (
      clientUrls.includes('*') ||
      clientUrls.includes(cleanOrigin) ||
      cleanOrigin.endsWith('.vercel.app') ||
      cleanOrigin.includes('localhost')
    ) {
      return callback(null, true);
    }
    return callback(new Error(`Origin ${origin} not allowed by Socket.IO CORS policy`), false);
  };
}

function extractSocketToken(socket) {
  const authToken = socket.handshake?.auth?.token;
  if (typeof authToken === 'string' && authToken.trim()) {
    return authToken.trim();
  }
  const header = socket.handshake?.headers?.authorization || socket.handshake?.headers?.Authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }
  return null;
}

export function initSocketServer(httpServer) {
  if (!httpServer) return null;
  if (ioInstance) {
    return ioInstance;
  }

  ioInstance = new Server(httpServer, {
    cors: {
      origin: resolveAllowedOrigins(),
      credentials: true,
      methods: ['GET', 'POST'],
    },
    transports: ['websocket', 'polling'],
    pingInterval: 25000,
    pingTimeout: 20000,
    allowEIO3: false,
  });

  // Strict server-side JWT + DB status + tenant room binding
  ioInstance.use(async (socket, next) => {
    try {
      // Production fails closed: with no database the user and shop cannot be verified, so nobody may connect
      if (isProductionEnvironment() && mongoose.connection.readyState !== 1) {
        const err = new Error('Service unavailable: authorization cannot be verified.');
        err.data = { code: 'DATABASE_UNAVAILABLE' };
        return next(err);
      }
      const rawToken = extractSocketToken(socket);
      if (!rawToken) {
        return next(new Error('Unauthorized: Authentication token required.'));
      }

      const decoded = decodeAuthToken({
        headers: { authorization: rawToken.startsWith('Bearer ') ? rawToken : `Bearer ${rawToken}` },
      });
      if (!decoded) {
        return next(new Error('Unauthorized: Invalid or expired authentication token.'));
      }

      await ensureTenantRegistryFresh();
      const liveUser = await getLiveUser(decoded);
      if (!liveUser) {
        return next(new Error('Unauthorized: User session is no longer valid.'));
      }
      if (liveUser.status === 'inactive' || liveUser.status === 'pending_activation') {
        return next(new Error('Forbidden: Account is not active.'));
      }

      // Same server-side identity, tenant, session, session-age and password-change rules as every HTTP request
      const sessionProblem = evaluateSession(decoded, liveUser, { strict: mongoose.connection.readyState === 1 });
      if (sessionProblem) {
        return next(new Error(`Unauthorized: ${sessionProblem.error}`));
      }

      const role = String(liveUser.role || '').toLowerCase();
      if (role !== 'superadmin') {
        if (!liveUser.tenantId) {
          return next(new Error('Forbidden: Tenant identity is missing.'));
        }
        const shopDoc = await findShopStatusRecord(liveUser.tenantId);
        // Fail closed: the realtime tenant room is derived only from a registered shop of the verified user
        if (mongoose.connection.readyState === 1 && (!normalizeTenantId(liveUser.tenantId) || !shopDoc)) {
          return next(new Error('Forbidden: Shop is not registered.'));
        }
        if (shopDoc && !isActiveShopStatus(shopDoc.status) && (mongoose.connection.readyState === 1 || shopDoc.status === 'inactive')) {
          return next(new Error(shopDoc.status === 'inactive' ? 'Forbidden: Shop has been deactivated.' : 'Forbidden: Shop is not active.'));
        }
      }

      socket.data.user = {
        id: String(liveUser.id || liveUser._id || ''),
        role,
        tenantId: liveUser.tenantId ? String(liveUser.tenantId) : null,
        sessionId: decoded.sessionId || null,
        exp: decoded.exp,
        iat: decoded.iat,
        pwdAt: decoded.pwdAt,
        authorizedAt: Date.now(),
      };
      return next();
    } catch (err) {
      return next(new Error(`Unauthorized: ${err.message || 'Authentication failed'}`));
    }
  });

  // The sweep timer lives only as long as the server does
  httpServer.on('close', stopRealtimeSweep);

  ioInstance.on('connection', (socket) => {
    const { id: userId, role, tenantId } = socket.data.user || {};

    // A successful handshake has just verified the database and this shop: clear any stale suspension/block
    realtimeSuspended = false;
    if (tenantId) blockedTenants.delete(lowerTenant(tenantId));
    startRealtimeSweep();
    socket.on('disconnect', maybeStopRealtimeSweep);

    if (role === 'superadmin') {
      socket.join('platform:superadmin');
    } else if (tenantId) {
      // Strictly join server-validated tenant room only
      const room = getTenantRoomName(tenantId);
      if (room) socket.join(room);
    }

    // Prevent any client attempt to join arbitrary rooms or switch tenants
    const rejectArbitraryRoom = (evt) => {
      socket.on(evt, () => {
        socket.emit('realtime:error', {
          code: 'FORBIDDEN_ROOM_JOIN',
          message: 'Room membership is enforced strictly on the server.',
        });
      });
    };
    rejectArbitraryRoom('join');
    rejectArbitraryRoom('joinRoom');
    rejectArbitraryRoom('tenant:join');
    rejectArbitraryRoom('subscribe');

    socket.emit('realtime:ready', {
      connected: true,
      tenantId: tenantId || null,
      role,
      userId,
      timestamp: Date.now(),
    });

    socket.on('disconnect', (reason) => {
      // Lightweight trace for connection lifecycle monitoring
      if (process.env.NODE_ENV !== 'test') {
        console.log(`[SOCKET] Disconnected (${role}:${userId}) reason=${reason}`);
      }
    });
  });

  return ioInstance;
}

export function getIO() {
  return ioInstance;
}

/**
 * Disconnect active Socket.IO clients for a deactivated user or revoked session.
 */
export function disconnectUserSockets(userId, sessionId = null) {
  if (!ioInstance || !userId) return 0;
  const targetUserId = String(userId);
  let disconnectedCount = 0;

  for (const sock of ioInstance.sockets.sockets.values()) {
    const u = sock.data?.user;
    if (!u || String(u.id) !== targetUserId) continue;
    if (sessionId && u.sessionId && String(u.sessionId) !== String(sessionId)) continue;
    try {
      sock.emit('realtime:error', {
        code: sessionId ? 'SESSION_REVOKED' : 'ACCOUNT_REVOKED',
        message: sessionId ? 'Session terminated.' : 'Account access has been revoked.',
      });
      sock.disconnect(true);
      disconnectedCount++;
    } catch {}
  }
  return disconnectedCount;
}

/**
 * Disconnect every realtime connection of a user except those of one session ("log out other devices").
 */
export function disconnectUserSocketsExcept(userId, keepSessionId) {
  if (!ioInstance || !userId) return 0;
  let count = 0;
  for (const sock of ioInstance.sockets.sockets.values()) {
    const u = sock.data?.user;
    if (!u || String(u.id) !== String(userId)) continue;
    if (keepSessionId && String(u.sessionId) === String(keepSessionId)) continue;
    try {
      sock.emit('realtime:error', { code: 'SESSION_REVOKED', message: 'Session terminated.' });
      sock.disconnect(true);
      count += 1;
    } catch {
      /* already closed */
    }
  }
  return count;
}

/**
 * Disconnect all active Socket.IO clients in a deactivated shop's tenant room.
 */
export function disconnectTenantSockets(tenantId) {
  if (!ioInstance || !tenantId) return 0;
  blockedTenants.add(lowerTenant(tenantId));
  const room = getTenantRoomName(tenantId);
  if (!room) return 0;
  let disconnectedCount = 0;
  const roomSet = ioInstance.sockets.adapter.rooms.get(room);
  if (!roomSet) return 0;

  for (const socketId of [...roomSet]) {
    const sock = ioInstance.sockets.sockets.get(socketId);
    if (!sock) continue;
    try {
      sock.emit('realtime:error', {
        code: 'SHOP_DEACTIVATED',
        message: 'Shop access has been deactivated.',
      });
      sock.disconnect(true);
      disconnectedCount++;
    } catch {}
  }
  return disconnectedCount;
}

/**
 * Emit a lightweight, sanitized event exclusively to the verified tenant room.
 * Safe no-op when Socket.IO is not initialized (e.g., standalone unit imports).
 */
export function emitToTenant(tenantId, eventName, payload = {}) {
  if (!ioInstance || !tenantId || !eventName) return false;
  if (!realtimeAuthorizationFresh() || blockedTenants.has(lowerTenant(tenantId))) return false;
  const room = getTenantRoomName(tenantId);
  if (!room) return false;

  ioInstance.to(room).emit(eventName, {
    ...payload,
    tenantId: String(tenantId),
    emittedAt: payload.emittedAt || new Date().toISOString(),
  });
  return true;
}

/**
 * Build a minimal, PII-free order/KOT sync payload safe for floor/kitchen/cashier screens.
 */
export function serializeRealtimeOrder(order, extra = {}) {
  if (!order) return null;
  const orderId = String(order._id || order.id || '');
  const kotRecords = Array.isArray(order.kotRecords)
    ? order.kotRecords.map((k) => ({
        kotNumber: k.kotNumber || '',
        printedAt: k.printedAt || null,
        notes: k.notes || '',
        addedBy: k.addedBy || '',
        items: Array.isArray(k.items)
          ? k.items.map((ki) => ({
              name: ki.name || '',
              category: ki.category || '',
              price: Number(ki.price || 0),
              quantity: Number(ki.quantity || 1),
              total: Number(ki.total || 0),
              notes: ki.notes || '',
            }))
          : [],
      }))
    : [];
  const items = Array.isArray(order.items)
    ? order.items.map((it) => ({
        ...(it._id ? { _id: String(it._id) } : {}),
        ...(it.product ? { product: String(it.product) } : {}),
        ...(it.recipeId ? { recipeId: String(it.recipeId) } : {}),
        itemType: it.itemType || (it.recipeId ? 'recipe' : 'product'),
        name: it.name || '',
        variantName: it.variantName || it.variant || '',
        category: it.category || '',
        price: Number(it.price || 0),
        quantity: Number(it.quantity || 1),
        total: Number(it.total || 0),
        notes: it.notes || '',
      }))
    : [];
  const latestKot = kotRecords.length > 0 ? kotRecords[kotRecords.length - 1] : null;
  return {
    _id: orderId,
    id: orderId,
    orderId,
    orderNumber: order.orderNumber || '',
    pickupToken: order.pickupToken || '',
    billNumber: order.billNumber || '',
    tenantId: String(order.tenantId || ''),
    serviceType: order.serviceType || 'Dine in',
    tableId: order.tableId ? String(order.tableId) : null,
    tableNumber: order.tableNumber || null,
    tableNames: Array.isArray(order.tableNames) ? order.tableNames : [],
    orderStatus: order.orderStatus || 'CONFIRMED',
    paymentStatus: order.paymentStatus || 'PENDING',
    paymentMethod: order.paymentMethod || 'Pending',
    kotNumber: extra.kotNumber || latestKot?.kotNumber || null,
    kotCount: kotRecords.length,
    kotRecords,
    items,
    itemCount: items.reduce((sum, i) => sum + (Number(i.quantity) || 1), 0),
    subtotal: Number(order.subtotal || 0),
    discount: Number(order.discount || 0),
    discountPercent: Number(order.discountPercent || 0),
    tax: Number(order.tax || 0),
    taxRate: Number(order.taxRate ?? 5),
    taxPricingType: order.taxPricingType || 'exclusive',
    gstEnabled: order.gstEnabled !== false,
    total: Number(order.total || 0),
    kitchenNotes: order.kitchenNotes || '',
    createdAt: order.createdAt || order.updatedAt || new Date().toISOString(),
    updatedAt: order.updatedAt || order.createdAt || new Date().toISOString(),
    ...extra,
  };
}

export function serializeRealtimeTable(table, extra = {}) {
  if (!table) return null;
  const tableId = String(table._id || table.id || '');
  return {
    _id: tableId,
    id: tableId,
    tableId,
    tenantId: String(table.tenantId || ''),
    name: table.name || '',
    section: table.section || 'Main Area',
    status: table.status || 'Available',
    capacity: Number(table.capacity || 4),
    isActive: table.isActive !== false,
    currentOrderId: table.currentOrderId ? String(table.currentOrderId) : null,
    currentOrderNumber: table.currentOrderNumber || '',
    isMergedPrimary: Boolean(table.isMergedPrimary),
    mergedWithTableId: table.mergedWithTableId ? String(table.mergedWithTableId) : null,
    mergedTableIds: Array.isArray(table.mergedTableIds) ? table.mergedTableIds : [],
    mergedTableNames: Array.isArray(table.mergedTableNames) ? table.mergedTableNames : [],
    ...extra,
  };
}
