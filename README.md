# MITM Server

Cloudflare Worker acting as the central backend between the Pico W, DMZ hub and Tkinter application.

## Services

- **Hyperdrive:** Connects to TiDB Cloud (PostgreSQL). Stores gateways, devices, sensors, measurements and alerts.
- **D1:** Stores users, sessions, hub credentials and activation codes.
- **KV:** Stores runtime settings and feature flags.

D1 handles authentication, while TiDB stores application data.

## API Routes

| Route | Method | Description |
|---|---|---|
| `/health` | GET | Checks D1 and TiDB connectivity |
| `/auth/register` | POST | Creates a user account |
| `/auth/login/user` | POST | Logs in a user |
| `/auth/login/hub` | POST | Registers a hub |
| `/auth` | ANY | Returns available auth routes |
| `/api/sensor-data` | POST | Receives measurements and alerts |
| `/api/get-data` | POST | Reads measurements and alerts |
| `/api/inventory` | GET | Lists the user's hubs, devices and sensors |
| `/api/provision-device` | POST | Creates a device and its sensors |
| `/api/update-device` | POST | Updates a device and upserts its sensors |
| `/legacy/*` | ANY | Returns 404 |

## Authentication

The server uses custom bearer tokens instead of JWTs.

- `5bus_u_` for user sessions.
- `5bus_h_` for hub authentication.
- User sessions expire after one hour. Hub tokens are long-lived in the current implementation: `expires_at` is not set and no revoke or rotate endpoint exists yet.
- Tokens contain 32 random bytes (256-bit entropy).
- Only SHA-256 hashes are stored: user sessions in D1, hub tokens in D1 and TiDB.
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

### Hub registration

Send a POST request to `/auth/login/hub` with a valid user token:

```http
Authorization: Bearer 5bus_u_...
```

The server creates a hub in D1 and TiDB and returns its `gateway_id` and hub token. Each user can have at most **3 active hubs**; further attempts return `403`.

## Device provisioning

Devices and sensors are created with a hub token, or with a user token plus the `gateway_id` of one of the user's own active hubs. A hub token can only provision devices for its own gateway.

### Register a device

`POST /api/provision-device`

With a hub token (`Authorization: Bearer 5bus_h_...`):

```json
{
    "device": { "id": "pico-001" },
    "sensors": {
        "1": { "sensor": "light", "type": "ldr", "unit": "raw" },
        "2": { "sensor": "draaiknop", "type": "potentiometer", "unit": "raw" }
    }
}
```

With a user token (`Authorization: Bearer 5bus_u_...`), add `gateway_id`:

```json
{
    "gateway_id": "0f8fad5b-d9cb-469f-a165-70867728950e",
    "device": { "id": "pico-001" },
    "sensors": {
        "1": { "sensor": "light", "type": "ldr", "unit": "raw" },
        "2": { "sensor": "draaiknop", "type": "potentiometer", "unit": "raw" }
    }
}
```

The server checks that the gateway belongs to the user and is active. A missing `gateway_id` returns `400`; a gateway the user does not own returns `403`.

Returns the new `device_id` and the sensor ids.

### Update a device

`POST /api/update-device`

`device.id` selects the device. `name` and `is_active` are optional, sensors are upserted on `device_id + name`:

```json
{
    "device": { "id": "pico-001", "name": "pico-basement", "is_active": true },
    "sensors": {
        "1": { "sensor": "draaiknop", "type": "potentiometer", "unit": "raw", "is_active": false }
    }
}
```

Set `is_active` to `false` on a sensor to disable it without deleting it. Returns the `device_id` and updated sensor ids; an unknown device returns `404`.

## Sending and Receiving Data

All API requests use JSON and HTTPS.

### Send sensor data

`POST /api/sensor-data`

Requires a valid hub token:

```http
Authorization: Bearer 5bus_h_...
Content-Type: application/json
```

The server validates the hub and stores incoming measurements or alerts in TiDB.

Example measurement:

```json
{
    "version": "1.0",
    "request_id": "6f1c2a9e-3b7d-4c1a-9e2f-8a4d5b6c7e8f",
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
- `value` must be a JSON number. The firmware has to send `32768`, not `"32768"`; strings are rejected, not converted.
- `timestamp` must be ISO-8601.
- Maximum lengths: `request_id` 64, `device.id` 128, `sensor` 64, `unit` 16, `alert_type` 64, `description` 2000. The `measurements.request_id` column is `UUID`, so send a UUID v4; other strings fail on insert.
- Request bodies are capped at 64 KB.

Every payload is validated before the first database write, and the writes run in one transaction.

| Status | Meaning |
|---|---|
| `200` | Stored, or duplicate skipped |
| `400` | Malformed body or field |
| `403` | Hub inactive or unknown |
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

### Get inventory

`GET /api/inventory`

Requires a valid user token, no body:

```http
Authorization: Bearer 5bus_u_...
```

Returns every active hub of the user with its devices and sensors, including `last_seen_at` to see which hubs are actually reporting. Returns `gateways: []` when the user has no hubs yet. Hub tokens are never returned.

## Feature Flags

Stored in KV (`SETTINGS`). Only the value `true` enables a feature.

| Setting | Purpose |
|---|---|
| `allow_login` | Enables login |
| `allow_registration` | Enables registration |
| `allow_sensor_receiving` | Enables incoming sensor data |
| `allow_sensor_reading` | Enables data requests |

## Rate limiting

The Worker uses the `GLOBAL_LIMIT` rate-limiting binding from `wrangler.jsonc` on all routes:

| Property | Value |
|---|---|
| Limit | 60 requests / 60 s |
| Key | Client IP (`CF-Connecting-IP`) |
| Response over limit | `429` with `Retry-After: 60` |

The key is the client IP, so each client gets its own allowance. Counters are per Cloudflare location and approximate (eventually consistent), not a strict global limit. If the rate-limit binding is unavailable, the Worker returns `503`.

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

## Security

- Passwords are hashed using scrypt.
- Tokens use 256-bit random entropy.
- Only token hashes are stored.
- Invalid login attempts return a generic error.
- User and hub tokens are validated on API requests.
- Sensor payloads are validated before any write and stored in one transaction.
- All routes are rate limited via the `GLOBAL_LIMIT` binding.
- Cloudflare enforces HTTPS.
- Hyperdrive connects to TiDB using TLS.

Open hardening work is tracked in [`documentation/SECURITY_CHECKLIST.md`](./documentation/SECURITY_CHECKLIST.md).

**Known limitation:** The Pico W currently sends data over UDP without TLS. The DMZ queues that data in SQLite and forwards it to the Worker with a hub token.

## Frontend origin and licensing

The website in `public/` is based on
[Hyperspace by HTML5 UP](https://html5up.net/hyperspace),
licensed under
[Creative Commons Attribution 3.0](https://creativecommons.org/licenses/by/3.0/).
The template has been modified for AEGIS.

The original license and credits are retained in `public/LICENSE.txt`
and `public/README.txt`. Bundled libraries and fonts remain under their
respective licenses.
