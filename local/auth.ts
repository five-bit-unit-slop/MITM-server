import { readBody } from "../local/readBody";
import { passverify, sha256hasher } from "../local/hasher.js"

export async function authLoginApp(req,res,env) {
    const allowLogin = await env.SETTINGS.get("allow_login");
    if (allowLogin !== "true") {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth:"Login is disabled at this moment."}))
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
        res.end(JSON.stringify({error: "Credentials invalid."}))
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
            const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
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
        .prepare("SELECT user_id FROM UserSessions WHERE token_hash = ? AND expires_at > ? LIMIT 1;")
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

    // Return original token to hub
    res.writeHead(200, {"Content-Type": "application/json"});
    res.end(JSON.stringify({
        status: "ok",
        gateway_id: gatewayId,
        token: token4Hub
    }));
}

export async function authRegister(req,res,env) {
    const allowRegistration = await env.SETTINGS.get("allow_registration");
    if (allowRegistration === "true") {
        res.writeHead(200, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth:"ok"}));
        return;
    } else {
        res.writeHead(423, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth:"Register is disabled at this moment."}))
        return;
    }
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
