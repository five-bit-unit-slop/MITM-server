import { readBody } from "../local/readBody";
import { passhasher, passverify, sha256hasher } from "../local/hasher.js";
import { Client } from "pg";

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

    let body;
    let data;
    try {
        body = await readBody(req);
        data = JSON.parse(body);
    } catch (error) {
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

    if (result_select_username.results.length === 0 || result_select_username.results[0].is_active === 0) {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Credentials invalid."}));
        return;
    }

    let pass_correct = false;
    try {
        pass_correct = await passverify(data.password, result_select_username.results[0].password_hash);
    } catch (error) {
        console.error("Login: Password verification failed:", error);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (pass_correct) {
        const token = generateToken("user");
        try {
            const tokenHash = await sha256hasher(token);
            const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

            await env.smart_system_identity
                .prepare("INSERT INTO UserSessions (ID, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)")
                .bind(crypto.randomUUID(), result_select_username.results[0].ID, tokenHash, expiresAt)
                .run();

            res.writeHead(200, {"Content-Type": "application/json"});
            res.end(JSON.stringify({status: "ok", token: token, expires_at: expiresAt}));
            return;
        } catch (error) {
            console.error("Login: Session creation failed:", error);
            res.writeHead(500, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Internal server error."}));
            return;
        }
    } else {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Credentials invalid."}));
        return;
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

    // Save gateway credentials
    try {
        await env.smart_system_identity
        .prepare("INSERT INTO GatewayCredentials (gateway_id, owner_user_id, token_hash) VALUES (?, ?, ?);")
        .bind(gatewayId, user.user_id, hubTokenHash)
        .run();
    } catch (e) {
        console.error("Login: Gateway registration failed:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Gateway registration failed."}));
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

    if (typeof data.username !== "string" || typeof data.password !== "string") {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Username and password must be strings."}));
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

    try {
        await env.smart_system_identity
            .prepare("INSERT INTO Users (ID, username, password_hash) VALUES (?, ?, ?);")
            .bind(userId, data.username, passwordHash)
            .run();
    } catch (e) {
        console.error("Register: User creation failed:", e);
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