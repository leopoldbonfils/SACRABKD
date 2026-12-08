/**
 * Phase 0 — API characterization tests (baseline of CURRENT behaviour).
 *
 * These tests record how the API behaves today, INCLUDING known defects.
 * Assertions that pin a known defect are labelled "[KNOWN BUG ISS-xxx]". When a later
 * phase fixes that issue, the matching assertion is expected to fail and must be
 * updated deliberately in the same change set.
 *
 * SAFETY
 * - Never runs against the real database. It starts its own API process on a spare
 *   port, pointed at a separate test database whose name is given in TEST_DB_NAME and
 *   must start with "sacra_test". Without TEST_DB_NAME the whole suite is skipped, so
 *   a plain `npm test` behaves exactly as before.
 * - Email (Brevo) and Cloudinary are disabled for the spawned server.
 * - No users are created. The only write attempts are the contact-form POSTs, which
 *   currently fail before inserting (ISS-005), and the row count is asserted unchanged.
 *
 * Run (PowerShell):  $env:TEST_DB_NAME='sacra_test_phase0'; node --test test/api.characterization.test.js
 * Run (bash):        TEST_DB_NAME=sacra_test_phase0 node --test test/api.characterization.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');

const TEST_DB_NAME = process.env.TEST_DB_NAME;
const SKIP = !TEST_DB_NAME && 'TEST_DB_NAME not set — characterization suite skipped (see file header)';

let server;
let base;
let testDbUrl;
let serverLog = '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const resolveTestDbUrl = () => {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  if (!/^sacra_test[a-z0-9_]*$/.test(TEST_DB_NAME)) {
    throw new Error('TEST_DB_NAME must start with "sacra_test" and contain only [a-z0-9_]');
  }
  const prodUrl = new URL(process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/sacra');
  const prodDb = prodUrl.pathname.slice(1);
  const u = new URL(prodUrl.toString());
  u.pathname = '/' + TEST_DB_NAME;
  // Optional: run through a restricted DB role (least-privilege verification, ISS-039)
  if (process.env.TEST_DB_USER) {
    u.username = encodeURIComponent(process.env.TEST_DB_USER);
    u.password = encodeURIComponent(process.env.TEST_DB_PASSWORD || '');
  }
  if (u.pathname.slice(1) === prodDb) throw new Error('Refusing to run: test DB equals the application DB');
  return u.toString();
};

const api = async (method, p, { body, headers = {}, raw } = {}) => {
  const init = { method, headers: { ...headers } };
  if (raw !== undefined) {
    init.body = raw;
    init.headers['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(base + p, init);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, headers: res.headers, json, text };
};

const countRows = async (table) => {
  const { Client } = require('pg');
  const c = new Client({ connectionString: testDbUrl });
  await c.connect();
  try {
    const r = await c.query(`select count(*)::int n from "${table}"`);
    return r.rows[0].n;
  } finally {
    await c.end();
  }
};

test.before(async () => {
  if (SKIP) return;
  testDbUrl = resolveTestDbUrl();
  const port = 5600 + Math.floor(Math.random() * 300);
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: testDbUrl,
      NODE_ENV: 'test',
      // dotenv does not override variables that are already set, so these win over .env:
      BREVO_API_KEY: 'your-brevo-api-key-here', // the code treats this placeholder as "email disabled"
      CLOUDINARY_CLOUD_NAME: '',
      CLOUDINARY_API_KEY: '',
      CLOUDINARY_API_SECRET: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) return;
    } catch { /* not up yet */ }
    if (server.exitCode !== null) break;
    await sleep(250);
  }
  throw new Error('Test API server did not start. Log tail:\n' + serverLog.slice(-1500));
});

test.after(() => {
  if (server && server.exitCode === null) server.kill();
});

