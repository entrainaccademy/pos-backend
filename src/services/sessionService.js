import mongoose from 'mongoose';
import { getTenantDb } from '../config/tenantDbManager.js';
import { MasterUser, memoryUsers } from '../models/User.js';
import { disconnectUserSockets, disconnectUserSocketsExcept } from '../realtime/socketServer.js';

/**
 * Revokes server-side sessions (the existing `activeSessions` list on the user record) and disconnects the realtime
 * connections that belong to them. Reuses the existing session storage: no new collection or schema.
 *
 *   sessionId          -> revoke exactly that session (normal logout, admin "end this session")
 *   exceptSessionId    -> revoke every session except that one ("log out other devices")
 *   neither            -> revoke every session of the user (logout everywhere, password change/reset, deactivation)
 *
 * The user's sessions live in the tenant users collection and in the platform user registry; both are updated.
 * Throws if the database update fails, so callers can fail closed instead of reporting a logout that did not happen.
 */
export async function revokeUserSessions({ userId, email, tenantId = null, sessionId = null, exceptSessionId = null }) {
  const cleanEmail = String(email || '').toLowerCase().trim();
  const update = sessionId
    ? { $pull: { activeSessions: { sessionId } } }
    : exceptSessionId
    ? { $pull: { activeSessions: { sessionId: { $ne: exceptSessionId } } } }
    : { $set: { activeSessions: [] } };

  if (mongoose.connection.readyState === 1 && cleanEmail) {
    if (tenantId) {
      await getTenantDb(tenantId).collection('users').updateOne({ email: cleanEmail }, update);
    }
    await MasterUser.updateOne({ email: cleanEmail }, update);
  } else if (Array.isArray(memoryUsers)) {
    const mem = memoryUsers.find((u) => (userId && String(u._id) === String(userId)) || (cleanEmail && u.email === cleanEmail));
    if (mem && Array.isArray(mem.activeSessions)) {
      if (sessionId) mem.activeSessions = mem.activeSessions.filter((s) => s.sessionId !== sessionId);
      else if (exceptSessionId) mem.activeSessions = mem.activeSessions.filter((s) => s.sessionId === exceptSessionId);
      else mem.activeSessions = [];
    }
  }

  if (sessionId) return disconnectUserSockets(userId, sessionId);
  if (exceptSessionId) return disconnectUserSocketsExcept(userId, exceptSessionId);
  return disconnectUserSockets(userId);
}
