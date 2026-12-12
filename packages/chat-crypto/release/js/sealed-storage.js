// The driver's storage sealed under the store passphrase: every name is an
// HMAC of the real one, every value AES-GCM encrypted with the hashed name
// as associated data (so a value cannot be moved to another name). Keys
// come from HKDF over the passphrase, which the client must make a random
// per-device secret (README, "The caller's duties"): HKDF, not a slow
// password hash, because the input already has full entropy. Web Crypto
// only (browsers, workers and Node alike); no dependency.
//
// Without a passphrase (a store in memory) nothing is sealed.
const enc = new TextEncoder();
const dec = new TextDecoder();
function b64(bytes) {
    let s = "";
    for (const b of bytes)
        s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64(s) {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
async function derive(base, info, usage) {
    const params = { name: "HKDF", hash: "SHA-256", salt: enc.encode("chat-crypto driver storage v1"), info: enc.encode(info) };
    return usage === "hmac"
        ? crypto.subtle.deriveKey(params, base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"])
        : crypto.subtle.deriveKey(params, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
export async function driverKeys(passphrase) {
    if (passphrase === null) {
        // A store in memory: keys of this instance only.
        const names = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
        const values = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
        const digests = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
        return { names, values, digests };
    }
    const base = await crypto.subtle.importKey("raw", enc.encode(passphrase), "HKDF", false, ["deriveKey"]);
    return { names: await derive(base, "names", "hmac"), values: await derive(base, "values", "aes"), digests: await derive(base, "event-id digests", "hmac") };
}
/** A keyed digest, base64url, cut to `chars`. */
export async function keyedDigest(key, text, chars) {
    return b64(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text)))).slice(0, chars);
}
export class SealedDriverStorage {
    inner;
    keys;
    constructor(inner, keys) {
        this.inner = inner;
        this.keys = keys;
    }
    name(key) {
        return keyedDigest(this.keys.names, key, 32);
    }
    async get(key) {
        const name = await this.name(key);
        const sealed = await this.inner.get(name);
        if (sealed === undefined)
            return undefined;
        if (typeof sealed !== "string" || !sealed.includes("."))
            throw new Error("a sealed record is malformed");
        const [iv, ct] = sealed.split(".");
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: enc.encode(name) }, this.keys.values, unb64(ct));
        return JSON.parse(dec.decode(plain));
    }
    async write(entries) {
        const sealed = [];
        for (const [k, v] of entries) {
            const name = await this.name(k);
            if (v === undefined) {
                sealed.push([name, undefined]);
                continue;
            }
            const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
            const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(name) }, this.keys.values, enc.encode(JSON.stringify(v))));
            sealed.push([name, `${b64(iv)}.${b64(ct)}`]);
        }
        await this.inner.write(sealed);
    }
    close() {
        return this.inner.close();
    }
}
