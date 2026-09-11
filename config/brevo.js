const { BrevoClient } = require('@getbrevo/brevo');

// Brevo v6+ uses BrevoClient — instantiated once and reused
const client = new BrevoClient({ apiKey: process.env.BREVO_API_KEY });

/**
 * Send a transactional email via Brevo.
 * @param {Object} opts
 * @param {string}   opts.to          - Recipient email
 * @param {string}   opts.toName      - Recipient name
 * @param {string}   opts.subject     - Email subject
 * @param {string}   opts.htmlContent - HTML body
 * @param {string}  [opts.textContent]- Plain-text fallback
 */
const sendEmail = async ({ to, toName, subject, htmlContent, textContent }) => {
  const payload = {
    sender: {
      email: process.env.BREVO_SENDER_EMAIL,
      name:  process.env.BREVO_SENDER_NAME || 'SACRA',
    },
    to: [{ email: to, name: toName || '' }],
    subject,
    htmlContent,
  };

  if (textContent) payload.textContent = textContent;

  return client.transactionalEmails.sendTransacEmail(payload);
};

module.exports = { sendEmail };
