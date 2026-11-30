import { Client } from "pg";
import { loginValidation } from "../local/Auth.ts"
import { readBody } from "../local/readBody.ts";

export async function data_to_sql(req, res, env) {
    const allowSensorReceiving = await env.SETTINGS.get("allow_sensor_receiving");
    if (allowSensorReceiving !== "true") {
        res.writeHead(423, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Sending data is disabled at this moment." }));
        return;
    };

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
    };

    const loginData = await loginValidation(env,authHeader)
    if (loginData.auth === "blocked") {
        res.writeHead(401, {"Content-Type":"application/json"});
        res.end(JSON.stringify({auth: "Invalid bearer token."}));
        return;
    } else if (loginData.auth === "Internal server error") {
        res.writeHead(500, {"Content-Type":"application/json"});
        res.end(JSON.stringify({error: "Internal server error."}))
        return;
    }
    let reqData;
    try{
    reqData = JSON.parse(readBody(env))
    } catch (e) {
        console.error(e);
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Failed to read request body."}));
        return;
    };

    try {
        const itterations = Object.keys(reqData.payloads).length
    } catch (e) {
        console.log(e);
        res.writeHead();
        res.end();
        return;
    }
    }
