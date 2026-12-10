import jwt from 'jsonwebtoken';

/**
 * Centralized JWT configuration, signing and verification (Step 8.4.3).
 *
 * Every token in the platform (HTTP requests and the Socket.IO handshake) is signed and verified here, so the two
 * can never drift apart. There is NO fallback secret: a missing, empty, weak or known-example secret makes signing
 * and verification refuse to work (and the server refuses to start).
 *
 * Secret strength policy (enforced by validateJwtSecret):
 *   - at least 32 characters (use 48+ random bytes, e.g. node -e "console.log(require('crypto').randomBytes(48).toString('hex'))")
 *   - no leading/trailing whitespace
 *   - at least 12 distinct characters (rejects repeated or trivially patterned values)
 *   - not one of the known example/fallback values that ever shipped in this repository
 * Secrets are never logged and never included in error messages.
 *
 * Configuration is PINNED for the process lifetime: the first successful validation (at startup through
 * assertJwtConfiguration(), otherwise on first use) freezes the secret, issuer and audience. Later changes to the
 * environment cannot alter how tokens are signed or verified; changing the configuration requires a process restart.
 * An invalid configuration is never pinned and never falls back to anything: every operation keeps failing closed.
 */

export const JWT_ALGORITHM = 'HS256';
export const JWT_MAX_LIFETIME_SECONDS = 12 * 60 * 60; // 12 hours; no refresh tokens
export const JWT_ISSUER = process.env.JWT_ISSUER || 'nexpos-api';
export const JWT_AUDIENCE = process.env.JWT_AUDIENCE || 'nexpos-app';
export const SESSION_MAX_AGE_MS = JWT_MAX_LIFETIME_SECONDS * 1000;

const MIN_SECRET_LENGTH = 32;
const MIN_DISTINCT_CHARS = 12;
// Values that were published in source or .env.example at some point: never acceptable, whatever else is true
const KNOWN_WEAK_SECRETS = new Set([
  'laban_pos_fallback_jwt_secret',
  'laban_dessert_pos_super_secret_jwt_key_2026',
]);

export class JwtConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JwtConfigError';
    this.code = 'JWT_CONFIGURATION_INVALID';
  }
}

export class JwtValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'JwtValidationError';
    this.code = code;
  }
}

/** Returns null when the secret is acceptable, otherwise a short reason (never containing the secret). */
export function validateJwtSecret(secret) {
  if (typeof secret !== 'string' || secret.length === 0) return 'JWT_SECRET is not set.';
  if (secret !== secret.trim()) return 'JWT_SECRET must not have leading or trailing whitespace.';
  if (secret.length < MIN_SECRET_LENGTH) return `JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters.`;
  if (KNOWN_WEAK_SECRETS.has(secret.toLowerCase())) return 'JWT_SECRET is a known example or fallback value.';
  if (new Set(secret).size < MIN_DISTINCT_CHARS) return `JWT_SECRET must contain at least ${MIN_DISTINCT_CHARS} distinct characters.`;
  return null;
}

let pinnedConfig = null;

/** Validates the environment once and freezes the result; returns the pinned configuration on every later call. */
function activeConfig() {
  if (pinnedConfig) return pinnedConfig;
  const secret = process.env.JWT_SECRET;
  const problem = validateJwtSecret(secret);
  if (problem) throw new JwtConfigError(problem);
  pinnedConfig = Object.freeze({ secret, issuer: JWT_ISSUER, audience: JWT_AUDIENCE });
  return pinnedConfig;
}

/** The pinned signing secret. Throws JwtConfigError when no valid secret was configured (nothing is ever substituted). */
export function getJwtSecret() {
  return activeConfig().secret;
}

/** Called at startup: refuses to boot with an invalid JWT configuration and pins the validated configuration. */
export function assertJwtConfiguration() {
  activeConfig();
  return true;
}

const SESSION_ID = /^sess_[A-Za-z0-9_-]{8,64}$/;
const ROLES = new Set(['superadmin', 'shopadmin', 'admin', 'manager', 'cashier', 'waiter', 'kitchen', 'accountant', 'inventory', 'storekeeper', 'staff']);
const isNonEmptyString = (v, max = 128) => typeof v === 'string' && v.length > 0 && v.length <= max;

const MAX_CLOCK_SKEW_SECONDS = 5; // the only time tolerance: issued-at / expiry may lead server time by at most this
const isInt = (v) => typeof v === 'number' && Number.isSafeInteger(v);
const serverNowSeconds = () => Math.floor(Date.now() / 1000);

