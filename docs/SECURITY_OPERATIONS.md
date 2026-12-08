# SACRA backend — Security operations

Operational procedures introduced by the Phase 1 emergency security fixes.
**No secret values belong in this file, in git, in tickets or in chat.** Generate them
on the server and store them only in the deployment environment / secret manager.

---

## 1. JWT signing secret (`JWT_SECRET`)

### Requirements (enforced at startup by `config/security.js`)
- At least 32 characters, with real variety (not a repeated or trivially patterned string).
- Must not be the previously committed fallback value (it is on a built-in denylist).
- With `NODE_ENV=production`, a missing, weak or denylisted secret is **fatal**: the API refuses to start.
- In development a weak secret only produces a warning; a missing secret is always fatal.
- Tokens are signed and verified with **HS256 only** (algorithm allow-list).
- Lifetime: `JWT_EXPIRES_IN` (default `30d`; a shorter value such as `12h` is recommended).

### Generating a secret (run by the owner, on the server)
```sh
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```
Paste the output directly into the production environment (`.env` with restricted file
permissions, or the hosting provider's secret store). Do not copy it into documents or messages.

### Rotation procedure
1. Generate a new value as above.
2. Replace `JWT_SECRET` in the production environment.
3. Restart the API.
4. Verify: `/api/health` responds, then log in to the admin panel.

**Impact:** every token signed with the old secret becomes invalid immediately. All users and
staff are logged out and must sign in again. There is no grace period (single-key design).
Schedule the rotation and tell staff in advance.

Rotate immediately if the secret was ever committed, logged, shared or shown on screen. The
current development `.env` value is treated as compromised: it is denylisted, and production
would refuse to start with it.

---

## 2. Email (Brevo) and password reset

### Environment
| Variable | Purpose |
|---|---|
| `EMAIL_TRANSPORT` | `brevo` (default) or `mock`. `mock` writes JSON lines to `MOCK_EMAIL_OUTBOX` and is **refused in production**. |
| `BREVO_API_KEY` | Brevo API key. Placeholder values are refused. |
| `BREVO_SENDER_EMAIL` | Verified sender address, e.g. `infosacra05@gmail.com`. |
| `BREVO_SENDER_NAME` | Sender display name, e.g. `Sacra`. |
| `SACRA_ADMIN_EMAIL` | Address that receives administrative notifications. |
| `ADMIN_PUBLIC_URL` | Public base URL of the admin panel, used to build reset links. |

### Brevo key setup
1. **Revoke the old key.** The API key previously stored in the development `.env` has been exposed and must be considered compromised. In Brevo, go to *SMTP & API → API Keys*, delete that key and check the account's sending logs for unknown activity.
2. Create a new API key, restricted if the plan allows it.
3. In *Senders, Domains & Dedicated IPs*, verify the sender address `BREVO_SENDER_EMAIL`. For better deliverability, a domain you control with SPF/DKIM/DMARC is preferable to a Gmail address.
4. Put the new key only in the production environment, then restart the API.

### `ADMIN_PUBLIC_URL`
- There is **no default**. If it is missing or invalid, reset requests still return the generic response, but **no email is sent**. The server logs `[password-reset] configuration error: <reason>. No reset email was sent.`
- In production it must be `https://`, with no credentials, query string or fragment, for example the real admin domain once it exists.
- Reset link format: `${ADMIN_PUBLIC_URL}/reset-password?token=<token>`. The admin panel must serve that route.

### Reset-token behaviour
- 256-bit random token. Only its SHA-256 hash is stored. It expires after 30 minutes and is single use (atomic consume).
- The response is identical whether or not the account exists, so the endpoint cannot be used to enumerate accounts.
- Rate limited (see §5).

---

## 3. Staff accounts

Public registration and `/api/members/apply` always create `role=user`, `status=pending`.
Staff accounts are created **only** on the server:

```sh
# interactive: the password is typed twice at a hidden prompt
npm run staff:create -- --email jane@example.org --name "Jane Doe" --role editor

# automation: the password comes from the first line of stdin, never from arguments
<secret source> | npm run staff:create -- --email ... --name "..." --password-stdin --yes
```
- Allowed roles: `editor` (default) and `viewer`. `admin` and `super_admin` are refused. An existing super_admin promotes accounts through the authenticated admin API (an admin can assign roles below admin; nobody can change their own role or status).
- Password policy: 8–128 characters, at most 72 bytes (bcrypt limit), hashed with bcrypt cost 12.
- Every attempt is appended to `logs/staff-audit.log` (override with `STAFF_AUDIT_LOG`). The password and DB credentials are never logged.
- Exit codes: 0 created · 1 refused/invalid · 2 database or unexpected error.
- Check `DATABASE_URL` before running. The command reports the database name and host it is about to write to.

---

## 4. PostgreSQL least privilege (ISS-039)

Today the API connects as the `postgres` superuser. `scripts/db/least-privilege.sql` sets up three roles:

| Role | Login | Can |
|---|---|---|
| `sacra_owner` | no | owns all SACRA tables and sequences |
| `sacra_migrator` | yes | DDL and migrations; acts as `sacra_owner` by default |
| `sacra_app` | yes | SELECT/INSERT/UPDATE/DELETE and sequence usage only. No DDL, TRUNCATE, role or database creation. |

The script is idempotent and has been verified on an isolated restored copy. With `sacra_app`, the full
API test suite passes and the startup `sequelize.sync()` works (existing tables are left unchanged).

### Procedure (production, owner approval required)
1. Back up first: `pg_dump -Fc -d sacra -f sacra_pre_leastpriv.dump`, and verify it with `pg_restore --list`.
2. Run as a superuser connected to `sacra`:
   ```sh
   psql -v ON_ERROR_STOP=1 -v db=sacra -v owner_role=sacra_owner \
        -v migrator_role=sacra_migrator -v app_role=sacra_app \
        -d sacra -f scripts/db/least-privilege.sql
   psql -d sacra -c '\password sacra_app'
   psql -d sacra -c '\password sacra_migrator'
   ```
3. Change the API's `DATABASE_URL` user to `sacra_app` and restart. Check `/api/health`, log in, and run one content edit.
4. Use the `sacra_migrator` credentials only for schema changes.
5. Recommended hardening: the server hosts other databases that still grant `CONNECT` to `PUBLIC`. Add `pg_hba.conf` rules that allow `sacra_app` and `sacra_migrator` to reach only the `sacra` database, or revoke `CONNECT` from `PUBLIC` on the other databases after checking with their owners.

### Rollback
```sql
-- as superuser, connected to sacra
REASSIGN OWNED BY sacra_owner TO postgres;
DROP OWNED BY sacra_app;  DROP OWNED BY sacra_migrator;  DROP OWNED BY sacra_owner;
GRANT CONNECT ON DATABASE sacra TO PUBLIC;
DROP ROLE sacra_app; DROP ROLE sacra_migrator; DROP ROLE sacra_owner;
```
Then set `DATABASE_URL` back to the previous user and restart. Data is not affected by either direction.

---

## 5. Reverse proxy and rate limiting

- `TRUST_PROXY_HOPS`: an integer giving the number of trusted proxies in front of the API, for example `1` behind a single load balancer. Leave it unset when the API is reached directly. Any non-integer value makes startup fail. A wrong value either lets clients spoof their IP (too high) or makes every request look like it comes from the proxy (too low).
- Limits, per client IP, all returning 429:

  | Endpoint | Limit |
  |---|---|
  | login | 10 failed attempts / 15 min |
  | forgot-password | 5 / 15 min |
  | reset-password | 10 / 15 min |
  | register | 5 / hour |
  | members/apply | 5 / hour |

- Counters are **in memory, per process**. They reset on restart and are not shared between instances. If the API is scaled horizontally, move them to a shared store such as Redis.

---

## 6. Environment variable reference (security-relevant)

| Variable | Required in production | Notes |
|---|---|---|
| `NODE_ENV` | yes (`production`) | Turns on fatal secret checks and refuses mock email. |
| `DATABASE_URL` | yes | Should use `sacra_app` after §4. |
| `JWT_SECRET` | yes | §1 |
| `JWT_EXPIRES_IN` | no | default `30d` |
| `ADMIN_PUBLIC_URL` | yes, for password reset | §2 |
| `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME`, `SACRA_ADMIN_EMAIL` | yes, for email | §2 |
| `EMAIL_TRANSPORT` | no | `brevo` by default |
| `TRUST_PROXY_HOPS` | when behind a proxy | §5 |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | yes, for uploads | Deletion is restricted to this cloud's `/sacra/` assets. |
| `STAFF_AUDIT_LOG` | no | §3 |
