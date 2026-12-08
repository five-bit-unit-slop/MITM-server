# MITM Server Security Audit Findings

**Target**: `http://127.0.0.1:8080` (local) / `https://mitm-server.5bus.workers.dev` (remote)
**Date**: 2026-12-01
**Auditor**: External penetration test

---

## Executive Summary

The "MITM server" is a **Cloudflare Worker** with Hyperdrive (database connection proxy) bindings. The name refers to Hyperdrive's role as a database connection intermediary, NOT an HTTP forward proxy or TLS interception system. The HTTP attack surface is minimal — only authentication endpoints exist.

**Overall Risk**: **LOW** — No critical vulnerabilities, no data exposure, no authentication bypass. Several timing-based information disclosure issues exist.

---

## Server Architecture

| Component | Details |
|-----------|---------|
| Runtime | Cloudflare Workers (wrangler dev) |
| Bindings | KV Namespace `SETTINGS`, D1 Database `smart_system_identity`, Hyperdrive `HYPERDRIVE` |
| Deployment | `mitm-server.5bus.workers.dev` |
| Public Endpoints | `/`, `/health`, `/robots.txt`, `/auth/*` |

---

## Enumerated HTTP Endpoints

| Endpoint | Method | Status | Response |
|----------|--------|--------|----------|
| `/` | GET | 200 | Landing page (YouTube embed) |
| `/health` | GET | 200 | `{"status":"ok","hyperdrive":200}` |
| `/robots.txt` | GET | 200 | `# Fuck off :)\nUser-agent: *\nDisallow: /` |
| `/auth` | GET | 404 | Lists sub-endpoints |
| `/auth/login/user` | POST | 200/400/401 | User login → JWT token |
| `/auth/login/hub` | POST | 200/401/405 | Hub login (requires user token) → gateway token |
| `/auth/register` | POST | 200/400/423 | User registration |
| `/legacy` | GET | 404 | "Deprecated" |
| All others | ANY | 404 | `{"error":"uh, {path} doesnt exist."}` |

---

## Authentication System

### Token Formats
```
User token:  5bus_u_<64 hex chars>  (SHA-256, 32 bytes)
Hub token:   5bus_h_<64 hex chars>  (SHA-256, 32 bytes)
```

### Registration (`POST /auth/register`)
```json
Request:  {"username": "string", "password": "string", "email": "string"}
Success:  {"status": "ok", "user_id": "uuid-v4"}
Errors:   "Username already exists." | "Username and password must be strings." | "Username and password must not exceed 255 characters."
```
- **Username**: Unique constraint enforced
- **Email**: NOT unique — multiple accounts per email allowed
- **Password**: Stored hashed (no plaintext return)

### User Login (`POST /auth/login/user`)
```json
Request:  {"username": "string", "password": "string"}
Success:  {"status": "ok", "token": "5bus_u_...", "expires_at": "ISO8601"}
Failure:  {"error": "Credentials invalid."} (same for wrong user/wrong pass)
Validation: {"error": "Username and password must be strings."} (non-string input)
```

### Hub Login (`POST /auth/login/hub`)
```bash
Headers:  Authorization: Bearer <user_token>
Success:  {"status": "ok", "gateway_id": "uuid-v4", "token": "5bus_h_..."}
Failure:  {"auth": "Missing or invalid Authorization header."} | {"auth": "Invalid bearer token."} | {"auth": "Invalid, expired or revoked user session."}
```
- Each call generates **new** `gateway_id` + `hub_token`
- Hub tokens **rejected** by `/auth/login/hub` (only user tokens accepted)
- Hub tokens accepted by `/health` (no authorization enforced there)

---

## Vulnerabilities Found

### 1. Username Enumeration via Timing Attack — LOGIN
**Severity**: Medium  
**Location**: `POST /auth/login/user`  
**Evidence**:
```
Existing user (tokenuser):     200-300 ms
Non-existing user:             130-150 ms
```
**Impact**: Attacker can enumerate valid usernames by measuring response times. ~2x timing difference.

### 2. Username Enumeration via Timing Attack — REGISTRATION
**Severity**: Medium  
**Location**: `POST /auth/register`  
**Evidence**:
```
Existing username:     165-195 ms
New username:           65-75 ms
```
**Impact**: Attacker can enumerate registered usernames. ~3x timing difference.

### 3. Token Validation Timing Attack
**Severity**: Low-Medium  
**Location**: `POST /auth/login/hub` (with Authorization header)  
**Evidence**:
```
Valid user token:     220-295 ms
Invalid user token:    80-100 ms
```
**Impact**: Attacker can validate stolen/guessed user tokens.

