import { readBody } from "../local/readBody";
import { passhasher, passverify, sha256hasher } from "../local/hasher.js";
import { Client } from "pg";

const MAX_GATEWAYS_PER_USER = 3;
const GATEWAY_LIFETIME_DAYS = 30; // rotate after 30 days, purge cron cleans the rest
const MAX_SESSIONS_PER_USER = 5; // oldest sessions get revoked
const MIN_PASSWORD_LENGTH = 10;
const ACTIVATION_CODE_FORMAT = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/; //reggex for activation code
const USERNAME_FORMAT = /^[a-zA-Z0-9_.-]{3,32}$/; // no spaces or weird shit
const RESERVED_USERNAMES = new Set(["admin", "administrator", "root", "sysadmin", "system", "support", "help", "moderator", "mod", "owner", "staff", "security", "info", "contact", "webmaster", "postmaster", "hostmaster", "test", "guest", "user", "api", "www", "mail", "null", "undefined"]); // admin and other hot names
const COMMON_PASSWORDS = new Set(["password", "password1", "password123", "12345678", "123456789", "1234567890", "qwerty123", "qwertyuiop", "letmein", "welcome", "admin123", "iloveyou", "monkey", "dragon", "football", "baseball", "abc123", "111111", "000000", "changeme"]); // top 20 shit passwords

export async function authLoginApp(req,res,env) {
    let allowLogin;

    try {
        allowLogin = await env.SETTINGS.get("allow_login");
    } catch (error) {
        console.error("Login: Settings lookup failed:", error);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (allowLogin !== "true") {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth:"Login is disabled at this moment."}));
        return;
    }

    // Cloudflare secret used for the dummy hash timing fix, so fuck you who tries to get ahold of this password :D
    if (typeof env.DUMMY_PASSWORD_HASH !== "string" || env.DUMMY_PASSWORD_HASH.length === 0) {
        console.error("Login: DUMMY_PASSWORD_HASH is not configured.");
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    let body;
    let data;
    try {
        body = await readBody(req);
        data = JSON.parse(body);
    } catch (error) {
        if ((error as { code?: string }).code === "BODY_TOO_LARGE") {
            res.writeHead(413, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Request body too large."}));
            return;
        }

        console.error("Login: Request body parsing failed:", error);
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Malformed request body."}));
        return;
    }

    if (data === null || typeof data !== "object" || Array.isArray(data)) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Request body must be a JSON object."}));
        return;
    }

    if (typeof data.username !== "string" || typeof data.password !== "string") {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Username and password must be strings."}));
        return;
    }

    if (data.username.length > 255 || data.password.length > 255) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Username and password must not exceed 255 characters."}));
        return;
    }

    const username = data.username.normalize("NFKC");

    let result_select_username;
    try {
        result_select_username = await env.smart_system_identity
            .prepare("SELECT * FROM Users WHERE username = ? COLLATE NOCASE")
            .bind(username)
            .run();
    } catch (error) {
        console.error("Login: D1 username lookup failed:", error);
        res.writeHead(500, {"Content-type": "application/json"});
        res.end(JSON.stringify({error:"Internal server error."}));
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
        console.error("Login: Password verification failed:", error);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (!userIsActive || !pass_correct) {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Credentials invalid."}));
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

        res.writeHead(200, {"Content-Type": "application/json"});
        res.end(JSON.stringify({status: "ok", token: token, expires_at: expiresAt}));
    } catch (error) {
        console.error("Login: Session creation failed:", error);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
    }
};


