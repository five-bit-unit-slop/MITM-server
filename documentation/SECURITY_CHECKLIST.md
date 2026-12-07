# Security Fix Checklist

Tracks the findings in [AUDIT_FINDINGS.md](../AUDIT_FINDINGS.md) and [Arena-assessment.md](./Arena-assessment.md).

Last updated: 2026-12-07 · working tree after the audit-remediation pass

## Done

- [x] **H2 (login) — username enumeration via timing** (`local/auth.ts` → `authLoginApp`)
  Missing and inactive users now verify the supplied password against `DUMMY_PASSWORD_HASH`, so scrypt runs on every login. All failures return the same generic `401 Credentials invalid`. The secret is set on the Worker.
- [x] **M6 (gateways) — unbounded gateway creation** (`authLoginHub`, `authGatewayRotate`)
  Maximum 3 active gateways per user, enforced atomically in the `INSERT` and the rotate `UPDATE`. Inactive, revoked and expired rows do not count toward the cap; rotating an expired gateway only succeeds when there is room.
- [x] **M4 (partial) — `limit` coercion** (`communication/send.js`)
  `limit` must be an integer between 1 and 100.
- [x] **Activation codes required for registration** (`authRegister`)
  Code must exist, be active and be unused, and must match the `XXXX-XXXX-XXXX` format. User creation and code consumption run in one atomic D1 batch.
- [x] **H2 (registration) — username enumeration** (`authRegister`)
  The activation code is now format-checked and looked up *before* the username, so probing usernames requires a valid code. The `409` response remains for valid-code holders; the app-level limiter slows further probing.
- [x] **M8 — registration race** (`authRegister`)
  `UNIQUE` constraint violations are mapped to `409`. User creation and code consumption remain in one atomic D1 batch.
- [x] **Gateway revocation flag** (`authLoginHub`, `loginValidation`)
  `GatewayCredentials.is_revoked` added (default `0`); the gateway cap counts only active, non-revoked rows.
- [x] **App-level auth rate limiting** (`worker.js`, `wrangler.jsonc`)
  `AUTH_LIMIT` binding: 10 requests/60 s per normalised IP and path on every auth route, plus a token bucket where a token exists. IPv6 clients are bucketed by `/64`, and `/auth/login/user` also gets a per-username bucket. Excess requests return `429` with `Retry-After`. Counters are per Cloudflare location and approximate.
- [x] **H3 — unbounded request body and field lengths** (`local/readBody.ts`, `communication/recieve.js`)
  `Content-Length` over 64 KB is rejected before reading; the streaming path stops at 64 KB too. Callers return `413`. `payloads` must be a plain object with 1–100 entries, and every field is type- and length-checked before the database connection opens.
- [x] **M1 — partial writes** (`communication/recieve.js` → `data_to_sql`)
  Gateway, device and sensor references are resolved before the first write. Inserts run inside `BEGIN` / `COMMIT`, with `ROLLBACK` on any failure.
- [x] **M4 (partial) — value coercion** (`communication/recieve.js`)
  `value` must be a finite JSON number, `request_id` and `device.id` are strings, and `payloads` must be a plain object. Arrays, `__proto__` keys and `"32768"`-style strings are rejected.
- [x] **M5 (partial) — client errors as `500`** (`communication/recieve.js`)
  Validation and lookup failures now return `400` / `404` / `422`, and an inactive gateway returns `403`. Only real database failures return `500`.
- [x] **M5 (rest) — client errors as `500`** (`communication/send.js`)
  `gateway_id` and `device.id` are type- and length-checked, and `limit` must be a raw integer. Malformed bodies return `400`, unknown devices `404`, unowned or inactive gateways `403`; only real database failures return `500`.
- [x] **M4 (rest) — coercion in `send.js`** (`communication/send.js`)
  `limit` no longer goes through `Number()`, so `true`, `[5]` and `"0x10"` are rejected. `device.id` and `gateway_id` are type-checked too.
- [x] **L8 — missing `gateway_id`** (`communication/send.js`)
  Returns `400` instead of `500`.
- [x] **H5 — gateway token lifecycle** (`authLoginHub`, `loginValidation`, `auth.ts`, `worker.js`)
  Gateway credentials have a 30-day `expires_at`; expired tokens are rejected on use without being mutated, so they stay rotatable. The 04:00 UTC cron only deletes expired/revoked sessions and deliberately keeps `GatewayCredentials` rows as ownership records. `/auth/gateway/list`, `/auth/gateway/revoke` and `/auth/gateway/rotate` list, revoke and rotate a user's gateways.
- [x] **M2 — deduplication race** (`communication/recieve.js`)
  Inserts use `INSERT … ON CONFLICT (request_id, sensor_id) DO NOTHING`, and `duplicates_skipped` is the difference between submitted and inserted rows. The PostgreSQL migration drops the old single-column unique on `request_id` and keeps the composite index.
- [x] **M3 — client-controlled timestamps** (`communication/recieve.js`, `communication/send.js`)
  Incoming timestamps are clamped to `now ± 24 h`; reads order by server-side `received_at` (also added to `alerts`) instead of client time.
- [x] **M6 (sessions) — unbounded sessions** (`authLoginApp`, `worker.js`)
  Only the newest 5 `UserSessions` rows per user stay live; older ones are revoked in the same D1 batch. The 04:00 UTC cron deletes expired and revoked sessions.
