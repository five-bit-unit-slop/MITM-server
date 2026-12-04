import { Client } from "pg";
import { loginValidation } from "../local/auth.ts";
import { readBody } from "../local/readBody.ts";

export async function sql_to_data(req, res, env) {
    const allowSensorReading = await env.SETTINGS.get("allow_sensor_reading");
    if (allowSensorReading !== "true") {
        res.writeHead(423, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Reading data is disabled at this moment." }));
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

        console.error(e);
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Failed to read request body."}));
        return;
    };

    if (!reqData || typeof reqData !== "object" || Array.isArray(reqData)) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Request body must be a JSON object."}));
        return;
    }

    if (reqData.version !== "1.0" || (reqData.action !== "sensor.measurement" && reqData.action !== "sensor.alert")) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid request body."}));
        return;
    }

    if (typeof reqData.gateway_id !== "string" || reqData.gateway_id.length === 0) { // missing gateway_id used to blow up as a 500 in the D1 bind
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid gateway_id."}));
        return;
    }

    if (!reqData.device || typeof reqData.device !== "object" || Array.isArray(reqData.device) || typeof reqData.device.id !== "string" || reqData.device.id.length === 0 || reqData.device.id.length > 128) { // device.id has to be a string or pg gets garbage
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid device id."}));
        return;
    }

    const limit = reqData.limit ?? 50; // no Number() here, otherwise true, [5] and "0x10" all become valid limits lol

    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid limit."}));
        return;
    }

    let gatewayCredential;
    try {
        gatewayCredential = await env.smart_system_identity
            .prepare("SELECT gateway_id FROM GatewayCredentials WHERE owner_user_id = ? AND gateway_id = ? AND is_active = 1 LIMIT 1;")
            .bind(loginData.user_id, reqData.gateway_id)
            .first();
    } catch (e) {
        console.error("Sensor reading: Gateway lookup failed:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (!gatewayCredential) {
        res.writeHead(403, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Gateway is inactive or does not exist."}));
        return;
    }

    const client = new Client({
        connectionString: env.HYPERDRIVE.connectionString
    });

    try {
        await client.connect();

        const gateway = await client.query(// Check gateway
            "SELECT id FROM gateways WHERE id = $1 AND is_active = TRUE",
            [gatewayCredential.gateway_id]
        );

        if (gateway.rows.length === 0) {
            res.writeHead(403, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Gateway is inactive or does not exist."}));
            return;
        }

        const device = await client.query( // Find device
            "SELECT id FROM devices WHERE name = $1 AND gateway_id = $2 AND is_active = TRUE",
            [reqData.device.id, gatewayCredential.gateway_id]
        );

        if (device.rows.length === 0) {
            res.writeHead(404, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Device does not exist."}));
            return;
        }

        const deviceId = device.rows[0].id;

        if (reqData.action === "sensor.measurement") {
            const measurements = await client.query( //chatgpt helped me here
                `SELECT m.id, s.name AS sensor, s.sensor_type, m.value, m.unit, m.measured_at, m.received_at
                FROM measurements m
                JOIN sensors s ON m.sensor_id = s.id
                WHERE s.device_id = $1 AND s.is_active = TRUE
                ORDER BY m.received_at DESC
                LIMIT $2`,
                [deviceId, limit]
            );

            res.writeHead(200, {"Content-Type": "application/json"});
            res.end(JSON.stringify({
                status: "ok",
                measurements: measurements.rows
            }));
            return;
        }

        if (reqData.action === "sensor.alert") { // Get alerts
            const alerts = await client.query(
                `SELECT a.id, s.name AS sensor, a.alert_type, a.description, a.severity, a.created_at, a.is_resolved, a.resolved_at
                FROM alerts a
                LEFT JOIN sensors s ON a.sensor_id = s.id
                WHERE a.device_id = $1
                ORDER BY a.received_at DESC
                LIMIT $2`,
                [deviceId, limit]
            );

            res.writeHead(200, {"Content-Type": "application/json"});
            res.end(JSON.stringify({
                status: "ok",
                alerts: alerts.rows
            }));
            return;
        }

    } catch (e) {
        console.error("Sensor reading:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Failed to read data."}));
    } finally {
        await client.end();
    }
}
