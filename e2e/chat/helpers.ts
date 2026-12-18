import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";

export function requiredEnv(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) {
        throw new Error(`${name} is required — run through scripts/chat-e2e.sh`);
    }
    return value;
}

export function rootDir(): string {
    return path.resolve(__dirname, "../..");
}

export async function ensureConfirmedUser(email: string, password: string): Promise<string> {
    const authUrl = requiredEnv("CHAT_E2E_AUTH_URL");
    const serviceKey = requiredEnv("CHAT_E2E_AUTH_SERVICE_KEY");
    const res = await fetch(`${authUrl}/admin/users`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${serviceKey}`,
        },
        body: JSON.stringify({
            email,
            password,
            email_confirm: true,
        }),
    });
    const text = await res.text();
    if (!res.ok) {
        throw new Error(`Failed to create GoTrue user ${email}: ${res.status} ${text}`);
    }
    const parsed = JSON.parse(text) as { id?: string; user?: { id?: string } };
    const id = parsed.id ?? parsed.user?.id;
    if (!id) {
        throw new Error(`GoTrue user response missing id for ${email}: ${text}`);
    }
    return id;
}

/** Accepts first-run chat name and S8b chat terms gates when shown, while leaving already-accepted or secondary-device gates untouched. */
export async function acceptChatTermsIfPrompted(page: Page): Promise<void> {
    const newChatBtn = page
        .getByRole("complementary", { name: "Sidebar" })
        .getByRole("button", { name: "New chat" });
    const approveHeading = page.getByRole("heading", { name: "Approve this browser from another device of yours" });
    const termsHeading = page.getByRole("heading", { name: "Accept chat terms to continue" });
    const handleHeading = page.getByRole("heading", { name: "Choose your chat name" });
    const readyGate = newChatBtn.or(approveHeading).or(termsHeading);

    await expect(handleHeading.or(readyGate)).toBeVisible({ timeout: 45_000 });
    if (await handleHeading.isVisible()) {
        const handle = `e2e-${crypto.randomBytes(4).toString("hex")}`;
        await page.getByLabel("Chat name").fill(handle);
        await page.getByRole("button", { name: "Continue to chat" }).click();
        await expect(readyGate).toBeVisible({ timeout: 30_000 });
    }
    if (await termsHeading.isVisible()) {
        await page.getByRole("checkbox").check();
        await page.getByRole("button", { name: "Accept and continue" }).click();
    }
}

export async function signInAndOpenChat(
    browser: Browser,
    baseURL: string,
    email: string,
    password: string,
): Promise<{ context: BrowserContext; page: Page }> {
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    await page.goto("/login");
    await page.fill("#email", email);
    await page.fill("#password", password);
    await page.click('button[type="submit"]');
    await page.waitForURL(/\/assistant/, { timeout: 30_000 });
    await page.goto("/chat");
    await acceptChatTermsIfPrompted(page);
    return { context, page };
}

export async function readMatrixAccount(page: Page): Promise<{
    enabled: boolean;
    server_name?: string;
    user_id?: string | null;
    state?: string;
}> {
    return page.evaluate(async () => {
        const res = await fetch("/api/matrix/account", { credentials: "include" });
        if (!res.ok) throw new Error(`/api/matrix/account -> ${res.status}`);
        return res.json();
    });
}

export function assertNoTestDoubleInNextBuild(nextDir: string): { fileCount: number } {
    if (!fs.existsSync(path.join(nextDir, "static"))) {
        throw new Error(`No production build at ${nextDir}`);
    }
    let fileCount = 0;
    const hits: string[] = [];
    function walk(dir: string) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const abs = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (dir === nextDir && entry.name === "cache") continue;
                walk(abs);
            } else if (entry.isFile()) {
                fileCount += 1;
                const text = fs.readFileSync(abs, "utf8");
                if (text.includes("chat_crypto_test_double")) {
                    hits.push(path.relative(nextDir, abs));
                }
            }
        }
    }
    walk(nextDir);
    if (hits.length > 0) {
        throw new Error(`Found chat_crypto_test_double in production build: ${hits.join(", ")}`);
    }
    return { fileCount };
}

export function matrixCompose(...args: string[]): string {
    const project = requiredEnv("CHAT_E2E_MATRIX_PROJECT");
    const matrixDir = requiredEnv("CHAT_E2E_MATRIX_DIR");
    const res = spawnSync(
        "docker",
        ["compose", "-p", project, "-f", path.join(matrixDir, "compose.yml"), ...args],
        { encoding: "utf8", env: process.env },
    );
    if (res.status !== 0) {
        throw new Error(`docker compose ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
    }
    return res.stdout;
}