test('Health', { skip: SKIP }, async () => {
  const r = await api('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'healthy');
});

test('Authentication & login validation', { skip: SKIP }, async (t) => {
  await t.test('unknown email → 401 generic message', async () => {
    const r = await api('POST', '/api/auth/login', { body: { email: 'nobody@example.invalid', password: 'x' } });
    assert.equal(r.status, 401);
    assert.equal(r.json.message, 'Invalid email or password');
  });
  await t.test('[KNOWN BUG ISS-012] empty body → 500 with raw Sequelize message (should be 400)', async () => {
    const r = await api('POST', '/api/auth/login', { body: {} });
    assert.equal(r.status, 500);
    assert.match(r.json.message, /WHERE parameter "email" has invalid "undefined" value/);
  });
  // Phase 1 (ISS-001): registration now validates its input. Was: 500 with a raw Sequelize message.
  await t.test('[FIXED Phase 1 — ISS-001/012] register empty body → 400 validation error', async () => {
    const r = await api('POST', '/api/auth/register', { body: {} });
    assert.equal(r.status, 400);
    assert.equal(r.json.message, 'Name is required');
  });
  // Phase 1 (ISS-003/029): was 404 "User not found with this email" (account enumeration).
  await t.test('[FIXED Phase 1 — ISS-003/029] forgot-password gives the same generic 200 for unknown emails, no token', async () => {
    const r = await api('POST', '/api/auth/forgot-password', { body: { email: 'nobody@example.invalid' } });
    assert.equal(r.status, 200);
    assert.match(r.json.message, /If an account exists/);
    assert.equal(r.json.token, undefined);
  });
  // Phase 1 (ISS-011a): was "10 rapid failed logins all 401, none 429".
  // Two failed logins above already count toward the limit of 10 failed attempts per 15 minutes.
  await t.test('[FIXED Phase 1 — ISS-011a] repeated failed logins are throttled with 429', async () => {
    const codes = [];
    for (let i = 0; i < 10; i++) {
      codes.push((await api('POST', '/api/auth/login', { body: { email: 'nobody@example.invalid', password: 'x' } })).status);
    }
    assert.ok(codes.includes(401), 'first attempts still answer 401');
    assert.equal(codes[codes.length - 1], 429, 'later attempts are rejected with 429');
    const first429 = codes.indexOf(429);
    assert.ok(codes.slice(first429).every((c) => c === 429), 'once limited, stays limited');
  });
});

test('Protected endpoints reject missing / invalid tokens', { skip: SKIP }, async (t) => {
  const cases = [
    ['GET', '/api/auth/me'],
    ['PUT', '/api/auth/change-password'],
    ['GET', '/api/members'],
    ['GET', '/api/members/requests'],
    ['GET', '/api/contact'],
    ['GET', '/api/contact/unread/count'],
    ['POST', '/api/news'],
    ['PUT', '/api/news/1'],
    ['DELETE', '/api/news/1'],
    ['POST', '/api/events'],
    ['POST', '/api/research'],
    ['POST', '/api/videos'],
    ['POST', '/api/gallery/albums'],
    ['POST', '/api/upload'],
    ['DELETE', '/api/upload'],
  ];
  for (const [m, p] of cases) {
    await t.test(`${m} ${p} without token → 401`, async () => {
      const r = await api(m, p, m === 'GET' ? {} : { body: {} });
      assert.equal(r.status, 401);
      assert.equal(r.json.message, 'Not authorized, no token provided');
    });
  }
  await t.test('GET /api/members with an invalid token → 401 "token failed"', async () => {
    const r = await api('GET', '/api/members', { headers: { Authorization: 'Bearer not-a-real-token' } });
    assert.equal(r.status, 401);
    assert.equal(r.json.message, 'Not authorized, token failed');
  });
});

test('Public news', { skip: SKIP }, async (t) => {
  await t.test('list returns an array', async () => {
    const r = await api('GET', '/api/news');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json));
  });
  await t.test('?status=Published returns only Published', async () => {
    const r = await api('GET', '/api/news?status=Published');
    assert.equal(r.status, 200);
    assert.ok(r.json.every((n) => n.status === 'Published'));
  });
  await t.test('[KNOWN BUG ISS-018] unfiltered public list includes non-published items (when any exist)', async () => {
    const r = await api('GET', '/api/news');
    const nonPublished = r.json.filter((n) => n.status !== 'Published').length;
    const dbNonPublished = await (async () => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: testDbUrl });
      await c.connect();
      try { return (await c.query(`select count(*)::int n from "News" where status <> 'Published'`)).rows[0].n; } finally { await c.end(); }
    })();
    assert.equal(nonPublished, dbNonPublished);
  });
  await t.test('[KNOWN BUG ISS-035] API items have no summary/date/readTime fields used by the public Blog', async () => {
    const r = await api('GET', '/api/news?status=Published');
    for (const n of r.json) {
      assert.ok(!('summary' in n) && !('date' in n) && !('readTime' in n));
    }
  });
  await t.test('unknown numeric id → 404', async () => {
    const r = await api('GET', '/api/news/999999');
    assert.equal(r.status, 404);
    assert.equal(r.json.message, 'News article not found');
  });
  await t.test('[KNOWN BUG ISS-012] non-numeric id → 500 leaking Postgres error (should be 400/404)', async () => {
    const r = await api('GET', '/api/news/abc');
    assert.equal(r.status, 500);
    assert.match(r.json.message, /invalid input syntax for type integer/);
  });
});

