export async function hyperdriveConnectionTest(env) {
    let response;
    try {
        response = await env.smart_system_identity
            .prepare("SELECT 1;")
            .run();
        if (response.success === true) {
            return 200;
        } else {
            throw new Error("Query didnt come trough!");
        }
    } catch (e) {
        console.log(`error!:${e}`);
        return 500;
    }
};