export async function authLoginHub(req,res,env) {
    let allowLogin;

    try {
        allowLogin = await env.SETTINGS.get("allow_login");
    } catch (e) {
        console.error("Login: Settings lookup failed:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (allowLogin !== "true") {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Login is disabled at this moment."}));
        return;
    }

    // Validate bearer token
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Missing or invalid Authorization header."}));
        return;
    }

    const token = authHeader.slice(7);

    if (!/^5bus_u_[0-9a-f]{64}$/.test(token)) {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Invalid bearer token."}));
        return;
    }

    // Hash and validate user session
    let tokenHash;
    let user;

    try {
        tokenHash = await sha256hasher(token);

        user = await env.smart_system_identity
        .prepare("SELECT user_id FROM UserSessions WHERE token_hash = ? AND expires_at > ? AND is_revoked = 0 LIMIT 1;")
        .bind(tokenHash, new Date().toISOString())
        .first();
    } catch (e) {
        console.error("Login: Session lookup failed:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (!user) {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Invalid, expired or revoked user session."}));
        return;
    }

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
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    // count and insert in one query so concurrent requests cannot pass 3
    let gatewayInsert;
    try {
        gatewayInsert = await env.smart_system_identity
            .prepare("INSERT INTO GatewayCredentials (gateway_id, owner_user_id, token_hash, is_active, is_revoked, expires_at) SELECT ?, ?, ?, 1, 0, ? WHERE (SELECT COUNT(*) FROM GatewayCredentials WHERE owner_user_id = ? AND is_active = 1 AND COALESCE(is_revoked, 0) = 0 AND (expires_at IS NULL OR expires_at > ?)) < ?;")
            .bind(gatewayId, user.user_id, hubTokenHash, expiresAt, user.user_id, new Date().toISOString(), MAX_GATEWAYS_PER_USER)
            .run();
    } catch (e) {
        console.error("Login: Gateway registration failed:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Gateway registration failed."}));
        return;
    }

    if (gatewayInsert.meta.changes === 0) {
        res.writeHead(403, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: `Hub limit reached (max ${MAX_GATEWAYS_PER_USER} active hubs per user).`}));
        return;
    }

    // Save matching gateway in TiDB
    let client;
    let tidbError = false;

    try {
        client = new Client({
            connectionString: env.HYPERDRIVE.connectionString
        });

        await client.connect();

        await client.query(
            "INSERT INTO gateways (id, name, hash) VALUES ($1, $2, $3);",
            [gatewayId, "DMZ Gateway", hubTokenHash]
        );

    } catch (e) {
        console.error("Login: TiDB gateway registration failed:", e);
        tidbError = true;

    } finally {
        if (client) {
            try {
                await client.end();
            } catch (e) {
                console.error("Login: TiDB connection closing failed:", e);
            }
        }
    }

    // Remove D1 credentials if TiDB registration failed
    if (tidbError) {
        try {
            await env.smart_system_identity
            .prepare("DELETE FROM GatewayCredentials WHERE gateway_id = ? AND token_hash = ?;")
            .bind(gatewayId, hubTokenHash)
            .run();
        } catch (e) {
            console.error("Login: Gateway credential cleanup failed:", e);
        }

        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Gateway registration failed."}));
        return;
    }

    // Return original token to hub
    res.writeHead(200, {"Content-Type": "application/json"});
    res.end(JSON.stringify({status:"ok",gateway_id:gatewayId,token: token4Hub,expires_at: expiresAt}));
}


async function authUser(req,res,env) {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Missing or invalid Authorization header."}));
        return null;
    }

    const token = authHeader.slice(7);

    if (!/^5bus_u_[0-9a-f]{64}$/.test(token)) {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Invalid bearer token."}));
        return null;
    }

    const loginData = await loginValidation(env, token);

    if (loginData.auth === "blocked") {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Invalid bearer token."}));
        return null;
    }

    if (loginData.auth === "Internal server error") {
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return null;
    }

    return loginData;
}


async function readGatewayId(req,res) {
    let data;
    try {
        data = JSON.parse(await readBody(req));
    } catch (e) {
        if ((e as { code?: string }).code === "BODY_TOO_LARGE") {
            res.writeHead(413, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Request body too large."}));
            return null;
        }

        console.error("Gateway: Request body parsing failed:", e);
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Malformed request body."}));
        return null;
    }

    if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.gateway_id !== "string" || data.gateway_id.length === 0) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid gateway_id."}));
        return null;
    }

    return data.gateway_id;
}


