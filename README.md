# MITM Server

Cloudflare Worker (Node.js HTTP compat) acting as the central MITM backend.

## Architecture

```text
Pico W (WiFi)          DMZ Gateway (RPi)          Tkinter App
     |                        |                        |
     v                        v                        v
+-------------------------------------------------------------+
|                   Cloudflare Worker                         |
|  +-------------+  +-------------+  +---------------------+  |
|  | Hyperdrive  |  |     D1      |  |        KV           |  |
|  |   (TiDB)    |  | (Identity)  |  |  (Feature Flags)    |  |
|  +-------------+  +-------------+  +---------------------+  |
+-------------------------------------------------------------+
```

- **Hyperdrive** to TiDB Cloud (PostgreSQL): gateways, devices, sensors, measurements, alerts.
- **D1** (`smart-system-identity`): users, sessions, gateway credentials.
- **KV** (`SETTINGS`): runtime feature flags (`allow_login`, `allow_registration`, `allow_sensor_receiving`, `allow_sensor_reading`).

D1 is the source of truth for identity. TiDB does not contain users in the target schema. The current TiDB database still has a legacy `users` table and `gateways.owner_user_id`; those are scheduled for removal.

## Routes

| Route | Method | Status |
|-------|--------|--------|
| `/health` | GET | Returns HTTP 200. Body is a JSON-encoded string `{ status: "ok", hyperdrive: [object Promise] }`. The handler calls `hyperdriveConnectionTest(env)` without `await`, so the Promise is stringified instead of its result. The underlying check runs `SELECT 1` against the D1 binding. TiDB is not checked. |
| `/auth/login/user` | POST | Implemented. Checks `allow_login`, verifies credentials against D1 `Users`, creates a user session. |
| `/auth/login/hub` | POST | Implemented. Checks `allow_login`, requires a valid user session Bearer token, creates a gateway in D1 and TiDB. |
| `/auth/register` | POST | Stub. Checks `allow_registration` and returns 200 or 423. |
| `/auth` | any | Returns 404 with a pointer to `/auth/login/user`, `/auth/login/hub` and `/auth/register`, regardless of HTTP method. |
| `/api/sensor-data` | POST | Checks `allow_sensor_receiving`, requires a non-empty Bearer token, runs `SELECT * FROM pg_tables`, returns the rows. No insert. The token is not validated against D1. |
| `/legacy/*` | - | Returns 404. |

## User login

1. Read `allow_login` from KV. Only the value `true` allows login.
2. Reject with 401 if login is disabled.
3. Read and parse the JSON body.
4. Validate that `username` and `password` are strings of at most 255 characters.
5. Query D1 `Users` by username.
6. Reject unknown, inactive or wrong-password accounts with `Credentials invalid.`
7. Verify the password with scrypt via `@better-auth/utils/password`.
8. Generate a user token `5bus_u_<64 hex>`.
9. Hash the token with SHA-256 and insert it into `UserSessions` with a one-hour expiry.
10. Return the raw token once, together with `expires_at`.

## Hub registration

1. Read `allow_login` from KV. Only the value `true` allows registration.
2. Require an `Authorization: Bearer 5bus_u_<64 hex>` user session token.
3. Hash the token with SHA-256 and look it up in D1 `UserSessions`. Reject missing, expired or revoked sessions.
4. Generate a gateway UUID and a hub token `5bus_h_<64 hex>`.
5. Hash the hub token with SHA-256.
6. Insert a row into D1 `GatewayCredentials` (`gateway_id`, `owner_user_id`, `token_hash`).
7. Connect through Hyperdrive and insert the matching row into TiDB `gateways` (`id`, `name`, `hash`) using the same UUID and token hash.
8. If the TiDB insert fails, attempt to delete the D1 credential.
9. On success, return `gateway_id` and the raw hub token.

D1 and TiDB are not covered by one atomic transaction. A failed TiDB insert leaves a cleanup attempt, but partial registration failures remain possible.

## Token validation

`loginValidation(env, input)` is implemented but is not yet wired to any route.

- Accepts `5bus_u_` user tokens and `5bus_h_` hub tokens.
- Hashes the incoming token with SHA-256 before looking it up in D1.
- Looks up `UserSessions` or `GatewayCredentials` by `token_hash`.
- Rejects missing, revoked or inactive credentials.
- For `UserSessions`, rejects expired tokens and marks them revoked.
- For `GatewayCredentials`, requires `is_active = 1`.
- Returns the matching database row for valid credentials, or `{ auth: "blocked" }` / `{ auth: "Internal server error" }` on failure.

## Registration (current)

`/auth/register` only checks `allow_registration`:

- `true`: returns 200 with `{"auth":"ok"}`.
- anything else: returns 423 with a message that registration is disabled.

No body is parsed and no user is inserted.

## D1 Schema (`smart-system-identity`)

### Users

| Column | Type | Constraints |
|--------|------|-------------|
| `ID` | TEXT | PRIMARY KEY |
| `username` | TEXT | NOT NULL, UNIQUE |
| `password_hash` | TEXT | NOT NULL |
| `created_at` | TEXT | DEFAULT CURRENT_TIMESTAMP |
| `is_active` | INTEGER | DEFAULT 1, CHECK(0,1) |

### UserSessions

