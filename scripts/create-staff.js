#!/usr/bin/env node
/**
 * Protected staff-account creation (server-side CLI only — there is no HTTP endpoint for this).
 *
 * Creates an ACTIVE staff account with role "editor" (default) or "viewer".
 * Privileged roles (admin, super_admin) can NOT be created with this command; an existing
 * super_admin grants those through the authenticated member API (see docs/SECURITY_OPERATIONS.md).
 *
 * Usage (interactive — password typed at a hidden prompt, entered twice):
 *   npm run staff:create -- --email jane@example.org --name "Jane Doe" [--role editor|viewer]
 *                           [--university "..."] [--department "..."]
 *
 * Usage (automation — password read from the first line of stdin, never from arguments):
 *   <secret source> | npm run staff:create -- --email ... --name "..." --password-stdin --yes
 *
 * Exit codes: 0 created · 1 refused / invalid input · 2 database or unexpected error.
 * Every attempt is appended to the audit log (default: logs/staff-audit.log, override STAFF_AUDIT_LOG).
 * The password and database credentials are never printed or logged.
 */
require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const bcrypt = require('bcryptjs');
const { validatePassword, BCRYPT_ROUNDS } = require('../config/security');
const { isValidEmail, isNonEmptyString } = require('../utils/pick');

const ALLOWED_ROLES = ['editor', 'viewer'];
const KNOWN_FLAGS = new Set(['--email', '--name', '--role', '--university', '--department', '--password-stdin', '--yes', '--help']);
const AUDIT_LOG = process.env.STAFF_AUDIT_LOG || path.join(__dirname, '..', 'logs', 'staff-audit.log');

const dbTarget = () => {
  try {
    const u = new URL(process.env.DATABASE_URL || 'postgres://postgres@localhost:5432/sacra');
    return { database: decodeURIComponent(u.pathname.slice(1)), host: `${u.hostname}:${u.port || 5432}` };
  } catch {
    return { database: '(unparseable)', host: '?' };
  }
};

const audit = (entry) => {
  const record = {
    timestamp: new Date().toISOString(),
    action: 'create_staff',
    operator: (() => { try { return os.userInfo().username; } catch { return 'unknown'; } })(),
    host: os.hostname(),
    ...dbTarget(),
    ...entry,
  };
  try {
    fs.mkdirSync(path.dirname(AUDIT_LOG), { recursive: true });
    fs.appendFileSync(AUDIT_LOG, JSON.stringify(record) + '\n', { mode: 0o600 });
  } catch (e) {
    console.error(`Warning: could not write audit log (${e.code || e.message}).`);
  }
};

const fail = (code, message, auditEntry) => {
  console.error(`✖ ${message}`);
  audit({ outcome: 'refused', reason: message, ...auditEntry });
  process.exit(code);
};

const parseArgs = (argv) => {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.split(/=(.*)/s);
    if (/^--pass(word)?$/i.test(flag) || /^--pw$/i.test(flag)) {
      fail(1, 'Passwords must never be passed as command-line arguments (they end up in shell history). Use the hidden prompt or --password-stdin.', {});
    }
    if (!KNOWN_FLAGS.has(flag)) fail(1, `Unknown option ${flag}. Run with --help for usage.`, {});
    if (flag === '--password-stdin' || flag === '--yes' || flag === '--help') { opts[flag.slice(2)] = true; continue; }
    const value = inline !== undefined ? inline : argv[++i];
    if (value === undefined || value.startsWith('--')) fail(1, `Option ${flag} needs a value.`, {});
    opts[flag.slice(2)] = value;
  }
  return opts;
};

const readHidden = (prompt) => new Promise((resolve) => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const origWrite = rl._writeToOutput;
  rl._writeToOutput = (s) => { if (s.includes(prompt)) origWrite.call(rl, s); };
  rl.question(prompt, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
});

const readLine = (prompt) => new Promise((resolve) => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question(prompt, (answer) => { rl.close(); resolve(answer); });
});

const readStdinFirstLine = () => new Promise((resolve, reject) => {
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { data += c; });
  process.stdin.on('end', () => resolve(data.split(/\r?\n/)[0]));
  process.stdin.on('error', reject);
});

const usage = () => console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*?/, '').replace(/^ \* ?/gm, ''));

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { usage(); process.exit(0); }

  const role = (opts.role || 'editor').toLowerCase();
  const email = (opts.email || '').trim().toLowerCase();
  const name = (opts.name || '').trim();
  const base = { targetEmail: email || null, role };

  if (!ALLOWED_ROLES.includes(role)) {
    fail(1, `Role "${role}" cannot be created with this command (allowed: ${ALLOWED_ROLES.join(', ')}). ` +
      'Admin roles are granted by a super_admin through the authenticated member API.', base);
  }
  if (!isValidEmail(email)) fail(1, 'A valid --email is required.', base);
  if (!isNonEmptyString(name)) fail(1, 'A non-empty --name is required.', base);
  for (const f of ['university', 'department']) {
    if (opts[f] !== undefined && !isNonEmptyString(opts[f])) fail(1, `--${f} must be a non-empty value of at most 255 characters.`, base);
  }

  // Password: hidden prompt (TTY) or stdin — never argv.
  let password;
  if (opts['password-stdin']) {
    password = await readStdinFirstLine();
  } else if (process.stdin.isTTY) {
    password = await readHidden('Password for the new account: ');
    const again = await readHidden('Repeat password: ');
    if (password !== again) fail(1, 'Passwords do not match.', base);
  } else {
    fail(1, 'No terminal available for the hidden password prompt. Use --password-stdin.', base);
  }
  const pwError = validatePassword(password);
  if (pwError) fail(1, pwError + '.', base);

  const { database, host } = dbTarget();
  if (!opts.yes) {
    if (!process.stdin.isTTY) fail(1, 'Confirmation required: re-run with --yes for non-interactive use.', base);
    const answer = await readLine(`Create ACTIVE ${role} account for ${email} in database "${database}" on ${host}? [y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) fail(1, 'Cancelled by operator.', base);
  }

  // Load the model only now (after validation) so refusals never touch the database.
  const { sequelize } = require('../config/db');
  const User = require('../models/User');
  try {
    await sequelize.authenticate();
    const existing = await User.findOne({ where: sequelize.where(sequelize.fn('lower', sequelize.col('email')), email) });
    if (existing) {
      await sequelize.close();
      fail(1, 'An account with this email already exists. No changes were made.', base);
    }

    const user = await User.create({
      name,
      email,
      password: await bcrypt.hash(password, BCRYPT_ROUNDS),
      role,
      membershipStatus: 'active',
      university: opts.university,
      department: opts.department,
      initials: name.split(/\s+/).map((n) => n[0]).join('').toUpperCase().slice(0, 2),
      avatarBg: '#2563eb',
    });
    password = null;

    audit({ outcome: 'created', ...base, newUserId: user.id });
    console.log(`✔ Created ${role} account #${user.id} for ${email} in database "${database}".`);
    await sequelize.close();
    process.exit(0);
  } catch (err) {
    // Database errors are summarised; connection strings are never printed.
    const reason = `${err.name || 'Error'}${err.parent && err.parent.code ? ` (${err.parent.code})` : ''}`;
    console.error(`✖ Could not create the account: ${reason}.`);
    audit({ outcome: 'error', reason, ...base });
    try { await sequelize.close(); } catch { /* ignore */ }
    process.exit(2);
  }
})();