export async function authGatewayList(req,res,env) {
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
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    res.writeHead(200, {"Content-Type": "application/json"});
    res.end(JSON.stringify({status:"ok",gateways: gateways.results}));
}


export async function authGatewayRevoke(req,res,env) {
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
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (revoked.meta.changes === 0) {
        res.writeHead(404, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Gateway does not exist."}));
        return;
    }

    const client = new Client({connectionString: env.HYPERDRIVE.connectionString}); // TiDB revoke is best effort, the D1 token is already dead
    try {
        await client.connect();
        await client.query("UPDATE gateways SET is_active = FALSE WHERE id = $1", [gatewayId]);
    } catch (e) {
        console.error("Gateways: TiDB revoke failed:", e);
    } finally {
        try {
            await client.end();
        } catch (e) {
            console.error("Gateways: TiDB connection closing failed:", e);
        }
    }

    res.writeHead(200, {"Content-Type": "application/json"});
    res.end(JSON.stringify({status:"ok",gateway_id:gatewayId}));
}


export async function authGatewayRotate(req,res,env) {
    const user = await authUser(req,res,env);
    if (!user) return;

    const gatewayId = await readGatewayId(req,res);
    if (!gatewayId) return;

    const token = generateToken("hub");
    const tokenHash = await sha256hasher(token);
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + GATEWAY_LIFETIME_DAYS * 24 * 60 * 60 * 1000).toISOString();

    // rotating an expired gateway must still respect the 3 active gateway cap
    let rotated;
    try {
        rotated = await env.smart_system_identity
            .prepare("UPDATE GatewayCredentials SET token_hash = ?, expires_at = ? WHERE gateway_id = ? AND owner_user_id = ? AND is_active = 1 AND is_revoked = 0 AND ((expires_at IS NOT NULL AND expires_at > ?) OR (SELECT COUNT(*) FROM GatewayCredentials WHERE owner_user_id = ? AND gateway_id <> ? AND is_active = 1 AND COALESCE(is_revoked, 0) = 0 AND (expires_at IS NULL OR expires_at > ?)) < ?);")
            .bind(tokenHash, expiresAt, gatewayId, user.user_id, now, user.user_id, gatewayId, now, MAX_GATEWAYS_PER_USER)
            .run();
    } catch (e) {
        console.error("Gateways: Rotate failed:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (rotated.meta.changes === 0) {
        let existing;
        try {
            existing = await env.smart_system_identity
                .prepare("SELECT gateway_id FROM GatewayCredentials WHERE gateway_id = ? AND owner_user_id = ? AND is_active = 1 AND is_revoked = 0;")
                .bind(gatewayId, user.user_id)
                .first();
        } catch (e) {
            console.error("Gateways: Rotate lookup failed:", e);
            res.writeHead(500, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Internal server error."}));
            return;
        }

        if (existing) {
            res.writeHead(409, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: `Hub limit reached (max ${MAX_GATEWAYS_PER_USER} active hubs per user).`}));
        } else {
            res.writeHead(404, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Gateway does not exist."}));
        }
        return;
    }

    const client = new Client({connectionString: env.HYPERDRIVE.connectionString}); // keep TiDB hash in sync, but dont fail rotation if TiDB is down
    try {
        await client.connect();
        await client.query("UPDATE gateways SET hash = $1 WHERE id = $2", [tokenHash, gatewayId]);
    } catch (e) {
        console.error("Gateways: TiDB rotate failed:", e);
    } finally {
        try {
            await client.end();
        } catch (e) {
            console.error("Gateways: TiDB connection closing failed:", e);
        }
    }

    res.writeHead(200, {"Content-Type": "application/json"});
    res.end(JSON.stringify({status:"ok",gateway_id:gatewayId,token: token,expires_at: expiresAt}));
}


export async function loginValidation(env,input) {
    let tokenType;
    let tokenHash;
    try {
    if (typeof(input) !== "string") {
        throw new Error("401");
    }

    if (input.startsWith("5bus_u_")) {
        tokenType = "UserSessions";
        tokenHash = await sha256hasher(input);
    } else if (input.startsWith("5bus_h_")) {
        tokenType = "GatewayCredentials";
        tokenHash = await sha256hasher(input);
    } else {
        throw new Error("401");
    }

    const result = await env.smart_system_identity // D1
        .prepare(`SELECT * FROM ${tokenType} WHERE token_hash = ?;`) //no sql injection because the client cannot modify tokenType
        .bind(tokenHash)
        .first();

    if (!result) {
        throw new Error("401");
    }

    if (result.is_revoked === 1) {
        throw new Error("401");
    }

    if (tokenType === "GatewayCredentials" && result.is_active !== 1) {
        throw new Error("401");
    }

    if (!result.expires_at || new Date(result.expires_at) < new Date()) { // null expiry comes from the old worker, treat it as dead
        await env.smart_system_identity
        .prepare(`UPDATE ${tokenType} SET is_revoked = 1 WHERE token_hash = ?;`) //same here
        .bind(tokenHash)
        .run();

        throw new Error("401");
    }

    return result;

    } catch (e: any) { //fuck that typescript error
        console.log(e);

        if (e.message === "401") {
            return {auth: "blocked"};
        } else {
            return {auth: "Internal server error"};
        }
    }
}


export async function authRegister(req,res,env) {
    let allowRegistration;

    try {
        allowRegistration = await env.SETTINGS.get("allow_registration");
    } catch (e) {
        console.error("Register: Settings lookup failed:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (allowRegistration !== "true") {
        res.writeHead(423, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth:"Register is disabled at this moment."}));
        return;
    }

    let body;
    let data;
    try {
        body = await readBody(req);
        data = JSON.parse(body);
    } catch (e) {
        if ((e as { code?: string }).code === "BODY_TOO_LARGE") {
            res.writeHead(413, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Request body too large."}));
            return;
        }

        console.error("Register: Request body parsing failed:", e);
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Malformed request body."}));
        return;
    }

    if (data === null || typeof data !== "object" || Array.isArray(data)) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Request body must be a JSON object."}));
        return;
    }

    if (typeof data.username !== "string" || typeof data.password !== "string" || typeof data.activation_code !== "string") {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Username, password and activation code must be strings."}));
        return;
    }

    const username = data.username.normalize("NFKC");

    if (!USERNAME_FORMAT.test(username) || RESERVED_USERNAMES.has(username.toLowerCase())) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid username."}));
        return;
    }

    if (data.password.length < MIN_PASSWORD_LENGTH) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`}));
        return;
    }

    if (data.password.length > 255) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Password must not exceed 255 characters."}));
        return;
    }

    if (COMMON_PASSWORDS.has(data.password.toLowerCase())) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Password is too common."}));
        return;
    }

    const activationCode = data.activation_code.trim().toUpperCase();

    if (data.activation_code.length > 255 || !ACTIVATION_CODE_FORMAT.test(activationCode)) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid or already used activation code."}));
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
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (!activationCodeRow) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid or already used activation code."}));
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
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (existingUser) {
        res.writeHead(409, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Username already exists."}));
        return;
    }

    let passwordHash;
    try {
        passwordHash = await passhasher(data.password);
    } catch (e) {
        console.error("Register: Password hashing failed:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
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
            res.writeHead(409, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Username already exists."}));
            return;
        }

        console.error("Register: User creation failed:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    const userCreated = registration?.[0]?.meta?.changes;
    const codeDisabled = registration?.[1]?.meta?.changes;

    if (userCreated === 0 && codeDisabled === 0) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid or already used activation code."}));
        return;
    }

    if (userCreated !== 1 || codeDisabled !== 1) {
        console.error("Register: D1 batch returned an unexpected result.");
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    res.writeHead(200, {"Content-Type": "application/json"});
    res.end(JSON.stringify({status: "ok", user_id: userId}));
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