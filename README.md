# MITM Server

> There is no endpoint for creating devices or sensors (yet)

> provision-device

Cloudflare Worker acting as the central backend between the Pico W, DMZ Gateway and Tkinter application.

## Services

- **Hyperdrive:** Connects to TiDB Cloud (PostgreSQL). Stores gateways, devices, sensors, measurements and alerts.
- **D1:** Stores users, sessions, gateway credentials and activation codes.
- **KV:** Stores runtime settings and feature flags.

D1 handles authentication, while TiDB stores application data.

## API Routes

| Route | Method | Description |
|---|---|---|
| `/health/live` | GET/HEAD | Cheap liveness check, no database |
| `/health` | GET/HEAD | Checks D1 and TiDB connectivity (bearer token, cached 15 s) |
| `/auth/register` | POST | Creates a user account |
| `/auth/login/user` | POST | Logs in a user |
| `/auth/login/hub` | POST | Registers a gateway |
| `/auth/gateway/list` | POST | Lists the user's gateways |
| `/auth/gateway/revoke` | POST | Revokes a gateway |
| `/auth/gateway/rotate` | POST | Rotates a gateway token |
| `/auth` | ANY | Returns available auth routes |
| `/api/sensor-data` | POST | Receives measurements and alerts |
| `/api/get-data` | POST | Reads measurements and alerts |
| `/legacy/*` | ANY | Returns 404 |

## Authentication

The server uses custom bearer tokens instead of JWTs.

- `5bus_u_` for user sessions.
- `5bus_h_` for gateway authentication.
- Tokens contain 32 random bytes (256-bit entropy).
- Only SHA-256 hashes are stored in D1.
- Raw tokens are returned only once.

Passwords are hashed using scrypt through `@better-auth/utils/password`.

### User registration

Registration requires an unused, active activation code. Send a POST request to `/auth/register`:

```json
{
    "username": "user",
    "password": "password",
    "activation_code": "XXXX-XXXX-XXXX"
}
```

Returns the new `user_id`. The activation code is consumed in the same D1 transaction that creates the user, so it cannot be reused. Invalid, disabled or already used codes are rejected with `400`.

Usernames are NFKC-normalised and must match `^[a-zA-Z0-9_.-]{3,32}$`; reserved names such as `admin`, `root` and `system` are rejected. Passwords need at least 10 characters and are checked against a small common-password list.

### User login

Send a POST request to `/auth/login/user`:

```json
{
    "username": "user",
    "password": "password"
}
```

Returns a user token and its expiry:

```json
{
    "token": "5bus_u_...",
    "expires_at": "..."
}
```

### Gateway registration

Send a POST request to `/auth/login/hub` with a valid user token:

```http
Authorization: Bearer 5bus_u_...
```

The server creates a gateway in D1 and TiDB and returns its `gateway_id` and hub token. Each user can have at most **3 active gateways**; further attempts return `403`.

Hub tokens expire after 30 days. A user token can manage them with:

- `POST /auth/gateway/list` — list gateways.
- `POST /auth/gateway/revoke` — revoke a gateway (`{"gateway_id": "..."}`).
- `POST /auth/gateway/rotate` — issue a new hub token for a gateway (`{"gateway_id": "..."}`). Rotating an expired gateway still counts toward the **3 active gateways** cap.

Expired gateway credentials are deleted by the daily `04:00 UTC` cron.

## Sending and Receiving Data

All API requests use JSON and HTTPS.

### Send sensor data

`POST /api/sensor-data`

Requires a valid hub token:

```http
Authorization: Bearer 5bus_h_...
Content-Type: application/json
```

The server validates the gateway and stores incoming measurements or alerts in TiDB.

Example measurement:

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

Alerts use `"action": "sensor.alert"` with `alert_type`, `severity` (`info`, `warning`, `critical`), an optional `description` and an optional `sensor`.

Rules:

- `payloads` must be an object with 1 to 100 entries. Arrays are rejected.
- `request_id` must be a UUID; the TiDB column is `uuid`.
- `value` must be a JSON number. The firmware has to send `32768`, not `"32768"`; strings are rejected, not converted.
- `timestamp` must be ISO-8601.
- Maximum lengths: `request_id` 64, `device.id` 128, `sensor` 64, `unit` 16, `alert_type` 64, `description` 2000.
- Request bodies are capped at 64 KB.

Every payload is validated before the first database write, and the writes run in one transaction.

