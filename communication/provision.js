import { Client } from "pg";
import { loginValidation } from "../local/auth.ts";
import { readBody } from "../local/readBody.ts";

export async function provisionDevice(req,res,env) {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Missing or invalid Authorization header."}));
        return;
    }

    const token = authHeader.slice(7);

    if (!/^5bus_[uh]_[0-9a-f]{64}$/.test(token)) {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Invalid bearer token."}));
        return;
    }

    const loginData = await loginValidation(env, token);

    if (loginData.auth === "blocked") {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Invalid bearer token."}));
        return;
    } else if (loginData.auth === "Internal server error") {
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    let reqData;
    try {
        reqData = JSON.parse(await readBody(req));
    } catch (e) {
        if (e?.code === "BODY_TOO_LARGE") {
            res.writeHead(413, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Request body too large."}));
            return;
        }

        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Failed to read request body."}));
        return;
    }

    if (typeof reqData?.device?.id !== "string" || reqData.device.id.length === 0 || typeof reqData.sensors !== "object" || reqData.sensors === null || Array.isArray(reqData.sensors)) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid request body."}));
        return;
    }

    for (const payload of Object.values(reqData.sensors)) {
        if (typeof payload?.sensor !== "string" || payload.sensor.length === 0 || typeof payload.type !== "string" || payload.type.length === 0 || typeof payload.unit !== "string" || payload.unit.length === 0) {
            res.writeHead(400, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Invalid sensor."}));
            return;
        }
    }

    let gatewayId;

    if (token.startsWith("5bus_u_")) { // user token mag alleen voor een eigen hub provisionen
        if (typeof reqData.gateway_id !== "string" || reqData.gateway_id.length === 0) {
            res.writeHead(400, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Invalid gateway id."}));
            return;
        }

        let credentials;
        try {
            credentials = await env.smart_system_identity
                .prepare("SELECT gateway_id FROM GatewayCredentials WHERE gateway_id = ? AND owner_user_id = ? AND is_active = 1 AND COALESCE(is_revoked, 0) = 0 LIMIT 1;")
                .bind(reqData.gateway_id, loginData.user_id)
                .first();
        } catch (e) {
            console.error("Provision: Gateway lookup failed:", e);
            res.writeHead(500, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Internal server error."}));
            return;
        }

        if (!credentials) {
            res.writeHead(403, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Gateway does not belong to this user."}));
            return;
        }

        gatewayId = credentials.gateway_id;
    } else {
        gatewayId = loginData.gateway_id;
    }

    const client = new Client({connectionString: env.HYPERDRIVE.connectionString});

    try {
        await client.connect();

        const gateway = await client.query(
            "SELECT id FROM gateways WHERE id = $1 AND is_active = TRUE",
            [gatewayId]
        );

        if (gateway.rows.length === 0) {
            res.writeHead(403, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Gateway is inactive or does not exist."}));
            return;
        }

        await client.query("BEGIN");

        const device = await client.query(
            "INSERT INTO devices (id, gateway_id, name) VALUES ($1, $2, $3) RETURNING id", // db heeft geen default voor id
            [crypto.randomUUID(), gatewayId, reqData.device.id]
        );

        const sensors = {};

        for (const payload of Object.values(reqData.sensors)) {
            const sensor = await client.query(
                "INSERT INTO sensors (id, device_id, name, sensor_type, unit) VALUES ($1, $2, $3, $4, $5) RETURNING id",
                [crypto.randomUUID(), device.rows[0].id, payload.sensor, payload.type, payload.unit]
            );

            sensors[payload.sensor] = sensor.rows[0].id;
        }

        await client.query("COMMIT");

        res.writeHead(200, {"Content-Type": "application/json"});
        res.end(JSON.stringify({status: "ok", device_id: device.rows[0].id, sensors}));
    } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        console.error("Provision:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Failed to provision device."}));
    } finally {
        await client.end();
    }
}

export async function updateDevice(req,res,env) {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Missing or invalid Authorization header."}));
        return;
    }

    const token = authHeader.slice(7);

    if (!/^5bus_[uh]_[0-9a-f]{64}$/.test(token)) { // user en hub mogen allebei updaten
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Invalid bearer token."}));
        return;
    }

    const loginData = await loginValidation(env, token);

    if (loginData.auth === "blocked") {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Invalid bearer token."}));
        return;
    } else if (loginData.auth === "Internal server error") {
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    let reqData;
    try {
        reqData = JSON.parse(await readBody(req));
    } catch (e) {
        if (e?.code === "BODY_TOO_LARGE") {
            res.writeHead(413, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Request body too large."}));
            return;
        }

        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Failed to read request body."}));
        return;
    }

    if (typeof reqData?.device?.id !== "string" || reqData.device.id.length === 0) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid device id."}));
        return;
    }

    if (reqData.device.name !== undefined && (typeof reqData.device.name !== "string" || reqData.device.name.length === 0)) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid device name."}));
        return;
    }

    if (reqData.device.is_active !== undefined && typeof reqData.device.is_active !== "boolean") {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid device is_active."}));
        return;
    }

    if (reqData.sensors !== undefined && (typeof reqData.sensors !== "object" || reqData.sensors === null || Array.isArray(reqData.sensors))) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid sensors."}));
        return;
    }

    if (reqData.sensors !== undefined) {
        for (const payload of Object.values(reqData.sensors)) {
            if (typeof payload?.sensor !== "string" || payload.sensor.length === 0 || typeof payload.type !== "string" || payload.type.length === 0 || typeof payload.unit !== "string" || payload.unit.length === 0 || (payload.is_active !== undefined && typeof payload.is_active !== "boolean")) {
                res.writeHead(400, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error: "Invalid sensor."}));
                return;
            }
        }
    }

    let gatewayId;

    if (token.startsWith("5bus_u_")) { // user token mag alleen voor een eigen hub updaten
        if (typeof reqData.gateway_id !== "string" || reqData.gateway_id.length === 0) {
            res.writeHead(400, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Invalid gateway id."}));
            return;
        }

        let credentials;
        try {
            credentials = await env.smart_system_identity
                .prepare("SELECT gateway_id FROM GatewayCredentials WHERE gateway_id = ? AND owner_user_id = ? AND is_active = 1 AND COALESCE(is_revoked, 0) = 0 LIMIT 1;")
                .bind(reqData.gateway_id, loginData.user_id)
                .first();
        } catch (e) {
            console.error("Device update: Gateway lookup failed:", e);
            res.writeHead(500, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Internal server error."}));
            return;
        }

        if (!credentials) {
            res.writeHead(403, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Gateway does not belong to this user."}));
            return;
        }

        gatewayId = credentials.gateway_id;
    } else {
        gatewayId = loginData.gateway_id;
    }

    const client = new Client({connectionString: env.HYPERDRIVE.connectionString});

    try {
        await client.connect();

        const gateway = await client.query(
            "SELECT id FROM gateways WHERE id = $1 AND is_active = TRUE",
            [gatewayId]
        );

        if (gateway.rows.length === 0) {
            res.writeHead(403, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Gateway is inactive or does not exist."}));
            return;
        }

        const device = await client.query(
            "SELECT id FROM devices WHERE name = $1 AND gateway_id = $2",
            [reqData.device.id, gatewayId]
        );

        if (device.rows.length === 0) {
            res.writeHead(404, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Device does not exist."}));
            return;
        }

        await client.query("BEGIN");

        await client.query(
            "UPDATE devices SET name = COALESCE($1, name), is_active = COALESCE($2, is_active) WHERE id = $3",
            [reqData.device.name ?? null, reqData.device.is_active ?? null, device.rows[0].id]
        );

        const sensors = {};

        for (const payload of Object.values(reqData.sensors ?? {})) {
            const existing = await client.query(
                "SELECT id FROM sensors WHERE device_id = $1 AND name = $2",
                [device.rows[0].id, payload.sensor]
            );

            let sensor;

            if (existing.rows.length > 0) {
                sensor = await client.query(
                    "UPDATE sensors SET sensor_type = $1, unit = $2, is_active = $3 WHERE id = $4 RETURNING id",
                    [payload.type, payload.unit, payload.is_active ?? true, existing.rows[0].id]
                );
            } else {
                sensor = await client.query(
                    "INSERT INTO sensors (id, device_id, name, sensor_type, unit, is_active) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
                    [crypto.randomUUID(), device.rows[0].id, payload.sensor, payload.type, payload.unit, payload.is_active ?? true]
                );
            }

            sensors[payload.sensor] = sensor.rows[0].id;
        }

        await client.query("COMMIT");

        res.writeHead(200, {"Content-Type": "application/json"});
        res.end(JSON.stringify({status: "ok", device_id: device.rows[0].id, sensors}));
    } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        console.error("Device update:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Failed to update device."}));
    } finally {
        await client.end();
    }
}
