import type { IncomingMessage, ServerResponse } from "node:http";
import { readBody } from "../local/readBody";
import { passhasher, passverify, sha256hasher } from "../local/hasher.js";
import { Client } from "pg";

type Env = any;
type Req = IncomingMessage;
type Res = ServerResponse;

const MAX_GATEWAYS_PER_USER = 3;
const GATEWAY_LIFETIME_DAYS = 30; // rotate after 30 days, purge cron cleans the rest
const MAX_SESSIONS_PER_USER = 5; // oldest sessions get revoked
const MIN_PASSWORD_LENGTH = 10;
const MAX_USERNAME_LENGTH = 32;
const ACTIVATION_CODE_FORMAT = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/; //reggex for activation code
const USERNAME_FORMAT = /^[a-zA-Z0-9_.-]{3,32}$/; // no spaces or weird shit
const UUID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESERVED_USERNAMES = new Set(["admin", "administrator", "root", "sysadmin", "system", "support", "help", "moderator", "mod", "owner", "staff", "security", "info", "contact", "webmaster", "postmaster", "hostmaster", "test", "guest", "user", "api", "www", "mail", "null", "undefined"]); // admin and other hot names
const COMMON_PASSWORDS = new Set(["password12", "password123", "password1234", "passwordpassword", "1234567890", "qwerty1234", "qwertyuiop", "letmein123", "welcome123", "admin12345", "iloveyou123", "monkey12345", "dragon12345", "football123", "baseball123", "abc1234567", "1111111111", "0000000000", "changeme123"]); // common passwords, all long enough to reach this check
const PG_CLIENT_OPTIONS = {
    connectionTimeoutMillis: 5000,
    query_timeout: 5000
};

export function bearerToken(req: Req): string | null {
    const authHeader = req.headers.authorization;

    if (typeof authHeader !== "string") {
        return null;
    }

    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());

    return match ? match[1] : null;
}

function isScryptBusy(error: unknown) {
    return error instanceof Error && (error as { code?: string }).code === "SCRYPT_BUSY";
}

function sendJson(res: Res, status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
    if (res.headersSent) {
        res.end();
        return;
    }

    if (status === 401) {
        extraHeaders["WWW-Authenticate"] = "Bearer";
    }

    res.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        ...extraHeaders
    });
    res.end(JSON.stringify(body));
}

