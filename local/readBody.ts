import type { IncomingMessage } from "node:http";

export const MAX_BODY_BYTES = 64 * 1024; // Cloudflare allows 100 MB, too much for a 128 MB isolate
const READ_TIMEOUT_MS = 15 * 1000;

function bodyTooLarge(maxBytes: number) {
    const error = new Error(`Request body exceeds ${maxBytes} bytes.`);
    (error as Error & { code: string }).code = "BODY_TOO_LARGE"; // checked by the route handlers
    return error;
}

function invalidUtf8() {
    const error = new Error("Request body is not valid UTF-8.");
    (error as Error & { code: string }).code = "INVALID_UTF8";
    return error;
}

export async function readBody(req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): Promise<string> {
    const contentLength = req.headers["content-length"];
    const declaredLength = typeof contentLength === "string" ? Number(contentLength) : NaN;

    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) { // reject before reading a byte
        req.on("error", () => {});
        req.resume();
        throw bodyTooLarge(maxBytes);
    }

    return new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let received = 0;
        let settled = false;

        const cleanup = () => {
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            req.off("aborted", onAborted);
            req.off("close", onClose);
            req.setTimeout(0);
        };

        const fail = (error: Error) => {
            if (settled) return;

            settled = true;
            cleanup();
            req.resume(); // drain the remainder so the client can read the error response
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
            cleanup();

            try {
                resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
            } catch {
                reject(invalidUtf8());
            }
        };

        const onError = (error: Error) => fail(error);
        const onAborted = () => fail(new Error("Request aborted."));
        const onClose = () => {
            if (!settled && !req.complete) {
                fail(new Error("Request aborted."));
            }
        };

        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
        req.on("aborted", onAborted);
        req.on("close", onClose);
        req.setTimeout(READ_TIMEOUT_MS, () => fail(new Error("Request body timeout.")));
    });
}
