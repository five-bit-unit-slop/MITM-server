import http from "node:http";
import { env } from "cloudflare:workers";
import { httpServerHandler } from "cloudflare:node";
import { data_to_sql } from "./communication/recieve.js";
import { sql_to_data } from "./communication/send.js";
import { authLoginApp, authLoginHub, authRegister, authGatewayList, authGatewayRevoke, authGatewayRotate, loginValidation } from "./local/auth.ts";
import { hyperdriveConnectionTest } from "./communication/health.ts"

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url ?? "/", "https://mitm.local");
        const path = url.pathname;

        if (path === "/health/live") { // cheap liveness check, no db
            if (req.method !== "GET" && req.method !== "HEAD") {
                res.writeHead(405, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "Wrong methode you dumb fuck XD" }));
                return;
            }

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "ok" }));
            return;
        }

        if (path === "/health") { // db check is auth only now, and cached for 15s
            if (req.method !== "GET" && req.method !== "HEAD") {
                res.writeHead(405, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "Wrong methode you dumb fuck XD" }));
                return;
            }

            const authHeader = req.headers.authorization;

            if (!authHeader || !authHeader.startsWith("Bearer ")) {
                res.writeHead(401, {"Content-Type": "application/json"});
                res.end(JSON.stringify({auth: "Missing or invalid Authorization header."}));
                return;
            }

            const loginData = await loginValidation(env, authHeader.slice(7));

            if (loginData.auth === "blocked") {
                res.writeHead(401, {"Content-Type": "application/json"});
                res.end(JSON.stringify({auth: "Invalid bearer token."}));
                return;
            }

            if (loginData.auth === "Internal server error") {
                res.writeHead(500, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error: "Internal server error."}));
                return;
            }

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "ok", hyperdrive: await hyperdriveConnectionTest(env) }));
            return;
        }

        if (path === "/auth/login/user") {
            if (req.method !== "POST") {
                res.writeHead(405, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "Wrong methode you dumb fuck XD" }));
                return;
            } else {
                await authLoginApp(req,res,env);
                return;
            }

        } else if (path === "/auth/login/hub") {
            if (req.method !== "POST") {
                res.writeHead(405, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "Wrong methode you dumb fuck XD" }));
                return;
            } else {
                await authLoginHub(req,res,env);
                return;
            }

        } else if (path === "/auth/register") {
            if (req.method !== "POST") {
                res.writeHead(405, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "Wrong methode you dumb fuck XD" }));
                return;
            } else {
                await authRegister(req,res,env);
                return;
            };
        } else if (path === "/auth/gateway/list") {
            if (req.method !== "POST") {
                res.writeHead(405, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "Wrong methode you dumb fuck XD" }));
                return;
            } else {
                await authGatewayList(req,res,env);
                return;
            };
        } else if (path === "/auth/gateway/revoke") {
            if (req.method !== "POST") {
                res.writeHead(405, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "Wrong methode you dumb fuck XD" }));
                return;
            } else {
                await authGatewayRevoke(req,res,env);
                return;
            };
        } else if (path === "/auth/gateway/rotate") {
            if (req.method !== "POST") {
                res.writeHead(405, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "Wrong methode you dumb fuck XD" }));
                return;
            } else {
                await authGatewayRotate(req,res,env);
                return;
            };
        } else if (path === "/auth") {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Expected /auth/login/user, /auth/login/hub or /auth/register." }));
            return;
        }

        if (path === "/api/sensor-data") {
            if (req.method !== "POST") {
                res.writeHead(405, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error:"Wrong methode dipshit :)"}));
                return;
            } else {
                try {
                    await data_to_sql(req,res,env);
                    return;
                } catch {
                    res.writeHead(500, {"Content-Type": "application/json"});
                    res.end(JSON.stringify({error: "Internal server error"}));
                    return;
                };
            }
        }

        if (path === "/api/get-data") {
            if (req.method !== "POST") {
                res.writeHead(405, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error:"Wrong methode dipshit :)"}));
                return;
            } else {
                try {
                    await sql_to_data(req,res,env);
                    return;
                } catch {
                    res.writeHead(500, {"Content-Type": "application/json"});
                    res.end(JSON.stringify({error: "Internal server error"}));
                    return;
                };
            }
        }

        //legacy stuff
        if (path.startsWith("/legacy/") || path === "/legacy") {
            res.writeHead(404, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "This endpoint has been deprecated and is no longer available."}));
            return;
        }


        const error404 = { error: `uh, ${path} doesnt exist.` };
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify(error404));

    } catch (error) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal server error, but we wont say what went wrong :)" }));
    }
});

const nodeHandler = httpServerHandler(server);

// Rate limiting: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
const RATE_LIMITS = new Map([
    ["/auth/login/user", { ip: "AUTH_LIMIT" }],
    ["/auth/login/hub", { ip: "AUTH_LIMIT" }],
    ["/auth/register", { ip: "AUTH_LIMIT" }],
    ["/auth/gateway/list", { ip: "AUTH_LIMIT" }],
    ["/auth/gateway/revoke", { ip: "AUTH_LIMIT" }],
    ["/auth/gateway/rotate", { ip: "AUTH_LIMIT" }],
    ["/api/sensor-data", { ip: "API_LIMIT", token: "API_LIMIT" }],
    ["/api/get-data", { ip: "API_LIMIT", token: "API_LIMIT" }],
    ["/health", { ip: "API_LIMIT", token: "API_LIMIT" }],
    ["/health/live", { ip: "API_LIMIT" }]
]);

async function tokenKey(request) {
    const authHeader = request.headers.get("Authorization");

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return null;
    }

    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(authHeader.slice(7)));

    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function allow(env, pathname, request, rules) {
    const clientIp = request.headers.get("CF-Connecting-IP") ?? "unknown";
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
        }
    }

    return true;
}

function tooManyRequests() {
    return new Response(JSON.stringify({ error: "Too many requests. Try again later." }), {
        status: 429,
        headers: {
            "Content-Type": "application/json",
            "Retry-After": "60"
        }
    });
}

export default {
    async fetch(request, env, ctx) {
        const { pathname } = new URL(request.url);
        const rules = RATE_LIMITS.get(pathname);

        if (rules && !(await allow(env, pathname, request, rules))) {
            return tooManyRequests();
        }

        return nodeHandler.fetch(request, env, ctx);
    },

    async scheduled(controller, env, ctx) { // purge expired sessions and gateway tokens every night
        const now = new Date().toISOString();

        try {
            await env.smart_system_identity.batch([
                env.smart_system_identity
                    .prepare("DELETE FROM UserSessions WHERE expires_at <= ? OR is_revoked = 1;")
                    .bind(now),
                env.smart_system_identity
                    .prepare("DELETE FROM GatewayCredentials WHERE expires_at IS NOT NULL AND expires_at <= ?;")
                    .bind(now)
            ]);
        } catch (e) {
            console.error("Cron: cleanup failed:", e);
        }
    }
};