export async function authLoginApp(req: Req, res: Res, env: Env) {
    let allowLogin;

    try {
        allowLogin = await env.SETTINGS.get("allow_login");
    } catch (error) {
        console.error("Login: Settings lookup failed:", error);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    if (allowLogin !== "true") {
        sendJson(res, 401, {auth:"Login is disabled at this moment."});
        return;
    }

    // Cloudflare secret used for the dummy hash timing fix.
    if (typeof env.DUMMY_PASSWORD_HASH !== "string" || env.DUMMY_PASSWORD_HASH.length === 0 || !env.DUMMY_PASSWORD_HASH.includes(":")) {
        console.error("Login: DUMMY_PASSWORD_HASH is not configured correctly.");
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    let body;
    let data;
    try {
        body = await readBody(req);
        data = JSON.parse(body);
    } catch (error) {
        if ((error as { code?: string }).code === "BODY_TOO_LARGE") {
            sendJson(res, 413, {error: "Request body too large."});
            return;
        }

        console.error("Login: Request body parsing failed:", error);
        sendJson(res, 400, {auth: "Malformed request body."});
        return;
    }

    if (data === null || typeof data !== "object" || Array.isArray(data)) {
        sendJson(res, 400, {error: "Request body must be a JSON object."});
        return;
    }

    if (typeof data.username !== "string" || typeof data.password !== "string") {
        sendJson(res, 400, {error: "Username and password must be strings."});
        return;
    }

    if (data.username.length > 255 || data.password.length > 255) {
        sendJson(res, 400, {error: "Username and password must not exceed 255 characters."});
        return;
    }

    const username = data.username.normalize("NFKC");

    if (username.length > 255) {
        sendJson(res, 400, {error: "Username and password must not exceed 255 characters."});
        return;
    }

    // Per-username budget on top of the per-IP one. This stops one account from
    // being hammered from a large IPv6 prefix or a botnet.
    try {
        const limiter = env.AUTH_LIMIT;

        if (limiter) {
            const usernameKey = await sha256hasher(username.toLowerCase());
            const { success } = await limiter.limit({ key: `username:${usernameKey}:/auth/login/user` });

            if (!success) {
                sendJson(res, 429, {error: "Too many requests. Try again later."}, {"Retry-After": "60"});
                return;
            }
        }
    } catch (error) {
        console.error("Login: Username rate limit failed:", error);
    }

    let result_select_username;
    try {
        result_select_username = await env.smart_system_identity
            .prepare("SELECT * FROM Users WHERE username = ? COLLATE NOCASE")
            .bind(username)
            .run();
    } catch (error) {
        console.error("Login: D1 username lookup failed:", error);
        sendJson(res, 500, {error:"Internal server error."});
        return;
    }

    const user = result_select_username.results[0];
    const userIsActive = Boolean(user) && user.is_active === 1;

    // always run scrypt, even when the user does not exist, to combat the time based attacks
    let pass_correct = false;
    try {
        pass_correct = await passverify(
            data.password,
            userIsActive ? user.password_hash : env.DUMMY_PASSWORD_HASH
        );
    } catch (error) {
        if (isScryptBusy(error)) {
            sendJson(res, 503, {error: "Server is busy. Try again shortly."}, {"Retry-After": "1"});
            return;
        }

        console.error("Login: Password verification failed:", error);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    if (!userIsActive || !pass_correct) {
        sendJson(res, 401, {error: "Credentials invalid."});
        return;
    }

    const token = generateToken("user");
    try {
        const tokenHash = await sha256hasher(token);
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

        await env.smart_system_identity.batch([
            env.smart_system_identity
                .prepare("INSERT INTO UserSessions (ID, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)")
                .bind(crypto.randomUUID(), user.ID, tokenHash, expiresAt),
            env.smart_system_identity
                .prepare("UPDATE UserSessions SET is_revoked = 1 WHERE user_id = ? AND is_revoked = 0 AND ID NOT IN (SELECT ID FROM UserSessions WHERE user_id = ? AND is_revoked = 0 ORDER BY created_at DESC, rowid DESC LIMIT ?);") // keep only the newest sessions
                .bind(user.ID, user.ID, MAX_SESSIONS_PER_USER)
        ]);

        sendJson(res, 200, {status: "ok", token: token, expires_at: expiresAt});
    } catch (error) {
        console.error("Login: Session creation failed:", error);
        sendJson(res, 500, {error: "Internal server error."});
    }
};


export async function authLoginHub(req: Req, res: Res, env: Env) {
    let allowLogin;

    try {
        allowLogin = await env.SETTINGS.get("allow_login");
    } catch (e) {
        console.error("Login: Settings lookup failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    if (allowLogin !== "true") {
        sendJson(res, 401, {auth: "Login is disabled at this moment."});
        return;
    }

    // authUser() validates the bearer format, session expiry and Users.is_active.
    const user = await authUser(req, res, env);
    if (!user) return;

    // Generate gateway credentials
    const gatewayId = crypto.randomUUID();
    const token4Hub = generateToken("hub");
    const expiresAt = new Date(Date.now() + GATEWAY_LIFETIME_DAYS * 24 * 60 * 60 * 1000).toISOString();

    // Hash hub token
    let hubTokenHash;

    try {
        hubTokenHash = await sha256hasher(token4Hub);
    } catch (e) {
        console.error("Login: Hub token hashing failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    // count and insert in one query so concurrent requests cannot pass 3.
    // NULL expiry rows are legacy dead rows and do not consume quota.
    let gatewayInsert;
    try {
        gatewayInsert = await env.smart_system_identity
            .prepare("INSERT INTO GatewayCredentials (gateway_id, owner_user_id, token_hash, is_active, is_revoked, expires_at) SELECT ?, ?, ?, 1, 0, ? WHERE (SELECT COUNT(*) FROM GatewayCredentials WHERE owner_user_id = ? AND is_active = 1 AND COALESCE(is_revoked, 0) = 0 AND expires_at IS NOT NULL AND expires_at > ?) < ?;")
            .bind(gatewayId, user.user_id, hubTokenHash, expiresAt, user.user_id, new Date().toISOString(), MAX_GATEWAYS_PER_USER)
            .run();
    } catch (e) {
        console.error("Login: Gateway registration failed:", e);
        sendJson(res, 500, {error: "Gateway registration failed."});
        return;
    }

    if (gatewayInsert.meta.changes === 0) {
        sendJson(res, 403, {error: `Hub limit reached (max ${MAX_GATEWAYS_PER_USER} active hubs per user).`});
        return;
    }

    // Save matching gateway in PostgreSQL
    let client;
    let dbError = false;

    try {
        client = new Client({
            connectionString: env.HYPERDRIVE.connectionString,
            ...PG_CLIENT_OPTIONS
        });

        await client.connect();

        await client.query(
            "INSERT INTO gateways (id, name, hash) VALUES ($1, $2, $3);",
            [gatewayId, "DMZ Gateway", hubTokenHash]
        );

    } catch (e) {
        console.error("Login: PostgreSQL gateway registration failed:", e);
        dbError = true;

    } finally {
        if (client) {
            try {
                await client.end();
            } catch (e) {
                console.error("Login: PostgreSQL connection closing failed:", e);
            }
        }
    }

    // Remove D1 credentials if PostgreSQL registration failed
    if (dbError) {
        try {
            await env.smart_system_identity
            .prepare("DELETE FROM GatewayCredentials WHERE gateway_id = ? AND token_hash = ?;")
            .bind(gatewayId, hubTokenHash)
            .run();
        } catch (e) {
            console.error("Login: Gateway credential cleanup failed:", e);
        }

        sendJson(res, 500, {error: "Gateway registration failed."});
        return;
    }

    // Return original token to hub
    sendJson(res, 200, {status:"ok",gateway_id:gatewayId,token: token4Hub,expires_at: expiresAt});
}


async function authUser(req: Req, res: Res, env: Env) {
    const token = bearerToken(req);

    if (!token) {
        sendJson(res, 401, {auth: "Missing or invalid Authorization header."});
        return null;
    }

    if (!/^5bus_u_[0-9a-f]{64}$/.test(token)) {
        sendJson(res, 401, {auth: "Invalid bearer token."});
        return null;
    }

    const loginData = await loginValidation(env, token);

    if (loginData.auth === "blocked") {
        sendJson(res, 401, {auth: "Invalid bearer token."});
        return null;
    }

    if (loginData.auth === "Internal server error") {
        sendJson(res, 500, {error: "Internal server error."});
        return null;
    }

    return loginData;
}


async function readGatewayId(req: Req, res: Res) {
    let data;
    try {
        data = JSON.parse(await readBody(req));
    } catch (e) {
        if ((e as { code?: string }).code === "BODY_TOO_LARGE") {
            sendJson(res, 413, {error: "Request body too large."});
            return null;
        }

        console.error("Gateway: Request body parsing failed:", e);
        sendJson(res, 400, {error: "Malformed request body."});
        return null;
    }

    if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.gateway_id !== "string" || !UUID_FORMAT.test(data.gateway_id)) {
        sendJson(res, 400, {error: "Invalid gateway_id."});
        return null;
    }

    return data.gateway_id;
}


export async function authGatewayList(req: Req, res: Res, env: Env) {
    const user = await authUser(req,res,env);
    if (!user) return;

    let gateways;
    try {
        gateways = await env.smart_system_identity
            .prepare("SELECT gateway_id, created_at, last_seen_at, expires_at, is_active, is_revoked FROM GatewayCredentials WHERE owner_user_id = ? ORDER BY created_at DESC;")
            .bind(user.user_id)
            .all();
    } catch (e) {
        console.error("Gateways: List failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    sendJson(res, 200, {status:"ok",gateways: gateways.results});
}


export async function authGatewayRevoke(req: Req, res: Res, env: Env) {
    const user = await authUser(req,res,env);
    if (!user) return;

    const gatewayId = await readGatewayId(req,res);
    if (!gatewayId) return;

    let revoked;
    try {
        revoked = await env.smart_system_identity
            .prepare("UPDATE GatewayCredentials SET is_active = 0, is_revoked = 1 WHERE gateway_id = ? AND owner_user_id = ?;")
            .bind(gatewayId, user.user_id)
            .run();
    } catch (e) {
        console.error("Gateways: Revoke failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    if (revoked.meta.changes === 0) {
        sendJson(res, 404, {error: "Gateway does not exist."});
        return;
    }

    const client = new Client({connectionString: env.HYPERDRIVE.connectionString, ...PG_CLIENT_OPTIONS}); // PostgreSQL revoke is best effort, the D1 token is already dead
    try {
        await client.connect();
        await client.query("UPDATE gateways SET is_active = FALSE WHERE id = $1", [gatewayId]);
    } catch (e) {
        console.error("Gateways: PostgreSQL revoke failed:", e);
    } finally {
        try {
            await client.end();
        } catch (e) {
            console.error("Gateways: PostgreSQL connection closing failed:", e);
        }
    }

    sendJson(res, 200, {status:"ok",gateway_id:gatewayId});
}


export async function authGatewayRotate(req: Req, res: Res, env: Env) {
    let allowLogin;

    try {
        allowLogin = await env.SETTINGS.get("allow_login");
    } catch (e) {
        console.error("Gateways: Settings lookup failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    if (allowLogin !== "true") {
        sendJson(res, 401, {auth: "Gateway rotation is disabled at this moment."});
        return;
    }

    const user = await authUser(req,res,env);
    if (!user) return;

    const gatewayId = await readGatewayId(req,res);
    if (!gatewayId) return;

    const token = generateToken("hub");
    const tokenHash = await sha256hasher(token);
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + GATEWAY_LIFETIME_DAYS * 24 * 60 * 60 * 1000).toISOString();

    // rotating an expired gateway must still respect the 3 active gateway cap.
    // A NULL expiry is a legacy dead row and must not consume quota.
    let rotated;
    try {
        rotated = await env.smart_system_identity
            .prepare("UPDATE GatewayCredentials SET token_hash = ?, expires_at = ? WHERE gateway_id = ? AND owner_user_id = ? AND is_active = 1 AND COALESCE(is_revoked, 0) = 0 AND ((expires_at IS NOT NULL AND expires_at > ?) OR (SELECT COUNT(*) FROM GatewayCredentials WHERE owner_user_id = ? AND gateway_id <> ? AND is_active = 1 AND COALESCE(is_revoked, 0) = 0 AND expires_at IS NOT NULL AND expires_at > ?) < ?);")
            .bind(tokenHash, expiresAt, gatewayId, user.user_id, now, user.user_id, gatewayId, now, MAX_GATEWAYS_PER_USER)
            .run();
    } catch (e) {
        console.error("Gateways: Rotate failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    if (rotated.meta.changes === 0) {
        let existing;
        try {
            existing = await env.smart_system_identity
                .prepare("SELECT gateway_id FROM GatewayCredentials WHERE gateway_id = ? AND owner_user_id = ? AND is_active = 1 AND COALESCE(is_revoked, 0) = 0;")
                .bind(gatewayId, user.user_id)
                .first();
        } catch (e) {
            console.error("Gateways: Rotate lookup failed:", e);
            sendJson(res, 500, {error: "Internal server error."});
            return;
        }

        if (existing) {
            sendJson(res, 409, {error: `Hub limit reached (max ${MAX_GATEWAYS_PER_USER} active hubs per user).`});
        } else {
            sendJson(res, 404, {error: "Gateway does not exist."});
        }
        return;
    }

    const client = new Client({connectionString: env.HYPERDRIVE.connectionString, ...PG_CLIENT_OPTIONS}); // keep PostgreSQL hash in sync, but dont fail rotation if PostgreSQL is down
    try {
        await client.connect();
        await client.query("UPDATE gateways SET hash = $1 WHERE id = $2", [tokenHash, gatewayId]);
    } catch (e) {
        console.error("Gateways: PostgreSQL rotate failed:", e);
    } finally {
        try {
            await client.end();
        } catch (e) {
            console.error("Gateways: PostgreSQL connection closing failed:", e);
        }
    }

    sendJson(res, 200, {status:"ok",gateway_id:gatewayId,token: token,expires_at: expiresAt});
}


export async function authLogout(req: Req, res: Res, env: Env) {
    const user = await authUser(req,res,env);
    if (!user) return;

    try {
        await env.smart_system_identity
            .prepare("UPDATE UserSessions SET is_revoked = 1 WHERE token_hash = ?;")
            .bind(user.token_hash)
            .run();
    } catch (e) {
        console.error("Logout: Session revoke failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    sendJson(res, 200, {status:"ok"});
}


export async function authLogoutAll(req: Req, res: Res, env: Env) {
    const user = await authUser(req,res,env);
    if (!user) return;

    try {
        await env.smart_system_identity
            .prepare("UPDATE UserSessions SET is_revoked = 1 WHERE user_id = ?;")
            .bind(user.user_id)
            .run();
    } catch (e) {
        console.error("Logout: All sessions revoke failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    sendJson(res, 200, {status:"ok"});
}


export async function loginValidation(env: Env, input: unknown) {
    let tokenHash;

    try {
        if (typeof input !== "string") {
            throw new Error("401");
        }

        let tokenType: "user" | "hub";

        if (/^5bus_u_[0-9a-f]{64}$/.test(input)) {
            tokenType = "user";
        } else if (/^5bus_h_[0-9a-f]{64}$/.test(input)) {
            tokenType = "hub";
        } else {
            throw new Error("401");
        }

        tokenHash = await sha256hasher(input);

        let result;

        if (tokenType === "user") {
            // Joining Users makes account deactivation effective immediately for
            // existing sessions instead of waiting for the one hour expiry.
            result = await env.smart_system_identity
                .prepare("SELECT s.* FROM UserSessions s INNER JOIN Users u ON u.ID = s.user_id WHERE s.token_hash = ? AND u.is_active = 1 LIMIT 1;")
                .bind(tokenHash)
                .first();
        } else {
            // A hub token is only valid while its owner is active and the gateway
            // credential itself has not been explicitly revoked.
            result = await env.smart_system_identity
                .prepare("SELECT g.* FROM GatewayCredentials g INNER JOIN Users u ON u.ID = g.owner_user_id WHERE g.token_hash = ? AND u.is_active = 1 LIMIT 1;")
                .bind(tokenHash)
                .first();
        }

        if (!result) {
            throw new Error("401");
        }

        if (result.is_revoked === 1) {
            throw new Error("401");
        }

        if (tokenType === "hub" && result.is_active !== 1) {
            throw new Error("401");
        }

        // Date.parse() returns NaN for garbage. NaN <= now is false, which used
        // to make an unparseable expires_at fail open. Treat it as expired.
        const expiresAtMs = typeof result.expires_at === "string" ? Date.parse(result.expires_at) : NaN;

        if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
            // Do not flip is_revoked here: an expired hub must still be rotatable.
            throw new Error("401");
        }

        return result;

    } catch (e: any) {
        if (e?.message !== "401") {
            console.error("Token validation failed:", e);
            return {auth: "Internal server error"};
        }

        return {auth: "blocked"};
    }
}


export async function authRegister(req: Req, res: Res, env: Env) {
    let allowRegistration;

    try {
        allowRegistration = await env.SETTINGS.get("allow_registration");
    } catch (e) {
        console.error("Register: Settings lookup failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    if (allowRegistration !== "true") {
        sendJson(res, 423, {auth:"Register is disabled at this moment."});
        return;
    }

    let body;
    let data;
    try {
        body = await readBody(req);
        data = JSON.parse(body);
    } catch (e) {
        if ((e as { code?: string }).code === "BODY_TOO_LARGE") {
            sendJson(res, 413, {error: "Request body too large."});
            return;
        }

        console.error("Register: Request body parsing failed:", e);
        sendJson(res, 400, {auth: "Malformed request body."});
        return;
    }

    if (data === null || typeof data !== "object" || Array.isArray(data)) {
        sendJson(res, 400, {error: "Request body must be a JSON object."});
        return;
    }

    if (typeof data.username !== "string" || typeof data.password !== "string" || typeof data.activation_code !== "string") {
        sendJson(res, 400, {error: "Username, password and activation code must be strings."});
        return;
    }

    // Check the raw length before NFKC. Some compatibility characters expand
    // dramatically and would otherwise turn a small body into a huge string.
    if (data.username.length > MAX_USERNAME_LENGTH) {
        sendJson(res, 400, {error: "Invalid username."});
        return;
    }

    const username = data.username.normalize("NFKC");

    if (username.length > MAX_USERNAME_LENGTH || !USERNAME_FORMAT.test(username) || RESERVED_USERNAMES.has(username.toLowerCase())) {
        sendJson(res, 400, {error: "Invalid username."});
        return;
    }

    if (data.password.length < MIN_PASSWORD_LENGTH) {
        sendJson(res, 400, {error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`});
        return;
    }

    if (data.password.length > 255) {
        sendJson(res, 400, {error: "Password must not exceed 255 characters."});
        return;
    }

    if (data.password.trim().length === 0) {
        sendJson(res, 400, {error: "Password must not be blank."});
        return;
    }

    if (data.password.toLowerCase().includes(username.toLowerCase())) {
        sendJson(res, 400, {error: "Password must not contain the username."});
        return;
    }

    if (COMMON_PASSWORDS.has(data.password.toLowerCase())) {
        sendJson(res, 400, {error: "Password is too common."});
        return;
    }

    const activationCode = data.activation_code.trim().toUpperCase();

    if (data.activation_code.length > 255 || !ACTIVATION_CODE_FORMAT.test(activationCode)) {
        sendJson(res, 400, {error: "Invalid or already used activation code."});
        return;
    }

    // check the code first to block public username enumeration
    let activationCodeRow;
    try {
        activationCodeRow = await env.smart_system_identity
            .prepare("SELECT ID FROM ActivationCodes WHERE code COLLATE NOCASE = ? AND used_at IS NULL AND is_active = 1 LIMIT 1;")
            .bind(activationCode)
            .first();
    } catch (e) {
        console.error("Register: Activation code lookup failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    if (!activationCodeRow) {
        sendJson(res, 400, {error: "Invalid or already used activation code."});
        return;
    }

    let existingUser;
    try {
        existingUser = await env.smart_system_identity
            .prepare("SELECT ID FROM Users WHERE username = ? COLLATE NOCASE LIMIT 1;")
            .bind(username)
            .first();
    } catch (e) {
        console.error("Register: D1 username lookup failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    if (existingUser) {
        sendJson(res, 409, {error: "Username already exists."});
        return;
    }

    let passwordHash;
    try {
        passwordHash = await passhasher(data.password);
    } catch (e) {
        if (isScryptBusy(e)) {
            sendJson(res, 503, {error: "Server is busy. Try again shortly."}, {"Retry-After": "1"});
            return;
        }

        console.error("Register: Password hashing failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    const userId = crypto.randomUUID();

    // create the user and disable the code in one D1 transaction
    let registration;
    try {
        registration = await env.smart_system_identity.batch([
            env.smart_system_identity
                .prepare("INSERT INTO Users (ID, username, password_hash) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM ActivationCodes WHERE ID = ? AND code COLLATE NOCASE = ? AND used_at IS NULL AND is_active = 1);")
                .bind(userId, username, passwordHash, activationCodeRow.ID, activationCode),
            env.smart_system_identity
                .prepare("UPDATE ActivationCodes SET used_at = CURRENT_TIMESTAMP, is_active = 0 WHERE ID = ? AND code COLLATE NOCASE = ? AND used_at IS NULL AND is_active = 1;")
                .bind(activationCodeRow.ID, activationCode)
        ]);
    } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        if (/UNIQUE constraint failed/i.test(errorMessage)) { // includes the case-insensitive username index
            sendJson(res, 409, {error: "Username already exists."});
            return;
        }

        console.error("Register: User creation failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    const userCreated = registration?.[0]?.meta?.changes;
    const codeDisabled = registration?.[1]?.meta?.changes;

    if (userCreated === 0 && codeDisabled === 0) {
        sendJson(res, 400, {error: "Invalid or already used activation code."});
        return;
    }

    if (userCreated !== 1 || codeDisabled !== 1) {
        console.error("Register: D1 batch returned an unexpected result.");
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    sendJson(res, 200, {status: "ok", user_id: userId});
}


export function generateToken(type: "user" | "hub"): string {
    let prefix;

    if (type === "user") {
        prefix = "u";
    } else if (type === "hub") {
        prefix = "h";
    } else {
        throw new Error("Specified type does not exist. { user || hub }");
    }

    const randomBytes = crypto.getRandomValues(new Uint8Array(32));
    const result = Array.from(randomBytes)
        .map(byte => byte.toString(16).padStart(2, "0"))
        .join("");

    return `5bus_${prefix}_${result}`;
}
