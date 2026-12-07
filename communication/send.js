import { Client } from "pg";
import { loginValidation, bearerToken } from "../local/auth.ts";
import { readBody } from "../local/readBody.ts";

const MAX_DEVICE_ID = 128;
const UUID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const PG_CLIENT_OPTIONS = {
    connectionTimeoutMillis: 5000,
    query_timeout: 5000
};

function sendJson(res, status, body) {
    if (res.headersSent) {
        res.end();
        return;
    }

    res.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        ...(status === 401 ? {"WWW-Authenticate": "Bearer"} : {})
    });
    res.end(JSON.stringify(body));
}

function isText(value, max) {
    return typeof value === "string" && value.length > 0 && value.length <= max && !CONTROL_CHARS.test(value);
}

export async function sql_to_data(req, res, env) {
    const token = bearerToken(req);

    if (!token) {
        sendJson(res, 401, {auth: "Missing or invalid Authorization header."});
        return;
    }

    if (!/^5bus_u_[0-9a-f]{64}$/.test(token)) {
        sendJson(res, 401, {auth: "Invalid bearer token."});
        return;
    }

    const loginData = await loginValidation(env, token);

    if (loginData.auth === "blocked") {
        sendJson(res, 401, {auth: "Invalid bearer token."});
        return;
    } else if (loginData.auth === "Internal server error") {
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    // Check the kill switch after authentication so an unauthenticated caller
    // cannot learn whether sensor reading is currently enabled.
    let allowSensorReading;

    try {
        allowSensorReading = await env.SETTINGS.get("allow_sensor_reading");
    } catch (e) {
        console.error("Sensor reading: Settings lookup failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    if (allowSensorReading !== "true") {
        sendJson(res, 423, { error: "Reading data is disabled at this moment." });
        return;
    };

    let reqData;
    try {
        reqData = JSON.parse(await readBody(req));
    } catch (e) {
        if (e?.code === "BODY_TOO_LARGE") {
            sendJson(res, 413, {error: "Request body too large."});
            return;
        }

        console.error(e);
        sendJson(res, 400, {error: "Failed to read request body."});
        return;
    };

    if (!reqData || typeof reqData !== "object" || Array.isArray(reqData)) {
        sendJson(res, 400, {error: "Request body must be a JSON object."});
        return;
    }

    if (reqData.version !== "1.0" || (reqData.action !== "sensor.measurement" && reqData.action !== "sensor.alert")) {
        sendJson(res, 400, {error: "Invalid request body."});
        return;
    }

    if (typeof reqData.gateway_id !== "string" || !UUID_FORMAT.test(reqData.gateway_id)) {
        sendJson(res, 400, {error: "Invalid gateway_id."});
        return;
    }

    if (!reqData.device || typeof reqData.device !== "object" || Array.isArray(reqData.device) || !isText(reqData.device.id, MAX_DEVICE_ID)) { // device.id has to be a string or pg gets garbage
        sendJson(res, 400, {error: "Invalid device id."});
        return;
    }

    const limit = reqData.limit ?? 50; // no Number() here, otherwise true, [5] and "0x10" all become valid limits lol

    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        sendJson(res, 400, {error: "Invalid limit."});
        return;
    }

    let gatewayCredential;
    try {
        // Expired but not explicitly revoked gateways remain readable so the
        // owner does not lose access to historical data. Explicit revocation
        // sets is_revoked = 1 and blocks reads.
        gatewayCredential = await env.smart_system_identity
            .prepare("SELECT gateway_id FROM GatewayCredentials WHERE owner_user_id = ? AND gateway_id = ? AND is_active = 1 AND COALESCE(is_revoked, 0) = 0 LIMIT 1;")
            .bind(loginData.user_id, reqData.gateway_id)
            .first();
    } catch (e) {
        console.error("Sensor reading: Gateway lookup failed:", e);
        sendJson(res, 500, {error: "Internal server error."});
        return;
    }

    if (!gatewayCredential) {
        sendJson(res, 403, {error: "Gateway is inactive or does not exist."});
        return;
    }

    const client = new Client({
        connectionString: env.HYPERDRIVE.connectionString,
        ...PG_CLIENT_OPTIONS
    });

    try {
        await client.connect();

        const gateway = await client.query(// Check gateway
            "SELECT id FROM gateways WHERE id = $1 AND is_active = TRUE LIMIT 1",
            [gatewayCredential.gateway_id]
        );

        if (gateway.rows.length === 0) {
            sendJson(res, 403, {error: "Gateway is inactive or does not exist."});
            return;
        }

        const device = await client.query( // Find device
            "SELECT id FROM devices WHERE name = $1 AND gateway_id = $2 AND is_active = TRUE LIMIT 1",
            [reqData.device.id, gatewayCredential.gateway_id]
        );

        if (device.rows.length === 0) {
            sendJson(res, 404, {error: "Device does not exist."});
            return;
        }

        const deviceId = device.rows[0].id;

        if (reqData.action === "sensor.measurement") {
            const measurements = await client.query( //chatgpt helped me here
                `SELECT m.id, s.name AS sensor, s.sensor_type, m.value, m.unit, m.measured_at, m.received_at
                FROM measurements m
                JOIN sensors s ON m.sensor_id = s.id
                WHERE s.device_id = $1
                ORDER BY m.received_at DESC
                LIMIT $2`,
                [deviceId, limit]
            );

            sendJson(res, 200, {
                status: "ok",
                measurements: measurements.rows
            });
            return;
        }

        if (reqData.action === "sensor.alert") { // Get alerts
            // Keep historical alerts visible even when the sensor was later
            // deactivated; the join only affects the sensor name.
            const alerts = await client.query(
                `SELECT a.id, s.name AS sensor, a.alert_type, a.description, a.severity, a.created_at, a.is_resolved, a.resolved_at
                FROM alerts a
                LEFT JOIN sensors s ON a.sensor_id = s.id
                WHERE a.device_id = $1
                ORDER BY a.received_at DESC
                LIMIT $2`,
                [deviceId, limit]
            );

            sendJson(res, 200, {
                status: "ok",
                alerts: alerts.rows
            });
            return;
        }

    } catch (e) {
        console.error("Sensor reading:", e);
        sendJson(res, 500, {error: "Failed to read data."});
    } finally {
        try {
            await client.end();
        } catch (e) {
            console.error("Sensor reading: PostgreSQL connection closing failed:", e);
        }
    }
}
