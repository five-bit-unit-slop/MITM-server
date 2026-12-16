import { Client } from "pg";
import { loginValidation } from "../local/auth.ts";
import { readBody } from "../local/readBody.ts";

const UUID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i; //db ids zijn uuids

export async function deleteItem(req,res,env) {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        res.writeHead(401, {"Content-Type": "application/json"});
        res.end(JSON.stringify({auth: "Missing or invalid Authorization header."}));
        return;
    }

    const token = authHeader.slice(7);

    if (!/^5bus_u_[0-9a-f]{64}$/.test(token)) { // alleen users mogen slopen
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

    if (typeof reqData?.gateway_id !== "string" || !UUID_FORMAT.test(reqData.gateway_id)) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid gateway id."}));
        return;
    }

    if (reqData.device_id !== undefined && (typeof reqData.device_id !== "string" || !UUID_FORMAT.test(reqData.device_id))) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid device id."}));
        return;
    }

    if (reqData.sensor_id !== undefined && (typeof reqData.sensor_id !== "string" || !UUID_FORMAT.test(reqData.sensor_id))) {
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Invalid sensor id."}));
        return;
    }

    if (reqData.sensor_id !== undefined && reqData.device_id === undefined) { // sensor hangt altijd aan een device
        res.writeHead(400, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "device_id is required when deleting a sensor."}));
        return;
    }

    let credentials;
    try {
        credentials = await env.smart_system_identity
            .prepare("SELECT gateway_id FROM GatewayCredentials WHERE gateway_id = ? AND owner_user_id = ? AND is_active = 1 AND COALESCE(is_revoked, 0) = 0 LIMIT 1;")
            .bind(reqData.gateway_id, loginData.user_id)
            .first();
    } catch (e) {
        console.error("Delete: Gateway lookup failed:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    }

    if (!credentials) {
        res.writeHead(403, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Gateway does not belong to this user."}));
        return;
    }

    const gatewayId = credentials.gateway_id;
    const client = new Client({connectionString: env.HYPERDRIVE.connectionString});

    try {
        await client.connect();

        if (reqData.sensor_id !== undefined) {
            const sensor = await client.query(
                "SELECT s.id FROM sensors s JOIN devices d ON s.device_id = d.id WHERE s.id = $1 AND d.id = $2 AND d.gateway_id = $3",
                [reqData.sensor_id, reqData.device_id, gatewayId]
            );

            if (sensor.rows.length === 0) {
                res.writeHead(404, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error: "Sensor does not exist."}));
                return;
            }

            await client.query("BEGIN");

            await client.query("DELETE FROM alerts WHERE sensor_id = $1", [reqData.sensor_id]); //eerst alerts en metingen, anders zeikt de fk erover
            await client.query("DELETE FROM measurements WHERE sensor_id = $1", [reqData.sensor_id]);
            await client.query("DELETE FROM sensors WHERE id = $1", [reqData.sensor_id]);

            await client.query("COMMIT");
        } else if (reqData.device_id !== undefined) {
            const device = await client.query(
                "SELECT id FROM devices WHERE id = $1 AND gateway_id = $2",
                [reqData.device_id, gatewayId]
            );

            if (device.rows.length === 0) {
                res.writeHead(404, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error: "Device does not exist."}));
                return;
            }

            await client.query("BEGIN");

            await client.query(
                "DELETE FROM alerts WHERE device_id = $1 OR sensor_id IN (SELECT id FROM sensors WHERE device_id = $1)",
                [reqData.device_id]
            );
            await client.query(
                "DELETE FROM measurements WHERE sensor_id IN (SELECT id FROM sensors WHERE device_id = $1)",
                [reqData.device_id]
            );
            await client.query("DELETE FROM sensors WHERE device_id = $1", [reqData.device_id]);
            await client.query("DELETE FROM devices WHERE id = $1", [reqData.device_id]);

            await client.query("COMMIT");
        } else {
            await client.query("BEGIN");

            await client.query(
                `DELETE FROM alerts
                WHERE device_id IN (SELECT id FROM devices WHERE gateway_id = $1)
                OR sensor_id IN (SELECT s.id FROM sensors s JOIN devices d ON s.device_id = d.id WHERE d.gateway_id = $1)`,
                [gatewayId]
            );
            await client.query(
                `DELETE FROM measurements
                WHERE sensor_id IN (SELECT s.id FROM sensors s JOIN devices d ON s.device_id = d.id WHERE d.gateway_id = $1)`,
                [gatewayId]
            );
            await client.query(
                "DELETE FROM sensors WHERE device_id IN (SELECT id FROM devices WHERE gateway_id = $1)",
                [gatewayId]
            );
            await client.query("DELETE FROM devices WHERE gateway_id = $1", [gatewayId]);
            await client.query("DELETE FROM gateways WHERE id = $1", [gatewayId]);

            await client.query("COMMIT");

            try {
                await env.smart_system_identity
                    .prepare("DELETE FROM GatewayCredentials WHERE gateway_id = ? AND owner_user_id = ?;")
                    .bind(gatewayId, loginData.user_id)
                    .run();
            } catch (e) {
                console.error("Delete: Gateway credential cleanup failed:", e);
                res.writeHead(500, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error: "Failed to delete gateway credentials."}));
                return;
            }
        }

        res.writeHead(200, {"Content-Type": "application/json"});
        res.end(JSON.stringify({status: "ok"}));
    } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        console.error("Delete:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Failed to delete item."}));
    } finally {
        await client.end();
    }
}
