import http from "node:http";
import { env } from "cloudflare:workers";
import { httpServerHandler } from "cloudflare:node";
import { data_to_sql } from "./communication/recieve.js";
import { sql_to_data } from "./communication/send.js";
import { authLoginApp, authLoginHub, authRegister } from "./local/auth.ts";
import { hyperdriveConnectionTest } from "./communication/health.ts"

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url ?? "/", "https://mitm.local");
        const path = url.pathname;

        if (path === "/health") { // later uitbreiden naar testen verbinding met sql function
            if (req.method !== "GET") {
                res.writeHead(405, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "Wrong methode you dumb fuck XD" }));
                return;
            } else {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "ok", hyperdrive: await hyperdriveConnectionTest(env) }));
                return;
            }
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
const AUTH_RATE_LIMIT_PATHS = new Set([
    "/auth/login/user",
    "/auth/login/hub",
    "/auth/register"
]);

export default {
    async fetch(request, env, ctx) {
        const { pathname } = new URL(request.url);

        if (AUTH_RATE_LIMIT_PATHS.has(pathname)) {
            const clientIp = request.headers.get("CF-Connecting-IP") ?? "unknown";
            const { success } = await env.AUTH_LIMIT.limit({ key: `${clientIp}:${pathname}` });

            if (!success) {
                return new Response(JSON.stringify({ error: "Too many requests. Try again later." }), {
                    status: 429,
                    headers: {
                        "Content-Type": "application/json",
                        "Retry-After": "60"
                    }
                });
            }
        }

        return nodeHandler.fetch(request, env, ctx);
    }
};