export function matrixPsql(dbService: "db-a" | "db-b", sql: string): string[][] {
    const out = matrixCompose(
        "exec",
        "-T",
        dbService,
        "psql",
        "-U",
        "synapse",
        "-d",
        "synapse",
        "-tA",
        "-F",
        "\t",
        "-c",
        sql,
    );
    return out
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("\t"));
}

export function appDbPsql(sql: string): string[][] {
    const res = spawnSync(
        "docker",
        [
            "compose",
            "-p",
            "mike-chat-e2e",
            "-f",
            path.join(rootDir(), "docker-compose.yml"),
            "exec",
            "-T",
            "db",
            "psql",
            "-U",
            "postgres",
            "-d",
            "postgres",
            "-tA",
            "-F",
            "\t",
            "-c",
            sql,
        ],
        { encoding: "utf8", env: process.env },
    );
    if (res.status !== 0) {
        throw new Error(`app psql failed (${res.status}): ${res.stderr}`);
    }
    return res.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("\t"));
}

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (value && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        return `{${Object.keys(obj)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
            .join(",")}}`;
    }
    return JSON.stringify(value);
}

const unpaddedB64 = (buf: Buffer) => buf.toString("base64").replace(/=+$/, "");

function signedJson<T extends Record<string, unknown>>(
    object: T,
    userId: string,
    keyId: string,
    privateKey: crypto.KeyObject,
): T & { signatures: Record<string, Record<string, string>> } {
    const { signatures: _s, unsigned: _u, ...rest } = object as Record<string, unknown>;
    const sig = unpaddedB64(crypto.sign(null, Buffer.from(canonicalJson(rest)), privateKey));
    return {
        ...object,
        signatures: {
            [userId]: {
                [`ed25519:${keyId}`]: sig,
            },
        },
    };
}

export interface StockMatrixClient {
    userId: string;
    deviceId: string;
    accessToken: string;
    since: string | null;
    toDeviceEvents: Array<{ type?: string; sender?: string; content?: unknown }>;
    rawSyncs: string[];
}

export async function createStockMatrixClient(
    baseUrl: string,
    stateDir: string,
    homeId: "home-a" | "home-b",
    localpart: string,
): Promise<StockMatrixClient> {
    const sharedSecret = fs
        .readFileSync(path.join(stateDir, homeId, "registration_shared_secret"), "utf8")
        .trim();
    const nonceRes = await fetch(`${baseUrl}/_synapse/admin/v1/register`);
    if (!nonceRes.ok) throw new Error(`nonce failed: ${nonceRes.status}`);
    const { nonce } = (await nonceRes.json()) as { nonce: string };
    const password = crypto.randomBytes(16).toString("hex");
    const mac = crypto
        .createHmac("sha1", sharedSecret)
        .update(`${nonce}\0${localpart}\0${password}\0notadmin`)
        .digest("hex");
    const regRes = await fetch(`${baseUrl}/_synapse/admin/v1/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nonce, username: localpart, password, admin: false, mac }),
    });
    if (!regRes.ok) throw new Error(`stock register failed: ${regRes.status} ${await regRes.text()}`);
    const reg = (await regRes.json()) as {
        user_id: string;
        access_token: string;
        device_id: string;
    };

    // Upload standard (non-hybrid) Matrix Olm/Megolm device keys + signed_curve25519 OTKs.
    const edPair = crypto.generateKeyPairSync("ed25519");
    const edPub = unpaddedB64(Buffer.from(edPair.publicKey.export({ format: "jwk" }).x!, "base64url"));
    const curvePub = unpaddedB64(
        Buffer.from(crypto.generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x!, "base64url"),
    );
    const otk1 = unpaddedB64(
        Buffer.from(crypto.generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x!, "base64url"),
    );
    const otk2 = unpaddedB64(
        Buffer.from(crypto.generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x!, "base64url"),
    );
    const deviceKeys = signedJson(
        {
            user_id: reg.user_id,
            device_id: reg.device_id,
            algorithms: ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
            keys: {
                [`ed25519:${reg.device_id}`]: edPub,
                [`curve25519:${reg.device_id}`]: curvePub,
            },
        },
        reg.user_id,
        reg.device_id,
        edPair.privateKey,
    );
    const uploadRes = await fetch(`${baseUrl}/_matrix/client/v3/keys/upload`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${reg.access_token}`,
        },
        body: JSON.stringify({
            device_keys: deviceKeys,
            one_time_keys: {
                "signed_curve25519:AAAAAQ": signedJson({ key: otk1 }, reg.user_id, reg.device_id, edPair.privateKey),
                "signed_curve25519:AAAAAg": signedJson({ key: otk2 }, reg.user_id, reg.device_id, edPair.privateKey),
            },
        }),
    });
    if (!uploadRes.ok) {
        throw new Error(`stock keys/upload failed: ${uploadRes.status} ${await uploadRes.text()}`);
    }

    return {
        userId: reg.user_id,
        deviceId: reg.device_id,
        accessToken: reg.access_token,
        since: null,
        toDeviceEvents: [],
        rawSyncs: [],
    };
}