/** Identity and session claims (types and required fields). Throws JwtValidationError. */
function validateIdentityClaims(c) {
  const bad = (code, msg) => {
    throw new JwtValidationError(code, msg);
  };
  if (!c || typeof c !== 'object' || Array.isArray(c)) bad('TOKEN_CLAIMS_INVALID', 'Token claims are not an object.');
  if (!isNonEmptyString(c.id, 64)) bad('TOKEN_IDENTITY_INVALID', 'Token has no valid user identity.');
  if (typeof c.sessionId !== 'string' || !SESSION_ID.test(c.sessionId)) bad('TOKEN_SESSION_INVALID', 'Token has no valid session identity.');
  if (!isNonEmptyString(c.email, 254)) bad('TOKEN_IDENTITY_INVALID', 'Token has no valid e-mail claim.');
  if (typeof c.role !== 'string' || !ROLES.has(c.role)) bad('TOKEN_ROLE_INVALID', 'Token has an unsupported role.');
  if (c.tenantId !== null && !isNonEmptyString(c.tenantId, 64)) bad('TOKEN_TENANT_INVALID', 'Token tenant claim is invalid.');
  if (c.role === 'superadmin' ? c.tenantId !== null : c.tenantId === null) bad('TOKEN_TENANT_INVALID', 'Token tenant claim does not match its role.');
  if (c.pwdAt !== undefined && typeof c.pwdAt !== 'number') bad('TOKEN_CLAIMS_INVALID', 'Token pwdAt claim is invalid.');
}

/**
 * Time claims against ONE server-time reading (`now`, whole seconds):
 *   iat and exp must be integers; exp > iat; exp - iat <= 12 h; iat may lead server time by at most 5 s;
 *   exp must be in the future and at most 12 h + 5 s ahead. There is no grace period for expired tokens.
 */
function validateTimeClaims(c, now) {
  const bad = (code, msg) => {
    throw new JwtValidationError(code, msg);
  };
  if (!isInt(c.iat) || !isInt(c.exp)) bad('TOKEN_TIMES_INVALID', 'Token must carry integer iat and exp claims.');
  if (c.exp <= c.iat) bad('TOKEN_TIMES_INVALID', 'Token expiry must be after its issue time.');
  if (c.exp - c.iat > JWT_MAX_LIFETIME_SECONDS) bad('TOKEN_LIFETIME_EXCESSIVE', 'Token lifetime exceeds the allowed maximum.');
  if (c.iat > now + MAX_CLOCK_SKEW_SECONDS) bad('TOKEN_ISSUED_IN_FUTURE', 'Token issue time is in the future.');
  if (c.exp > now + JWT_MAX_LIFETIME_SECONDS + MAX_CLOCK_SKEW_SECONDS) bad('TOKEN_EXPIRY_TOO_FAR', 'Token expiry is beyond the allowed horizon.');
  if (c.exp <= now) bad('TOKEN_EXPIRED', 'Token has expired.');
}

/** Validates the full claim set of a verified token. `now` (epoch seconds) exists so tests can pin the clock. */
export function validateTokenClaims(c, { now = serverNowSeconds() } = {}) {
  validateIdentityClaims(c);
  validateTimeClaims(c, now);
  return c;
}

/**
 * Signs an authentication token. HS256 only, mandatory expiry (12 h), issuer and audience.
 * The payload must already carry the identity and session claims (they are validated before signing).
 */
export function signAuthToken(payload, { expiresInSeconds = JWT_MAX_LIFETIME_SECONDS } = {}) {
  if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0 || expiresInSeconds > JWT_MAX_LIFETIME_SECONDS) {
    throw new JwtConfigError('Requested token lifetime is outside the allowed range.');
  }
  const { secret, issuer, audience } = activeConfig();
  const claims = JSON.parse(JSON.stringify(payload)); // plain JSON claims (ObjectId -> string)
  validateIdentityClaims(claims);
  return jwt.sign(claims, secret, { algorithm: JWT_ALGORITHM, expiresIn: expiresInSeconds, issuer, audience });
}

/**
 * Verifies a token: signature (HS256 only), expiry, issuer, audience, maximum age and the claim set.
 * Throws jsonwebtoken errors (TokenExpiredError, JsonWebTokenError) or JwtValidationError / JwtConfigError.
 */
export function verifyAuthToken(token, { now = serverNowSeconds() } = {}) {
  const { secret, issuer, audience } = activeConfig();
  const claims = jwt.verify(token, secret, {
    algorithms: [JWT_ALGORITHM],
    issuer,
    audience,
    maxAge: `${JWT_MAX_LIFETIME_SECONDS}s`,
    clockTolerance: 0,
    clockTimestamp: now,
  });
  return validateTokenClaims(claims, { now });
}
