import type { IncomingMessage } from "node:http";

export const MAX_BODY_BYTES = 64 * 1024; // Cloudflare allows 100 MB, too much for a 128 MB isolate

function bodyTooLarge(maxBytes: number) {
    const error = new Error(`Request body exceeds ${maxBytes} bytes.`);
    (error as Error & { code: string }).code = "BODY_TOO_LARGE"; // checked by the route handlers
    return error;
}

export async function readBody(req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): Promise<string> {
    const contentLength = req.headers["content-length"];

    if (typeof contentLength === "string" && Number(contentLength) > maxBytes) { // reject before reading a byte
        req.on("error", () => {});
        req.resume();
        throw bodyTooLarge(maxBytes);
    }

    return new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let received = 0;
        let settled = false;

        const fail = (error: Error) => {
            if (settled) return;

            settled = true;
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("aborted", onAborted); // keep onError attached while draining
            req.resume();
            reject(error);
        };

        const onData = (chunk: Buffer) => {
            received += chunk.length;

            if (received > maxBytes) {
                fail(bodyTooLarge(maxBytes));
                return;
            }

            chunks.push(chunk);
        };

        const onEnd = () => {
            if (settled) return;

            settled = true;
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            req.off("aborted", onAborted);
            resolve(Buffer.concat(chunks).toString("utf8"));
        };

        const onError = (error: Error) => fail(error);
        const onAborted = () => fail(new Error("Request aborted."));

        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
        req.on("aborted", onAborted);
    });
}
