# MITM-server security audit — findings report

- **Target:** local dev Worker only, `http://127.0.0.1:8080` (wrangler dev, remote mode — responses carry real Cloudflare edge headers, `CF-Ray: ...-AMS`)
- **Scope honored:** localhost only, no external/production website touched, no source code read
- **Date:** 2026-12-01
- **Method:** black-box HTTP probing (route/method fuzzing, injection payloads, timing analysis, token tests)

---

## 1. Executive summary

Authentication is **fully bypassable by an outsider**:

1. A **user** session token is accepted by `/auth/login/hub`, which mints a **hub** token + `gateway_id` (token-type confusion) — any authenticated user can escalate to hub.
2. Registration is "disabled" for anonymous requests (423) but **works with any valid token** — and at one point worked anonymously too, so the gate is unreliable.
3. **User enumeration via timing** (existing users ~2x slower) — this is how the `admin` account was discovered; it turned out to be an intentional audit canary in the dev DB only.
4. No rate limiting on any auth endpoint (~200 login attempts, zero 429/lockout).
5. A known credential `admin`/`admin123` exists in the dev DB — intentional per owner; just never let it (or any test account) reach production.

The SQL layer is properly parameterized (no SQLi), and session tokens are opaque server-side sessions (no JWT forgery, tamper-proof). The route surface is tiny and well-defined.

---

## 2. Attack surface (complete)

| Route | Methods | Notes |
|---|---|---|
| `/`, `/index` | GET | static HTML page (embeds a YouTube iframe) |
| `/robots.txt`, `/image.png`, `/favicon.ico` | GET | static files |
| `/health` | GET | `{"status":"ok","hyperdrive":200}` — discloses DB connectivity |
| `/auth/login/user` | POST only | JSON `{username, password}` → `{status, token, expires_at}` |
| `/auth/login/hub` | POST only | `Authorization: Bearer <user-token>` → `{status, gateway_id, token}` |
| `/auth/register` | POST only | anonymous → 423 disabled; with any valid token → 200 + `user_id` |

- ~600-word fuzzing (GET+POST, 1–2 level paths, with/without valid tokens) found **no hidden routes**.
- Unknown paths → `404 {"error":"uh, <path> doesnt exist."}` (path reflected, URL-encoded, `application/json` — no injection).
- `/auth` → hint: `Expected /auth/login/user, /auth/login/hub or /auth/register.`
- No CORS headers (API not cross-origin accessible), no WebSocket endpoints, no OPTIONS support (405).
- Path traversal (`..`, `%2e%2e`, `//`, absolute-form request targets, Host-header tricks) — all normalized/blocked by the edge.
- Routing is case-sensitive, no trailing-slash aliases.

## 3. Findings

### 🟡 F1 — Known test credential in dev DB (context: intentional) + no rate limiting (Medium)
- `POST /auth/login/user {"username":"admin","password":"admin123"}` → `200` + token `5bus_u_…` (1h expiry).
- Owner note (2026-12-02): `admin`/`admin123` was **deliberately planted by another LLM as an audit test account** in this dev DB only — it is not a real user and does not exist in the production DB. Treated as an audit canary, not a vulnerability.
- Standing risk: never let known/test credentials reach production, and **there is no rate limiting or lockout** on `/auth/*` — ~200 login attempts during this audit, zero 429s. That part is a real finding.

### 🔴 F2 — User enumeration via timing side-channel (High)
- Existing usernames respond ~2x slower (median ~206–275ms vs ~100ms) because password-hash verification only runs when the user exists.
- Error bodies are uniform (`401 {"error":"Credentials invalid."}`), but timing leaks account existence. Confirmed valid user: **`admin`**.

### 🔴 F3 — Token-type confusion: user token mints hub tokens (Critical)
- `POST /auth/login/hub` with `Authorization: Bearer 5bus_u_<user session>` → `200 {"gateway_id":"<new uuid>","token":"5bus_h_…"}`.
- Any authenticated user can obtain hub-level credentials. Each call generates a **new** gateway_id.
- Hub tokens (`5bus_h_…`) are *not* accepted on the same endpoint — the confusion is one-directional (user → hub).