export async function stockSyncOnce(
    baseUrl: string,
    client: StockMatrixClient,
    timeoutMs = 1500,
): Promise<Record<string, unknown>> {
    const qs = `timeout=${timeoutMs}${client.since ? `&since=${encodeURIComponent(client.since)}` : ""}`;
    const res = await fetch(`${baseUrl}/_matrix/client/v3/sync?${qs}`, {
        headers: { authorization: `Bearer ${client.accessToken}` },
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`stock sync failed: ${res.status} ${text}`);
    client.rawSyncs.push(text);
    const json = JSON.parse(text) as Record<string, unknown>;
    if (typeof json.next_batch === "string") {
        client.since = json.next_batch;
    }
    const toDevice = (json.to_device as { events?: Array<{ type?: string; sender?: string; content?: unknown }> } | undefined)
        ?.events;
    if (Array.isArray(toDevice)) {
        client.toDeviceEvents.push(...toDevice);
    }
    return json;
}

/**
 * Replaces Bob's cross-signing master/self-signing/user-signing identity on
 * home B using the bridge's stored re-authentication password (the real UIA
 * path Synapse enforces under `password_config: only_for_reauth`).
 */
export async function replaceCrossSigningIdentityOnHomeB(args: {
    bobAppUserId: string;
    bobMatrixUserId: string;
    workDir: string;
    matrixBUrl: string;
}): Promise<{ newMasterKey: string }> {
    const admins = JSON.parse(
        fs.readFileSync(path.join(args.workDir, "matrix-admins.json"), "utf8"),
    ) as {
        reauthSecret: string;
        homeB: { loginKey: string; issuer: string; serverName: string; adminAccessToken: string };
    };

    const safeOwner = args.bobAppUserId.replace(/[^a-f0-9-]/gi, "");
    const rows = appDbPsql(
        `select id, owner_user_id, server_name, localpart, reauth_secret_ciphertext, reauth_secret_iv, reauth_secret_tag from public.matrix_accounts where owner_user_id = '${safeOwner}' and server_name = 'home-b.test' limit 1`,
    );
    if (rows.length !== 1) {
        throw new Error(`Expected 1 matrix_accounts row for ${safeOwner}, found ${rows.length}`);
    }
    const [accountId, ownerUserId, serverName, localpart, ciphertext, iv, tag] = rows[0]!;
    const derivedKey = crypto.scryptSync(admins.reauthSecret, "matrix-reauth-secret-v1", 32);
    const decipher = crypto.createDecipheriv("aes-256-gcm", derivedKey, Buffer.from(iv, "base64"));
    decipher.setAAD(
        Buffer.from(["matrix-reauth-secret-v1", accountId, ownerUserId, serverName, localpart].join("\0"), "utf8"),
    );
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    const reauthPassword = Buffer.concat([
        decipher.update(Buffer.from(ciphertext, "base64")),
        decipher.final(),
    ]).toString("utf8");

    // Mint an EdDSA (Ed25519) login JWT for Bob on home B and sign in as a new device.
    const now = Math.floor(Date.now() / 1000);
    const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const header = b64url({ alg: "EdDSA", typ: "JWT" });
    const claims = b64url({
        sub: localpart,
        iss: admins.homeB.issuer,
        aud: admins.homeB.serverName,
        iat: now,
        exp: now + 60,
        jti: crypto.randomBytes(16).toString("hex"),
    });
    const priv = crypto.createPrivateKey(admins.homeB.loginKey);
    const sig = crypto
        .sign(null, Buffer.from(`${header}.${claims}`), priv)
        .toString("base64url");
    const loginJwt = `${header}.${claims}.${sig}`;

    const loginRes = await fetch(`${args.matrixBUrl}/_matrix/client/v3/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            type: "org.matrix.login.jwt",
            token: loginJwt,
            initial_device_display_name: "Replacement test",
        }),
    });
    if (!loginRes.ok) {
        throw new Error(`Bob replacement login failed: ${loginRes.status} ${await loginRes.text()}`);
    }
    const login = (await loginRes.json()) as { access_token: string; device_id: string };

    // Generate brand-new cross-signing keys.
    const genEd = () => {
        const pair = crypto.generateKeyPairSync("ed25519");
        return {
            pub: unpaddedB64(Buffer.from(pair.publicKey.export({ format: "jwk" }).x!, "base64url")),
            priv: pair.privateKey,
        };
    };
    const master = genEd();
    const selfSigning = genEd();
    const userSigning = genEd();
    const uploadBody = {
        master_key: {
            user_id: args.bobMatrixUserId,
            usage: ["master"],
            keys: { [`ed25519:${master.pub}`]: master.pub },
        },
        self_signing_key: signedJson(
            {
                user_id: args.bobMatrixUserId,
                usage: ["self_signing"],
                keys: { [`ed25519:${selfSigning.pub}`]: selfSigning.pub },
            },
            args.bobMatrixUserId,
            master.pub,
            master.priv,
        ),
        user_signing_key: signedJson(
            {
                user_id: args.bobMatrixUserId,
                usage: ["user_signing"],
                keys: { [`ed25519:${userSigning.pub}`]: userSigning.pub },
            },
            args.bobMatrixUserId,
            master.pub,
            master.priv,
        ),
    };

    const challengeRes = await fetch(`${args.matrixBUrl}/_matrix/client/v3/keys/device_signing/upload`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${login.access_token}`,
        },
        body: JSON.stringify(uploadBody),
    });
    if (challengeRes.status !== 401) {
        throw new Error(`Expected 401 UIA challenge, got ${challengeRes.status}: ${await challengeRes.text()}`);
    }
    const challenge = (await challengeRes.json()) as { session?: string };
    if (!challenge.session) {
        throw new Error("Missing UIA session on 401 challenge");
    }

    const replaceRes = await fetch(`${args.matrixBUrl}/_matrix/client/v3/keys/device_signing/upload`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${login.access_token}`,
        },
        body: JSON.stringify({
            ...uploadBody,
            auth: {
                type: "m.login.password",
                identifier: { type: "m.id.user", user: args.bobMatrixUserId },
                password: reauthPassword,
                session: challenge.session,
            },
        }),
    });
    if (!replaceRes.ok) {
        throw new Error(`Cross-signing replacement failed: ${replaceRes.status} ${await replaceRes.text()}`);
    }

    // Log out the temporary helper device so Bob's device list stays clean.
    await fetch(`${args.matrixBUrl}/_matrix/client/v3/logout`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${login.access_token}`,
        },
        body: "{}",
    });

    // Touch profile or query keys to verify the new master key is published on home B.
    const qRes = await fetch(`${args.matrixBUrl}/_matrix/client/v3/keys/query`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${admins.homeB.adminAccessToken}`,
        },
        body: JSON.stringify({ device_keys: { [args.bobMatrixUserId]: [] } }),
    });
    if (!qRes.ok) {
        throw new Error(`keys/query check failed: ${qRes.status}`);
    }
    const qJson = (await qRes.json()) as {
        master_keys?: Record<string, { keys?: Record<string, string> }>;
    };
    const published = Object.values(qJson.master_keys?.[args.bobMatrixUserId]?.keys ?? {})[0];
    if (published !== master.pub) {
        throw new Error(`Published master key mismatch: expected ${master.pub}, got ${published}`);
    }
    return { newMasterKey: master.pub };
}
