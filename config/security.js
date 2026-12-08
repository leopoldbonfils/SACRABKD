/**
 * Central security configuration helpers.
 *
 * - JWT secret: read only from the environment; never logged; no hardcoded fallback.
 * - Password policy: shared by registration, password change, reset and the staff CLI.
 * - Admin public URL: used to build password-reset links; never defaults to localhost.
 */
const crypto = require('crypto');

const MIN_JWT_SECRET_LENGTH = 32;

// SHA-256 of secrets known to be compromised (e.g. the fallback that used to be committed
// to this repository). Stored as hashes so the secret values themselves are not repeated here.
const COMPROMISED_JWT_SECRET_HASHES = new Set([
  '7f306eeceab40e80b1e721f94a52d8d465b14209e516c26d82a71b082be34c5f',
]);

const isProduction = () => process.env.NODE_ENV === 'production';

/**
 * Inspect the configured JWT secret without revealing it.
 * @returns {{ ok: boolean, problems: string[] }}
 */
const assessJwtSecret = (secret = process.env.JWT_SECRET) => {
  const problems = [];
  if (!secret) {
    problems.push('JWT_SECRET is not set');
  } else {
    if (secret.length < MIN_JWT_SECRET_LENGTH) {
      problems.push(`JWT_SECRET is shorter than ${MIN_JWT_SECRET_LENGTH} characters`);
    }
    const hash = crypto.createHash('sha256').update(secret).digest('hex');
    if (COMPROMISED_JWT_SECRET_HASHES.has(hash)) {
      problems.push('JWT_SECRET matches a value known to be compromised (it was committed to source control)');
    }
    if (new Set(secret).size < 10) {
      problems.push('JWT_SECRET has too little variety to be random');
    }
  }
  return { ok: problems.length === 0, problems };
};

/**
 * Validate the JWT secret at startup.
 * - Missing secret: always fatal (there is no fallback any more).
 * - Weak or compromised secret: fatal in production, loud warning elsewhere.
 * Throws an Error whose message never contains the secret.
 */
const validateJwtSecretOrThrow = () => {
  const { ok, problems } = assessJwtSecret();
  if (ok) return;
  const missing = !process.env.JWT_SECRET;
  if (missing || isProduction()) {
    throw new Error(
      `Insecure JWT configuration: ${problems.join('; ')}. ` +
      'Set a strong random JWT_SECRET (see docs/SECURITY_OPERATIONS.md). Refusing to start.'
    );
  }
  console.warn(`[security] WARNING (non-production only): ${problems.join('; ')}. ` +
    'This configuration would be refused with NODE_ENV=production. See docs/SECURITY_OPERATIONS.md.');
};

/** Returns the JWT secret or throws if none is configured. Never falls back to a default. */
const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not configured');
  return secret;
};

const JWT_ALGORITHM = 'HS256';
const getJwtExpiresIn = () => process.env.JWT_EXPIRES_IN || '30d';

/* ── Password policy ───────────────────────────────────────────── */
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 128; // bcrypt only uses the first 72 bytes; cap input size

/** @returns {string|null} an error message, or null when the password is acceptable */
const validatePassword = (password) => {
  if (typeof password !== 'string' || password.length === 0) return 'Password is required';
  if (password.length < PASSWORD_MIN_LENGTH) return `Password must be at least ${PASSWORD_MIN_LENGTH} characters long`;
  if (password.length > PASSWORD_MAX_LENGTH) return `Password must be at most ${PASSWORD_MAX_LENGTH} characters long`;
  if (Buffer.byteLength(password, 'utf8') > 72) return 'Password is too long (maximum 72 bytes)';
  return null;
};

const BCRYPT_ROUNDS = 12;

/* ── Admin public URL (for reset links) ────────────────────────── */
/**
 * Returns the validated admin base URL (no trailing slash) or null when it is missing/invalid.
 * Rules: must be an absolute http(s) URL without credentials, query or fragment;
 * HTTPS is mandatory when NODE_ENV=production. There is deliberately NO default value.
 */
const getAdminPublicUrl = () => {
  const raw = process.env.ADMIN_PUBLIC_URL;
  if (!raw || !raw.trim()) return { url: null, reason: 'ADMIN_PUBLIC_URL is not set' };
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return { url: null, reason: 'ADMIN_PUBLIC_URL is not a valid absolute URL' };
  }
  if (!['https:', 'http:'].includes(u.protocol)) return { url: null, reason: 'ADMIN_PUBLIC_URL must use https' };
  if (isProduction() && u.protocol !== 'https:') return { url: null, reason: 'ADMIN_PUBLIC_URL must use https in production' };
  if (u.username || u.password || u.search || u.hash) {
    return { url: null, reason: 'ADMIN_PUBLIC_URL must not contain credentials, a query string or a fragment' };
  }
  return { url: u.toString().replace(/\/+$/, ''), reason: null };
};

module.exports = {
  assessJwtSecret,
  validateJwtSecretOrThrow,
  getJwtSecret,
  getJwtExpiresIn,
  JWT_ALGORITHM,
  validatePassword,
  PASSWORD_MIN_LENGTH,
  BCRYPT_ROUNDS,
  getAdminPublicUrl,
  isProduction,
};
