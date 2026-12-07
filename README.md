# MITM Server

> Readme AI assisted, code is *NOT* AI coded.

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
        +--> TiDB via Hyperdrive          gateways, devices, sensors, measurements, alerts
        +--> KV (SETTINGS)                feature flags
        +--> public/                      static landing page
```

`worker.js` exports a Worker with a `fetch` handler and a `scheduled` handler. The fetch handler only applies rate limits and then passes the request to the `node:http` server wrapped by `httpServerHandler` from `cloudflare:node`. All routing lives in that server, so the route table is a plain chain of `if` statements over `url.pathname`.

D1 is the source of truth for authentication. TiDB is the source of truth for application data. The two databases share no transactions, and the code papers over that with best effort writes plus cleanup on failure.

## Quick start

```bash
npm install
npm run dev        # npx wrangler dev --port 8080
npm run deploy     # npx wrangler deploy
```

`npm test` is wired to `node --test`, but the repo currently has no test files.

### Bindings and secrets

Declared in `wrangler.jsonc`:

| Binding | Type | Purpose |
|---|---|---|
| `HYPERDRIVE` | Hyperdrive | TiDB connection string |
| `smart_system_identity` | D1 | Auth database, `smart-system-identity` |
| `SETTINGS` | KV | Feature flags |
| `AUTH_LIMIT` | Rate limit | 60 requests per 60 s |
| `API_LIMIT` | Rate limit | 120 requests per 60 s |

Secrets, set with `npx wrangler secret put <NAME>`:

| Secret | Purpose |
|---|---|
| `DUMMY_PASSWORD_HASH` | Valid scrypt hash used for timing equalisation when a username does not exist. User login returns 500 if it is missing. |

For local development put the same values in `.dev.vars` and add that file to `.gitignore` before you commit anything.

## Endpoints

| Route | Method | Auth | Description |
|---|---|---|---|
| `/health/live` | GET, HEAD | none | Liveness check, no database access |
| `/health` | GET, HEAD | user or hub token | D1 and TiDB check, result cached 15 s |
| `/auth/register` | POST | none, needs an activation code | Creates a user |
| `/auth/login/user` | POST | none | Returns a user token |
| `/auth/login/hub` | POST | user token | Creates a gateway, returns a hub token |
| `/auth/gateway/list` | POST | user token | Lists the caller's gateways |
| `/auth/gateway/revoke` | POST | user token | Revokes one gateway |
| `/auth/gateway/rotate` | POST | user token | Issues a new hub token for one gateway |
| `/api/sensor-data` | POST | hub token | Stores measurements or alerts |
| `/api/get-data` | POST | user token | Reads measurements or alerts |
| `/auth` | any | none | 404 that names the real auth paths |
| `/legacy`, `/legacy/*` | any | none | 404, endpoint is gone |
| anything else | any | none | 404 |

Wrong methods on a known route return 405 with a playful message in the body.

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
- An expired token is revoked lazily: the first request that presents it writes `is_revoked = 1` and returns 401.

Passwords are hashed with scrypt through `@better-auth/utils/password`.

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
- Usernames are NFKC normalised and must match `^[a-zA-Z0-9_.-]{3,32}$`. Reserved names such as `admin`, `root`, `system`, `support` and `test` are rejected.
- Passwords need at least 10 characters, at most 255, and are checked against a small common-password list.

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
- A wrong password and an unknown username both return 401 `{"error": "Credentials invalid."}`.
- A disabled account behaves like a missing one.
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
2. Inserts `(id, name, hash)` into TiDB `gateways` with the same `gateway_id` and the same token hash.

If the TiDB insert fails, the D1 row is deleted again and the request returns 500. A successful response therefore means both rows exist.

The same `allow_login` flag gates this route, so hub login is disabled whenever user login is disabled.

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

Revoked and expired gateways are included, because the row still exists until the nightly cleanup removes it.

### Revoke

`POST /auth/gateway/revoke` with `{"gateway_id": "<uuid>"}`.

Returns `{"status": "ok", "gateway_id": "<uuid>"}`, or 404 if the caller does not own that gateway. D1 is updated first and the hub token dies immediately. The TiDB `is_active` update is best effort, so a TiDB outage does not block revocation.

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

The old token stops working at once. Rotating an already expired gateway is allowed, but it still has to respect the 3 active gateway cap, so the result can be 409 rather than 404. The same hash is written to TiDB `gateways.hash`, best effort.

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

Order of checks: feature flag, token format, session lookup, body size, JSON parse, field validation, gateway and device and sensor lookups, then the transaction.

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
- `request_id` must be a UUID in practice: the handler only checks length, but the TiDB column is `uuid`, so a non-UUID value fails at insert time and comes back as 500. Use a real UUID.
- `timestamp` must be ISO-8601 with a `Z` or an offset. It is clamped to plus or minus 24 hours around server time before it is stored, because device clocks lie.
- `value` must be a JSON number and finite. The firmware sends `32768`, not `"32768"`. Strings are rejected, not converted.
- `unit` must equal the unit stored on that sensor row in TiDB, otherwise the request is rejected with 422.
- Length limits: `request_id` 64, `device.id` 128, `sensor` 64, `unit` 16, `alert_type` 64, `description` 2000.
- Request bodies are capped at 64 KB and rejected by `Content-Length` before the body is read.
- `device.id` is matched by `name` inside the gateway that owns the hub token, and the device, the gateway and the sensor all have to be `is_active`.
- Every payload is validated before the first write, and all writes happen in one transaction. There are no partial batches.

### What the write does

- `gateways.last_seen_at` and `devices.last_seen_at` are set to `now()`.
- Measurements are inserted with `ON CONFLICT (request_id, sensor_id) DO NOTHING`, so a retried request is safe and skipped rows are counted in `duplicates_skipped`.
- Alerts are inserted without a conflict check, so a retried alert request does create duplicate rows.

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

- `gateway_id` must be a non-empty string and the caller must own an active `GatewayCredentials` row for it. Ownership is checked in D1, then the gateway is checked again in TiDB.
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
| `allow_login` | User login and hub login |
| `allow_registration` | `POST /auth/register` |
| `allow_sensor_receiving` | `POST /api/sensor-data` |
| `allow_sensor_reading` | `POST /api/get-data` |

```bash
npx wrangler kv key put --binding=SETTINGS allow_sensor_reading "true" --remote
```

Disabled features answer before authentication is checked, so a request with no token still gets 423 rather than 401.

## Rate limiting

Two bindings, configured in `wrangler.jsonc`. The Worker checks them before the request reaches the node server.

| Route | IP key | Token key |
|---|---|---|
| `/auth/login/user` | `AUTH_LIMIT` | none |
| `/auth/login/hub` | `AUTH_LIMIT` | none |
| `/auth/register` | `AUTH_LIMIT` | none |
| `/auth/gateway/list` | `AUTH_LIMIT` | none |
| `/auth/gateway/revoke` | `AUTH_LIMIT` | none |
| `/auth/gateway/rotate` | `AUTH_LIMIT` | none |
| `/api/sensor-data` | `API_LIMIT` | `API_LIMIT` |
| `/api/get-data` | `API_LIMIT` | `API_LIMIT` |
| `/health` | `API_LIMIT` | `API_LIMIT` |
| `/health/live` | `API_LIMIT` | none |

- `AUTH_LIMIT` is 60 requests per 60 seconds, `API_LIMIT` is 120 per 60 seconds.
- Keys are `ip:<CF-Connecting-IP>:<path>` and `token:<sha256 of token>:<path>`, so each client and each token gets its own budget per endpoint.
- A request is rejected if any of its checks fails. Over the limit returns 429 with `Retry-After: 60`.
- Counters are per Cloudflare location and eventually consistent, so this is a mitigation, not a hard global quota.
- Requests to paths outside the table are not rate limited.
- If a binding is missing or throws, the check is logged and skipped rather than blocking traffic.

## Provisioning data

There is no endpoint for creating devices or sensors. Gateways are created by `POST /auth/login/hub`, but devices and sensors have to exist in TiDB before a hub can send anything for them.

Minimum work for a new device:

1. `devices` row with `name`, `gateway_id` and `is_active = TRUE`. `name` is what clients send as `device.id`.
2. `sensors` rows with `name`, `unit`, `sensor_type`, `device_id` and `is_active = TRUE`. The `unit` you store must match the unit the firmware sends, or ingest returns 422.
3. A `GatewayCredentials` row in D1 for the owner, and the matching `gateways` row in TiDB. Both come from `/auth/login/hub`, or from SQL if you insert them by hand. `gateways.hash` has to equal `GatewayCredentials.token_hash`.

Helper scripts in the repo root:

| File | Runs on | Purpose |
|---|---|---|
| `seed-tidb.sql` | TiDB, through pgAdmin or psql | Sample measurements and alerts for device `pico-001`. Assumes gateways, devices and sensors already exist. Uses `gen_random_uuid()` so nothing is hardcoded. Re-running it inserts duplicates, because each run generates new `request_id` values. |
| `seed-d1.sql` | D1, through wrangler | One `GatewayCredentials` hub row for an existing user. Contains placeholders for `gateway_id` and `token_hash`, so fill them in before running. |

```bash
npx wrangler d1 execute smart-system-identity --remote --file seed-d1.sql
```

If a seed query fails with `more than one row returned by a subquery`, there are duplicate device or sensor names. The scripts already guard the device and sensor lookups with `LIMIT 1` and `ROW_NUMBER()`, so the usual cause is a second `pico-001` row in `devices`.

## Database schema

There are no migration files in the repo. The D1 migrations were applied and then removed in commit `cee08f5`, so `wrangler d1 migrations apply` has nothing to run until new files land in `migrations/d1/`. TiDB tables were created by hand. The columns below are the ones the code reads and writes.

### D1, `smart-system-identity`

| Table | Columns used by the Worker |
|---|---|
| `Users` | `ID` (text uuid), `username`, `password_hash`, `is_active` |
| `UserSessions` | `ID`, `user_id`, `token_hash`, `expires_at`, `is_revoked`, `created_at` |
| `GatewayCredentials` | `gateway_id`, `owner_user_id`, `token_hash`, `is_active`, `is_revoked`, `expires_at`, `created_at`, `last_seen_at` |
| `ActivationCodes` | `ID` (text uuid), `code`, `created_at`, `used_at`, `is_active` |

Activation code states: valid while `used_at IS NULL` and `is_active = 1`. Registration sets `used_at` to the current UTC time and `is_active = 0`. Setting `is_active = 0` by hand disables an unused code.

### TiDB, through Hyperdrive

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

The `scheduled` handler runs two D1 statements in a single atomic batch:

```sql
DELETE FROM UserSessions WHERE expires_at <= ? OR is_revoked = 1;
DELETE FROM GatewayCredentials WHERE expires_at IS NOT NULL AND expires_at <= ?;
```

`?` is the current UTC ISO timestamp. Revoked sessions go on the next run. Gateway credentials are removed only after their 30 day expiry has passed, so a revoked but unexpired gateway stays visible in the list endpoint for a while. TiDB rows are never deleted by the cron.

## Static site

`public/` is served by the Worker's assets binding before the request reaches the router:

| File | Purpose |
|---|---|
| `index.html` | Landing page with a background image and an embedded video |
| `image.png` | Background image |
| `favicon.ico` | Icon |
| `robots.txt` | Disallows all crawlers |

The landing page pulls a Google font and a YouTube iframe, so it needs outbound network access to render fully.

## Security notes

- Passwords are scrypt hashes.
- Tokens carry 256 bits of entropy and only their SHA-256 hashes are stored.
- Login runs the password hash even for unknown usernames, and returns one generic error for both failure cases.
- Activation codes gate registration and are single use.
- All SQL is parameterised. The only interpolated identifier is the table name in `loginValidation`, and the value comes from a fixed prefix check, not from the request.
- Payloads are validated in full before the first write, and the writes run in one transaction.
- Bodies are capped at 64 KB, and every route that reads a body uses the same reader.
- Auth and data routes are rate limited, and Cloudflare terminates TLS.
- Hyperdrive connects to TiDB over TLS.

### Known gaps

- No read of all data: one gateway and one device per request, `limit` capped at 100, no pagination, no time range.
- No endpoint to create or list devices and sensors. They are managed with SQL.
- Alerts have no deduplication, so a retried alert request duplicates rows.
- `GatewayCredentials.last_seen_at` is never updated, so the list endpoint always shows `null` for it.
- Error bodies use `auth` on some routes and `error` on others.
- `request_id` is documented as a UUID, and the column is `uuid`, but the handler only checks the length. A bad value fails at insert time as a 500 instead of a 400.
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
seed-tidb.sql             Sample measurements and alerts
seed-d1.sql               Sample hub credential
```

A desktop client for these endpoints, including a `read-all` command, lives in the separate ShowCase repo.
