import { Client } from "pg";
import { loginValidation } from "../local/auth.ts";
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

    if (!/^5bus_h_[0-9a-f]{64}$/.test(token)) {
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

    if (!reqData || reqData.version !== "1.0" || (reqData.action !== "sensor.measurement" && reqData.action !== "sensor.alert") || !reqData.request_id || !reqData.timestamp || !reqData.device?.id || !reqData.payloads || typeof reqData.payloads !== "object") {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid request body."}));
        return;
    }

    const itterations = Object.keys(reqData.payloads).length;

    if (itterations === 0) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "No measurements received."}));
        return;
    }

    const client = new Client({
        connectionString: env.HYPERDRIVE.connectionString
    });

    try {
        await client.connect();

        // Check gateway
        const gateway = await client.query(
            "SELECT id FROM gateways WHERE id = $1 AND is_active = TRUE",
            [loginData.gateway_id]
        );

        if (gateway.rows.length === 0) {
            res.writeHead(403, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Gateway is inactive or does not exist."}));
            return;
        }

        // Find device
        const device = await client.query(
            "SELECT id FROM devices WHERE name = $1 AND gateway_id = $2 AND is_active = TRUE",
            [reqData.device.id, loginData.gateway_id]
        );

        if (device.rows.length === 0) {
            res.writeHead(404, {"Content-Type": "application/json"});
            res.end(JSON.stringify({error: "Device does not exist."}));
            return;
        }

        const deviceId = device.rows[0].id;

        // Update last seen
        await client.query(
            "UPDATE gateways SET last_seen_at = now() WHERE id = $1",
            [loginData.gateway_id]
        );

        await client.query(
            "UPDATE devices SET last_seen_at = now() WHERE id = $1",
            [deviceId]
        );

        let received = 0;
        let duplicates = 0;

        if (reqData.action === "sensor.measurement") {
            for (const payload of Object.values(reqData.payloads)) {
                const value = Number(payload.value);

                if (!payload.sensor ||!Number.isFinite(value) ||!payload.unit) {
                    throw new Error("Invalid measurement payload.");
                }

                // Find sensor
                const sensor = await client.query(
                    "SELECT id, unit FROM sensors WHERE name = $1 AND device_id = $2 AND is_active = TRUE",
                    [payload.sensor, deviceId]
                );

                if (sensor.rows.length === 0) {
                    throw new Error(`Sensor ${payload.sensor} does not exist.`);
                }

                const sensorId = sensor.rows[0].id;

                if (sensor.rows[0].unit !== payload.unit) {
                    throw new Error(`Invalid unit for sensor ${payload.sensor}.`);
                }

                // Check for duplicates
                const duplicate = await client.query(
                    "SELECT id FROM measurements WHERE request_id = $1 AND sensor_id = $2",
                    [reqData.request_id, sensorId]
                );

                console.log("Duplicate check:", duplicate.rows.length);

                if (duplicate.rows.length > 0) {
                    duplicates++;
                    continue;
                }

                // Insert measurement
                await client.query(
                    `INSERT INTO measurements
                    (id, sensor_id, request_id, value, unit, measured_at)
                    VALUES ($1, $2, $3, $4, $5, $6)`,
                    [
                        crypto.randomUUID(),
                        sensorId,
                        reqData.request_id,
                        value,
                        payload.unit,
                        reqData.timestamp
                    ]
                );

                received++;
            }

            res.writeHead(200, {"Content-Type": "application/json"});
            res.end(JSON.stringify({
                status: "received",
                measurements_received: received,
                duplicates_skipped: duplicates
            }));
            return;
        }

        if (reqData.action === "sensor.alert") {
            for (const payload of Object.values(reqData.payloads)) {
                if (!payload.alert_type || !payload.severity || !["info", "warning", "critical"].includes(payload.severity)) {
                    throw new Error("Invalid alert payload.");
                }

                let sensorId = null;

                if (payload.sensor) {
                    const sensor = await client.query(
                        "SELECT id FROM sensors WHERE name = $1 AND device_id = $2 AND is_active = TRUE",
                        [payload.sensor, deviceId]
                    );

                    if (sensor.rows.length === 0) {
                        throw new Error(`Sensor ${payload.sensor} does not exist.`);
                    }

                    sensorId = sensor.rows[0].id;
                }

                // Insert alert
                await client.query(
                    `INSERT INTO alerts
                    (id, device_id, sensor_id, alert_type, description, severity, created_at)
                    VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    [
                        crypto.randomUUID(),
                        deviceId,
                        sensorId,
                        payload.alert_type,
                        payload.description ?? null,
                        payload.severity,
                        reqData.timestamp
                    ]
                );

                received++;
            }

            res.writeHead(200, {"Content-Type": "application/json"});
            res.end(JSON.stringify({
                status: "received",
                alerts_received: received
            }));
            return;
        }

    } catch (e) {
        console.error("Sensor receiving:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Failed to process measurements."}));
    } finally {
        await client.end();
    }
}