test('Events', { skip: SKIP }, async (t) => {
  await t.test('[KNOWN BUG ISS-005] list → 500 because Events.videoUrl column is missing', async () => {
    const r = await api('GET', '/api/events');
    assert.equal(r.status, 500);
    assert.match(r.json.message, /column "videoUrl" does not exist/);
  });
  await t.test('[KNOWN BUG ISS-005] get by id → 500 for the same reason', async () => {
    const r = await api('GET', '/api/events/1');
    assert.equal(r.status, 500);
  });
  await t.test('[KNOWN BUG ISS-010] literal "/events/:id" (from admin Edit link) → 500', async () => {
    const r = await api('GET', '/api/events/:id');
    assert.equal(r.status, 500);
  });
});

test('Research', { skip: SKIP }, async (t) => {
  await t.test('list returns an array', async () => {
    const r = await api('GET', '/api/research');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json));
  });
  for (const type of ['study', 'publication']) {
    await t.test(`?type=${type} filters by type`, async () => {
      const r = await api('GET', `/api/research?type=${type}`);
      assert.equal(r.status, 200);
      assert.ok(r.json.every((x) => x.type === type));
    });
  }
});

test('Gallery & videos', { skip: SKIP }, async (t) => {
  await t.test('gallery list → 200 array', async () => {
    const r = await api('GET', '/api/gallery');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json));
  });
  await t.test('gallery ?category=Images returns only Images', async () => {
    const r = await api('GET', '/api/gallery?category=Images');
    assert.ok(r.json.every((g) => g.category === 'Images'));
  });
  await t.test('albums → 200 array', async () => {
    const r = await api('GET', '/api/gallery/albums');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json));
  });
  await t.test('videos → 200 array', async () => {
    const r = await api('GET', '/api/videos');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json));
  });
});

test('Contact API', { skip: SKIP }, async (t) => {
  await t.test('[KNOWN BUG ISS-012] empty submission → 500 (should be 400), nothing stored', async () => {
    const before = await countRows('Contacts');
    const r = await api('POST', '/api/contact', { body: {} });
    assert.equal(r.status, 500);
    assert.equal(await countRows('Contacts'), before);
  });
  await t.test('[KNOWN BUG ISS-005] valid submission → 500 (missing Contacts.phone), nothing stored', async () => {
    const before = await countRows('Contacts');
    const r = await api('POST', '/api/contact', {
      body: { name: 'Characterization Test', email: 'test@example.invalid', subject: 'baseline', message: 'baseline' },
    });
    assert.equal(r.status, 500);
    assert.match(r.json.message, /column "phone" does not exist/);
    assert.equal(await countRows('Contacts'), before);
  });
});

test('Error responses, placeholders & headers', { skip: SKIP }, async (t) => {
  await t.test('[KNOWN BUG ISS-012] malformed JSON → 500 (should be 400)', async () => {
    const r = await api('POST', '/api/auth/login', { raw: '{bad' });
    assert.equal(r.status, 500);
  });
  await t.test('unknown API route → 404', async () => {
    const r = await api('GET', '/api/does-not-exist');
    assert.equal(r.status, 404);
  });
  await t.test('[KNOWN BUG ISS-014] /api/resources placeholder answers 200 [] even to POST', async () => {
    const r = await api('POST', '/api/resources', { body: {} });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, []);
  });
  await t.test('[KNOWN BUG ISS-021] CORS is wildcard and X-Powered-By is exposed; no security headers', async () => {
    const r = await fetch(base + '/api/health', { headers: { Origin: 'https://example.invalid' } });
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    assert.equal(r.headers.get('x-powered-by'), 'Express');
    assert.equal(r.headers.get('content-security-policy'), null);
    assert.equal(r.headers.get('strict-transport-security'), null);
  });
});
