import http from "node:http";
import { env } from "cloudflare:workers";
import { httpServerHandler } from "cloudflare:node";
import { data_to_sql } from "./communication/recieve.js";
import { sql_to_data } from "./communication/send.js";
import {
    authLoginApp,
    authLoginHub,
    authRegister,
    authGatewayList,
    authGatewayRevoke,
    authGatewayRotate,
    authLogout,
    authLogoutAll,
    loginValidation,
    bearerToken
} from "./local/auth.ts";
import { hyperdriveConnectionTest } from "./communication/health.ts"

const BASE_ORIGIN = "https://mitm.local";
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const POST_ROUTES = new Set([
    "/auth/login/user",
    "/auth/login/hub",
    "/auth/register",
    "/auth/logout",
    "/auth/logout/all",
    "/auth/gateway/list",
    "/auth/gateway/revoke",
    "/auth/gateway/rotate",
    "/api/sensor-data",
    "/api/get-data"
]);
const JSON_BODY_ROUTES = new Set([
    "/auth/login/user",
    "/auth/register",
    "/auth/gateway/revoke",
    "/auth/gateway/rotate",
    "/api/sensor-data",
    "/api/get-data"
]);

function sendJson(res, status, body, extraHeaders = {}, head = false) {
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
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        ...extraHeaders
    });

    if (head) {
        res.end();
    } else {
        res.end(JSON.stringify(body));
    }
}

function methodNotAllowed(res, allow) {
    sendJson(res, 405, { error: "Method not allowed." }, { Allow: allow });
}

function hasJsonContentType(req) {
    const contentType = req.headers["content-type"];

    if (typeof contentType !== "string") {
        return false;
    }

    return contentType.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

// The Worker and the node:http server must agree on the path. Reject anything
// that WHATWG URL would reinterpret as an authority (//host, /\host) or that
// hides a separator behind percent encoding.
function parsePath(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.length === 0) {
        return null;
    }

    const rawPath = rawUrl.split("?", 1)[0];

    if (!rawPath.startsWith("/") || rawPath.startsWith("//")) {
        return null;
    }

    if (rawPath.includes("\\") || CONTROL_CHARS.test(rawPath)) {
        return null;
    }

    // Reject encoded separators and encoded control characters. The inner
    // node:http parser decodes once more, so a value like %0a would otherwise
    // reach logs or a second URL parse as a real newline.
    if (/%(2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(rawPath)) {
        return null;
    }

    let url;

    try {
        url = new URL(rawUrl, BASE_ORIGIN);
    } catch {
        return null;
    }

    if (url.origin !== BASE_ORIGIN) {
        return null;
    }

    if (url.pathname.startsWith("//") || url.pathname.includes("\\") || CONTROL_CHARS.test(url.pathname)) {
        return null;
    }

    return url.pathname;
}

function securityHeaders(response, pathname) {
    const headers = new Headers(response.headers);

    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");

    if (pathname === "/auth" || pathname.startsWith("/auth/") || pathname.startsWith("/api/") || pathname === "/health" || pathname === "/health/live") {
        headers.set("Cache-Control", "no-store");
    }

    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
    });
}