| Column | Type | Constraints |
|--------|------|-------------|
| `ID` | TEXT | PRIMARY KEY |
| `user_id` | TEXT | FK to `Users(ID)`, ON DELETE CASCADE |
| `token_hash` | TEXT | NOT NULL, UNIQUE (SHA-256) |
| `created_at` | TEXT | DEFAULT CURRENT_TIMESTAMP |
| `expires_at` | TEXT | NOT NULL |
| `is_revoked` | INTEGER | DEFAULT 0, CHECK(0,1) |

### GatewayCredentials

| Column | Type | Constraints |
|--------|------|-------------|
| `gateway_id` | TEXT | PRIMARY KEY |
| `owner_user_id` | TEXT | FK to `Users(ID)`, ON DELETE CASCADE |
| `token_hash` | TEXT | NOT NULL, UNIQUE (SHA-256) |
| `created_at` | TEXT | DEFAULT CURRENT_TIMESTAMP |
| `last_seen_at` | TEXT | NULL |
| `is_active` | INTEGER | DEFAULT 1, CHECK(0,1) |

`GatewayCredentials.gateway_id` is used as `gateways.id` in TiDB during hub registration. The Worker creates matching rows with the same UUID, but does not independently validate the relationship afterward. There is no SQL foreign key between D1 and TiDB.

## Token Format

```text
5bus_u_<64 hexadecimal characters>
5bus_h_<64 hexadecimal characters>
```

- 32 cryptographically random bytes (256 bits of entropy).
- Only the SHA-256 hash is stored in the database.
- The raw token is returned once.
- Opaque bearer tokens, not JWTs.

## Password Hashing

The current code uses `@better-auth/utils/password`. On Workers, that library uses `node:crypto.scrypt` with:

| Parameter | Value |
|-----------|-------|
| `N` | 16384 |
| `r` | 16 |
| `p` | 1 |
| `dkLen` | 64 |
| Salt | 16 random bytes |
| Stored format | `<salt-hex>:<key-hex>` |

Argon2id is possible on Cloudflare Workers through WebAssembly, for example `hash-wasm`. The claim that Argon2id is unsupported on Workers is too broad. The current code uses scrypt because it is native to `node:crypto` and does not need a WASM layer.

Still required:

- Benchmark scrypt CPU time and memory against the Workers Free limits.
- Decide whether Argon2id via WASM is needed if scrypt is too expensive.
- Review the library's password comparison, which uses string equality rather than `timingSafeEqual`.

## Feature flags

KV settings in the `SETTINGS` binding:

- `allow_login`: gates `/auth/login/user` and `/auth/login/hub`.
- `allow_registration`: gates `/auth/register`.
- `allow_sensor_receiving`: gates `/api/sensor-data`.
- `allow_sensor_reading`: present in KV but not read by the current source.

## Outstanding Work

- [x] Worker deployed on Cloudflare Workers.
- [x] `pg` driver and Hyperdrive binding work.
- [x] D1 binding `smart_system_identity` is active.
- [x] `GET /health` returns 200 with a D1 connectivity check.
- [x] `POST /api/sensor-data` returns 200 after `allow_sensor_receiving` and a non-empty Bearer check, runs `SELECT * FROM pg_tables`. No insert.
- [x] `POST /auth/login/user` implemented with D1 and scrypt.
- [x] `POST /auth/login/hub` implemented: validates a user session, creates a gateway in D1 and TiDB.
- [x] `POST /auth/register` stub.
- [x] `GET /auth` returns 404 with a pointer to the auth routes.
- [x] `loginValidation()` implemented for user and hub tokens.
- [ ] User registration: parse the body, hash the password, insert the user.
- [ ] Apply `loginValidation()` to protected endpoints such as `/api/sensor-data` to validate opaque bearer tokens.
- [ ] Gateway sensor authentication on `/api/sensor-data` (currently only a non-empty Bearer check).
- [ ] Insert sensor data into TiDB `measurements`.
- [ ] Enforce the unique `request_id` constraint in the insert path.
- [ ] Add Zod or equivalent request validation.
- [ ] Add rate limiting.
- [ ] Add structured logging and monitoring.
- [ ] Transact measurement and alert inserts.
- [ ] Scrypt benchmark within Workers CPU and memory limits.
- [ ] Timing-safe password comparison review.
- [ ] Remove the legacy TiDB `users` table and `gateways.owner_user_id`.
- [ ] Fix `/health` to await the database check and return its result.
- [ ] Make `/health` check TiDB connectivity.

## Security

- **Passwords:** scrypt via `@better-auth/utils/password` (`node:crypto.scrypt`).
- **Tokens:** 256-bit entropy, SHA-256 hashed before storage.
- **Account enumeration:** generic `Credentials invalid.` error for unknown user, inactive account and wrong password.
- **Feature flags:** `/auth/login/user`, `/auth/login/hub`, `/auth/register` and `/api/sensor-data` are gated by KV settings. `/health` is not gated.
- **Token validation:** `loginValidation()` exists but is not wired to any route.
- **Transport:** HTTPS enforced by Cloudflare for the Worker. Hyperdrive and TiDB use TLS. Pico W currently uses UDP without TLS.

## Environment Bindings

| Binding | Type | Purpose |
|---------|------|---------|
| `HYPERDRIVE` | Hyperdrive | TiDB connection pool |
| `smart_system_identity` | D1 | Identity store |
| `SETTINGS` | KV | Feature flags |

## Run

```bash
npm run dev    # wrangler dev on port 8080
npm run deploy # wrangler deploy
```

Local Hyperdrive development requires `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` or a `localConnectionString` in the Hyperdrive config.

---

*Docs reflect the current code. Unchecked items are not implemented.*
