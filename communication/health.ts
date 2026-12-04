import { Client } from "pg";

let cachedAt = 0;
let cachedResult = 500;
const CACHE_MS = 15 * 1000; // dont hammer the db on every health check

export async function hyperdriveConnectionTest(env) {
    if (cachedAt && Date.now() - cachedAt < CACHE_MS) {
        return cachedResult;
    }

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

        cachedResult = 200;
    } catch (e) {
        console.log(`error!:${e}`);
        cachedResult = 500;
    } finally {
        try {
            await client.end();
        } catch (e) {
            console.log(`error!:${e}`);
        }
    }

    cachedAt = Date.now();
    return cachedResult;
};
