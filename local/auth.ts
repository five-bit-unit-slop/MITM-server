import { readBody } from "../local/readBody";
import { passhasher, passverify, sha256hasher } from "../local/hasher.js";
import { Client } from "pg";

const MAX_GATEWAYS_PER_USER = 3;
const ACTIVATION_CODE_FORMAT = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/; //reggex for activation code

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

    let result_select_username;
    try {
        result_select_username = await env.smart_system_identity
            .prepare("SELECT * FROM Users WHERE Username = ?")
            .bind(data.username)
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

        await env.smart_system_identity
            .prepare("INSERT INTO UserSessions (ID, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)")
            .bind(crypto.randomUUID(), user.ID, tokenHash, expiresAt)
            .run();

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
            .prepare("INSERT INTO GatewayCredentials (gateway_id, owner_user_id, token_hash, is_active, is_revoked) SELECT ?, ?, ?, 1, 0 WHERE (SELECT COUNT(*) FROM GatewayCredentials WHERE owner_user_id = ? AND is_active = 1 AND COALESCE(is_revoked, 0) = 0) < ?;")
            .bind(gatewayId, user.user_id, hubTokenHash, user.user_id, MAX_GATEWAYS_PER_USER)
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
    res.end(JSON.stringify({
        status: "ok",
        gateway_id: gatewayId,
        token: token4Hub
    }));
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

    if (tokenType === "UserSessions" && new Date(result.expires_at) < new Date()) {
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

    if (data.username.length === 0 || data.password.length === 0) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Username and password cannot be empty."}));
        return;
    }

    if (data.username.length > 255 || data.password.length > 255) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Username and password must not exceed 255 characters."}));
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
            .prepare("SELECT ID FROM Users WHERE username = ? LIMIT 1;")
            .bind(data.username)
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
                .bind(userId, data.username, passwordHash, activationCodeRow.ID, activationCode),
            env.smart_system_identity
                .prepare("UPDATE ActivationCodes SET used_at = CURRENT_TIMESTAMP, is_active = 0 WHERE ID = ? AND code COLLATE NOCASE = ? AND used_at IS NULL AND is_active = 1;")
                .bind(activationCodeRow.ID, activationCode)
        ]);
    } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        if (/UNIQUE constraint failed:\s*Users\.username/i.test(errorMessage) || /users_username_unique/i.test(errorMessage)) {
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
    res.end(JSON.stringify({
        status: "ok",
        user_id: userId
    }));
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