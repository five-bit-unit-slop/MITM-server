import { Client } from "pg";

export async function hyperdriveConnectionTest(env) {
    const client = new Client({
        connectionString: env.HYPERDRIVE.connectionString
    });

    try {
        const response = await env.smart_system_identity
            .prepare("SELECT 1;")
            .run();

        if (response.success !== true) {
            throw new Error("D1 query didnt come trough!");
        }

        await client.connect();
        await client.query("SELECT 1;");

        return 200;
    } catch (e) {
        console.log(`error!:${e}`);
        return 500;
    } finally {
        await client.end();
    }
};
