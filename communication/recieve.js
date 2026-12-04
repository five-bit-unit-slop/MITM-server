import { Client } from "pg";
import { loginValidation } from "../local/auth.ts";
import { readBody } from "../local/readBody.ts";

const MAX_PAYLOADS = 100;
const MAX_REQUEST_ID = 64;
const MAX_DEVICE_ID = 128;
const MAX_SENSOR = 64;
const MAX_UNIT = 16;
const MAX_ALERT_TYPE = 64;
const MAX_DESCRIPTION = 2000;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function clientError(status, message) {
    const error = new Error(message);
    error.status = status;
    return error;
}

function isPlainObject(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;

    const proto = Object.getPrototypeOf(value);
    return (proto === Object.prototype || proto === null) && !Object.hasOwn(value, "__proto__");
}

function isText(value, max) {
    return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isTimestamp(value) {
    if (typeof value !== "string") return false;
    if (!ISO_TIMESTAMP.test(value)) return false;

    return Number.isFinite(Date.parse(value));
}

function clampTimestamp(value) {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;

    return new Date(Math.min(Math.max(Date.parse(value), now - day), now + day)).toISOString(); // clients lie about time, keep it within a day
}

function validateEnvelope(reqData) {
    if (!isPlainObject(reqData)) {
        throw clientError(400, "Request body must be a JSON object.");
    }

    if (reqData.version !== "1.0") {
        throw clientError(400, "Invalid version.");
    }

    if (reqData.action !== "sensor.measurement" && reqData.action !== "sensor.alert") {
        throw clientError(400, "Invalid action.");
    }

    if (!isText(reqData.request_id, MAX_REQUEST_ID)) {
        throw clientError(400, "Invalid request_id.");
    }

    if (!isTimestamp(reqData.timestamp)) {
        throw clientError(400, "Invalid timestamp.");
    }

    if (!isPlainObject(reqData.device)) {
        throw clientError(400, "Invalid device.");
    }

    if (!isText(reqData.device.id, MAX_DEVICE_ID)) {
        throw clientError(400, "Invalid device id.");
    }

    if (!isPlainObject(reqData.payloads)) {
        throw clientError(400, "payloads must be a plain object.");
    }

    const count = Object.keys(reqData.payloads).length;

    if (count === 0) {
        throw clientError(400, "payloads must contain at least one entry.");
    }

    if (count > MAX_PAYLOADS) {
        throw clientError(400, `payloads must not exceed ${MAX_PAYLOADS} entries.`);
    }
}

function validateMeasurement(payload, key) {
    if (!isPlainObject(payload)) {
        throw clientError(400, `payloads.${key} must be a plain object.`);
    }

    if (!isText(payload.sensor, MAX_SENSOR)) {
        throw clientError(400, `payloads.${key}.sensor is invalid.`);
    }

    if (typeof payload.value !== "number" || !Number.isFinite(payload.value)) {
        throw clientError(400, `payloads.${key}.value must be a finite number.`);
    }

    if (!isText(payload.unit, MAX_UNIT)) {
        throw clientError(400, `payloads.${key}.unit is invalid.`);
    }
}

function validateAlert(payload, key) {
    if (!isPlainObject(payload)) {
        throw clientError(400, `payloads.${key} must be a plain object.`);
    }

    if (!isText(payload.alert_type, MAX_ALERT_TYPE)) {
        throw clientError(400, `payloads.${key}.alert_type is invalid.`);
    }

    if (!["info", "warning", "critical"].includes(payload.severity)) {
        throw clientError(422, `payloads.${key}.severity is invalid.`);
    }

    if (payload.description !== undefined && payload.description !== null) {
        if (typeof payload.description !== "string" || payload.description.length > MAX_DESCRIPTION) {
            throw clientError(400, `payloads.${key}.description is invalid.`);
        }
    }

    if (payload.sensor !== undefined && payload.sensor !== null) {
        if (!isText(payload.sensor, MAX_SENSOR)) {
            throw clientError(400, `payloads.${key}.sensor is invalid.`);
        }
    }
}

function sendError(res, error) {
    if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500) {
        res.writeHead(error.status, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: error.message}));
        return;
    }

    console.error("Sensor receiving:", error);
    res.writeHead(500, {"Content-Type": "application/json"});
    res.end(JSON.stringify({error: "Failed to process measurements."}));
}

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

    try {
        validateEnvelope(reqData);

        if (reqData.action === "sensor.measurement") {
            for (const [key, payload] of Object.entries(reqData.payloads)) {
                validateMeasurement(payload, key);
            }
        } else {
            for (const [key, payload] of Object.entries(reqData.payloads)) {
                validateAlert(payload, key);
            }
        }
    } catch (e) {
        sendError(res, e);
        return;
    }

    const measuredAt = clampTimestamp(reqData.timestamp);

    const client = new Client({connectionString: env.HYPERDRIVE.connectionString});

    try {
        await client.connect();

        const gateway = await client.query( // check gateway
            "SELECT id FROM gateways WHERE id = $1 AND is_active = TRUE",
            [loginData.gateway_id]
        );

        if (gateway.rows.length === 0) {
            throw clientError(403, "Gateway is inactive or does not exist.");
        }

        const device = await client.query( // find device
            "SELECT id FROM devices WHERE name = $1 AND gateway_id = $2 AND is_active = TRUE",
            [reqData.device.id, loginData.gateway_id]
        );

        if (device.rows.length === 0) {
            throw clientError(404, "Device does not exist.");
        }

        const deviceId = device.rows[0].id;
        const rows = [];

        if (reqData.action === "sensor.measurement") {
            for (const payload of Object.values(reqData.payloads)) {
                const sensor = await client.query(
                    "SELECT id, unit FROM sensors WHERE name = $1 AND device_id = $2 AND is_active = TRUE",
                    [payload.sensor, deviceId]
                );

                if (sensor.rows.length === 0) {
                    throw clientError(404, `Sensor ${payload.sensor} does not exist.`);
                }

                if (sensor.rows[0].unit !== payload.unit) {
                    throw clientError(422, `Invalid unit for sensor ${payload.sensor}.`);
                }

                rows.push({sensorId: sensor.rows[0].id, value: payload.value, unit: payload.unit});
            }
        } else {
            for (const payload of Object.values(reqData.payloads)) {
                let sensorId = null;

                if (payload.sensor) {
                    const sensor = await client.query(
                        "SELECT id FROM sensors WHERE name = $1 AND device_id = $2 AND is_active = TRUE",
                        [payload.sensor, deviceId]
                    );

                    if (sensor.rows.length === 0) {
                        throw clientError(404, `Sensor ${payload.sensor} does not exist.`);
                    }

                    sensorId = sensor.rows[0].id;
                }

                rows.push({sensorId, alertType: payload.alert_type, description: payload.description ?? null, severity: payload.severity});
            }
        }

        let received = 0;
        let duplicates = 0;

        await client.query("BEGIN");

        try {
            await client.query(
                "UPDATE gateways SET last_seen_at = now() WHERE id = $1",
                [loginData.gateway_id]
            );

            await client.query(
                "UPDATE devices SET last_seen_at = now() WHERE id = $1",
                [deviceId]
            );

            if (reqData.action === "sensor.measurement") {
                for (const row of rows) {
                    const insert = await client.query(
                        `INSERT INTO measurements
                        (id, sensor_id, request_id, value, unit, measured_at, received_at)
                        VALUES ($1, $2, $3, $4, $5, $6, now())
                        ON CONFLICT (request_id, sensor_id) DO NOTHING`,
                        [crypto.randomUUID(), row.sensorId, reqData.request_id, row.value, row.unit, measuredAt]
                    );

                    if (insert.rowCount === 0) {
                        duplicates++;
                    } else {
                        received++;
                    }
                }
            } else {
                for (const row of rows) {
                    await client.query(
                        `INSERT INTO alerts
                        (id, device_id, sensor_id, alert_type, description, severity, created_at, received_at)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, now())`,
                        [crypto.randomUUID(), deviceId, row.sensorId, row.alertType, row.description, row.severity, measuredAt]
                    );

                    received++;
                }
            }

            await client.query("COMMIT");
        } catch (e) {
            await client.query("ROLLBACK").catch((rollbackError) => {
                console.error("Sensor receiving: rollback failed:", rollbackError);
            });

            throw e;
        }

        res.writeHead(200, {"Content-Type": "application/json"});

        if (reqData.action === "sensor.measurement") {
            res.end(JSON.stringify({status: "received", measurements_received: received, duplicates_skipped: duplicates}));
        } else {
            res.end(JSON.stringify({status: "received", alerts_received: received}));
        }
    } catch (e) {
        sendError(res, e);
    } finally {
        await client.end();
    }
}
