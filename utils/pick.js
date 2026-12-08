/**
 * Return a new object containing only the allowed keys that are present (not undefined) in `source`.
 * Used to replace `model.update(req.body)` with explicit allow-lists (mass-assignment protection).
 */
const pick = (source, allowed) => {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      out[key] = source[key];
    }
  }
  return out;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isValidEmail = (email) => typeof email === 'string' && email.length <= 254 && EMAIL_RE.test(email);

const isNonEmptyString = (v, max = 255) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

module.exports = { pick, isValidEmail, isNonEmptyString };
