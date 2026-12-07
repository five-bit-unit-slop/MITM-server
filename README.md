# MITM Server

> Readme AI assisted, code is *NOT* AI coded.
>
> **Last verified against the code:** 2026-12-07, working tree after the security remediation pass.

Cloudflare Worker that sits between the Pico W, the DMZ gateway and the Tkinter app. It handles accounts, sessions, gateway credentials, rate limiting and the storage of sensor measurements and alerts.

## Contents

- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Endpoints](#endpoints)
- [Authentication](#authentication)
- [Gateway management](#gateway-management)
- [Sending sensor data](#sending-sensor-data)
- [Reading sensor data](#reading-sensor-data)
- [Feature flags](#feature-flags)
- [Rate limiting](#rate-limiting)
- [Provisioning data](#provisioning-data)
- [Database schema](#database-schema)
- [Scheduled cleanup](#scheduled-cleanup)
- [Static site](#static-site)
- [Security notes](#security-notes)
- [Repo layout](#repo-layout)

## Architecture

```
client (Pico W / gateway / Tkinter app / ShowCase CLI)
        |
        v
Worker fetch handler          rate limits per IP and per token
        |
        v
node:http server              routing, validation, JSON in and out
        |
        +--> D1 (smart-system-identity)   users, sessions, gateway credentials, activation codes
        +--> PostgreSQL via Hyperdrive          gateways, devices, sensors, measurements, alerts
        +--> KV (SETTINGS)                feature flags
        +--> public/                      static landing page
```

`worker.js` exports a Worker with a `fetch` handler and a `scheduled` handler. The fetch handler only applies rate limits and then passes the request to the `node:http` server wrapped by `httpServerHandler` from `cloudflare:node`. All routing lives in that server, so the route table is a plain chain of `if` statements over `url.pathname`.

D1 is the source of truth for authentication. PostgreSQL is the source of truth for application data. The two databases share no transactions, and the code papers over that with best effort writes plus cleanup on failure.

## Quick start

```bash
npm install
npm run dev        # npx wrangler dev --port 8080
npm run deploy     # npx wrangler deploy
```

`npm test` is wired to `node --test`, but the repo currently has no test files.

Local development uses local D1, KV and Hyperdrive bindings. Point Hyperdrive at a local PostgreSQL instance before starting the dev server:

```bash
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="postgres://postgres:postgres@127.0.0.1:5432/postgres"
npm run dev
```

Use `--remote` explicitly only when you intend to touch live data.

### Bindings and secrets

Declared in `wrangler.jsonc`:

| Binding | Type | Purpose |
|---|---|---|
| `HYPERDRIVE` | Hyperdrive | PostgreSQL connection string |
| `smart_system_identity` | D1 | Auth database, `smart-system-identity` |
| `SETTINGS` | KV | Feature flags |
| `AUTH_LIMIT` | Rate limit | 10 requests per 60 s |
| `API_LIMIT` | Rate limit | 30 requests per 60 s |

Secrets, set with `npx wrangler secret put <NAME>`:

| Secret | Purpose |
|---|---|
| `DUMMY_PASSWORD_HASH` | Valid scrypt hash used for timing equalisation when a username does not exist. User login returns 500 if it is missing. |

For local development put the same values in `.dev.vars`; that file is gitignored.

## Endpoints

| Route | Method | Auth | Description |
|---|---|---|---|
| `/health/live` | GET, HEAD | none | Liveness check, no database access |
| `/health` | GET, HEAD | user or hub token | D1 and PostgreSQL check, result cached 15 s. HTTP stays 200 with `hyperdrive: 500` when the database check fails. |
| `/auth/register` | POST | none, needs an activation code | Creates a user |
| `/auth/login/user` | POST | none | Returns a user token |
| `/auth/login/hub` | POST | user token | Creates a gateway, returns a hub token |
| `/auth/logout` | POST | user token | Revokes the current user session |
| `/auth/logout/all` | POST | user token | Revokes every session for the user |
| `/auth/gateway/list` | POST | user token | Lists the caller's gateways |
| `/auth/gateway/revoke` | POST | user token | Revokes one gateway |
| `/auth/gateway/rotate` | POST | user token | Issues a new hub token for one gateway |
| `/api/sensor-data` | POST | hub token | Stores measurements or alerts |
| `/api/get-data` | POST | user token | Reads measurements or alerts |
| `/auth` | any | none | Generic 404; route names are not disclosed |
| `/legacy`, `/legacy/*` | any | none | Generic 404, endpoint is gone |
| anything else | any | none | 404 |

Wrong methods on a known route return 405 with a neutral message and an `Allow` header. JSON-body routes return 415 when `Content-Type` is not `application/json`.

### Error bodies

The response shape is not fully consistent, which matters if you parse it:

- Most handlers return `{"error": "..."}`.
- Auth failures and the disabled-login case return `{"auth": "..."}`.
- Rate limit rejections return `{"error": "Too many requests. Try again later."}` with `Retry-After: 60`.

## Authentication

The server uses opaque bearer tokens, not JWTs.

| Token | Prefix | Lifetime | Stored in |
|---|---|---|---|
| User session | `5bus_u_` | 1 hour | D1 `UserSessions` |
| Hub, gateway | `5bus_h_` | 30 days | D1 `GatewayCredentials` |

- Each token holds 32 random bytes from `crypto.getRandomValues`, so 256 bits, rendered as 64 lowercase hex characters.
- Only the SHA-256 hash is stored. The raw token is returned once and never again.
- A user can hold at most 5 live sessions. Older sessions are revoked on login.
- A user can hold at most 3 active gateways.
- Tokens are checked against the expected prefix before the database is touched, so a hub token on a user route is rejected outright.
- Token validation joins `Users`, so setting `Users.is_active = 0` blocks existing user sessions and hub tokens immediately, not after the token expires.
- An expired token is rejected without being mutated. Expired hub rows stay rotatable through `/auth/gateway/rotate`; only an explicit `/auth/gateway/revoke` sets `is_revoked = 1`.
- `/auth/logout` revokes the presented user session and `/auth/logout/all` revokes every session for that user.
- An unparseable or missing `expires_at` is treated as expired, never as valid.

Passwords are hashed with scrypt through `@better-auth/utils/password`. Concurrent scrypt runs are capped per isolate; overflow returns `503` with `Retry-After: 1` instead of exhausting the 128 MB isolate.

### Register

`POST /auth/register`, no token, requires an unused activation code.

```json
{
    "username": "user",
    "password": "a long enough password",
    "activation_code": "XXXX-XXXX-XXXX"
}
```

Returns `{"status": "ok", "user_id": "<uuid>"}`.

Rules:

- The activation code is trimmed, uppercased and must match `^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$`. The alphabet leaves out `I`, `O`, `0` and `1`, case insensitive on input.
- The code is checked before the username, so a bad code cannot be used to probe which usernames exist.
- Creating the user and consuming the code run in one D1 `batch`, so a code cannot be spent twice.
- Usernames are length-checked before NFKC normalisation, then NFKC normalised and matched against `^[a-zA-Z0-9_.-]{3,32}$`. Reserved names such as `admin`, `root`, `system`, `support` and `test` are rejected.
- Passwords need at least 10 characters, at most 255, must contain a non-whitespace character, must not contain the username, and are checked against a common-password list.

| Status | Meaning |
|---|---|
| `200` | User created, code consumed |
| `400` | Bad body, bad username, weak password, invalid or used code |
| `409` | Username already exists |
| `413` | Body over 64 KB |
| `423` | Registration is disabled by feature flag |
| `500` | Database or hashing failure |

### Login for a user

`POST /auth/login/user`

```json
{
    "username": "user",
    "password": "a long enough password"
}
```

Returns:

```json
{
    "status": "ok",
    "token": "5bus_u_...",
    "expires_at": "2026-12-06T13:00:00.000Z"
}
```

- Usernames are compared with `COLLATE NOCASE`.
- scrypt runs even for unknown usernames, against `DUMMY_PASSWORD_HASH`, so response timing does not reveal whether an account exists.
- `DUMMY_PASSWORD_HASH` must be a valid `salt:key` hash. A malformed secret fails every login with 500 instead of creating an account-existence oracle.
- A wrong password and an unknown username both return 401 `{"error": "Credentials invalid."}`.
- A disabled account behaves like a missing one for new logins, and its existing sessions and hub tokens are rejected by `loginValidation`.
- Login disabled by feature flag returns 401 `{"auth": "Login is disabled at this moment."}`, which is different from the 423 used for the other flags.

### Login for a gateway

`POST /auth/login/hub` with a user token:

```http
Authorization: Bearer 5bus_u_...
```

Registers a new gateway and returns:

```json
{
    "status": "ok",
    "gateway_id": "<uuid>",
    "token": "5bus_h_...",
    "expires_at": "2027-01-05T13:00:00.000Z"
}
```

The handler writes to both databases:

1. Inserts into D1 `GatewayCredentials` with a conditional `INSERT ... SELECT ... WHERE (count of active gateways) < 3`. The count and the insert are one statement, so parallel requests cannot push a user past the cap. On failure the response is 403.
2. Inserts `(id, name, hash)` into PostgreSQL `gateways` with the same `gateway_id` and the same token hash.

If the PostgreSQL insert fails, the D1 row is deleted again and the request returns 500. A successful response therefore means both rows exist.

The same `allow_login` flag gates this route and `/auth/gateway/rotate`, so hub login and rotation are disabled whenever user login is disabled.

## Gateway management

All three routes take a user token and are limited to gateways the caller owns.

### List

`POST /auth/gateway/list`, empty body.

```json
{
    "status": "ok",
    "gateways": [
        {
            "gateway_id": "<uuid>",
            "created_at": "...",
            "last_seen_at": null,
            "expires_at": "...",
            "is_active": 1,
            "is_revoked": 0
        }
    ]
}
```

Revoked and expired gateways are included because the ownership row is retained after expiry. Expired tokens are rejected on use, and the row keeps the link to historical PostgreSQL data.

### Revoke

`POST /auth/gateway/revoke` with `{"gateway_id": "<uuid>"}`.

Returns `{"status": "ok", "gateway_id": "<uuid>"}`, or 404 if the caller does not own that gateway. D1 is updated first and the hub token dies immediately. The PostgreSQL `is_active` update is best effort, so a PostgreSQL outage does not block revocation. Revocation also blocks `/api/get-data` reads for that gateway.

### Rotate

`POST /auth/gateway/rotate` with `{"gateway_id": "<uuid>"}`.

Returns a fresh hub token:

```json
{
    "status": "ok",
    "gateway_id": "<uuid>",
    "token": "5bus_h_...",
    "expires_at": "2027-01-05T13:00:00.000Z"
}
```

The old token stops working at once. Rotating an already expired gateway is allowed, but it still has to respect the 3 active gateway cap, so the result can be 409 rather than 404. Expired tokens are not marked revoked automatically, which is what keeps rotation working. Rotation is also gated by `allow_login`, so an incident freeze stops new hub tokens. The same hash is written to PostgreSQL `gateways.hash`, best effort.

| Status | Meaning |
|---|---|
| `200` | Done |
| `401` | Missing, invalid, expired or revoked user token |
| `404` | Gateway does not exist for this user |
| `409` | Rotate hit the 3 active gateway cap |
| `500` | Database failure |

## Sending sensor data

`POST /api/sensor-data`, hub token.

```http
Authorization: Bearer 5bus_h_...
Content-Type: application/json
```

Order of checks: token format, session lookup, feature flag, body size, JSON parse, field validation, gateway and device and sensor lookups, then the transaction. `Content-Type: application/json` is required on every route that reads a JSON body.

### Measurement

```json
{
    "version": "1.0",
    "request_id": "3f1c9b2e-7d4a-4c8e-9f6b-1a2d3c4b5e6f",
    "timestamp": "2026-12-02T12:00:00Z",
    "device": { "id": "pico-001" },
    "action": "sensor.measurement",
    "payloads": {
        "1": { "sensor": "light", "value": 1820, "unit": "raw" }
    }
}
```

Response:

```json
{
    "status": "received",
    "measurements_received": 1,
    "duplicates_skipped": 0
}
```

### Alert

Same envelope with `"action": "sensor.alert"` and alert payloads:

```json
{
    "version": "1.0",
    "request_id": "6c1f0a44-2b33-4f80-9d31-0d3c9f2a1b77",
    "timestamp": "2026-12-02T12:05:00Z",
    "device": { "id": "pico-001" },
    "action": "sensor.alert",
    "payloads": {
        "1": {
            "alert_type": "low_light",
            "severity": "warning",
            "description": "Light level below threshold",
            "sensor": "light"
        }
    }
}
```

`sensor` and `description` are optional. `severity` must be `info`, `warning` or `critical`.

Response: `{"status": "received", "alerts_received": 1}`.

### Validation rules

- `version` must be exactly `"1.0"`.
- `action` must be `sensor.measurement` or `sensor.alert`.
- `payloads` must be a plain object with 1 to 100 entries. Arrays are rejected.
- `request_id` must be a real UUID; non-UUID values return 400 before the database is touched.
- `timestamp` must be ISO-8601 with a `Z` or an offset, and must be a real calendar date (Feb 31 is rejected). It is clamped to plus or minus 24 hours around server time before it is stored, because device clocks lie.
- `value` must be a JSON number, finite, and within the `DECIMAL(10,3)` range (±9,999,999.999). The firmware sends `32768`, not `"32768"`. Strings are rejected, not converted.
- `unit` must equal the unit stored on that sensor row in PostgreSQL, otherwise the request is rejected with 422.
- Length limits: `request_id` 64, `device.id` 128, `sensor` 64, `unit` 16, `alert_type` 64, `description` 2000, payload key 64. NUL and other control characters are rejected (tab, LF and CR are allowed in descriptions).
- Request bodies are capped at 64 KB and rejected by `Content-Length` before the body is read. Invalid UTF-8 is rejected with 400.
- `device.id` is matched by `name` inside the gateway that owns the hub token, and the device, the gateway and the sensor all have to be `is_active`.
- Every payload is validated before the first write, and all writes happen in one transaction. There are no partial batches.
- Sensors are resolved in one query and measurements are inserted with one `UNNEST` statement, instead of one query per payload.

### What the write does

- `gateways.last_seen_at` and `devices.last_seen_at` are set to `now()` inside the transaction. D1 `GatewayCredentials.last_seen_at` is updated best effort after the commit, so the gateway list shows recent activity.
- Measurements are inserted with `ON CONFLICT (request_id, sensor_id) DO NOTHING`, so a retried request is safe and skipped rows are counted in `duplicates_skipped`.
- Alerts are batch-inserted with `ON CONFLICT DO NOTHING`, but the table has no natural unique key, so a retried alert request can still create duplicate rows. A schema-level deduplication key is still needed.

| Status | Meaning |
|---|---|
| `200` | Stored, or duplicate skipped |
| `400` | Malformed body or invalid field |
| `401` | Missing or invalid hub token |
| `403` | Gateway inactive, missing or not owned by the token |
| `404` | Device or sensor unknown in that gateway |
| `413` | Body over 64 KB |
| `422` | Unit mismatch, or invalid severity |
| `423` | Sending is disabled by feature flag |
| `500` | Database failure |
| `429` | Rate limited |

## Reading sensor data

`POST /api/get-data`, user token.

```http
Authorization: Bearer 5bus_u_...
Content-Type: application/json
```

### Measurements

```json
{
    "version": "1.0",
    "action": "sensor.measurement",
    "gateway_id": "<uuid>",
    "device": { "id": "pico-001" },
    "limit": 50
}
```

```json
{
    "status": "ok",
    "measurements": [
        {
            "id": "<uuid>",
            "sensor": "light",
            "sensor_type": "light",
            "value": 1820,
            "unit": "raw",
            "measured_at": "...",
            "received_at": "..."
        }
    ]
}
```

### Alerts

Use `"action": "sensor.alert"` to get alerts instead:

```json
{
    "version": "1.0",
    "action": "sensor.alert",
    "gateway_id": "<uuid>",
    "device": { "id": "pico-001" },
    "limit": 20
}
```

```json
{
    "status": "ok",
    "alerts": [
        {
            "id": "<uuid>",
            "sensor": "light",
            "alert_type": "low_light",
            "description": "Light level below threshold",
            "severity": "warning",
            "created_at": "...",
            "is_resolved": false,
            "resolved_at": null
        }
    ]
}
```

### Rules

- `gateway_id` must be a UUID and the caller must own an active, non-revoked `GatewayCredentials` row for it. Expired-but-not-revoked gateways remain readable so historical data stays accessible; explicit revocation blocks reads. Ownership is checked in D1, then the gateway is checked again in PostgreSQL.
- `device.id` is the device `name`, 1 to 128 characters, matched inside that gateway only.
- `limit` must be a JSON integer from 1 to 100. Anything else is a 400, including `"50"`, `true` and `1.5`. Default is 50.
- Rows are ordered newest first by `received_at`.
- There is no offset, no cursor, no time range and no all device read. To pull more than 100 rows you have to page by narrowing the device or by adding query parameters on the server.

| Status | Meaning |
|---|---|
| `200` | Data returned, possibly an empty list |
| `400` | Bad body, bad `gateway_id`, bad device id, bad limit |
| `401` | Missing or invalid user token |
| `403` | Gateway not owned, inactive or missing |
| `404` | Device unknown in that gateway |
| `423` | Reading is disabled by feature flag |
| `500` | Database failure |
| `429` | Rate limited |

## Feature flags

Stored in the KV namespace `SETTINGS`. Only the exact string `true` enables a feature. A missing key, `TRUE`, `1` or `yes` all leave it off.

| Key | Gates |
|---|---|
| `allow_login` | User login, hub login and gateway rotation |
| `allow_registration` | `POST /auth/register` |
| `allow_sensor_receiving` | `POST /api/sensor-data` |
| `allow_sensor_reading` | `POST /api/get-data` |

```bash
npx wrangler kv key put --binding=SETTINGS allow_sensor_reading "true" --remote
```

For the sensor routes, authentication is checked before the feature flag, so an unauthenticated caller gets 401 and cannot probe whether ingestion or reading is enabled. Login and registration still check their flags first because there is no session to validate.

## Rate limiting

Two bindings, configured in `wrangler.jsonc`. The Worker checks them before the request reaches the node server.

| Route | IP key | Token key |
|---|---|---|
| `/auth/login/user` | `AUTH_LIMIT` | none (plus a per-username bucket) |
| `/auth/login/hub` | `AUTH_LIMIT` | `AUTH_LIMIT` |
| `/auth/register` | `AUTH_LIMIT` | none |
| `/auth/logout` | `AUTH_LIMIT` | `AUTH_LIMIT` |
| `/auth/logout/all` | `AUTH_LIMIT` | `AUTH_LIMIT` |
| `/auth/gateway/list` | `AUTH_LIMIT` | `AUTH_LIMIT` |
| `/auth/gateway/revoke` | `AUTH_LIMIT` | `AUTH_LIMIT` |
| `/auth/gateway/rotate` | `AUTH_LIMIT` | `AUTH_LIMIT` |
| `/api/sensor-data` | `API_LIMIT` | `API_LIMIT` |
| `/api/get-data` | `API_LIMIT` | `API_LIMIT` |
| `/health` | `API_LIMIT` | `API_LIMIT` |
| `/health/live` | `API_LIMIT` | none |

- `AUTH_LIMIT` is 10 requests per 60 seconds, `API_LIMIT` is 30 per 60 seconds.
- Keys are `ip:<normalized IP>:<path>` and `token:<sha256 of token>:<path>`, so each client and each token gets its own budget per endpoint.
- IPv6 addresses are bucketed by their `/64` prefix, so rotating host bits does not create a fresh budget.
- `/auth/login/user` also has a per-username bucket to slow distributed password guessing against one account.
- A request is rejected if any of its checks fails. Over the limit returns 429 with `Retry-After: 60`.
- Counters are per Cloudflare location and eventually consistent, so this is a mitigation, not a hard global quota.
- Paths outside the table get a default `API_LIMIT` IP budget instead of being unlimited.
- If a rate-limit binding is missing, the check is logged and skipped. If a binding exists but throws, auth routes fail closed and API routes fail open.

## Provisioning data

There is no endpoint for creating devices or sensors. Gateways are created by `POST /auth/login/hub`, but devices and sensors have to exist in PostgreSQL before a hub can send anything for them.

Minimum work for a new device:

1. `devices` row with `name`, `gateway_id` and `is_active = TRUE`. `name` is what clients send as `device.id`.
2. `sensors` rows with `name`, `unit`, `sensor_type`, `device_id` and `is_active = TRUE`. The `unit` you store must match the unit the firmware sends, or ingest returns 422.
3. A `GatewayCredentials` row in D1 for the owner, and the matching `gateways` row in PostgreSQL. Both come from `/auth/login/hub`, or from SQL if you insert them by hand. `gateways.hash` has to equal `GatewayCredentials.token_hash`.

The repo does not include seed scripts. Insert sample rows with SQL through pgAdmin or `psql`; the queries must use `gen_random_uuid()` for IDs and a real UUID for `request_id`. If a seed query fails with `more than one row returned by a subquery`, there are duplicate device or sensor names. Guard lookups with `LIMIT 1` and check for a second `pico-001` row in `devices`.

## Database schema

There are no executable migration files in the repo. The original D1 migrations were applied and then removed in commit `cee08f5`; `migrations/d1/` now contains a schema reference README, so `wrangler d1 migrations apply` still has nothing to run until real SQL files land there. PostgreSQL tables were created by hand. The columns below are the ones the code reads and writes.

The canonical baseline DDL lives in the separate `Smart-System` docs repository (`docs/Backend/DBs/Redesign/query.sql` and `docs/Backend/DBs/D1/`). The deployed PostgreSQL schema includes the security migration from 2026-12-04: `UNIQUE(request_id, sensor_id)` on `measurements` and a `received_at` column on `alerts`. The deployed D1 schema includes `ActivationCodes` plus `expires_at` and `is_revoked` on `GatewayCredentials`.

### D1, `smart-system-identity`

| Table | Columns used by the Worker |
|---|---|
| `Users` | `ID` (text uuid), `username`, `password_hash`, `is_active` |
| `UserSessions` | `ID`, `user_id`, `token_hash`, `expires_at`, `is_revoked`, `created_at` |
| `GatewayCredentials` | `gateway_id`, `owner_user_id`, `token_hash`, `is_active`, `is_revoked`, `expires_at`, `created_at`, `last_seen_at` |
| `ActivationCodes` | `ID` (text uuid), `code`, `created_at`, `used_at`, `is_active` |

Activation code states: valid while `used_at IS NULL` and `is_active = 1`. Registration sets `used_at` to the current UTC time and `is_active = 0`. Setting `is_active = 0` by hand disables an unused code.

### PostgreSQL, through Hyperdrive

| Table | Columns used by the Worker |
|---|---|
| `gateways` | `id` (uuid), `name`, `hash`, `is_active`, `last_seen_at` |
| `devices` | `id` (uuid), `name`, `gateway_id`, `is_active`, `last_seen_at` |
| `sensors` | `id` (uuid), `name`, `sensor_type`, `unit`, `device_id`, `is_active` |
| `measurements` | `id` (uuid), `sensor_id`, `request_id` (uuid), `value`, `unit`, `measured_at`, `received_at` |
| `alerts` | `id` (uuid), `device_id`, `sensor_id`, `alert_type`, `description`, `severity`, `created_at`, `received_at`, `is_resolved`, `resolved_at` |

`measurements` has a unique constraint on `(request_id, sensor_id)` and the ingest path relies on it for deduplication.

## Scheduled cleanup

`wrangler.jsonc` registers one cron trigger:

```jsonc
"triggers": {
    "crons": ["0 4 * * *"]
}
```

The `scheduled` handler runs one D1 statement:

```sql
DELETE FROM UserSessions WHERE expires_at <= ? OR is_revoked = 1;
```

`?` is the current UTC ISO timestamp. Revoked sessions go on the next run.

`GatewayCredentials` rows are deliberately **not** deleted. They are the only record of who owns a gateway, while PostgreSQL data is never deleted by the Worker. Deleting an expired D1 row used to orphan every historical measurement and alert for that gateway. Expired tokens are rejected on use, and the active-gateway cap ignores expired rows, so the ownership row can safely stay.

## Static site

`public/` is served by the Worker's assets binding before the request reaches the router:

| File | Purpose |
|---|---|
| `index.html` | Landing page with a background image and an embedded video |
| `image.png` | Background image |
| `favicon.ico` | Icon |
| `robots.txt` | Disallows all crawlers |
| `_headers` | CSP, `nosniff`, frame denial, referrer and permissions policy |

The landing page pulls a Google font and a YouTube iframe, so it needs outbound network access to render fully.

## Security notes

- Passwords are scrypt hashes.
- Tokens carry 256 bits of entropy and only their SHA-256 hashes are stored.
- Login runs the password hash even for unknown usernames, and returns one generic error for both failure cases.
- Activation codes gate registration and are single use.
- All SQL is parameterised. `loginValidation` uses two fixed queries instead of interpolating a table name.
- Payloads are validated in full before the first write, and the writes run in one transaction.
- Bodies are capped at 64 KB, invalid UTF-8 is rejected, and every route that reads a body uses the same reader.
- Auth and data routes are rate limited per IP (IPv6 by `/64`) and per token, with a per-username bucket on user login.
- Paths are canonicalised before routing and rate limiting; `//host` and backslash variants are rejected instead of being reinterpreted by the inner URL parser.
- JSON bodies require `Content-Type: application/json`, which also forces a CORS preflight for browser-based abuse.
- API responses carry `Cache-Control: no-store`, `nosniff`, frame denial and HSTS. The static site has a CSP and related headers in `public/_headers`.
- Concurrent scrypt work is capped per isolate, and overflow returns 503 instead of exhausting memory.
- `Users.is_active = 0` blocks existing sessions and hub tokens immediately.
- Hyperdrive connects to PostgreSQL over TLS.

### Known gaps

- No read of all data: one gateway and one device per request, `limit` capped at 100, no pagination, no time range.
- No endpoint to create or list devices and sensors. They are managed with SQL.
- Alerts have no schema-level deduplication, so a retried alert request can still duplicate rows.
- Error bodies use `auth` on some routes and `error` on others.
- Activation codes are still stored in plaintext. Hashing them at rest needs a migration because existing rows are plaintext.
- The hub-token hash is duplicated into PostgreSQL `gateways.hash`. It is not read by the Worker and can drift if the best-effort update fails.
- No automated tests.
- The Pico W sends data over UDP without TLS.

Open hardening items are tracked in [`documentation/SECURITY_CHECKLIST.md`](./documentation/SECURITY_CHECKLIST.md).

## Repo layout

```
worker.js                 Worker entry, rate limits, cron cleanup
local/auth.ts             register, login, hub login, gateway list, revoke, rotate, token validation
local/hasher.js           scrypt hashing, SHA-256 token hashing
local/readBody.ts         Body reader with the 64 KB cap
communication/recieve.js  POST /api/sensor-data, validation and writes
communication/send.js     POST /api/get-data, reads
communication/health.ts   Hyperdrive and D1 check with a 15 s cache
public/                   Static landing page
documentation/            Vulnerability assessments and the security checklist
AUDIT_FINDINGS.md         Findings from the white box assessment
```

A desktop client for these endpoints, including a `read-all` command, lives in the separate ShowCase repo.