const server = http.createServer(async (req, res) => {
    try {
        const path = parsePath(req.url ?? "/");

        if (!path) {
            sendJson(res, 400, { error: "Invalid request path." });
            return;
        }

        if (path === "/health/live") { // cheap liveness check, no db
            if (req.method !== "GET" && req.method !== "HEAD") {
                methodNotAllowed(res, "GET, HEAD");
                return;
            }

            sendJson(res, 200, { status: "ok" }, {}, req.method === "HEAD");
            return;
        }

        if (path === "/health") { // db check is auth only now, and cached for 15s
            if (req.method !== "GET" && req.method !== "HEAD") {
                methodNotAllowed(res, "GET, HEAD");
                return;
            }

            const token = bearerToken(req);

            if (!token || !/^5bus_[uh]_[0-9a-f]{64}$/.test(token)) {
                sendJson(res, 401, { auth: "Missing or invalid Authorization header." }, {}, req.method === "HEAD");
                return;
            }

            const loginData = await loginValidation(env, token);

            if (loginData.auth === "blocked") {
                sendJson(res, 401, { auth: "Invalid bearer token." }, {}, req.method === "HEAD");
                return;
            }

            if (loginData.auth === "Internal server error") {
                sendJson(res, 500, { error: "Internal server error." }, {}, req.method === "HEAD");
                return;
            }

            sendJson(res, 200, { status: "ok", hyperdrive: await hyperdriveConnectionTest(env) }, {}, req.method === "HEAD");
            return;
        }

        if (POST_ROUTES.has(path)) {
            if (req.method !== "POST") {
                methodNotAllowed(res, "POST");
                return;
            }

            if (JSON_BODY_ROUTES.has(path) && !hasJsonContentType(req)) {
                sendJson(res, 415, { error: "Content-Type must be application/json." });
                return;
            }

            switch (path) {
                case "/auth/login/user":
                    await authLoginApp(req, res, env);
                    return;
                case "/auth/login/hub":
                    await authLoginHub(req, res, env);
                    return;
                case "/auth/register":
                    await authRegister(req, res, env);
                    return;
                case "/auth/logout":
                    await authLogout(req, res, env);
                    return;
                case "/auth/logout/all":
                    await authLogoutAll(req, res, env);
                    return;
                case "/auth/gateway/list":
                    await authGatewayList(req, res, env);
                    return;
                case "/auth/gateway/revoke":
                    await authGatewayRevoke(req, res, env);
                    return;
                case "/auth/gateway/rotate":
                    await authGatewayRotate(req, res, env);
                    return;
                case "/api/sensor-data":
                    try {
                        await data_to_sql(req, res, env);
                    } catch (error) {
                        console.error("Sensor receiving route failed:", error);

                        if (!res.headersSent) {
                            sendJson(res, 500, { error: "Internal server error." });
                        } else {
                            res.end();
                        }
                    }
                    return;
                case "/api/get-data":
                    try {
                        await sql_to_data(req, res, env);
                    } catch (error) {
                        console.error("Sensor reading route failed:", error);

                        if (!res.headersSent) {
                            sendJson(res, 500, { error: "Internal server error." });
                        } else {
                            res.end();
                        }
                    }
                    return;
                default:
                    sendJson(res, 404, { error: "Not found." });
                    return;
            }
        }

        // Route names are intentionally not disclosed.
        if (path === "/auth" || path === "/legacy" || path.startsWith("/legacy/")) {
            sendJson(res, 404, { error: "Not found." });
            return;
        }

        sendJson(res, 404, { error: "Not found." });
    } catch (error) {
        console.error("Unhandled request error:", error);

        if (!res.headersSent) {
            sendJson(res, 500, { error: "Internal server error." });
        } else {
            res.end();
        }
    }
});

const nodeHandler = httpServerHandler(server);

// Rate limiting: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
const RATE_LIMITS = new Map([
    ["/auth/login/user", { ip: "AUTH_LIMIT", token: "AUTH_LIMIT", failClosed: true }],
    ["/auth/login/hub", { ip: "AUTH_LIMIT", token: "AUTH_LIMIT", failClosed: true }],
    ["/auth/register", { ip: "AUTH_LIMIT", failClosed: true }],
    ["/auth/logout", { ip: "AUTH_LIMIT", token: "AUTH_LIMIT", failClosed: true }],
    ["/auth/logout/all", { ip: "AUTH_LIMIT", token: "AUTH_LIMIT", failClosed: true }],
    ["/auth/gateway/list", { ip: "AUTH_LIMIT", token: "AUTH_LIMIT", failClosed: true }],
    ["/auth/gateway/revoke", { ip: "AUTH_LIMIT", token: "AUTH_LIMIT", failClosed: true }],
    ["/auth/gateway/rotate", { ip: "AUTH_LIMIT", token: "AUTH_LIMIT", failClosed: true }],
    ["/api/sensor-data", { ip: "API_LIMIT", token: "API_LIMIT" }],
    ["/api/get-data", { ip: "API_LIMIT", token: "API_LIMIT" }],
    ["/health", { ip: "API_LIMIT", token: "API_LIMIT" }],
    ["/health/live", { ip: "API_LIMIT" }]
]);

