import { Server } from 'socket.io';
import mongoose from 'mongoose';
import { decodeAuthToken, getLiveUser, findShopStatusRecord } from '../middleware/authMiddleware.js';
import { ensureTenantRegistryFresh, normalizeTenantId, isActiveShopStatus, readShopRecordsFresh } from '../config/tenantRegistry.js';
import { isProductionEnvironment } from '../config/db.js';

let ioInstance = null;

// ---------------------------------------------------------------------------------------------
// Realtime authorization sweep (Step 8.4.1 corrections)
//
// A handshake proves authorization only at connect time. One shared, batched sweep re-validates every connected
// socket on a fixed interval: a single query for ALL tenants that currently have sockets (never per socket), and
// none at all when no socket is connected. Sockets of shops that are no longer explicitly 'active' are disconnected,
// and in production an unreachable database disconnects every authenticated socket (fail closed). Reconnection
// requires a full, fresh handshake. The timer exists only while at least one authenticated socket is connected.
// Scheduled revalidation cadence = the sweep interval (default 10s, POS_REALTIME_SWEEP_MS) PLUS query and scheduling
// time. This is a cadence, not a guaranteed maximum: the shop query has no timeout and no stall watchdog, so a slow
// database delays revalidation by the duration of the stall (an erroring query fails closed immediately). Overlapping
// sweeps are prevented (a running sweep skips new ticks). Bounded timeouts and stall handling are Step 8.4.3
// requirements. Every instance sweeps the shared database itself, but there is no push-based cross-instance
// invalidation (shared invalidation is a requirement before multi-instance rollout).
// ---------------------------------------------------------------------------------------------
const DEFAULT_SWEEP_MS = 10 * 1000;
let sweepTimer = null;
let sweepRunning = false;
let realtimeSuspended = false;
const blockedTenants = new Set();
const sweepStats = { ticks: 0, shopQueries: 0, disconnected: 0, lastTickAt: null, lastError: null };

const sweepIntervalMs = () => {
  const n = Number(process.env.POS_REALTIME_SWEEP_MS);
  return Number.isFinite(n) && n >= 50 ? n : DEFAULT_SWEEP_MS;
};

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

export async function runRealtimeAuthorizationSweep() {
  if (!ioInstance || sweepRunning) return;
  sweepRunning = true;
  try {
    const sockets = authenticatedSockets();
    sweepStats.ticks += 1;
    sweepStats.lastTickAt = Date.now();

    if (isProductionEnvironment() && mongoose.connection.readyState !== 1) {
      realtimeSuspended = true;
      for (const s of sockets) dropSocket(s, 'AUTHORIZATION_UNAVAILABLE', 'Authorization cannot be verified; please reconnect.');
      return;
    }
    if (mongoose.connection.readyState !== 1) return; // offline development mode: nothing to verify against

    const tenantIds = [...new Set(sockets.filter((s) => s.data.user.role !== 'superadmin' && s.data.user.tenantId).map((s) => s.data.user.tenantId))];
    if (tenantIds.length === 0) {
      realtimeSuspended = false;
      blockedTenants.clear();
      return;
    }
    sweepStats.shopQueries += 1;
    const records = await readShopRecordsFresh(tenantIds);
    realtimeSuspended = false;
    blockedTenants.clear();
    for (const id of tenantIds) {
      const rec = records.get(lowerTenant(id));
      if (!rec || !isActiveShopStatus(rec.status)) blockedTenants.add(lowerTenant(id));
    }
    if (blockedTenants.size > 0) {
      for (const s of sockets) {
        if (s.data.user.tenantId && blockedTenants.has(lowerTenant(s.data.user.tenantId))) {
          dropSocket(s, 'SHOP_NOT_ACTIVE', 'Shop access is no longer active.');
        }
      }
    }
  } catch (err) {
    // Verification itself failed: fail closed
    sweepStats.lastError = String(err?.message || err).slice(0, 120);
    realtimeSuspended = true;
    for (const s of authenticatedSockets()) dropSocket(s, 'AUTHORIZATION_UNAVAILABLE', 'Authorization cannot be verified; please reconnect.');
  } finally {
    sweepRunning = false;
  }
}

function startRealtimeSweep() {
  if (sweepTimer) return;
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

/** Diagnostics for tests and operations: timer count, last tick, suspension and blocked tenants. */
export function getRealtimeSweepStats() {
  return {
    running: Boolean(sweepTimer),
    timers: sweepTimer ? 1 : 0,
    intervalMs: sweepTimer ? sweepIntervalMs() : null,
    suspended: realtimeSuspended,
    blockedTenants: [...blockedTenants],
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

      if (decoded.sessionId && Array.isArray(liveUser.activeSessionIds)) {
        if (!liveUser.activeSessionIds.includes(decoded.sessionId)) {
          return next(new Error('Unauthorized: Session has been revoked.'));
        }
      }

      if (liveUser.passwordUpdatedAt) {
        const pwdUpdatedMs = new Date(liveUser.passwordUpdatedAt).getTime();
        const invalidated =
          decoded.pwdAt !== undefined
            ? pwdUpdatedMs > Number(decoded.pwdAt)
            : Boolean(decoded.iat && Math.floor(pwdUpdatedMs / 1000) > Number(decoded.iat));
        if (invalidated) {
          return next(new Error('Unauthorized: Session invalidated after password change.'));
        }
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
  if (realtimeSuspended || blockedTenants.has(lowerTenant(tenantId))) return false;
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
