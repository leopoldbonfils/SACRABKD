/**
 * Mail sending abstraction.
 *
 * EMAIL_TRANSPORT=brevo (default): real email through the Brevo HTTP API (config/brevo.js).
 * EMAIL_TRANSPORT=mock: no network; each message is appended as one JSON line to the file named in
 *   MOCK_EMAIL_OUTBOX. Intended for automated tests only and refused when NODE_ENV=production.
 *
 * Nothing in this module logs API keys, tokens or message bodies.
 */
const fs = require('fs');
const { isProduction } = require('../config/security');

class EmailNotConfiguredError extends Error {}

const PLACEHOLDER_KEYS = new Set(['', 'your-brevo-api-key-here']);

const maskEmail = (email) => {
  if (typeof email !== 'string' || !email.includes('@')) return '(invalid)';
  const [local, domain] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
};

const sendEmail = async (message) => {
  const transport = process.env.EMAIL_TRANSPORT || 'brevo';

  if (transport === 'mock') {
    if (isProduction()) throw new EmailNotConfiguredError('EMAIL_TRANSPORT=mock is not allowed in production');
    const outbox = process.env.MOCK_EMAIL_OUTBOX;
    if (!outbox) throw new EmailNotConfiguredError('MOCK_EMAIL_OUTBOX is required when EMAIL_TRANSPORT=mock');
    fs.appendFileSync(outbox, JSON.stringify({ ...message, sentAt: new Date().toISOString() }) + '\n');
    return { mocked: true };
  }

  if (transport !== 'brevo') throw new EmailNotConfiguredError(`Unknown EMAIL_TRANSPORT "${transport}"`);
  if (PLACEHOLDER_KEYS.has(process.env.BREVO_API_KEY || '')) {
    throw new EmailNotConfiguredError('BREVO_API_KEY is not configured');
  }
  if (!process.env.BREVO_SENDER_EMAIL) throw new EmailNotConfiguredError('BREVO_SENDER_EMAIL is not configured');

  // Lazy require so that test runs with the mock transport never construct a Brevo client.
  const brevo = require('../config/brevo');
  return brevo.sendEmail(message);
};

module.exports = { sendEmail, EmailNotConfiguredError, maskEmail };
