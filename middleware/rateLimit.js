/**
 * Rate limiters for sensitive public endpoints (ISS-011a).
 *
 * Clients are identified by req.ip. Express only derives req.ip from X-Forwarded-For when
 * "trust proxy" is configured (see TRUST_PROXY_HOPS in server.js); by default forwarded
 * headers are NOT trusted, so a client cannot dodge the limits by spoofing them.
 *
 * Limits are counted per process (in memory). With several API instances, move to a shared
 * store (e.g. Redis) — not needed for the current single-instance setup.
 *
 * Responses are identical whether or not an account exists (no account enumeration).
 */
const { rateLimit } = require('express-rate-limit');

const minutes = (n) => n * 60 * 1000;

const make = ({ windowMinutes, limit, message, skipSuccessfulRequests = false }) =>
  rateLimit({
    windowMs: minutes(windowMinutes),
    limit,
    skipSuccessfulRequests,
    standardHeaders: 'draft-7', // RateLimit + Retry-After headers
    legacyHeaders: false,
    statusCode: 429,
    message: { message },
  });

const loginLimiter = make({
  windowMinutes: 15,
  limit: 10,
  skipSuccessfulRequests: true, // only failed attempts count
  message: 'Too many login attempts. Please wait 15 minutes and try again.',
});

const forgotPasswordLimiter = make({
  windowMinutes: 15,
  limit: 5,
  message: 'Too many password reset requests. Please wait 15 minutes and try again.',
});

const resetPasswordLimiter = make({
  windowMinutes: 15,
  limit: 10,
  message: 'Too many password reset attempts. Please wait 15 minutes and try again.',
});

const registerLimiter = make({
  windowMinutes: 60,
  limit: 5,
  message: 'Too many registration attempts. Please try again later.',
});

const applyLimiter = make({
  windowMinutes: 60,
  limit: 5,
  message: 'Too many membership applications from this network. Please try again later.',
});

module.exports = {
  loginLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
  registerLimiter,
  applyLimiter,
};
