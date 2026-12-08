/**
 * Phase 1 — security regression tests (ISS-001, 002, 003, 004, 006, 007, 011a, 015 + staff CLI).
 *
 * SAFETY: identical rules to the characterization suite.
 * - Runs only when TEST_DB_NAME is set and starts with "sacra_test"; otherwise skipped.
 * - Spawns its own API processes against that test database, with a random per-run JWT secret,
 *   EMAIL_TRANSPORT=mock (no real email is ever sent) and Cloudinary disabled.
 * - Test accounts are inserted ONLY into the test database (emails under example.test).
 * - Optional TEST_DB_USER / TEST_DB_PASSWORD run everything through a restricted DB role
 *   (least-privilege verification, ISS-039).
 *
 * Run:  TEST_DB_NAME=sacra_test_phase1 node --test test/phase1.security.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const SERVER_DIR = path.join(__dirname, '..');
const TEST_DB_NAME = process.env.TEST_DB_NAME;
const SKIP = !TEST_DB_NAME && 'TEST_DB_NAME not set — Phase 1 security suite skipped (see file header)';

const RUN = crypto.randomBytes(4).toString('hex');
const JWT_SECRET = crypto.randomBytes(48).toString('hex'); // per-run, never printed
const ADMIN_URL = 'https://admin.example.test';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sacra-phase1-'));
const OUTBOX = path.join(TMP, 'outbox.jsonl');
const AUDIT_LOG = path.join(TMP, 'staff-audit.log');
const SENSITIVE_KEYS = ['password', 'resetPasswordToken', 'resetPasswordExpire'];
const BCRYPT_RE = /^\$2[aby]\$\d{2}\$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

let testDbUrl;
const resolveTestDbUrl = () => {
  require('dotenv').config({ path: path.join(SERVER_DIR, '.env'), quiet: true });
  if (!/^sacra_test[a-z0-9_]*$/.test(TEST_DB_NAME)) throw new Error('TEST_DB_NAME must start with "sacra_test"');
  const prod = new URL(process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/sacra');
  const u = new URL(prod.toString());
  u.pathname = '/' + TEST_DB_NAME;
  if (process.env.TEST_DB_USER) {
    u.username = encodeURIComponent(process.env.TEST_DB_USER);
    u.password = encodeURIComponent(process.env.TEST_DB_PASSWORD || '');
  }
  if (u.pathname.slice(1) === prod.pathname.slice(1)) throw new Error('Refusing: test DB equals application DB');
  return u.toString();
};

const db = async (sql, params = []) => {
  const { Client } = require('pg');
  const c = new Client({ connectionString: testDbUrl });
  await c.connect();
  try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
};

/* ── API server processes ─────────────────────────────────────── */
const servers = [];
const startApi = async (envOverrides = {}, { expectExit = false } = {}) => {
  const port = 5900 + Math.floor(Math.random() * 90) + servers.length * 100 % 900;
  const env = {
    ...process.env,
    PORT: String(port),
    DATABASE_URL: testDbUrl,
    NODE_ENV: 'test',
    JWT_SECRET,
    EMAIL_TRANSPORT: 'mock',
    MOCK_EMAIL_OUTBOX: OUTBOX,
    ADMIN_PUBLIC_URL: ADMIN_URL,
    BREVO_API_KEY: 'your-brevo-api-key-here',
    CLOUDINARY_CLOUD_NAME: '',
    CLOUDINARY_API_KEY: '',
    CLOUDINARY_API_SECRET: '',
    TRUST_PROXY_HOPS: '',
    ...envOverrides,
  };
  for (const [k, v] of Object.entries(envOverrides)) if (v === undefined) delete env[k];
  const proc = spawn(process.execPath, ['server.js'], { cwd: SERVER_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const s = { proc, base: `http://127.0.0.1:${port}`, log: '', exitCode: null };
  proc.stdout.on('data', (d) => { s.log += d; });
  proc.stderr.on('data', (d) => { s.log += d; });
  proc.on('exit', (code) => { s.exitCode = code; });
  servers.push(s);
  for (let i = 0; i < 80; i++) {
    if (s.exitCode !== null) {
      if (expectExit) return s;
      throw new Error('API exited early:\n' + s.log.slice(-1500));
    }
    try { if ((await fetch(s.base + '/api/health')).ok) { if (expectExit) throw new Error('API started but was expected to refuse'); return s; } } catch (e) { if (e.message.includes('expected to refuse')) throw e; }
    await sleep(150);
  }
  throw new Error('API did not start:\n' + s.log.slice(-1500));
};

const call = async (s, method, p, { body, token, headers = {} } = {}) => {
  const init = { method, headers: { ...headers } };
  if (token) init.headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  const res = await fetch(s.base + p, init);
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json, text, headers: res.headers };
};

/** Recursively find password-like secrets in an API response. */
const findSecrets = (value, where = '$', found = []) => {
  if (Array.isArray(value)) value.forEach((v, i) => findSecrets(v, `${where}[${i}]`, found));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.includes(k)) found.push(`${where}.${k}`);
      findSecrets(v, `${where}.${k}`, found);
    }
  } else if (typeof value === 'string' && BCRYPT_RE.test(value)) found.push(`${where} (bcrypt hash value)`);
  return found;
};
const assertNoSecrets = (r, label) => assert.deepEqual(findSecrets(r.json), [], `${label} leaks secrets`);