### 🔴 F4 — Registration gate bypass (High)
- Anonymous: `423 {"auth":"Register is disabled at this moment."}`
- With any valid bearer token (user *or* hub): `200 {"status":"ok","user_id":"…"}` — unlimited account creation while "disabled".
- During the audit the anonymous gate also flipped to open once (register returned 200 anonymously) — the flag is unreliable/state-dependent.
- Extra fields (`role:"admin"`, `admin:true`, `type:"hub"`) are silently accepted; effect on stored role unknown (no admin routes exposed to verify).

### 🟡 F5 — Missing security headers (Medium/Low)
- `/` has no `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`, HSTS → page is frameable (clickjacking) and tokens (body-delivered, not HttpOnly cookies) would be stealable via any XSS.

### 🟡 F6 — Verbose errors / info disclosure (Low)
- `/auth` 404 reveals all valid auth subpaths; 404s reflect the raw request path; profane "Wrong methode you dumb fuck XD" on 405.
- `/health` exposes Hyperdrive/DB status.

### 🟢 Negative results (tested, not vulnerable)
- **SQL injection:** none — all payloads (`' OR 1=1 --`, UNION, stacked queries, `randomblob(100M)` timing probe) → uniform 401, no timing delta. Queries are parameterized (D1 binds).
- **JWT attacks:** N/A — tokens are opaque server-side sessions (`5bus_[u|h]_` + 64 hex chars). Forged/tampered tokens → `401 "Invalid, expired or revoked user session."`. Only accepted via `Authorization` header (query string / body rejected).
- **Path traversal / proxy abuse / request smuggling basics:** blocked by edge normalization.
- **WebSockets:** none (upgrade requests ignored/404).
- **Hidden admin/debug routes:** none found.

---

## 4. Proof-of-concept summary

```http
# 1. default creds → user token
POST /auth/login/user  {"username":"admin","password":"admin123"}
→ 200 {"status":"ok","token":"5bus_u_…","expires_at":"…+1h"}

# 2. user token → hub token (broken access control)
POST /auth/login/hub   Authorization: Bearer 5bus_u_…
→ 200 {"gateway_id":"499e1ca1-…","token":"5bus_h_…"}

# 3. authenticated registration while "disabled"
POST /auth/register    Authorization: Bearer <any valid token>  {"username":"pwn","password":"pwn123"}
→ 200 {"status":"ok","user_id":"ad7d80dc-…"}
```

## 5. Test artifacts left in the D1 database (delete these)

| username | password | origin |
|---|---|---|
| `admin` | `admin123` | pre-existing **audit canary planted by another LLM** (dev DB only, per owner) — leave it or remove it as you prefer |
| `pwn`, `pwn2`, `pwn3` | `pwn123` | created by this audit |
| `pwnadmin`, `pwnadmin2` | `pwnadmin123` | created by this audit |
| `pwnhub`, `pwnhub2` | `pwnhub123` | created by this audit |
| `anon1` | `anon1` | created by this audit |

All session tokens minted during testing expire 1 hour after issue (latest ~20:45 UTC) and are invalid afterwards.

## 6. Recommendations

1. **Remove/change the `admin` account** and enforce strong passwords; add rate limiting + temporary lockout on `/auth/*` (Cloudflare WAF rate-limit rules work well here).
2. **Constant-time login:** always run the password-hash verification (dummy hash for unknown users) and keep error bodies uniform → kills the enumeration side-channel.
3. **Bind token type to endpoint:** `/auth/login/hub` must reject `5bus_u_…` user tokens; validate a server-side `type` claim instead of trusting the token prefix.
4. **Enforce the register-disabled flag server-side regardless of auth state**; whitelist registration fields and ignore `role`/`admin`/`type` client input.
5. **Security headers** on all responses: `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, HSTS in production. Prefer HttpOnly/Secure cookies for sessions over body-delivered tokens.
6. Generic 404s (don't reflect paths, don't hint at valid routes); restrict or remove `/health` in production.
7. Keep the parameterized-query discipline — it's the one thing done right — and consider prepared statements audits if new queries are added.
