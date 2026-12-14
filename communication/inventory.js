import { Client } from "pg";
import { loginValidation } from "../local/auth.ts";

export async function getInventory(req,res,env) {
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

    // hubs die van deze user zijn, uit D1
    let credentials;
    try {
        credentials = await env.smart_system_identity
            .prepare("SELECT gateway_id FROM GatewayCredentials WHERE owner_user_id = ? AND is_active = 1;")
            .bind(loginData.user_id)
            .all();
    } catch (e) {
        console.error("Inventory: Gateway lookup failed:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Internal server error."}));
        return;
    };

    const gateways = credentials.results.map(row => ({
        gateway_id: row.gateway_id,
        last_seen_at: null,
        devices: []
    }));

    if (gateways.length === 0) { // user heeft nog geen hubs
        res.writeHead(200, {"Content-Type": "application/json"});
        res.end(JSON.stringify({status: "ok", gateways: []}));
        return;
    }

    const gatewayIds = gateways.map(gateway => gateway.gateway_id);
    const client = new Client({connectionString: env.HYPERDRIVE.connectionString});

    try {
        await client.connect();

        const gatewayRows = await client.query(
            "SELECT id, last_seen_at FROM gateways WHERE id = ANY($1::uuid[])",
            [gatewayIds]
        );

        const devices = await client.query(
            "SELECT id, gateway_id, name, is_active FROM devices WHERE gateway_id = ANY($1::uuid[]) ORDER BY name",
            [gatewayIds]
        );

        const deviceIds = devices.rows.map(device => device.id);

        const sensors = await client.query(
            "SELECT id, device_id, name, sensor_type, unit, is_active FROM sensors WHERE device_id = ANY($1::uuid[]) ORDER BY name",
            [deviceIds]
        );

        for (const row of gatewayRows.rows) {
            const gateway = gateways.find(g => g.gateway_id === row.id);
            if (gateway) {
                gateway.last_seen_at = row.last_seen_at;
            }
        }

        const devicesById = {};

        for (const row of devices.rows) {
            const gateway = gateways.find(g => g.gateway_id === row.gateway_id);
            if (!gateway) continue;

            const device = {
                id: row.id,
                name: row.name,
                is_active: row.is_active,
                sensors: []
            };

            gateway.devices.push(device);
            devicesById[row.id] = device;
        }

        for (const row of sensors.rows) {
            const device = devicesById[row.device_id];
            if (!device) continue;

            device.sensors.push({
                id: row.id,
                name: row.name,
                sensor_type: row.sensor_type,
                unit: row.unit,
                is_active: row.is_active
            });
        }

        res.writeHead(200, {"Content-Type": "application/json"});
        res.end(JSON.stringify({status: "ok", gateways}));
    } catch (e) {
        console.error("Inventory:", e);
        res.writeHead(500, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: "Failed to load inventory."}));
    } finally {
        await client.end();
    }
}