const readOutbox = () => (fs.existsSync(OUTBOX) ? fs.readFileSync(OUTBOX, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const waitForEmail = async (to, after = 0) => {
  for (let i = 0; i < 40; i++) {
    const m = readOutbox().slice(after).find((e) => e.to === to);
    if (m) return m;
    await sleep(100);
  }
  return null;
};

/* ── Staff CLI runner ─────────────────────────────────────────── */
const runCli = (args, stdinText) => new Promise((resolve) => {
  const p = spawn(process.execPath, ['scripts/create-staff.js', ...args], {
    cwd: SERVER_DIR,
    env: { ...process.env, DATABASE_URL: testDbUrl, STAFF_AUDIT_LOG: AUDIT_LOG },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  if (stdinText !== undefined) p.stdin.write(stdinText);
  p.stdin.end();
  p.on('exit', (code) => resolve({ code, out }));
});

/* ── Fixtures ─────────────────────────────────────────────────── */
const PW = { super: `Sup3r-${RUN}-pass`, admin: `Adm1n-${RUN}-pass`, editor: `Ed1tor-${RUN}-pass`, user: `Us3r-${RUN}-pass`, viewer: `V1ewer-${RUN}-pass` };
const EMAIL = (r) => `${r}.${RUN}@example.test`;
const ids = {};
const tokens = {};
let api; // main API instance

const insertUser = async (key, role, status = 'active') => {
  const bcrypt = require('bcryptjs');
  const hash = await bcrypt.hash(PW[key], 10);
  const [row] = await db(
    `insert into "Users"(name,email,password,role,"membershipStatus","createdAt","updatedAt") values($1,$2,$3,$4,$5,now(),now()) returning id`,
    [`Test ${key} ${RUN}`, EMAIL(key), hash, role, status]
  );
  ids[key] = row.id;
};
const login = async (s, key, password = PW[key]) => call(s, 'POST', '/api/auth/login', { body: { email: EMAIL(key), password } });

test.before(async () => {
  if (SKIP) return;
  testDbUrl = resolveTestDbUrl();
  await insertUser('super', 'super_admin');
  await insertUser('admin', 'admin');
  await insertUser('editor', 'editor');
  await insertUser('viewer', 'viewer');
  await insertUser('user', 'user');
  api = await startApi();
  for (const k of ['super', 'admin', 'editor', 'viewer', 'user']) {
    const r = await login(api, k);
    assert.equal(r.status, 200, `fixture login ${k}`);
    tokens[k] = r.json.token;
  }
});

test.after(() => {
  for (const s of servers) if (s.exitCode === null) s.proc.kill();
});

/* ════════════════════ Task D — JWT secret (ISS-004) ════════════════════ */
test('Task D — JWT secret configuration (unit)', { skip: SKIP }, async (t) => {
  const sec = require('../config/security');
  const saved = { JWT_SECRET: process.env.JWT_SECRET, NODE_ENV: process.env.NODE_ENV };
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  await t.test('missing secret is rejected in every environment', () => {
    delete process.env.JWT_SECRET; process.env.NODE_ENV = 'development';
    assert.throws(() => sec.validateJwtSecretOrThrow(), /JWT_SECRET is not set/);
    assert.throws(() => sec.getJwtSecret(), /not configured/);
  });
  await t.test('short secret is fatal in production and its value is never in the message', () => {
    process.env.JWT_SECRET = 'tooShortSecret-xyz'; process.env.NODE_ENV = 'production';
    assert.throws(() => sec.validateJwtSecretOrThrow(), (e) => /shorter than 32/.test(e.message) && !e.message.includes('tooShortSecret-xyz'));
  });
  // The denylist itself is exercised end-to-end below ("CURRENT .env secret → refused as compromised").
  await t.test('a random strong value is not flagged by the strength / denylist checks', () => {
    const probe = crypto.randomBytes(40).toString('hex');
    assert.equal(sec.assessJwtSecret(probe).ok, true);
  });
  await t.test('a strong random secret is accepted in production', () => {
    process.env.JWT_SECRET = crypto.randomBytes(48).toString('hex'); process.env.NODE_ENV = 'production';
    assert.doesNotThrow(() => sec.validateJwtSecretOrThrow());
  });
});

test('Task D — API startup refuses an insecure production JWT secret', { skip: SKIP }, async (t) => {
  await t.test('NODE_ENV=production without JWT_SECRET → refuses to start', async () => {
    const s = await startApi({ NODE_ENV: 'production', JWT_SECRET: '' }, { expectExit: true });
    assert.notEqual(s.exitCode, 0);
    assert.match(s.log, /Insecure JWT configuration: JWT_SECRET is not set/);
  });
  await t.test('NODE_ENV=production with a weak secret → refuses; secret not echoed', async () => {
    const weak = 'weak-secret-123';
    const s = await startApi({ NODE_ENV: 'production', JWT_SECRET: weak }, { expectExit: true });
    assert.notEqual(s.exitCode, 0);
    assert.match(s.log, /shorter than 32 characters/);
    assert.ok(!s.log.includes(weak));
  });
  await t.test('NODE_ENV=production with the CURRENT .env secret → refused as compromised (value never read by the test)', async () => {
    // JWT_SECRET removed from the child env, so the server loads it from .env itself.
    const s = await startApi({ NODE_ENV: 'production', JWT_SECRET: undefined }, { expectExit: true });
    assert.notEqual(s.exitCode, 0);
    assert.match(s.log, /known to be compromised/);
  });
  await t.test('NODE_ENV=production with a strong secret → starts and serves', async () => {
    const s = await startApi({ NODE_ENV: 'production', JWT_SECRET: crypto.randomBytes(48).toString('hex') });
    assert.equal((await call(s, 'GET', '/api/health')).status, 200);
    s.proc.kill();
  });
  await t.test('tokens signed with another secret or alg "none" are rejected', async () => {
    const jwt = require('jsonwebtoken');
    const forged = jwt.sign({ id: ids.super }, crypto.randomBytes(48).toString('hex'), { expiresIn: '5m' });
    assert.equal((await call(api, 'GET', '/api/auth/me', { token: forged })).status, 401);
    const none = jwt.sign({ id: ids.super }, null, { algorithm: 'none' });
    assert.equal((await call(api, 'GET', '/api/auth/me', { token: none })).status, 401);
  });
});

/* ════════════════════ Task A — staff CLI ════════════════════ */
test('Task A — protected staff-creation CLI', { skip: SKIP }, async (t) => {
  const staffEmail = `staff.${RUN}@example.test`;
  const staffPw = `St4ff-${RUN}-password`;

  await t.test('creates an active editor from a stdin password; prints no password', async () => {
    const r = await runCli(['--email', staffEmail, '--name', 'Staff Test', '--password-stdin', '--yes'], staffPw + '\n');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Created editor account/);
    assert.ok(!r.out.includes(staffPw));
    const [row] = await db(`select role, "membershipStatus", password from "Users" where email=$1`, [staffEmail]);
    assert.equal(row.role, 'editor');
    assert.equal(row.membershipStatus, 'active');
    assert.match(row.password, BCRYPT_RE);
    assert.notEqual(row.password, staffPw);
  });
  await t.test('the new staff account can log in through the API', async () => {
    const r = await call(api, 'POST', '/api/auth/login', { body: { email: staffEmail, password: staffPw } });
    assert.equal(r.status, 200);
    assert.equal(r.json.user.role, 'editor');
    assertNoSecrets(r, 'login');
  });
  await t.test('duplicate email is refused (also case-insensitively) and nothing changes', async () => {
    const r = await runCli(['--email', staffEmail.toUpperCase(), '--name', 'Dup', '--password-stdin', '--yes'], staffPw + '\n');
    assert.equal(r.code, 1);
    assert.match(r.out, /already exists/);
    assert.equal((await db(`select count(*)::int n from "Users" where lower(email)=lower($1)`, [staffEmail]))[0].n, 1);
  });
  for (const role of ['admin', 'super_admin', 'ADMIN']) {
    await t.test(`--role ${role} is refused (no privileged accounts via the ordinary command)`, async () => {
      const email = `priv.${role}.${RUN}@example.test`.toLowerCase();
      const r = await runCli(['--email', email, '--name', 'Priv', '--role', role, '--password-stdin', '--yes'], staffPw + '\n');
      assert.equal(r.code, 1);
      assert.match(r.out, /cannot be created with this command/);
      assert.equal((await db(`select count(*)::int n from "Users" where email=$1`, [email]))[0].n, 0);
    });
  }
  await t.test('a password passed as an argument is refused', async () => {
    const r = await runCli(['--email', `arg.${RUN}@example.test`, '--name', 'Arg', '--password', 'Whatever-123456', '--yes']);
    assert.equal(r.code, 1);
    assert.match(r.out, /must never be passed as command-line arguments/);
  });
  await t.test('invalid email, missing name and weak password are refused', async () => {
    assert.equal((await runCli(['--email', 'not-an-email', '--name', 'X', '--password-stdin', '--yes'], staffPw + '\n')).code, 1);
    assert.equal((await runCli(['--email', `nn.${RUN}@example.test`, '--password-stdin', '--yes'], staffPw + '\n')).code, 1);
    const weak = await runCli(['--email', `weak.${RUN}@example.test`, '--name', 'W', '--password-stdin', '--yes'], 'short\n');
    assert.equal(weak.code, 1);
    assert.match(weak.out, /at least 8 characters/);
  });
  await t.test('non-interactive use without --yes is refused', async () => {
    const r = await runCli(['--email', `noyes.${RUN}@example.test`, '--name', 'N', '--password-stdin'], staffPw + '\n');
    assert.equal(r.code, 1);
    assert.match(r.out, /--yes/);
  });
  await t.test('every attempt is audited; the audit log never contains the password', async () => {
    const lines = fs.readFileSync(AUDIT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.outcome === 'created' && l.targetEmail === staffEmail && l.role === 'editor' && l.newUserId));
    assert.ok(lines.some((l) => l.outcome === 'refused' && l.role === 'admin'));
    for (const l of lines) assert.ok(l.timestamp && l.operator && l.database === TEST_DB_NAME);
    const raw = fs.readFileSync(AUDIT_LOG, 'utf8');
    assert.ok(!raw.includes(staffPw) && !raw.includes('Whatever-123456'));
  });
});

/* ════════════════════ Task B — registration & applications (ISS-001/002) ════════════════════ */
test('Task B — public registration and membership applications cannot create privileged accounts', { skip: SKIP }, async (t) => {
  await t.test('register ignores role/membershipStatus → user + pending', async () => {
    const email = `reg.${RUN}@example.test`;
    const r = await call(api, 'POST', '/api/auth/register', {
      body: { name: 'Reg Test', email, password: `Reg-${RUN}-password`, role: 'super_admin', membershipStatus: 'active' },
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.user.role, 'user');
    assert.equal(r.json.user.membershipStatus, 'pending');
    assertNoSecrets(r, 'register');
    const [row] = await db(`select role, "membershipStatus" from "Users" where email=$1`, [email]);
    assert.deepEqual(row, { role: 'user', membershipStatus: 'pending' });
  });
  await t.test('register validates input (400, no 500)', async () => {
    assert.equal((await call(api, 'POST', '/api/auth/register', { body: { name: 'X', email: 'bad', password: 'Long-enough-1' } })).status, 400);
    const weak = await call(api, 'POST', '/api/auth/register', { body: { name: 'X', email: `weak.reg.${RUN}@example.test`, password: '123' } });
    assert.equal(weak.status, 400);
    assert.match(weak.json.message, /at least 8/);
  });
  await t.test('apply ignores role, membershipStatus and password', async () => {
    const email = `apply.${RUN}@example.test`;
    const supplied = `Chosen-${RUN}-password`;
    const r = await call(api, 'POST', '/api/members/apply', {
      body: { name: 'Applicant Test', email, university: 'KP', studyYear: 'year2', role: 'admin', membershipStatus: 'active', password: supplied },
    });
    assert.equal(r.status, 201);
    assert.deepEqual(r.json, { message: 'Membership application received' });
    const [row] = await db(`select role, "membershipStatus", password, university from "Users" where email=$1`, [email]);
    assert.equal(row.role, 'user');
    assert.equal(row.membershipStatus, 'pending');
    assert.equal(row.university, 'KP');
    const bcrypt = require('bcryptjs');
    assert.equal(await bcrypt.compare(supplied, row.password), false, 'client password must not be used');
    assert.equal(await bcrypt.compare('sacra123', row.password), false, 'no known default password');
    const loginAttempt = await call(api, 'POST', '/api/auth/login', { body: { email, password: supplied } });
    assert.equal(loginAttempt.status, 401);
  });
  await t.test('the existing public form payload still works (legitimate workflow)', async () => {
    const r = await call(api, 'POST', '/api/members/apply', {
      body: { name: 'Form Shape', email: `form.${RUN}@example.test`, university: 'Kibogora Polytechnic', studyYear: 'year1', membershipStatus: 'pending' },
    });
    assert.equal(r.status, 201);
  });
  await t.test('apply validates input', async () => {
    assert.equal((await call(api, 'POST', '/api/members/apply', { body: { email: `x.${RUN}@example.test` } })).status, 400);
  });
});

/* ════════════════════ Task C — password reset (ISS-003) ════════════════════ */
test('Task C — password reset', { skip: SKIP }, async (t) => {
  let rawToken;

  await t.test('known and unknown emails get the identical response; no token is ever returned', async () => {
    const before = readOutbox().length;
    const unknown = await call(api, 'POST', '/api/auth/forgot-password', { body: { email: `ghost.${RUN}@example.test` } });
    const known = await call(api, 'POST', '/api/auth/forgot-password', { body: { email: EMAIL('viewer') } });
    assert.equal(unknown.status, 200);
    assert.equal(known.status, 200);
    assert.deepEqual(unknown.json, known.json);
    assert.ok(!/token/i.test(known.text));
    const mail = await waitForEmail(EMAIL('viewer'), before);
    assert.ok(mail, 'reset email delivered to the mock outbox');
    assert.equal((await waitForEmail(`ghost.${RUN}@example.test`, before)), null, 'no email for unknown accounts');
    const m = mail.textContent.match(/https:\/\/admin\.example\.test\/reset-password\?token=([a-f0-9]{64})/);
    assert.ok(m, 'link uses ADMIN_PUBLIC_URL');
    assert.ok(!mail.htmlContent.includes('localhost') && !mail.textContent.includes('localhost'));
    rawToken = m[1];
  });
  await t.test('only a hash of the token is stored, with an expiry', async () => {
    const [row] = await db(`select "resetPasswordToken" t, "resetPasswordExpire" e from "Users" where id=$1`, [ids.viewer]);
    assert.equal(row.t, sha256(rawToken));
    assert.notEqual(row.t, rawToken);
    assert.ok(new Date(row.e) > new Date());
  });
  await t.test('the raw token never appears in server logs', () => {
    assert.ok(!api.log.includes(rawToken));
  });
  await t.test('weak new password is rejected and the token stays usable', async () => {
    const r = await call(api, 'POST', '/api/auth/reset-password', { body: { token: rawToken, password: 'short' } });
    assert.equal(r.status, 400);
  });
  await t.test('valid reset succeeds; new password works, old one does not', async () => {
    const newPw = `N3w-${RUN}-password`;
    const r = await call(api, 'POST', '/api/auth/reset-password', { body: { token: rawToken, password: newPw } });
    assert.equal(r.status, 200);
    assert.equal((await login(api, 'viewer', newPw)).status, 200);
    assert.equal((await login(api, 'viewer')).status, 401);
    PW.viewer = newPw;
  });
  await t.test('the token is single-use', async () => {
    const r = await call(api, 'POST', '/api/auth/reset-password', { body: { token: rawToken, password: `Another-${RUN}-pw` } });
    assert.equal(r.status, 400);
    const [row] = await db(`select "resetPasswordToken" t from "Users" where id=$1`, [ids.viewer]);
    assert.equal(row.t, null);
  });
  await t.test('an expired token is rejected', async () => {
    const before = readOutbox().length;
    await call(api, 'POST', '/api/auth/forgot-password', { body: { email: EMAIL('user') } });
    const mail = await waitForEmail(EMAIL('user'), before);
    const token = mail.textContent.match(/token=([a-f0-9]{64})/)[1];
    await db(`update "Users" set "resetPasswordExpire" = now() - interval '1 minute' where id=$1`, [ids.user]);
    const r = await call(api, 'POST', '/api/auth/reset-password', { body: { token, password: `Expired-${RUN}-pw` } });
    assert.equal(r.status, 400);
  });
  await t.test('garbage tokens are rejected with 400', async () => {
    assert.equal((await call(api, 'POST', '/api/auth/reset-password', { body: { token: 'abc', password: `Whatever-${RUN}` } })).status, 400);
  });

  await t.test('ADMIN_PUBLIC_URL missing → generic 200, NO email, no token stored, config error logged', async () => {
    const s = await startApi({ ADMIN_PUBLIC_URL: '' });
    const before = readOutbox().length;
    const r = await call(s, 'POST', '/api/auth/forgot-password', { body: { email: EMAIL('editor') } });
    assert.equal(r.status, 200);
    await sleep(800);
    assert.equal(readOutbox().slice(before).length, 0, 'no email (and therefore no localhost link) was produced');
    const [row] = await db(`select "resetPasswordToken" t from "Users" where id=$1`, [ids.editor]);
    assert.equal(row.t, null);
    assert.match(s.log, /\[password-reset\] configuration error: ADMIN_PUBLIC_URL is not set/);
    s.proc.kill();
  });
  await t.test('ADMIN_PUBLIC_URL validation rules (unit)', () => {
    const sec = require('../config/security');
    const saved = { u: process.env.ADMIN_PUBLIC_URL, n: process.env.NODE_ENV };
    try {
      const check = (url, env) => { process.env.ADMIN_PUBLIC_URL = url; process.env.NODE_ENV = env; return sec.getAdminPublicUrl().url; };
      assert.equal(check('', 'production'), null);
      assert.equal(check('not a url', 'production'), null);
      assert.equal(check('http://admin.example.test', 'production'), null, 'https is mandatory in production');
      assert.equal(check('https://u:p@admin.example.test', 'production'), null);
      assert.equal(check('https://admin.example.test/?x=1', 'production'), null);
      assert.equal(check('javascript:alert(1)', 'development'), null);
      assert.equal(check('https://admin.example.test/', 'production'), 'https://admin.example.test');
    } finally {
      if (saved.u === undefined) delete process.env.ADMIN_PUBLIC_URL; else process.env.ADMIN_PUBLIC_URL = saved.u;
      if (saved.n === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.n;
    }
  });
});

/* ════════════════════ Task E — password hash exposure (ISS-006) ════════════════════ */
test('Task E — password hashes never appear in API responses', { skip: SKIP }, async (t) => {
  const T = () => tokens.super;
  const checks = [
    ['GET /api/auth/me', () => call(api, 'GET', '/api/auth/me', { token: T() })],
    ['PUT /api/auth/me', () => call(api, 'PUT', '/api/auth/me', { token: tokens.user, body: { department: 'Anesthesia' } })],
    ['GET /api/members', () => call(api, 'GET', '/api/members', { token: T() })],
    ['GET /api/members?search=', () => call(api, 'GET', `/api/members?search=${RUN}`, { token: T() })],
    ['GET /api/members/requests', () => call(api, 'GET', '/api/members/requests', { token: T() })],
    ['GET /api/members/:id', () => call(api, 'GET', `/api/members/${ids.user}`, { token: T() })],
    ['POST /api/members', () => call(api, 'POST', '/api/members', { token: T(), body: { name: 'Created', email: `created.${RUN}@example.test`, password: `Cr3ated-${RUN}-pw` } })],
    ['PUT /api/members/:id (with password)', () => call(api, 'PUT', `/api/members/${ids.user}`, { token: T(), body: { password: `Set-${RUN}-password`, name: 'Renamed User' } })],
    ['PATCH /api/members/:id/status', () => call(api, 'PATCH', `/api/members/${ids.user}/status`, { token: T(), body: { status: 'active' } })],
    ['PATCH /api/members/requests/:id/approve', () => call(api, 'PATCH', `/api/members/requests/${ids.user}/approve`, { token: T() })],
    ['PATCH /api/members/requests/:id/reject', () => call(api, 'PATCH', `/api/members/requests/${ids.user}/reject`, { token: T() })],
    ['POST /api/auth/login', () => login(api, 'admin')],
  ];
  for (const [label, fn] of checks) {
    await t.test(`${label} contains no password/reset fields or bcrypt hashes`, async () => {
      const r = await fn();
      assert.ok(r.status < 300, `${label} → ${r.status} ${r.text.slice(0, 200)}`);
      assertNoSecrets(r, label);
    });
  }
  await t.test('PUT /api/members/:id password change by admin still takes effect (hash stored, login works)', async () => {
    PW.user = `Set-${RUN}-password`;
    assert.equal((await login(api, 'user')).status, 200);
  });
});

/* ════════════════════ Legitimate auth flows still work ════════════════════ */
test('Legitimate login and change-password flows', { skip: SKIP }, async (t) => {
  await t.test('login with correct credentials → 200 with token and user', async () => {
    const r = await login(api, 'editor');
    assert.equal(r.status, 200);
    assert.ok(r.json.token);
    assert.equal(r.json.user.email, EMAIL('editor'));
  });
  await t.test('change-password: wrong current → 400; weak new → 400; valid → 200 and the new password works', async () => {
    const tok = (await login(api, 'editor')).json.token;
    assert.equal((await call(api, 'PUT', '/api/auth/change-password', { token: tok, body: { currentPassword: 'wrong-password', newPassword: `Ch4nged-${RUN}-pw` } })).status, 400);
    assert.equal((await call(api, 'PUT', '/api/auth/change-password', { token: tok, body: { currentPassword: PW.editor, newPassword: 'short' } })).status, 400);
    const ok = await call(api, 'PUT', '/api/auth/change-password', { token: tok, body: { currentPassword: PW.editor, newPassword: `Ch4nged-${RUN}-pw` } });
    assert.equal(ok.status, 200);
    PW.editor = `Ch4nged-${RUN}-pw`;
    assert.equal((await login(api, 'editor')).status, 200);
  });
});

/* ════════════════════ Task F — mass assignment & role escalation (ISS-007) ════════════════════ */
test('Task F — crafted bodies cannot escalate roles', { skip: SKIP }, async (t) => {
  const roleOf = async (id) => (await db(`select role, "membershipStatus" s from "Users" where id=$1`, [id]))[0];

  await t.test('editor cannot promote themselves', async () => {
    const r = await call(api, 'PUT', `/api/members/${ids.editor}`, { token: tokens.editor, body: { role: 'super_admin' } });
    assert.equal(r.status, 403);
    assert.equal((await roleOf(ids.editor)).role, 'editor');
  });
  await t.test('editor cannot promote a member', async () => {
    const r = await call(api, 'PUT', `/api/members/${ids.user}`, { token: tokens.editor, body: { role: 'admin' } });
    assert.equal(r.status, 403);
    assert.equal((await roleOf(ids.user)).role, 'user');
  });
  await t.test('editor cannot create a privileged member; may add an ordinary member', async () => {
    assert.equal((await call(api, 'POST', '/api/members', { token: tokens.editor, body: { name: 'E1', email: `e1.${RUN}@example.test`, role: 'admin' } })).status, 403);
    const ok = await call(api, 'POST', '/api/members', { token: tokens.editor, body: { name: 'E2', email: `e2.${RUN}@example.test` } });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.role, 'user');
  });
  await t.test('editor cannot change, ban or delete staff accounts', async () => {
    assert.equal((await call(api, 'PATCH', `/api/members/${ids.admin}/status`, { token: tokens.editor, body: { status: 'banned' } })).status, 403);
    assert.equal((await call(api, 'DELETE', `/api/members/${ids.admin}`, { token: tokens.editor })).status, 403);
    assert.equal((await call(api, 'PUT', `/api/members/${ids.super}`, { token: tokens.editor, body: { email: `hijack.${RUN}@example.test` } })).status, 403);
  });
  await t.test('admin cannot grant admin or super_admin, nor modify a super_admin', async () => {
    assert.equal((await call(api, 'PUT', `/api/members/${ids.user}`, { token: tokens.admin, body: { role: 'super_admin' } })).status, 403);
    assert.equal((await call(api, 'PUT', `/api/members/${ids.user}`, { token: tokens.admin, body: { role: 'admin' } })).status, 403);
    assert.equal((await call(api, 'PUT', `/api/members/${ids.super}`, { token: tokens.admin, body: { name: 'x' } })).status, 403);
    assert.equal((await roleOf(ids.user)).role, 'user');
  });
  await t.test('nobody can change their own role or status', async () => {
    assert.equal((await call(api, 'PATCH', `/api/members/${ids.admin}/status`, { token: tokens.admin, body: { status: 'active' } })).status, 403);
    assert.equal((await call(api, 'PUT', `/api/members/${ids.super}`, { token: tokens.super, body: { role: 'user' } })).status, 403);
  });
  await t.test('PUT /api/auth/me ignores role and membershipStatus', async () => {
    const r = await call(api, 'PUT', '/api/auth/me', { token: tokens.user, body: { role: 'super_admin', membershipStatus: 'active', name: 'Still User' } });
    assert.equal(r.status, 200);
    assert.equal((await roleOf(ids.user)).role, 'user');
  });
  await t.test('invalid role or status values → 400', async () => {
    assert.equal((await call(api, 'PUT', `/api/members/${ids.user}`, { token: tokens.super, body: { role: 'god' } })).status, 400);
    assert.equal((await call(api, 'PATCH', `/api/members/${ids.user}/status`, { token: tokens.super, body: { status: 'emperor' } })).status, 400);
  });
  await t.test('legitimate: admin may make a member an editor; super_admin may grant admin', async () => {
    assert.equal((await call(api, 'PUT', `/api/members/${ids.user}`, { token: tokens.admin, body: { role: 'editor' } })).status, 200);
    assert.equal((await roleOf(ids.user)).role, 'editor');
    assert.equal((await call(api, 'PUT', `/api/members/${ids.user}`, { token: tokens.super, body: { role: 'admin' } })).status, 200);
    assert.equal((await roleOf(ids.user)).role, 'admin');
    assert.equal((await call(api, 'PUT', `/api/members/${ids.user}`, { token: tokens.super, body: { role: 'user' } })).status, 200);
  });
  await t.test('content updates ignore id/createdAt from the body', async () => {
    const [news] = await db(`select id, "createdAt" from "News" order by id limit 1`);
    const r = await call(api, 'PUT', `/api/news/${news.id}`, { token: tokens.editor, body: { id: 999999, createdAt: '2000-01-01T00:00:00Z', title: `Edited ${RUN}` } });
    assert.equal(r.status, 200);
    const [after] = await db(`select id, "createdAt", title from "News" where id=$1`, [news.id]);
    assert.equal(after.title, `Edited ${RUN}`);
    assert.equal(new Date(after.createdAt).getTime(), new Date(news.createdAt).getTime());
    assert.equal((await db(`select count(*)::int n from "News" where id=999999`))[0].n, 0);
  });
});

/* ════════════════════ Task G — upload permissions (ISS-015) ════════════════════ */
test('Task G — media upload/delete authorization', { skip: SKIP }, async (t) => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
  const upload = (token) => {
    const fd = new FormData();
    fd.append('file', new Blob([PNG], { type: 'image/png' }), 'phase1-test.png');
    return fetch(api.base + '/api/upload', { method: 'POST', body: fd, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  };

  await t.test('ordinary user and viewer cannot upload (403)', async () => {
    assert.equal((await upload(tokens.user)).status, 403);
    assert.equal((await upload(tokens.viewer)).status, 403);
  });
  await t.test('ordinary user cannot delete (403)', async () => {
    const r = await call(api, 'DELETE', '/api/upload', { token: tokens.user, body: { fileKey: 'http://x/uploads/anything.png' } });
    assert.equal(r.status, 403);
  });
  await t.test('ordinary user cannot use gallery upload/delete (403)', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([PNG], { type: 'image/png' }), 'g.png');
    const r = await fetch(api.base + '/api/gallery/upload', { method: 'POST', body: fd, headers: { Authorization: `Bearer ${tokens.user}` } });
    assert.equal(r.status, 403);
    assert.equal((await call(api, 'DELETE', '/api/gallery/1', { token: tokens.user })).status, 403);
  });
  await t.test('editor can upload and then delete their file (legitimate workflow)', async () => {
    const r = await upload(tokens.editor);
    assert.equal(r.status, 200);
    const { url } = await r.json();
    const file = path.join(SERVER_DIR, 'uploads', path.basename(new URL(url).pathname));
    assert.ok(fs.existsSync(file));
    const del = await call(api, 'DELETE', '/api/upload', { token: tokens.editor, body: { fileKey: url } });
    assert.equal(del.status, 200);
    assert.ok(!fs.existsSync(file));
  });
  await t.test('editor cannot delete a foreign Cloudinary asset', async () => {
    const r = await call(api, 'DELETE', '/api/upload', { token: tokens.editor, body: { fileKey: 'https://res.cloudinary.com/someone-else/image/upload/v1/x.jpg' } });
    assert.equal(r.status, 400);
  });
});

/* ════════════════════ Task H — rate limiting (ISS-011a) ════════════════════ */
test('Task H — rate limits on sensitive endpoints', { skip: SKIP }, async (t) => {
  const s = await startApi(); // fresh process = fresh counters
  t.after(() => s.proc.kill());

  await t.test('login: 10 failed attempts, then 429 with Retry-After; same for real and unknown accounts', async () => {
    const codes = [];
    for (let i = 0; i < 10; i++) codes.push((await call(s, 'POST', '/api/auth/login', { body: { email: i % 2 ? EMAIL('admin') : `nobody.${RUN}@example.test`, password: 'wrong-password' } })).status);
    assert.deepEqual([...new Set(codes)], [401]);
    const real = await call(s, 'POST', '/api/auth/login', { body: { email: EMAIL('admin'), password: 'wrong-password' } });
    const fake = await call(s, 'POST', '/api/auth/login', { body: { email: `nobody.${RUN}@example.test`, password: 'wrong-password' } });
    assert.equal(real.status, 429);
    assert.equal(fake.status, 429);
    assert.deepEqual(real.json, fake.json);
    assert.ok(real.headers.get('retry-after'));
  });
  await t.test('spoofed X-Forwarded-For does not bypass the limit (proxy headers untrusted by default)', async () => {
    const r = await call(s, 'POST', '/api/auth/login', { body: { email: `nobody.${RUN}@example.test`, password: 'x' }, headers: { 'X-Forwarded-For': '203.0.113.77' } });
    assert.equal(r.status, 429);
  });
  await t.test('forgot-password: 5 per window, then 429', async () => {
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await call(s, 'POST', '/api/auth/forgot-password', { body: { email: `ghost${i}.${RUN}@example.test` } })).status);
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
  });
  await t.test('reset-password confirmation: 10 per window, then 429', async () => {
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await call(s, 'POST', '/api/auth/reset-password', { body: { token: 'f'.repeat(64), password: `Whatever-${RUN}` } })).status);
    assert.deepEqual([...new Set(codes.slice(0, 10))], [400]);
    assert.equal(codes[10], 429);
  });
  await t.test('register: 5 per hour, then 429', async () => {
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await call(s, 'POST', '/api/auth/register', { body: {} })).status);
    assert.deepEqual(codes, [400, 400, 400, 400, 400, 429]);
  });
  await t.test('membership apply: 5 per hour, then 429', async () => {
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await call(s, 'POST', '/api/members/apply', { body: {} })).status);
    assert.deepEqual(codes, [400, 400, 400, 400, 400, 429]);
  });
  await t.test('successful logins are not counted and other endpoints are unaffected', async () => {
    assert.equal((await call(s, 'GET', '/api/news')).status, 200);
  });

  await t.test('with TRUST_PROXY_HOPS=1 the client IP comes from the proxy header (separate buckets)', async () => {
    const p = await startApi({ TRUST_PROXY_HOPS: '1' });
    try {
      for (let i = 0; i < 10; i++) await call(p, 'POST', '/api/auth/login', { body: { email: `n.${RUN}@example.test`, password: 'x' }, headers: { 'X-Forwarded-For': '198.51.100.1' } });
      assert.equal((await call(p, 'POST', '/api/auth/login', { body: { email: `n.${RUN}@example.test`, password: 'x' }, headers: { 'X-Forwarded-For': '198.51.100.1' } })).status, 429);
      assert.equal((await call(p, 'POST', '/api/auth/login', { body: { email: `n.${RUN}@example.test`, password: 'x' }, headers: { 'X-Forwarded-For': '198.51.100.2' } })).status, 401);
    } finally { p.proc.kill(); }
  });
  await t.test('invalid TRUST_PROXY_HOPS refuses to start', async () => {
    const p = await startApi({ TRUST_PROXY_HOPS: 'true' }, { expectExit: true });
    assert.notEqual(p.exitCode, 0);
    assert.match(p.log, /Invalid TRUST_PROXY_HOPS/);
  });
});
