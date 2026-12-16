#!/usr/bin/env node
// Harness-only login-token minter: it stands in for the identity bridge,
// which will mint these in the backend. It signs a short-lived JWT for one
// localpart on one home with that home's EdDSA (Ed25519) private key from
// .state/login-jwt/ (gen-secrets.sh). The home holds only the public key.
// Node 22, no dependencies. Run it through login-token.sh:
//   ./login-token.sh home-a alice        -> eyJ... (valid for 60 s)
//   ./login-token.sh home-a alice 30     -> valid for 30 s
// The client then posts it to /_matrix/client/v3/login as
//   {"type": "org.matrix.login.jwt", "token": "<token>"}
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HOMES = ["home-a", "home-b"];
// The claims each home checks (gen-secrets.sh writes the same values into the
// home's settings): issuer per minting install, audience = the server name.
export const issuerFor = (home) => `matrix-local/${home}`;
export const audienceFor = (home) => `${home}.test`;
export const DEFAULT_TTL_SECONDS = 60;

export const b64url = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

export function loginPrivateKey(state, home) {
    return crypto.createPrivateKey(fs.readFileSync(path.join(state, "login-jwt", `${home}.key`)));
}

// Sign header.claims as a compact JWS using EdDSA (Ed25519).
export function signEdDsa(header, claims, privateKey) {
    const input = `${b64url(header)}.${b64url(claims)}`;
    const signature = crypto.sign(null, Buffer.from(input), privateKey);
    return `${input}.${signature.toString("base64url")}`;
}

// The claims the bridge will send: sub = localpart, iss, aud, iat, exp, jti.
export function loginClaims(home, localpart, { ttlSeconds = DEFAULT_TTL_SECONDS, now = Math.floor(Date.now() / 1000) } = {}) {
    return { sub: localpart, iss: issuerFor(home), aud: audienceFor(home), iat: now, exp: now + ttlSeconds, jti: crypto.randomBytes(16).toString("hex") };
}

export function mintLoginToken(state, home, localpart, options = {}) {
    return signEdDsa({ alg: "EdDSA", typ: "JWT" }, loginClaims(home, localpart, options), loginPrivateKey(state, home));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
    const [home, localpart, ttl] = process.argv.slice(2);
    const state = process.env.HARNESS_STATE;
    const ttlSeconds = ttl === undefined ? DEFAULT_TTL_SECONDS : Number(ttl);
    if (!state || !HOMES.includes(home) || !/^[a-z0-9._=/-]+$/.test(localpart ?? "") || !Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 600) {
        console.error("usage: login-token.sh home-a|home-b <localpart> [ttl seconds, 1-600, default 60]");
        process.exit(2);
    }
    console.log(mintLoginToken(state, home, localpart, { ttlSeconds }));
}