function normalizeIp(value) {
    if (typeof value !== "string" || value.trim().length === 0) {
        return "unknown";
    }

    let ip = value.trim().toLowerCase();

    const zoneIndex = ip.indexOf("%");

    if (zoneIndex !== -1) {
        ip = ip.slice(0, zoneIndex);
    }

    if (!ip.includes(":")) {
        return ip;
    }

    // IPv4-mapped IPv6 address: bucket by the embedded IPv4 address.
    if (ip.startsWith("::ffff:") && ip.includes(".")) {
        return ip.slice(7);
    }

    // A single residential IPv6 allocation is usually a /64. Bucket by that
    // prefix so rotating the host bits does not create a fresh rate limit key.
    const halves = ip.split("::");

    if (halves.length > 2) {
        return ip;
    }

    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    const missing = 8 - head.length - tail.length;

    if (missing < 0) {
        return ip;
    }

    const parts = [...head, ...Array(missing).fill("0"), ...tail];

    return parts.slice(0, 4).map((part) => part.replace(/^0+/, "") || "0").join(":");
}

async function tokenKey(request) {
    const authHeader = request.headers.get("Authorization");

    if (!authHeader || !/^Bearer\s+/i.test(authHeader)) {
        return null;
    }

    const token = authHeader.replace(/^Bearer\s+/i, "");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));

    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function allow(env, pathname, request, rules) {
    const clientIp = normalizeIp(
        request.headers.get("CF-Connecting-IP")
        ?? request.headers.get("X-Real-IP")
        ?? request.headers.get("X-Forwarded-For")?.split(",")[0]
    );
    const checks = [[rules.ip, `ip:${clientIp}:${pathname}`]];

    if (rules.token) {
        const token = await tokenKey(request);

        if (token) {
            checks.push([rules.token, `token:${token}:${pathname}`]);
        }
    }

    for (const [binding, key] of checks) {
        const limiter = env[binding];

        if (!limiter) {
            console.error(`Rate limit binding ${binding} is unavailable.`);
            continue;
        }

        try {
            const { success } = await limiter.limit({ key });

            if (!success) {
                return false;
            }
        } catch (error) {
            console.error(`Rate limit binding ${binding} failed.`, error);

            if (rules.failClosed) {
                return false;
            }
        }
    }

    return true;
}

function errorResponse(status, body, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "X-Frame-Options": "DENY",
            "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
            ...extraHeaders
        }
    });
}

function tooManyRequests() {
    return errorResponse(429, { error: "Too many requests. Try again later." }, { "Retry-After": "60" });
}

function invalidPath() {
    return errorResponse(400, { error: "Invalid request path." });
}

function internalError() {
    return errorResponse(500, { error: "Internal server error." });
}

export default {
    async fetch(request, env, ctx) {
        let pathname;

        try {
            pathname = parsePath(new URL(request.url).pathname);
        } catch {
            return invalidPath();
        }

        if (!pathname) {
            return invalidPath();
        }

        // Unknown routes still get a basic IP budget instead of being free.
        const rules = RATE_LIMITS.get(pathname) ?? { ip: "API_LIMIT" };

        if (!(await allow(env, pathname, request, rules))) {
            return tooManyRequests();
        }

        let response;

        try {
            response = await nodeHandler.fetch(request, env, ctx);
        } catch (error) {
            console.error("Worker request handler failed:", error);
            return internalError();
        }

        return securityHeaders(response, pathname);
    },

    async scheduled(controller, env, ctx) { // purge expired sessions every night
        const now = new Date().toISOString();

        try {
            await env.smart_system_identity
                .prepare("DELETE FROM UserSessions WHERE expires_at <= ? OR is_revoked = 1;")
                .bind(now)
                .run();
        } catch (e) {
            console.error("Cron: session cleanup failed:", e);
        }

        // GatewayCredentials rows are deliberately not deleted here. They are the
        // only place that records who owns a gateway, and the PostgreSQL data is
        // never deleted by this Worker. Expired tokens are rejected on use, so
        // removing the ownership row would orphan historical sensor data.
    }
};
