#!/usr/bin/env node
// Provision dedicated Synapse admin service accounts on home-a and home-b for
// the two-home chat E2E harness, and write per-home env files + Playwright env
// into the caller's temporary directory.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const outDir = process.argv[2];
if (!outDir) {
    console.error("Usage: provision-admins.mjs <outDir>");
    process.exit(2);
}

const stateDir = process.env.HARNESS_STATE;
const homeAUrl = process.env.CHAT_E2E_MATRIX_A_URL;
const homeBUrl = process.env.CHAT_E2E_MATRIX_B_URL;
if (!stateDir || !homeAUrl || !homeBUrl) {
    console.error("HARNESS_STATE, CHAT_E2E_MATRIX_A_URL, and CHAT_E2E_MATRIX_B_URL are required");
    process.exit(2);
}

async function registerAdmin(homeId, baseUrl) {
    const sharedSecret = fs.readFileSync(path.join(stateDir, homeId, "registration_shared_secret"), "utf8").trim();
    const loginKey = fs.readFileSync(path.join(stateDir, "login-jwt", `${homeId}.key`), "utf8");
    const nonceRes = await fetch(`${baseUrl}/_synapse/admin/v1/register`);
    if (!nonceRes.ok) {
        throw new Error(`${homeId} nonce failed: ${nonceRes.status}`);
    }
    const { nonce } = await nonceRes.json();
    const username = `bridgeadmin_${crypto.randomBytes(4).toString("hex")}`;
    const password = crypto.randomBytes(16).toString("hex");
    const mac = crypto
        .createHmac("sha1", sharedSecret)
        .update(`${nonce}\0${username}\0${password}\0admin`)
        .digest("hex");

    const regRes = await fetch(`${baseUrl}/_synapse/admin/v1/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nonce, username, password, admin: true, mac }),
    });
    if (!regRes.ok) {
        throw new Error(`${homeId} admin register failed: ${regRes.status} ${await regRes.text()}`);
    }
    const reg = await regRes.json();
    return {
        sharedSecret,
        loginKey,
        adminAccessToken: reg.access_token,
        adminUserId: reg.user_id,
    };
}

const [homeA, homeB] = await Promise.all([
    registerAdmin("home-a", homeAUrl),
    registerAdmin("home-b", homeBUrl),
]);

const reauthSecret = crypto.randomBytes(32).toString("hex");

function writeJson(name, data) {
    fs.writeFileSync(path.join(outDir, name), JSON.stringify(data, null, 2), { mode: 0o600 });
}

writeJson("matrix-admins.json", {
    reauthSecret,
    homeA: {
        serverName: "home-a.test",
        issuer: "matrix-local/home-a",
        url: homeAUrl,
        ...homeA,
    },
    homeB: {
        serverName: "home-b.test",
        issuer: "matrix-local/home-b",
        url: homeBUrl,
        ...homeB,
    },
});
