import mongoose from 'mongoose';
import { isProductionEnvironment } from './db.js';

/**
 * Tenant registry: the authoritative, platform-level list of shops that may have a tenant database.
 *
 * Nothing in the request path may obtain a tenant database handle or model for an identifier that is not
 * registered here. Client-supplied identifiers (headers, query, body) are only ever candidates that must be
 * validated against this registry; they are never trusted on their own.
 */

export class TenantAccessError extends Error {
  constructor(message = 'Tenant access denied.', { statusCode = 403, code = 'TENANT_ACCESS_DENIED' } = {}) {
    super(message);
    this.name = 'TenantAccessError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** A shop grants operational (non-Super-Admin) access only when its status is exactly 'active'. */
export const isActiveShopStatus = (status) => status === 'active';

export const databaseUnavailableError = () =>
  new TenantAccessError('Service temporarily unavailable: authorization cannot be verified.', {
    statusCode: 503,
    code: 'DATABASE_UNAVAILABLE',
  });

// Identifiers that can never name a tenant (platform databases, MongoDB system databases, sentinel strings)
export const RESERVED_TENANT_IDS = new Set([
  'platform_master',
  'platform',
  'master',
  'admin',
  'local',
  'config',
  'system',
  'test',
  'null',
  'undefined',
]);

const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{2,63}$/;

/**
 * Returns the canonical (trimmed, lower-case) tenant id, or null when the value is not a well-formed,
 * non-reserved shop identifier.
 */
export function normalizeTenantId(raw) {
  if (typeof raw !== 'string') return null;
  const id = raw.trim().toLowerCase();
  if (!TENANT_ID_PATTERN.test(id)) return null;
  if (RESERVED_TENANT_IDS.has(id)) return null;
  return id;
}

const REGISTRY_TTL_MS = 15 * 1000;
const NEGATIVE_TTL_MS = 10 * 1000;
const MAX_NEGATIVE_ENTRIES = 500;

let registry = new Map(); // canonical id -> { shopId, name, status }
let loadedAt = 0;
let invalidated = true;
let inflight = null;
const negativeCache = new Map(); // canonical id -> expiry timestamp (bounded)

// The raw status is kept on purpose: a missing/unknown value must never be treated as 'active'
const toEntry = (shop) => ({ shopId: String(shop.shopId), name: shop.name || '', status: shop.status });

async function loadRegistry() {
  // Production without a database: never replace the registry with the (empty) offline list. Keep what we have and
  // force a reload on the first request after the database returns.
  if (isProductionEnvironment() && mongoose.connection.readyState !== 1) {
    invalidated = true;
    return;
  }
  const next = new Map();
  if (mongoose.connection.readyState === 1) {
    const shops = await mongoose.connection
      .useDb('platform_master', { useCache: true })
      .collection('shops')
      .find({}, { projection: { shopId: 1, name: 1, status: 1 } })
      .toArray();
    for (const shop of shops) {
      const id = normalizeTenantId(String(shop.shopId || ''));
      if (id) next.set(id, toEntry(shop));
    }
  } else {
    // Offline development mode only: the in-memory shop list
    const { memoryShops } = await import('../models/Shop.js');
    for (const shop of memoryShops || []) {
      const id = normalizeTenantId(String(shop.shopId || ''));
      if (id) next.set(id, toEntry(shop));
    }
  }
  registry = next;
  loadedAt = Date.now();
  invalidated = false;
  negativeCache.clear();
}

/** Refreshes the registry now (single in-flight load). */
export async function refreshTenantRegistry() {
  if (!inflight) {
    inflight = loadRegistry().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

/** Marks the registry stale; the next request reloads it. Call after any shop is created, changed or removed. */
export function invalidateTenantRegistry() {
  invalidated = true;
}

/** Cheap per-request freshness check (reloads at most every few seconds). */
export async function ensureTenantRegistryFresh() {
  if (invalidated || Date.now() - loadedAt > REGISTRY_TTL_MS) {
    await refreshTenantRegistry();
  }
}

/** Synchronous lookup against the current cache. Never creates or loads anything. */
export function lookupRegisteredTenant(rawId) {
  const id = normalizeTenantId(rawId);
  return id ? registry.get(id) || null : null;
}

export function isRegisteredTenantSync(rawId) {
  return Boolean(lookupRegisteredTenant(rawId));
}

/**
 * Authoritative asynchronous lookup. Refreshes if needed and, on a cache miss, checks the platform collection once
 * per identifier per few seconds (bounded negative cache) so shops created by another instance are found.
 */
export async function resolveRegisteredTenant(rawId) {
  const id = normalizeTenantId(rawId);
  if (!id) return null;
  await ensureTenantRegistryFresh();
  const cached = registry.get(id);
  if (cached) return cached;

  const negativeUntil = negativeCache.get(id);
  if (negativeUntil && negativeUntil > Date.now()) return null;

  if (mongoose.connection.readyState === 1) {
    const shop = await mongoose.connection
      .useDb('platform_master', { useCache: true })
      .collection('shops')
      .findOne({ shopId: id }, { projection: { shopId: 1, name: 1, status: 1 } });
    if (shop) {
      const entry = toEntry(shop);
      registry.set(id, entry);
      return entry;
    }
  }
  if (negativeCache.size >= MAX_NEGATIVE_ENTRIES) {
    negativeCache.delete(negativeCache.keys().next().value);
  }
  negativeCache.set(id, Date.now() + NEGATIVE_TTL_MS);
  return null;
}

/** Test/diagnostic helper: current registry size. */
export const registrySize = () => registry.size;

const platformShops = () => mongoose.connection.useDb('platform_master', { useCache: true }).collection('shops');

/**
 * Authoritative, uncached read of one shop's current record from the platform registry.
 * Returns null when the shop does not exist. Throws DATABASE_UNAVAILABLE when the platform database cannot be used,
 * so callers fail closed instead of trusting stale state.
 */
export async function readShopRecordFresh(rawId) {
  const id = normalizeTenantId(rawId);
  if (!id) return null;
  if (mongoose.connection.readyState !== 1) throw databaseUnavailableError();
  return platformShops().findOne({ shopId: id }, { projection: { shopId: 1, name: 1, status: 1 } });
}

/** One batched, uncached read for several shops (used by the realtime authorization sweep). Map: canonical id -> record. */
export async function readShopRecordsFresh(rawIds, { maxTimeMS } = {}) {
  const ids = [...new Set(rawIds.map((r) => normalizeTenantId(String(r || ''))).filter(Boolean))];
  const found = new Map();
  if (ids.length === 0) return found;
  if (mongoose.connection.readyState !== 1) throw databaseUnavailableError();
  const rows = await platformShops()
    .find({ shopId: { $in: ids } }, { projection: { shopId: 1, name: 1, status: 1 }, ...(maxTimeMS ? { maxTimeMS } : {}) })
    .toArray();
  for (const row of rows) found.set(String(row.shopId).toLowerCase(), row);
  return found;
}
