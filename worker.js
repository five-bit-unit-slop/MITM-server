import http from "node:http";
import { env } from "cloudflare:workers";
import { httpServerHandler } from "cloudflare:node";
import { data_to_sql } from "./communication/recieve.js";
import { sql_to_data } from "./communication/send.js";
import { getInventory } from "./communication/inventory.js";
import { provisionDevice, updateDevice } from "./communication/provision.js";
import { deleteItem } from "./communication/delete.js";
import { authLoginApp, authLoginHub, authRegister } from "./local/auth.ts";
import { hyperdriveConnectionTest } from "./communication/health.ts"

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url ?? "/", "https://mitm.local");
        const path = url.pathname;

        if (path.includes("//") || path !== path.trim()) { //holy security patch ngl
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid request path." }));
            return;
        }

        if (path === "/health") {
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

        if (path === "/api/inventory") {
            if (req.method !== "GET") {
                res.writeHead(405, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error:"Wrong methode dipshit :)"}));
                return;
            } else {
                try {
                    await getInventory(req,res,env);
                    return;
                } catch {
                    res.writeHead(500, {"Content-Type": "application/json"});
                    res.end(JSON.stringify({error: "Internal server error"}));
                    return;
                };
            }
        }

        if (path === "/api/provision-device") {
            if (req.method !== "POST") {
                res.writeHead(405, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error:"Wrong methode dipshit :)"}));
                return;
            } else {
                try {
                    await provisionDevice(req,res,env);
                    return;
                } catch {
                    res.writeHead(500, {"Content-Type": "application/json"});
                    res.end(JSON.stringify({error: "Internal server error"}));
                    return;
                };
            }
        }

        if (path === "/api/update-device") {
            if (req.method !== "POST") {
                res.writeHead(405, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error:"Wrong methode dipshit :)"}));
                return;
            } else {
                try {
                    await updateDevice(req,res,env);
                    return;
                } catch {
                    res.writeHead(500, {"Content-Type": "application/json"});
                    res.end(JSON.stringify({error: "Internal server error"}));
                    return;
                };
            }
        }

        if (path === "/api/delete") {
            if (req.method !== "POST") {
                res.writeHead(405, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error:"Wrong methode dipshit :)"}));
                return;
            } else {
                try {
                    await deleteItem(req,res,env);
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

async function allow(env, request) {
    const clientIp = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const checks = [["GLOBAL_LIMIT", `ip:${clientIp}`]];

    for (const [binding, key] of checks) {
        const limiter = env[binding];

        if (!limiter) {
            console.error(`Rate limit binding ${binding} is unavailable.`);
            return null;
        }

        try {
            const { success } = await limiter.limit({ key });

            if (!success) {
                return false;
            }
        } catch (error) {
            console.error(`Rate limit binding ${binding} failed.`, error);
            return null;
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

function rateLimitUnavailable() {
    return new Response(JSON.stringify({ error: "Rate limiting is temporarily unavailable." }), {
        status: 503,
        headers: {
            "Content-Type": "application/json"
        }
    });
}

export default {
    async fetch(request, env, ctx) {
        const allowed = await allow(env, request);

        if (allowed === null) {
            return rateLimitUnavailable();
        }

        if (!allowed) {
            return tooManyRequests();
        }

        return nodeHandler.fetch(request, env, ctx);
    }
};