import { Client } from "pg";

let cachedAt = 0;
let cachedResult = 500;
let inFlight: Promise<number> | null = null;
const CACHE_MS = 15 * 1000; // dont hammer the db on every health check
const PG_CLIENT_OPTIONS = {
    connectionTimeoutMillis: 5000,
    query_timeout: 5000
};

async function runCheck(env: any): Promise<number> {
    const client = new Client({
        connectionString: env.HYPERDRIVE.connectionString,
        ...PG_CLIENT_OPTIONS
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
        console.error("Health check failed:", e);
        cachedResult = 500;
    } finally {
        try {
            await client.end();
        } catch (e) {
            console.error("Health check connection closing failed:", e);
        }
    }

    cachedAt = Date.now();
    return cachedResult;
}

export async function hyperdriveConnectionTest(env: any): Promise<number> {
    if (cachedAt && Date.now() - cachedAt < CACHE_MS) {
        return cachedResult;
    }

    // Coalesce concurrent checks so a cache expiry does not open a burst of
    // parallel database connections.
    if (!inFlight) {
        inFlight = runCheck(env).finally(() => {
            inFlight = null;
        });
    }

    return inFlight;
};
