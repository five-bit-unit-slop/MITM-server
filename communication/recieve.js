import { Client } from "pg";
import { loginValidation, bearerToken } from "../local/auth.ts";
import { readBody } from "../local/readBody.ts";

const MAX_PAYLOADS = 100;
const MAX_PAYLOAD_KEY = 64;
const MAX_REQUEST_ID = 64;
const MAX_DEVICE_ID = 128;
const MAX_SENSOR = 64;
const MAX_UNIT = 16;
const MAX_ALERT_TYPE = 64;
const MAX_DESCRIPTION = 2000;
const MAX_ABS_VALUE = 9999999.999; // measurements.value is DECIMAL(10,3)
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const UUID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALL_CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/; // tab, LF and CR are allowed in descriptions
const PG_CLIENT_OPTIONS = {
    connectionTimeoutMillis: 5000,
    query_timeout: 5000
};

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

function isText(value, max, allowNewlines = false) {
    if (typeof value !== "string" || value.length === 0 || value.length > max) return false;

    return !(allowNewlines ? TEXT_CONTROL_CHARS : ALL_CONTROL_CHARS).test(value);
}

function isTimestamp(value) {
    if (typeof value !== "string") return false;

    const match = ISO_TIMESTAMP.exec(value);
    if (!match) return false;

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);

    if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
        return false;
    }

    // Date.parse() rolls invalid dates over (Feb 31 becomes March 3). Check the
    // calendar day against the real number of days in that month.
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

    if (day > daysInMonth) {
        return false;
    }

    const offset = match[8];

    if (offset !== "Z") {
        const offsetHour = Number(offset.slice(1, 3));
        const offsetMinute = Number(offset.slice(4, 6));

        if (offsetHour > 23 || offsetMinute > 59) {
            return false;
        }
    }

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

    if (!isText(reqData.request_id, MAX_REQUEST_ID) || !UUID_FORMAT.test(reqData.request_id)) {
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

    const keys = Object.keys(reqData.payloads);
    const count = keys.length;

    if (count === 0) {
        throw clientError(400, "payloads must contain at least one entry.");
    }

    if (count > MAX_PAYLOADS) {
        throw clientError(400, `payloads must not exceed ${MAX_PAYLOADS} entries.`);
    }

    for (const key of keys) {
        if (!isText(key, MAX_PAYLOAD_KEY)) {
            throw clientError(400, "Invalid payload key.");
        }
    }
}

