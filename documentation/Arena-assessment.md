# Security Review — MITM-server

**Project:** [`five-bit-unit-slop/MITM-server`](https://github.com/five-bit-unit-slop/MITM-server) · Cloudflare Worker backend (Pico W ↔ DMZ gateway ↔ Tkinter app)
**Commit reviewed:** `f9c6f34` · **Date:** 2026-12-01
**Scope:** `worker.js`, `local/auth.ts`, `local/hasher.js`, `local/readBody.ts`, `communication/recieve.js`, `communication/send.js`, `communication/health.ts`, `public/*`, `wrangler.jsonc`

**Method** — full source review followed by dynamic testing against a faithful local reproduction: `wrangler dev` 4.170.0 on the project's own `compatibility_date` (`2026-11-16`), local D1 + KV, and PostgreSQL 17 standing in for TiDB via Hyperdrive's local connection string. ~150 hostile requests across authentication, authorization, injection, input validation, denial of service, race conditions and asset exposure. Everything is replayable with [`attack.sh`](./attack.sh) (see [README](./README.md)).

> ⚠️ **Schema caveat.** The repo ships no D1 or TiDB migrations, so both database schemas were *inferred from the SQL in the code* ([`schema.d1.sql`](./schema.d1.sql), [`schema.postgres.sql`](./schema.postgres.sql)). Constraint-dependent findings (M2, M8) assume no `UNIQUE` constraints exist — verify against production.

---

## TL;DR

```
No critical vulnerability. No auth bypass, no injection, no cross-tenant access,
no source disclosure. The cryptographic and query-safety design is sound.

What's missing is the operational-security layer: credential lifecycle (expiry /
revocation), strict input schemas, size limits, and transactions.
```

| Severity | Open | Accepted¹ | Theme |
|---|:---:|:---:|---|
| **High** | 3 | 2 | Credential lifecycle, user enumeration, unbounded input |
| **Medium** | 10 | — | Partial writes, races, coercion, status codes, resource sprawl |
| **Low / Info** | 12 | — | Log hygiene, headers, policy, repo hygiene |

¹ *Accepted — mitigated at the Cloudflare edge **provided** a rate-limiting rule is configured (see §1). The control lives outside the repo; without it these reopen.*

---

## 1. Threat model & Cloudflare edge controls

The Worker sits behind Cloudflare, which changes the severity of *some* abuse findings. It's worth being precise about what the edge does and doesn't do, because the distinction decides which findings can be accepted.

### 1.1 Handled automatically by Cloudflare ✅

| Control | What it covers |
|---|---|
| Volumetric / L3-4 / HTTP-flood DDoS protection | Availability of the edge itself; large-scale floods are absorbed unmetered |
| Auto-scaling isolates | Concurrent requests spread across isolates and colos — the local "30 concurrent logins → 2.3 s each" measurement is a *single* isolate and overstates production blast radius |
| Per-request CPU limit | A single runaway request is killed at the limit (ceiling on one request, not on the sum) |
| WAF managed rulesets | Signature-based (SQLi / XSS / known-CVE patterns) — not authentication-logic aware |
| 100 MB request-body ceiling | A hard upper bound — but **not** a safe one for a 128 MB-memory isolate (see H3) |

### 1.2 **Not** handled unless you configure it ⚠️

| Gap | Detail |
|---|---|
| **Rate limiting is off by default** | Nothing in `wrangler.jsonc`, the README or the repo indicates a rule exists. Without one, 20 login attempts/second from a clean IP is indistinguishable from normal traffic. (At the time of writing: Free plan = 1 rule, Pro = 5.) |
| **Per-account lockout is app-level** | Cloudflare cannot see "this was a failed login for user *X*" — only the application can count that |
| **Bot challenges break your own clients** | The Pico W and the DMZ gateway cannot solve a managed challenge, so `/api/*` can't sit behind one. IP-based rate limiting on `/auth/*` is the workable option |
| **CPU time is billed to you** | scrypt costs ~90 ms CPU per attempt → Workers Paid's ~30 M included CPU-ms/month is exhausted by roughly **330 000 attempts**. Cloudflare won't stop that; it will invoice it |
| **Timing oracles and response-code differences** | H2 (94 ms vs 9 ms; `409` vs `200`) is pure application logic — no edge control touches it |

### 1.3 The rule that makes H1 / H4 acceptable

```
When:           (http.request.uri.path in {"/auth/login/user" "/auth/login/hub" "/auth/register"})
                and http.request.method eq "POST"
Characteristics: IP address
Counting:       5 requests per 1 minute
Action:         Block — duration 10 minutes
```

**Two caveats:**

1. A distributed attacker (botnet, residential proxies) walks around IP-based thresholds. For a small user base this is a reasonable trade-off — but it *is* a trade-off.
2. The control lives in the dashboard, not in the repo. If this Worker is ever deployed without it (new zone, migrated account, moved off Cloudflare), H1 and H4 return in full. **Codify the rule** via the Rulesets API or Terraform so it's reviewed and versioned alongside the code.

---

## 2. What held up ✅

| Attack class | Result | Evidence |
|---|---|---|
| **SQL injection** | **Blocked everywhere** | `' OR 1=1 --`, `'; DROP TABLE measurements;--`, backslash / double-quote / unicode-escape variants against `username`, `device.id`, `gateway_id`, `sensor`, `unit`, `timestamp`, `request_id` → all parameterized. Table intact, 0 rows leaked. The only dynamic identifier (`${tokenType}` in `loginValidation`) is derived from two fixed literals. |
| **Token forgery / type confusion** | **Blocked** | Random 64-hex, truncated by one char, uppercased, prefix-swapped (`5bus_h_` + user secret), SQLi-in-token, `Basic` scheme, lowercase `bearer ` → all `401` |
| **IDOR / cross-tenant** | **Blocked** | Second account ("mallory") could not read the victim's gateway (`403`), write to the victim's device (`404`), or use the victim's `gateway_id` (`403`). Ownership scoping `owner_user_id → gateway_id → device_id → sensor_id` is correct |
| **Source / asset disclosure** | **Blocked** | `/worker.js`, `/wrangler.jsonc`, `/package.json`, `/local/auth.ts`, `/.env`, `/.git/config`, `/../worker.js`, `/%2e%2e/…/etc/passwd`, `/..%5cworker.js` → `404`. Only `public/` is served |
| **Routing bypasses** | **Blocked** | `/HEALTH`, `//health`, `/health/`, `/%61uth/register`, `/auth/register%00`, `/legacy/../auth/register` → `404` or harmlessly normalised |
| **Revocation flags** | **Work** | `is_active = 0` user → `401`; `is_active = 0` / `is_revoked = 1` gateway → `401`; expired session → `401` **and** `is_revoked` flipped to `1` |
| **Token design** | **Good** | 256-bit CSPRNG, only SHA-256 hashes persisted, raw token returned exactly once, strict `^5bus_[uh]_[0-9a-f]{64}$` shape |
| **Password hashing** | **Good** | scrypt via `@better-auth/utils` (memory-hard) — sound, just slow in pure JS (see H4) |
| **Error disclosure to clients** | **Good** | Generic messages; no stack traces or SQL in responses |
| **Kill-switch flags** | **Good** | KV feature flags gate every endpoint *before* any work is done |

---

## 3. Findings — High

### H1 — No brute-force protection on login · *Accepted (edge control)*
**Where:** `local/auth.ts` → `authLoginApp`
**Evidence:** 20 rapid wrong-password attempts for `alice` → `401 ×20`; the correct password immediately afterwards → `200`. No lockout, delay, or per-IP / per-account counter in the application.
**Impact:** Online password guessing is bounded only by scrypt latency (~90 ms ⇒ ~10 attempts/s per client, trivially parallelised). With H2 the attacker knows exactly which accounts exist.
**Status:** Acceptable **iff** the §1.3 rate-limiting rule is in place and codified.
**Application-level hardening (optional, complementary):** exponential per-account backoff stored in D1 (avoid hard locks that let an attacker lock victims out); Cloudflare Turnstile on the Tkinter login flow only.

### H2 — Username enumeration via two independent oracles · *Open*
**Where:** `authRegister` (status code) and `authLoginApp` (timing)
**Evidence:**
- `POST /auth/register {"username":"alice"}` → `409 Username already exists`; unknown name → `200`.
- Login latency: **existing user ≈ 90 ms** vs **nonexistent ≈ 10 ms** (≈10×). The handler returns before `passverify()` when `results.length === 0 || is_active === 0`, so scrypt never runs — the same short-circuit also leaks *account-deactivation* status.

**Impact:** An attacker can map the entire user base without creating a single account, then target H1 precisely. Rate limiting (§1.3) slows but does not eliminate this — 5 req/min/IP is still ~7 000 probes/day/IP.
**Fix:**
- **Registration:** return the same `200 {"status":"ok"}` shape whether or not the name existed (don't create the row on collision). If `409` is kept for UX, accept the enumeration knowingly.
- **Login:** when the user is missing or inactive, verify the supplied password against a **constant dummy scrypt hash** so latency is identical in every branch.

### H3 — Unbounded request body and field lengths · *Fixed*
**Where:** `local/readBody.ts`, `communication/recieve.js`
**Evidence:**
- `POST /auth/login/user` with a **50 MB** JSON body → parsed and answered (`401 Credentials invalid`). `readBody` concatenates every chunk into a string with no cap. Cloudflare's 100 MB ceiling is not a safe limit: the isolate has 128 MB of memory, so a sub-ceiling body still OOMs it.
- An alert with a **100 000-char `alert_type`** and a **1 000 025-char `description`** → `200 alerts_received: 1`, stored verbatim, served back as a **1.1 MB** response. `<script>alert(1)</script>` is stored raw.
- `payloads` has no cardinality limit; 1 000 payloads kept a Hyperdrive connection open for 1.9 s.

**Impact:** Memory-pressure DoS on the isolate; unbounded storage growth and egress on TiDB; stored-XSS payload lands in whatever renders alerts.
**Fix:**
- Reject on `Content-Length > 64 KB` with `413` before reading; enforce the cap while streaming as well.
- Schema-validate every field: `payloads` ≤ 100 entries; `sensor` ≤ 64, `unit` ≤ 16, `alert_type` ≤ 64, `description` ≤ 2 000, `request_id` ≤ 64, `device.id` ≤ 128; `timestamp` must parse as ISO-8601.
- Reject non-plain-object payloads (arrays and `__proto__` keys currently pass — see M4).

**Status:** Fixed. Bodies over 64 KB return `413`; `payloads` is a plain object capped at 100 entries; every field is type- and length-checked before the database connection opens.

### H4 — scrypt CPU exhaustion · *Accepted (edge control)*
**Where:** `local/hasher.js` → `passverify` / `passhasher`
**Evidence:** 30 concurrent wrong-password logins → each took **1.4–2.4 s** (vs ~90 ms solo); 30 logins against a *nonexistent* user → 0.2 s total (no scrypt). `@better-auth/utils` runs a pure-JS scrypt, which is slow under workerd.
**Impact:** A few dozen requests/second pin CPU on the isolates they land on, degrading latency for legitimate traffic and burning **billed** CPU-ms (~330 K attempts exhaust the monthly allotment). Production isolates spread the load, so this is a cost/latency issue more than an outage.
**Status:** Acceptable **iff** the §1.3 rate-limiting rule is in place and codified.
**Application-level hardening (optional):** WebCrypto-native KDF if available at your compat date, or a lower scrypt `N`; keep the hash off the hot path.

### H5 — Gateway (hub) tokens never expire and cannot be revoked or listed · *Open*
**Where:** `authLoginHub`, `loginValidation`
**Evidence:** `GatewayCredentials` carries no `expires_at` (per the code). There is **no endpoint** to list or revoke a user's gateways or sessions. A stolen user token silently mints a gateway: `POST /auth/login/hub` with the victim's token → `200 {gateway_id, token: 5bus_h_…}` — a permanent backdoor the victim cannot see or remove.
**Impact:** Token theft is unrecoverable. A compromised gateway credential is valid forever. Combined with L10 (Pico W over plaintext UDP) this is the most realistic path to persistent access in the whole system.
**Fix:**
- Add `expires_at` to `GatewayCredentials` (e.g. 30 days) plus a rotation endpoint authenticated by the *current* hub token.
- Add `GET /auth/sessions`, `DELETE /auth/sessions/:id`, `GET /auth/gateways`, `DELETE /auth/gateways/:id` for users.
- Scheduled Worker to purge expired sessions and credentials.
- Stop duplicating the hub-token hash into TiDB `gateways.hash` (L7).

---

## 4. Findings — Medium

### M1 — Partial writes: no transaction around a batch
**Where:** `communication/recieve.js` → `data_to_sql`
**Evidence:** Payloads `{temp: 101, temp: 102, ghost: 103}` → response `500 Failed to process measurements`, yet **`101` was committed**. (`102` was silently dropped as a duplicate because it shared `request_id` + sensor with `101`.)
**Impact:** Caller sees failure, database holds partial state; a retrying Pico W loops forever on the `ghost` payload while the others persist.
**Fix:** `BEGIN … COMMIT / ROLLBACK` around the loop, **or** validate every payload (sensor exists, unit matches) *before* the first `INSERT`.

**Status:** Fixed. All payloads resolve before the first write, and the writes run inside `BEGIN` / `COMMIT` with `ROLLBACK` on failure.

### M2 — Deduplication race (check-then-insert)
**Where:** `communication/recieve.js`, duplicate check before `INSERT INTO measurements`
**Evidence:** 10 concurrent identical uploads (`request_id = race-…`) → all `200`, **2–4 rows** inserted for the same `(request_id, sensor_id)`.
**Fix:** `UNIQUE (request_id, sensor_id)` on `measurements` + `INSERT … ON CONFLICT DO NOTHING`; derive `duplicates_skipped` from `rowCount`.

### M3 — Client-controlled measurement and alert timestamps
**Where:** `communication/recieve.js` — `reqData.timestamp` → `measured_at` / `created_at`
**Evidence:** `"1970-01-01T00:00:00Z"` and `"9999-12-31T23:59:59Z"` both stored. `send.js` orders by `measured_at DESC`, so a malicious or clock-skewed gateway can bury or pin readings and poison time-window aggregates.
**Fix:** Validate ISO-8601 and clamp to `now ± 24 h`; treat `received_at` as authoritative for ordering and aggregation.

### M4 — Lax `Number()` / `typeof` coercion accepts garbage as valid
**Where:** `communication/recieve.js` (`value`, `payloads`), `communication/send.js` (`limit`)
**Evidence — all accepted with `200`:**

| Input | Stored / used as |
|---|---|
| `"value": ""` | `0` |
| `"value": null` | `0` |
| `"value": true` | `1` |
| `"value": "0x1F"` | `31` |
| `"value": [7]` | `7` |
| `"value": "  42  "` | `42` |
| `"payloads": [ {…} ]` (array) | processed — only `typeof !== "object"` is checked |
| `"payloads": {"__proto__": {…}}` | processed as a payload |
| `"limit": true` / `[5]` / `"0x10"` | `1` / `5` / `16` |
| `"request_id": 12345` / `{"a":1}` | stored as text |

**Fix:** Validate with a real schema library (zod / valibot / arktype). Require `typeof value === "number" && Number.isFinite(value)`, `Number.isInteger(limit)`, plain objects only (`Object.getPrototypeOf(x) === Object.prototype`), and strings for every identifier.

**Status:** Partially fixed. `recieve.js` rejects non-number `value`s, non-string identifiers, arrays and `__proto__` keys. `send.js` still coerces `limit` with `Number()`.

### M5 — Client errors reported as `500`
**Where:** `communication/recieve.js`, `communication/send.js`
**Evidence:** Unknown sensor, wrong unit, unparseable timestamp, missing `alert_type`, and missing `gateway_id` (→ `D1_TYPE_ERROR: Type 'undefined'`) all return **`500 Internal server error`**. These are `400` / `404` / `422`-class errors.
**Impact:** Breaks client retry logic (the Pico W will retry permanent errors), pollutes error-rate alerting, and masks genuine outages.
**Fix:** Throw typed errors (`class ValidationError extends Error`) and map them to status codes in `worker.js`.

**Status:** Partially fixed. `recieve.js` returns `400` / `404` / `422` (and `403` for an inactive gateway); `send.js` still returns `500` for client errors.

### M6 — Unbounded resource creation per account
**Where:** `authLoginHub`, `authLoginApp`
**Evidence:** 25 gateway registrations with one user token → `25 × 200` (28 gateways in TiDB); 25 logins → `25 × 200` (29 live sessions). No caps, no cleanup.
**Fix:** Maximum *N* gateways per user; maximum *M* live sessions per user (revoke the oldest); nightly cron to purge expired rows.

### M7 — Public `/health` leaks database state and opens a connection per hit
**Where:** `worker.js` `/health` → `communication/health.ts`
**Evidence:** Unauthenticated `GET /health` → `{"status":"ok","hyperdrive":200}` — or `hyperdrive: 500` when TiDB is down, an outage oracle. 50 concurrent hits → latency climbed to ~230 ms as each opened a fresh `pg` connection through Hyperdrive.
**Fix:** Require a user token (or an internal secret) for the Hyperdrive check; cache the result for 10–30 s; keep a cheap liveness endpoint separate.

### M8 — Registration TOCTOU / unhandled constraint violation
**Where:** `authRegister`
**Evidence:** 10 concurrent registrations of one name → `1 × 200 + 9 × 409` *because the inferred schema had `UNIQUE(username)`*. A repeat run → `1 × 200 + 6 × 409 + 1 × 500` — the true race loser hit the `UNIQUE` constraint, D1 threw, and the handler reported **`500`** instead of `409`. Without a `UNIQUE` constraint the same race yields duplicate accounts.
**Fix:** Keep `UNIQUE (username COLLATE NOCASE)` and map the constraint error to `409`.

### M9 — Username policy enables impersonation and log injection
**Where:** `authRegister`
**Evidence — all accepted with `200`:** `"   "` (whitespace-only), `"ctl\u0000\u0007\u001b[31muser"` (NUL, BEL, ANSI escape), `"ALICE"` (a *separate* account from `"alice"`, which then logs in with the attacker's password), Cyrillic homoglyph `"аlice"`. Only the 256-char case was correctly rejected.
**Impact:** Look-alike accounts in the Tkinter app; control characters reaching `console.error` output.
**Fix:** `^[a-zA-Z0-9_.-]{3,32}$`; NFKC-normalise and compare case-insensitively for uniqueness; reject control characters.

### M10 — No password policy
**Where:** `authRegister`
**Evidence:** `{"username":"weakpw","password":"1"}` → `200`. Only `length > 0` and `≤ 255` are enforced.
**Fix:** Minimum 8–10 characters; reject common / breached passwords (k-anonymity HIBP check or a local top-10k list).

---

## 5. Findings — Low / Info

| ID | Finding | Fix |
|---|---|---|
| **L1** | `loginValidation` does `console.log(e)` → a **stack trace per rejected token** (an attacker floods logs for free). User input reaches logs verbatim (`Sensor temp' OR 1=1 -- does not exist`) → log-injection surface. | `console.warn("auth rejected", { reason })` with no stack; truncate and sanitise interpolated input. |
| **L2** | Profanity in client-facing `405` bodies — `"Wrong methode you dumb fuck XD"`, `"Wrong methode dipshit :)"` — and in `robots.txt`. | Neutral wording; blocks enterprise / procurement / store review. |
| **L3** | No security headers on `public/` (no CSP, `X-Content-Type-Options`, `Referrer-Policy`); `index.html` embeds a YouTube iframe (third-party); `image.png` is 806 KB. | `_headers` file with CSP incl. `frame-src https://www.youtube-nocookie.com`, `nosniff`, `Referrer-Policy`; compress the image. |
| **L4** | `Authorization` scheme match is case-sensitive (`startsWith("Bearer ")`); RFC 7235 says the scheme is case-insensitive — interop friction, not a vulnerability. | `/^Bearer\s+/i`. |
| **L5** | `HEAD /health` → `405`. | Allow `HEAD`. |
| **L6** | `readBody`: no size cap (H3), no `aborted` / timeout handling → the promise never settles if the client disconnects mid-body; per-chunk `chunk.toString()` corrupts multi-byte UTF-8 split across chunk boundaries. | Collect `Buffer`s → `Buffer.concat(...).toString("utf8")`; reject on `aborted`; cap bytes. |
| **L7** | Hub-token hash is duplicated into TiDB `gateways.hash`. TiDB never authenticates hubs — D1 does. | Drop the column; keep secret material in one store. |
| **L8** | Missing `gateway_id` → `500` (see M5). | `400`. |
| **L9** | `/auth` and the `404` body enumerate routes / echo the path. Harmless, unnecessary. | Generic `404`. |
| **L10** | **README: "The Pico W currently sends data over UDP without TLS."** The hub bearer token (H5: never expires) is therefore sniffable on-path and replayable forever. Outside the Worker, but the weakest link in the *system*. | TLS / DTLS or a signed-challenge scheme before any real deployment. |
| **L11** | No migrations in the repo (D1 or TiDB). Constraints can't be reviewed; environments drift. | Add `migrations/` (wrangler d1 migrations) and the TiDB schema SQL. |
| **L12** | `wrangler.jsonc` holds real resource IDs (Hyperdrive / D1 / KV). Not secrets — fine — but ensure the Hyperdrive connection string lives only in the dashboard / secret store. | — |

---

## 6. Recommended order of work

**1. This week**
- H1 / H4 — create **and codify** the §1.3 rate-limiting rule (closes both as "accepted").
- H2 — dummy-hash login path; uniform registration response.
- H3 — body cap + field-length schema.
- M1 — transaction around the measurement batch.
- M5 — typed errors → correct status codes.

**2. Next**
- H5 — hub-token expiry, rotation, list / revoke endpoints, purge cron.
- M2 — `UNIQUE (request_id, sensor_id)` + `ON CONFLICT`.
- M3 · M4 · M8 · M9 · M10 — one schema-validation library at the top of each handler closes most of these in a single pass.
- M6 — per-user caps. · M7 — lock down `/health`.

**3. Hygiene**
- L1–L12, plus migrations in the repo.

---

## 7. Test coverage

| `attack.sh` section | Covers | Result |
|---|---|---|
| **A** Auth bypass / token forgery | 10 variants (scheme, prefix swap, SQLi, truncation, case) | 10 / 10 blocked |
| **B** Brute force | 10 failures then success, no lockout | 🚩 H1 |
| **C** Enumeration | `409` vs `200`; timing oracle ~90 ms vs ~10 ms | 🚩 H2 |
| **D** IDOR / cross-tenant | 4 cross-account reads/writes; stolen-token gateway mint | 3 / 4 blocked · 🚩 H5 |
| **E** Validation / coercion | 5 garbage `value`s, far-future timestamp, partial batch, SQLi in sensor, missing `gateway_id` | 🚩 M1 · M3 · M4 · M5 |
| **F** DoS / abuse | 10 MB body, 1.1 MB alert, 20 concurrent scrypt, 20 concurrent `/health`, unbounded gateways | 🚩 H3 · H4 · M6 · M7 |
| **G** Races | 10× concurrent identical upload; 8× concurrent same-name registration | 🚩 M2 · M8 |
| **H** Disclosure / routing | 8 source/traversal paths, public `/health`, `HEAD` | 8 / 8 blocked · 🚩 M7 · L5 |

---

*All testing was performed against a local reproduction. No production D1, KV, Hyperdrive or TiDB resources were touched.*
