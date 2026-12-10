import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';

import { MasterUser } from '../models/User.js';
import { PERMISSIONS } from '../config/permissions.js';
import { connectDB } from '../config/db.js';

/**
 * One-time, explicit provisioning of the platform Super Admin (Step 8.4.4).
 *
 * There is no default Super Admin: the server never creates one at startup and no HTTP route can. An operator runs
 *
 *     npm run provision:superadmin
 *
 * with PROVISION_SUPERADMIN_EMAIL and PROVISION_SUPERADMIN_PASSWORD set in the environment of that one command.
 * Those two variables are read ONLY by this script, never by the running server, and they are not kept anywhere.
 *
 * Guarantees:
 *   - credentials must be supplied and valid (see validateProvisioningCredentials); nothing is ever defaulted
 *   - the account is created in the platform database (platform_master) with a bcrypt hash; the password and hash are
 *     never logged
 *   - an existing Super Admin is never modified or overwritten: repeating the command is safe and does nothing
 *   - concurrent runs cannot create two Super Admins: the account is inserted with a fixed _id, so the database itself
 *     rejects the second insert
 */

const SUPERADMIN_DOCUMENT_ID = '535550455241444d494e0001'; // fixed so a concurrent second insert fails at the database

export class ProvisioningError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProvisioningError';
    this.code = code;
  }
}

// bcrypt (including bcryptjs) uses only the first 72 BYTES of a password and silently ignores the rest. A longer
// password would give the operator a false sense of strength, so it is rejected, never truncated or altered.
const MAX_PASSWORD_BYTES = 72;
const MIN_PASSWORD_CHARACTERS = 12;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Returns the normalized credentials or throws a ProvisioningError. Never echoes the password. */
export function validateProvisioningCredentials({ email, password } = {}) {
  if (email === undefined || email === null || password === undefined || password === null || String(email).trim() === '' || String(password) === '') {
    throw new ProvisioningError('MISSING_CREDENTIALS', 'PROVISION_SUPERADMIN_EMAIL and PROVISION_SUPERADMIN_PASSWORD must both be set.');
  }
  const cleanEmail = String(email).trim().toLowerCase();
  if (cleanEmail.length > 254 || !EMAIL_PATTERN.test(cleanEmail)) {
    throw new ProvisioningError('INVALID_EMAIL', 'The provisioning e-mail address is not valid.');
  }
  const plain = String(password);
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(plain)).length;
  if (
    [...plain].length < MIN_PASSWORD_CHARACTERS ||
    Buffer.byteLength(plain, 'utf8') > MAX_PASSWORD_BYTES ||
    plain !== plain.trim() ||
    classes < 3 ||
    new Set(plain).size < 6
  ) {
    throw new ProvisioningError(
      'INVALID_PASSWORD',
      'The provisioning password must be at least 12 characters and at most 72 bytes in UTF-8 (a non-ASCII character uses 2-4 bytes), without leading/trailing spaces, mixing at least three of: lowercase, uppercase, digits, symbols.'
    );
  }
  return { email: cleanEmail, password: plain };
}

export const maskEmail = (email) => {
  const [local = '', domain = ''] = String(email).split('@');
  return `${local.slice(0, 1)}***@${domain}`;
};

/**
 * Creates the Super Admin in platform_master if (and only if) none exists. Returns { created, status }.
 * Throws ProvisioningError for bad input, a missing database connection, or an e-mail that belongs to another account.
 */
export async function provisionSuperAdmin(credentials) {
  const { email, password } = validateProvisioningCredentials(credentials);
  if (mongoose.connection.readyState !== 1) {
    throw new ProvisioningError('DATABASE_UNAVAILABLE', 'A MongoDB connection is required to provision the Super Admin.');
  }

  const existing = await MasterUser.findOne({ role: 'superadmin' }).select('_id').lean();
  if (existing) return { created: false, status: 'already-provisioned' };

  const emailOwner = await MasterUser.findOne({ email }).select('_id').lean();
  if (emailOwner) {
    throw new ProvisioningError('EMAIL_IN_USE', 'That e-mail address already belongs to another account; choose a different one.');
  }

  const hash = await bcrypt.hash(password, 10);
  try {
    await MasterUser.create({
      _id: new mongoose.Types.ObjectId(SUPERADMIN_DOCUMENT_ID),
      name: 'Platform Super Admin',
      email,
      password: hash,
      role: 'superadmin',
      tenantId: null,
      databaseName: 'platform_master',
      shopName: 'Platform Central',
      branch: 'Global Operations',
      status: 'active',
      permissions: Object.values(PERMISSIONS),
    });
  } catch (err) {
    if (err?.code !== 11000) throw err;
    // A duplicate key means SOMETHING holds the fixed id or the e-mail. Only a Super Admin that really exists justifies
    // "already provisioned" (a concurrent run won). Anything else is a conflict: nothing is overwritten, promoted, deleted
    // or retried under another id, and no success is reported.
    let winner = null;
    try {
      winner = await MasterUser.findOne({ role: 'superadmin' }).select('_id').lean();
    } catch {
      throw new ProvisioningError('PROVISIONING_FAILED', 'Provisioning could not be verified (database error); no Super Admin was confirmed.');
    }
    if (winner) return { created: false, status: 'already-provisioned' };
    throw new ProvisioningError(
      'PROVISIONING_CONFLICT',
      'The account could not be created because an unrelated record already uses the reserved identifier or the e-mail address. Nothing was changed; resolve the conflict and run the command again.'
    );
  }
  return { created: true, status: 'created' };
}

/** Command-line entry. `env` and `out` are parameters so the behaviour can be tested without touching process state. */
export async function runProvisioningCommand({ env = process.env, out = console, connect = connectDB } = {}) {
  const credentials = { email: env.PROVISION_SUPERADMIN_EMAIL, password: env.PROVISION_SUPERADMIN_PASSWORD };
  // The credentials exist only for this command; they are not left in the environment object afterwards
  delete env.PROVISION_SUPERADMIN_EMAIL;
  delete env.PROVISION_SUPERADMIN_PASSWORD;
  try {
    validateProvisioningCredentials(credentials);
    if (mongoose.connection.readyState !== 1 && !(await connect())) {
      throw new ProvisioningError('DATABASE_UNAVAILABLE', 'Could not connect to MongoDB (check MONGODB_URI).');
    }
    const result = await provisionSuperAdmin(credentials);
    if (result.created) out.log(`[PROVISION] Super Admin account created for ${maskEmail(credentials.email)}.`);
    else out.log('[PROVISION] A Super Admin account already exists; nothing was changed.');
    return { exitCode: 0, ...result };
  } catch (err) {
    out.error(`[PROVISION] ${err instanceof ProvisioningError ? `${err.code}: ${err.message}` : 'Provisioning failed unexpectedly.'}`);
    return { exitCode: 1, created: false, status: err?.code || 'error' };
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  if (process.env.NODE_ENV !== 'test') {
    dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env') });
  }
  runProvisioningCommand().then(async ({ exitCode }) => {
    await mongoose.disconnect().catch(() => {});
    process.exit(exitCode);
  });
}