- [x] **M7 — public `/health`** (`communication/health.ts`, `worker.js`)
  `/health` requires a bearer token and caches the D1/PostgreSQL check for 15 s. `/health/live` is the cheap public liveness endpoint.
- [x] **M9 — username policy** (`authRegister`)
  Usernames are NFKC-normalised, must match `^[a-zA-Z0-9_.-]{3,32}$`, are compared case-insensitively, and reserved names such as `admin`, `root` and `system` are rejected.
- [x] **M10 — password policy** (`authRegister`)
  Passwords must be at least 10 characters and are checked against a small common-password list.
- [x] **L5 — HEAD `/health`**: `HEAD` is allowed on `/health` and `/health/live`.

## Priority 3 — hygiene

- [x] **L1 — log hygiene** (`loginValidation`): rejected tokens no longer dump a stack trace per request; errors are logged without echoing raw bearer tokens or user input.
- [x] **L2 — profanity** (`worker.js` 405 bodies, `public/robots.txt`): neutral wording in both.
- [x] **L3 — security headers** (`public/_headers`, `worker.js`): CSP, `nosniff`, `Referrer-Policy`, frame denial, permissions policy and HSTS on static assets; API responses carry `no-store`, `nosniff`, frame denial and HSTS. The oversized image is still worth compressing.
- [x] **L4 — Bearer scheme** (`auth.ts`, `recieve.js`, `send.js`): the scheme is matched case-insensitively and 401s include `WWW-Authenticate: Bearer`.
- [x] **L6 — readBody robustness**: `Buffer.concat` instead of per-chunk `toString()`, `aborted` handled, 64 KB byte cap enforced (see H3).
- [ ] **L7 — duplicate secret material**: stop writing the hub-token hash into PostgreSQL `gateways.hash`.
- [x] **L9 — route/path disclosure**: generic `404`; wrong methods return a neutral `405` with `Allow` instead of enumerating routes.
- [ ] **L10 — Pico W plaintext UDP**: TLS/DTLS or a signed-challenge scheme before real deployment.
- [x] **L11 — migrations**: baseline D1/PostgreSQL schemas still live in `Smart-System/docs/...`; `migrations/d1/README.md` documents the columns and constraints the Worker relies on. D1 and PostgreSQL migrations were applied remotely on 2026-12-04.
- [x] **AUDIT #3 — token validation timing** (`/auth/login/hub`): the route is covered by the tightened auth limiter and a token bucket.
- [x] **Local dev secret**: `DUMMY_PASSWORD_HASH` can be supplied through `.dev.vars`, which is gitignored.
- [ ] **Optional**: hash activation codes at rest — they are currently stored in plaintext, unlike tokens.

## Post-audit hardening (2026-12-07)

- [x] **Account deactivation is immediate**: `loginValidation` joins `Users` and requires `is_active = 1`, so existing sessions and hub tokens stop working as soon as the account is disabled.
- [x] **Logout**: `/auth/logout` revokes the presented session and `/auth/logout/all` revokes every session for the user.
- [x] **Path canonicalisation**: `//host`, backslash variants, encoded separators and control characters are rejected before routing and before rate limiting.
- [x] **JSON content type**: every route that parses a JSON body requires `Content-Type: application/json` and returns `415` otherwise.
- [x] **Body reader**: invalid UTF-8 is rejected, reads time out, listeners are cleaned up, and a `close` event without `end` is treated as an abort.
- [x] **scrypt concurrency**: per-isolate concurrency is capped; overflow returns `503` with `Retry-After: 1` instead of exhausting the isolate.
- [x] **PostgreSQL timeouts**: connect and query timeouts are set on every client, and `client.end()` failures cannot mask the real response.
- [x] **Ingest scaling**: sensors are resolved in one query and measurements are inserted with one `UNNEST` statement; `last_seen_at` is updated after a successful batch.
- [x] **Health check coalescing**: concurrent `/health` probes share one in-flight check instead of opening a PostgreSQL connection each.
- [x] **Unknown paths**: get a default IP budget instead of being unlimited.
- [ ] **Alert deduplication**: alerts are batch-inserted with `ON CONFLICT DO NOTHING`, but the table has no natural unique key, so retries can still duplicate rows. Add a schema-level deduplication key.

## Not possible

- **H1 / H4 — edge rate limiting**: not possible. An app-level `AUTH_LIMIT` binding is in place (10 requests/60 s per IP and path, plus per-username login buckets), but the stricter edge rule from Arena §1.3 is still recommended: `POST /auth/login/user`, `/auth/login/hub`, `/auth/register`; 5 requests/min per IP; block for 10 min. Codify it via the Rulesets API or Terraform.

## Accepted / not a vulnerability

- **AUDIT #5 — custom token design**: 256-bit random tokens with SHA-256 lookup are sound; JWT is not required.
- **AUDIT #6 — email uniqueness**: there is no email field in the current schema or code.
- **AUDIT #7 — `/cdn-cgi/trace`**: Cloudflare-managed endpoint, not controllable per Worker. Accept.
- **AUDIT #8 — SQLi characters accepted**: all queries are parameterized; storing `admin'--` as a username is not a vulnerability.
- **L12 — resource IDs in `wrangler.jsonc`**: not secrets; keep the Hyperdrive connection string out of the repo.