| Status | Meaning |
|---|---|
| `200` | Stored, or duplicate skipped |
| `400` | Malformed body or field |
| `403` | Gateway inactive or unknown |
| `404` | Device or sensor unknown |
| `413` | Body over 64 KB |
| `422` | Unit mismatch or invalid severity |
| `500` | Database failure |

### Get sensor data

`POST /api/get-data`

Requires a valid user token:

```http
Authorization: Bearer 5bus_u_...
Content-Type: application/json
```

The server validates the user session and returns the requested measurements or alerts.

## Feature Flags

Stored in KV (`SETTINGS`). Only the value `true` enables a feature.

| Setting | Purpose |
|---|---|
| `allow_login` | Enables login |
| `allow_registration` | Enables registration |
| `allow_sensor_receiving` | Enables incoming sensor data |
| `allow_sensor_reading` | Enables data requests |

## Rate limiting

The Worker applies `AUTH_LIMIT` to auth routes and `API_LIMIT` to data and health routes:

| Endpoint | Limit |
|---|---|
| `POST /auth/login/user` | 60 requests / 60 s |
| `POST /auth/login/hub` | 60 requests / 60 s |
| `POST /auth/register` | 60 requests / 60 s |
| `POST /auth/gateway/list` | 60 requests / 60 s |
| `POST /auth/gateway/revoke` | 60 requests / 60 s |
| `POST /auth/gateway/rotate` | 60 requests / 60 s |
| `POST /api/sensor-data` | 120 requests / 60 s |
| `POST /api/get-data` | 120 requests / 60 s |
| `GET /health` | 120 requests / 60 s |
| `GET /health/live` | 120 requests / 60 s |

The key is `CF-Connecting-IP:pathname`, so each client IP gets its own allowance per endpoint. Requests over the limit return `429` with `Retry-After: 60`.

Counters are per Cloudflare location and approximate (eventually consistent), not a strict global limit.

## Database

**D1 (`smart-system-identity`)**
- Users
- UserSessions
- GatewayCredentials
- ActivationCodes

**TiDB (through Hyperdrive)**
- Gateways
- Devices
- Sensors
- Measurements
- Alerts

D1 and TiDB are separate databases and do not share transactions.

### Activation codes

Activation codes live in the D1 `ActivationCodes` table:

| Column | Type | Description |
|---|---|---|
| `ID` | TEXT | Primary key (UUID) |
| `code` | TEXT | Unique activation code |
| `created_at` | TEXT | Creation timestamp (UTC) |
| `used_at` | TEXT | When the code was redeemed, `NULL` if unused |
| `is_active` | INTEGER | `1` usable, `0` disabled |

A code is valid while `used_at IS NULL` and `is_active = 1`. Registration requires a valid code and consumes it by setting `used_at` to the current UTC timestamp and `is_active = 0`; manually setting `is_active = 0` disables an unused code.

## Migrations

Apply the D1 migrations with Wrangler:

```bash
npx wrangler d1 migrations apply smart-system-identity --remote
```

TiDB migrations live in `migrations/tidb/` and are applied manually.

### Scheduled cleanup

`wrangler.jsonc` registers a daily cron trigger at `04:00 UTC`:

```jsonc
"triggers": {
    "crons": ["0 4 * * *"]
}
```

Cloudflare calls the Worker's `scheduled` handler in `worker.js`. It runs two D1 deletes in one atomic `batch`:

```sql
DELETE FROM UserSessions WHERE expires_at <= ? OR is_revoked = 1;
DELETE FROM GatewayCredentials WHERE expires_at IS NOT NULL AND expires_at <= ?;
```

`?` is the current UTC ISO timestamp. Expired or revoked sessions are deleted; gateway credentials are deleted once their 30-day `expires_at` has passed. Revoked gateways that have not expired stay in D1 until their expiry. If the batch fails, the error is logged as `Cron: cleanup failed` and the next nightly run tries again.

## Security

- Passwords are hashed using scrypt.
- Tokens use 256-bit random entropy.
- Only token hashes are stored.
- Invalid login attempts return a generic error.
- User and gateway tokens are validated on API requests.
- Sensor payloads are validated before any write and stored in one transaction.
- Auth endpoints are rate limited via the `AUTH_LIMIT` binding.
- Cloudflare enforces HTTPS.
- Hyperdrive connects to TiDB using TLS.

Open hardening work is tracked in [`documentation/SECURITY_CHECKLIST.md`](./documentation/SECURITY_CHECKLIST.md).

**Known limitation:** The Pico W currently sends data over UDP without TLS.
