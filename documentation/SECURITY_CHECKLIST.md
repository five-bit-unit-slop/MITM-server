# Security Fix Checklist

Tracks the findings in [AUDIT_FINDINGS.md](../AUDIT_FINDINGS.md) and [Arena-assessment.md](./Arena-assessment.md).

Last updated: 2026-12-02 · current commit: `9e5ad32`

## Done

- [x] **H2 (login) — username enumeration via timing** (`local/auth.ts` → `authLoginApp`)
  Missing and inactive users now verify the supplied password against `DUMMY_PASSWORD_HASH`, so scrypt runs on every login. All failures return the same generic `401 Credentials invalid`. The secret is set on the Worker.
- [x] **M6 (gateways) — unbounded gateway creation** (`authLoginHub`)
  Maximum 3 active gateways per user, enforced atomically in the `INSERT`. Inactive and revoked rows do not count toward the cap.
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
  `AUTH_LIMIT` binding: 60 requests/60 s per `CF-Connecting-IP:pathname` on `/auth/login/user`, `/auth/login/hub` and `/auth/register`; excess requests return `429`. Counters are per Cloudflare location and approximate.
- [x] **H3 — unbounded request body and field lengths** (`local/readBody.ts`, `communication/recieve.js`)
  `Content-Length` over 64 KB is rejected before reading; the streaming path stops at 64 KB too. Callers return `413`. `payloads` must be a plain object with 1–100 entries, and every field is type- and length-checked before the database connection opens.
- [x] **M1 — partial writes** (`communication/recieve.js` → `data_to_sql`)
  Gateway, device and sensor references are resolved before the first write. Inserts run inside `BEGIN` / `COMMIT`, with `ROLLBACK` on any failure.
- [x] **M4 (partial) — value coercion** (`communication/recieve.js`)
  `value` must be a finite JSON number, `request_id` and `device.id` are strings, and `payloads` must be a plain object. Arrays, `__proto__` keys and `"32768"`-style strings are rejected.
- [x] **M5 (partial) — client errors as `500`** (`communication/recieve.js`)
  Validation and lookup failures now return `400` / `404` / `422`, and an inactive gateway returns `403`. Only real database failures return `500`.

## Priority 1 — do next

- [ ] **H1 / H4 — edge rate limiting** (Cloudflare dashboard + versioned config)
  An app-level `AUTH_LIMIT` binding is in place (60 requests/60 s per IP and path), but the stricter edge rule from Arena §1.3 is still recommended: `POST /auth/login/user`, `/auth/login/hub`, `/auth/register`; 5 requests/min per IP; block for 10 min. Codify it via the Rulesets API or Terraform.
- [ ] **M5 (rest) — client errors as `500`** (`communication/send.js`)
  Unknown sensor/device, wrong unit and unparseable timestamps still return `500`. Map them to `400` / `404` / `422` the same way `recieve.js` does now.

## Priority 2 — next

- [ ] **H5 — gateway token lifecycle** (`authLoginHub`, `loginValidation`)
  `is_revoked` now exists on `GatewayCredentials`, but there is still no `expires_at`, rotation, listing or revoke endpoint. Add those and a purge cron. The 3-gateway cap is only a partial mitigation.
- [ ] **M2 — deduplication race** (`communication/recieve.js`)
  Check-then-insert allows duplicate `(request_id, sensor_id)` rows. Add `UNIQUE (request_id, sensor_id)` and `INSERT … ON CONFLICT DO NOTHING`; derive `duplicates_skipped` from `rowCount`.
- [ ] **M3 — client-controlled timestamps** (`communication/recieve.js`)
  Validate ISO-8601 and clamp to `now ± 24 h`; use `received_at` as the authoritative ordering field.
- [ ] **M4 (rest) — coercion in `send.js`** (`communication/send.js`)
  `Number(reqData.limit ?? 50)` still turns `true`, `[5]` and `"0x10"` into valid limits. Check the raw type first, and type-check `device.id` and `gateway_id`.
- [ ] **M6 (sessions) — unbounded sessions** (`authLoginApp`)
  Every login creates a session; there is no cap or cleanup. Cap live sessions per user (revoke the oldest) and purge expired rows.
- [ ] **M7 — public `/health`** (`communication/health.ts`)
  Leaks database status and opens a Hyperdrive connection per hit. Require auth or an internal secret; cache the result for 10–30 s; keep a cheap liveness endpoint separate.
- [ ] **M9 — username policy** (`authRegister`)
  Whitespace-only names, control characters, ANSI escapes, homoglyphs and case-variant duplicates are accepted. Enforce `^[a-zA-Z0-9_.-]{3,32}$`, NFKC-normalise, and compare case-insensitively for uniqueness.
- [ ] **M10 — password policy** (`authRegister`)
  Single-character passwords are accepted. Require 8–10+ characters and reject common/breached passwords.

## Priority 3 — hygiene

- [ ] **L1 — log hygiene** (`loginValidation`): remove the `console.log(e)` stack trace per rejected token; truncate and sanitise user input.
- [ ] **L2 — profanity** (`worker.js` 405 bodies, `public/robots.txt`): use neutral wording.
- [ ] **L3 — security headers** (`public/_headers`): CSP, `nosniff`, `Referrer-Policy`; compress the 806 KB image.
- [ ] **L4 — Bearer scheme** (`auth.ts`, `recieve.js`, `send.js`): accept a case-insensitive scheme (`/^Bearer\s+/i`).
- [ ] **L5 — HEAD `/health`**: allow `HEAD`.
- [x] **L6 — readBody robustness**: `Buffer.concat` instead of per-chunk `toString()`, `aborted` handled, 64 KB byte cap enforced (see H3).
- [ ] **L7 — duplicate secret material**: stop writing the hub-token hash into TiDB `gateways.hash`.
- [ ] **L8 — missing `gateway_id`**: return `400` instead of `500`.
- [ ] **L9 — route/path disclosure**: generic `404`; stop enumerating routes at `/auth`.
- [ ] **L10 — Pico W plaintext UDP**: TLS/DTLS or a signed-challenge scheme before real deployment.
- [ ] **L11 — migrations**: add `migrations/` for D1 (`Users`, `UserSessions`, `GatewayCredentials`, `ActivationCodes`) and the TiDB schema. Remote D1 currently has `GatewayCredentials.is_revoked` applied ad hoc.
- [ ] **AUDIT #3 — token validation timing** (`/auth/login/hub`): valid tokens do extra work (gateway + TiDB writes). Rate-limit and/or equalise the path; low priority.
- [ ] **Local dev secret**: add `DUMMY_PASSWORD_HASH` to `.dev.vars` (the production secret already exists).
- [ ] **Optional**: hash activation codes at rest — they are currently stored in plaintext, unlike tokens.

## Accepted / not a vulnerability

- **AUDIT #5 — custom token design**: 256-bit random tokens with SHA-256 lookup are sound; JWT is not required.
- **AUDIT #6 — email uniqueness**: there is no email field in the current schema or code.
- **AUDIT #7 — `/cdn-cgi/trace`**: Cloudflare-managed endpoint, not controllable per Worker. Accept.
- **AUDIT #8 — SQLi characters accepted**: all queries are parameterized; storing `admin'--` as a username is not a vulnerability.
- **L12 — resource IDs in `wrangler.jsonc`**: not secrets; keep the Hyperdrive connection string out of the repo.