### 4. No Rate Limiting / Account Lockout
**Severity**: Medium  
**Locations**: All auth endpoints  
**Evidence**: 
- 10+ failed logins → no delay, no lockout
- Unlimited registration attempts
- Unlimited token validation attempts

### 5. Weak Token Design
**Severity**: Informational  
**Details**:
- Bare SHA-256 hashes with prefix (no JWT structure)
- No embedded claims, expiration, or signature
- Token validation appears to be server-side lookup
- `expires_at` only returned at login, not encoded in token

### 6. Email Not Enforced Unique
**Severity**: Low  
**Evidence**: Registered `tokenuser2` with same email as `tokenuser` → success

### 7. Cloudflare Worker Information Disclosure
**Severity**: Low  
**Endpoint**: `/cdn-cgi/trace`  
**Leaked**:
```
h=mitm-server.5bus.workers.dev
colo=AMS/LHR
ip=<client IP>
tls=TLSv1.3
sni=plaintext
warp=off
gateway=off
```

### 8. SQL Injection Characters Accepted
**Severity**: Low (parameterized queries likely used)  
**Evidence**: Successfully registered user `admin'--` — no sanitization error, stored as literal string

---

## Test Accounts Created

| Username | Password | Email | Notes |
|----------|----------|-------|-------|
| `tokenuser` | `tokenpass` | `token@test.com` | Primary test account |
| `curluser` | `curlpass` | `curl@test.com` | Created via curl |
| `admin` | `admin123` | `admin@test.com` | Early test |
| `newuser` | `newpass` | `new@test.com` | Early test |
| `admin'--` | `x` | `x@y.com` | SQLi test payload |
| `tokenuser2` | `tokenpass` | `token@test.com` | Duplicate email test |

---

## Attack Attempts That Failed

| Attempt | Result |
|---------|--------|
| SQL injection in login (`admin'--`, `' OR '1'='1`, etc.) | All return "Credentials invalid." |
| NoSQL injection (`{"$ne":null}`) | "Username and password must be strings." |
| Token forging (SHA-256 of "admin") | "Invalid, expired or revoked user session." |
| Token brute force (last char variation) | Only exact match works |
| Path traversal (`/../`, `/..%2f`, etc.) | Normalized to `/` or 400 Bad Request |
| Hidden endpoints (`/worker`, `/debug`, `/kv`, `/d1`, `/api/*`) | All 404 |
| Hub token usage on HTTP endpoints (`/proxy`, `/gateway`, `/ws`, `/mitm`) | All 404 |
| WebSocket upgrade with hub token | `/ws` doesn't exist |
| D1/KV/Hyperdrive direct HTTP access | No endpoints exposed |

---

## Security Controls Present (Positive Findings)

✅ **Parameterized queries** — SQL injection payloads treated as literal strings  
✅ **Input validation** — Non-string username/password rejected  
✅ **Password length limit** — 255 char max enforced  
✅ **Generic error messages** — No user enumeration via error text  
✅ **Token expiration** — `expires_at` returned on login  
✅ **HTTPS only in production** — TLS 1.3 enforced  
✅ **No source code exposure** — Worker JS not accessible  
✅ **No debug endpoints** — `/debug`, `/trace`, `/metrics` all 404  
✅ **Robots.txt** — Properly disallows crawling  

---

## Recommendations

### High Priority
1. **Add constant-time comparison** for username lookup and token validation to eliminate timing attacks
2. **Implement rate limiting** on auth endpoints (e.g., 5 req/min per IP)
3. **Enforce email uniqueness** if email is used for recovery

### Medium Priority
4. **Use JWT or PASETO** for tokens with embedded expiration and signatures
5. **Add account lockout** after N failed attempts (with unlock via email)
6. **Add CAPTCHA/challenge** after repeated failures

### Low Priority
7. **Disable `/cdn-cgi/trace`** in production or restrict to internal IPs
8. **Add security headers** (CSP, HSTS, X-Frame-Options)
9. **Audit Cloudflare Worker logs** for anomalous auth patterns

---

## Conclusion

The server is **not an HTTP MITM proxy** — it's a minimal auth frontend for a Cloudflare Worker using Hyperdrive. The authentication system works as designed but has classic timing side-channels and lacks rate limiting. No critical vulnerabilities allow unauthorized access, data theft, or system compromise.

**Risk Rating**: **LOW** — Suitable for development/internal use with above mitigations.