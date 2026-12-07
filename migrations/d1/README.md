# D1 schema reference

`wrangler.jsonc` points at this directory, but the canonical baseline DDL lives in the separate `Smart-System` docs repository (`docs/Backend/DBs/D1/`). This file documents the columns and constraints the Worker relies on; it is not an executable migration.

## Tables

- `Users`: `ID` (text UUID), `username`, `password_hash`, `is_active` (1/0), `created_at`.
  - `username` needs a case-insensitive unique index.
- `UserSessions`: `ID` (text UUID), `user_id`, `token_hash` (unique), `expires_at`, `is_revoked` (default 0), `created_at`.
- `GatewayCredentials`: `gateway_id` (text UUID), `owner_user_id`, `token_hash` (unique), `is_active` (default 1), `is_revoked` (default 0), `expires_at`, `created_at`, `last_seen_at`.
- `ActivationCodes`: `ID` (text UUID), `code` (unique), `created_at`, `used_at`, `is_active` (default 1).

## Constraints used by the code

- `GatewayCredentials.token_hash` and `UserSessions.token_hash` are looked up directly and should be unique.
- `expires_at` is stored as an ISO-8601 UTC string.
- `is_active` and `is_revoked` are integers; the code compares them to `1` / `0`.
- The active-gateway cap counts rows where `is_active = 1`, `COALESCE(is_revoked, 0) = 0`, and `expires_at IS NOT NULL AND expires_at > now`.

## Security notes

- `GatewayCredentials` rows are ownership records and are not deleted by the nightly cron. Expired tokens are rejected on use.
- Activation codes are currently stored in plaintext. Hashing them at rest requires a data migration because existing rows are plaintext.