function validateMeasurement(payload, key) {
    if (!isPlainObject(payload)) {
        throw clientError(400, `payloads.${key} must be a plain object.`);
    }

    if (!isText(payload.sensor, MAX_SENSOR)) {
        throw clientError(400, `payloads.${key}.sensor is invalid.`);
    }

    if (typeof payload.value !== "number" || !Number.isFinite(payload.value) || Math.abs(payload.value) > MAX_ABS_VALUE) {
        throw clientError(400, `payloads.${key}.value must be a finite number in range.`);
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
        if (!isText(payload.description, MAX_DESCRIPTION, true)) {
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
    if (res.headersSent) {
        res.end();
        return;
    }

    if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500) {
        res.writeHead(error.status, {"Content-Type": "application/json", "Cache-Control": "no-store"});
        res.end(JSON.stringify({error: error.message}));
        return;
    }

    console.error("Sensor receiving:", error);
    res.writeHead(500, {"Content-Type": "application/json", "Cache-Control": "no-store"});
    res.end(JSON.stringify({error: "Failed to process measurements."}));
}

export async function data_to_sql(req, res, env) {
    const authHeader = bearerToken(req);

    if (!authHeader) {
        res.writeHead(401, {"Content-Type": "application/json", "Cache-Control": "no-store", "WWW-Authenticate": "Bearer"});
        res.end(JSON.stringify({auth: "Missing or invalid Authorization header."}));
        return;
    }

    if (!/^5bus_h_[0-9a-f]{64}$/.test(authHeader)) {
        res.writeHead(401, {"Content-Type": "application/json", "Cache-Control": "no-store", "WWW-Authenticate": "Bearer"});
        res.end(JSON.stringify({auth: "Invalid bearer token."}));
        return;
    }

    const loginData = await loginValidation(env, authHeader);

    if (loginData.auth === "blocked") {
        res.writeHead(401, {"Content-Type": "application/json", "Cache-Control": "no-store", "WWW-Authenticate": "Bearer"});
        res.end(JSON.stringify({auth: "Invalid bearer token."}));
        return;
    } else if (loginData.auth === "Internal server error") {
        res.writeHead(500, {"Content-Type": "application/json", "Cache-Control": "no-store"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    // Check the kill switch after authentication so an unauthenticated caller
    // cannot learn whether sensor ingestion is currently enabled.
    let allowSensorReceiving;

    try {
        allowSensorReceiving = await env.SETTINGS.get("allow_sensor_receiving");
    } catch (e) {
        console.error("Sensor receiving: Settings lookup failed:", e);
        res.writeHead(500, {"Content-Type": "application/json", "Cache-Control": "no-store"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (allowSensorReceiving !== "true") {
        res.writeHead(423, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: "Sending data is disabled at this moment." }));
        return;
    };

    let reqData;
    try {
        reqData = JSON.parse(await readBody(req));
    } catch (e) {
        if (e?.code === "BODY_TOO_LARGE") {
            res.writeHead(413, {"Content-Type": "application/json", "Cache-Control": "no-store"});
            res.end(JSON.stringify({error: "Request body too large."}));
            return;
        }

        console.error(e);
        res.writeHead(400, {"Content-Type": "application/json", "Cache-Control": "no-store"});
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
    const payloads = Object.values(reqData.payloads);

    const client = new Client({
        connectionString: env.HYPERDRIVE.connectionString,
        ...PG_CLIENT_OPTIONS
    });

    try {
        await client.connect();

        const gateway = await client.query( // check gateway
            "SELECT id FROM gateways WHERE id = $1 AND is_active = TRUE LIMIT 1",
            [loginData.gateway_id]
        );

        if (gateway.rows.length === 0) {
            throw clientError(403, "Gateway is inactive or does not exist.");
        }

        const device = await client.query( // find device
            "SELECT id FROM devices WHERE name = $1 AND gateway_id = $2 AND is_active = TRUE LIMIT 1",
            [reqData.device.id, loginData.gateway_id]
        );

        if (device.rows.length === 0) {
            throw clientError(404, "Device does not exist.");
        }

        const deviceId = device.rows[0].id;

        // Resolve every referenced sensor in one query instead of one query per
        // payload. Duplicate sensor names keep the first row, matching the old
        // sequential lookup behaviour.
        const sensorNames = [...new Set(payloads.map((payload) => payload.sensor).filter((name) => typeof name === "string"))];
        const sensorByName = new Map();

        if (sensorNames.length > 0) {
            const sensors = await client.query(
                "SELECT id, name, unit FROM sensors WHERE device_id = $1 AND is_active = TRUE AND name = ANY($2::text[])",
                [deviceId, sensorNames]
            );

            for (const sensor of sensors.rows) {
                if (!sensorByName.has(sensor.name)) {
                    sensorByName.set(sensor.name, sensor);
                }
            }
        }

        const rows = [];

        if (reqData.action === "sensor.measurement") {
            for (const payload of payloads) {
                const sensor = sensorByName.get(payload.sensor);

                if (!sensor) {
                    throw clientError(404, `Sensor ${payload.sensor} does not exist.`);
                }

                if (sensor.unit !== payload.unit) {
                    throw clientError(422, `Invalid unit for sensor ${payload.sensor}.`);
                }

                rows.push({sensorId: sensor.id, value: payload.value, unit: payload.unit});
            }
        } else {
            for (const payload of payloads) {
                let sensorId = null;

                if (payload.sensor) {
                    const sensor = sensorByName.get(payload.sensor);

                    if (!sensor) {
                        throw clientError(404, `Sensor ${payload.sensor} does not exist.`);
                    }

                    sensorId = sensor.id;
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
                // One statement for the whole batch. ON CONFLICT keeps retries
                // idempotent; RETURNING tells us how many rows were new.
                const insert = await client.query(
                    `INSERT INTO measurements
                    (id, sensor_id, request_id, value, unit, measured_at, received_at)
                    SELECT t.id, t.sensor_id, t.request_id, t.value, t.unit, t.measured_at, now()
                    FROM UNNEST($1::uuid[], $2::uuid[], $3::uuid[], $4::double precision[], $5::text[], $6::timestamptz[])
                        AS t(id, sensor_id, request_id, value, unit, measured_at)
                    ON CONFLICT (request_id, sensor_id) DO NOTHING
                    RETURNING 1`,
                    [
                        rows.map(() => crypto.randomUUID()),
                        rows.map((row) => row.sensorId),
                        rows.map(() => reqData.request_id),
                        rows.map((row) => row.value),
                        rows.map((row) => row.unit),
                        rows.map(() => measuredAt)
                    ]
                );

                received = insert.rowCount ?? 0;
                duplicates = rows.length - received;
            } else {
                const insert = await client.query(
                    `INSERT INTO alerts
                    (id, device_id, sensor_id, alert_type, description, severity, created_at, received_at)
                    SELECT t.id, $1, t.sensor_id, t.alert_type, t.description, t.severity, t.created_at, now()
                    FROM UNNEST($2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::timestamptz[])
                        AS t(id, sensor_id, alert_type, description, severity, created_at)
                    ON CONFLICT DO NOTHING
                    RETURNING 1`,
                    [
                        deviceId,
                        rows.map(() => crypto.randomUUID()),
                        rows.map((row) => row.sensorId),
                        rows.map((row) => row.alertType),
                        rows.map((row) => row.description),
                        rows.map((row) => row.severity),
                        rows.map(() => measuredAt)
                    ]
                );

                received = insert.rowCount ?? 0;
            }

            await client.query("COMMIT");
        } catch (e) {
            await client.query("ROLLBACK").catch((rollbackError) => {
                console.error("Sensor receiving: rollback failed:", rollbackError);
            });

            throw e;
        }

        // Keep the D1 gateway list useful. Best effort: the measurement write is
        // already committed and must not fail because this update did.
        try {
            await env.smart_system_identity
                .prepare("UPDATE GatewayCredentials SET last_seen_at = ? WHERE gateway_id = ?;")
                .bind(new Date().toISOString(), loginData.gateway_id)
                .run();
        } catch (e) {
            console.error("Sensor receiving: D1 last_seen update failed:", e);
        }

        res.writeHead(200, {"Content-Type": "application/json", "Cache-Control": "no-store"});

        if (reqData.action === "sensor.measurement") {
            res.end(JSON.stringify({status: "received", measurements_received: received, duplicates_skipped: duplicates}));
        } else {
            res.end(JSON.stringify({status: "received", alerts_received: received}));
        }
    } catch (e) {
        sendError(res, e);
    } finally {
        try {
            await client.end();
        } catch (e) {
            console.error("Sensor receiving: PostgreSQL connection closing failed:", e);
        }
    }
}
