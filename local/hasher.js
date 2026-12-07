import { hashPassword, verifyPassword } from "@better-auth/utils/password";

// scrypt uses ~32 MiB of scratchpad per call. A 128 MB isolate can only hold a
// few concurrent runs, so cap them and let the caller return 503 instead of
// letting four logins exhaust the isolate.
const MAX_CONCURRENT_SCRYPT = 2;
let activeScrypt = 0;

async function withScryptSlot(run) {
    if (activeScrypt >= MAX_CONCURRENT_SCRYPT) {
        const error = new Error("Password hashing is busy.");
        error.code = "SCRYPT_BUSY";
        throw error;
    }

    activeScrypt++;

    try {
        return await run();
    } finally {
        activeScrypt--;
    }
}

// https://stackoverflow.com/questions/59777670/how-can-i-hash-a-string-with-sha256
// basically just the code of this above.
export async function sha256hasher(input) {
    const textAsBuffer = new TextEncoder().encode(input);
    const hashBuffer = await crypto.subtle.digest("SHA-256", textAsBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hash = hashArray
        .map((item) => item.toString(16).padStart(2, "0"))
        .join("");
    return hash;
};

export async function passhasher(input) { //trust the process i guess?
    return await withScryptSlot(() => hashPassword(input)); // so tl;dr the hasing gets done by better-auth/utils/password, https://github.com/better-auth/utils. encryption is scrypt.
};

export async function passverify(input, hash) { // Verify password against stored hash
    return await withScryptSlot(() => verifyPassword(hash, input));
};
