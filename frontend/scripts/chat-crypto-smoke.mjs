// Opt-in, not part of CI: the vendored crypto release works in a browser from
// a PRODUCTION build. `npm run smoke:chat-crypto` (docs/chat-client.md).
//
// Nothing in the app starts the crypto worker yet, so a production build does
// not contain it. This script adds a temporary harness route
// (src/app/chat-crypto-smoke/, removed on every way out) whose client module
// starts the worker the way the chat will (CryptoWorkerClient over
// `new Worker(new URL(...crypto.worker.ts...))`), runs `next build` (without
// the npm hooks: the postbuild check would rightly refuse this build) and
// `next start` on a free port on 127.0.0.1, and drives the pinned headless
// Chromium (the repository's Playwright; no browser is downloaded) to:
//
//   1. open a store in memory, ask `health`, close; then open an IndexedDB
//      store with a passphrase, ask `health`, close and destroy it: every
//      answer through the worker protocol, from the real binding;
//   2. check that `testDoublesForbidden()` is true in the production bundle
//      without anyone calling forbidTestDoubles() (NODE_ENV is inlined), so
//      FakeCrypto, which checks it in its constructor, cannot be constructed;
//      and that no file of the build carries the test double at all;
//   3. record how the .wasm is served (URL, Content-Type, Cache-Control,
//      Content-Encoding, size) and that /login requests no worker or .wasm.
//
// It then stops the server it started (by its process group id), removes the
// harness route and the build it made (`.next`, except Next's cache), and
// exits non-zero on any failure. Run `npm run build` again before
// `next start` afterwards.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { copyChatCrypto } from "./copy-chat-crypto.mjs";
import { TEST_DOUBLE_MARKERS, findCryptoInBuild } from "./check-chat-crypto-unloaded.mjs";

const frontend = join(dirname(fileURLToPath(import.meta.url)), "..");
const route = join(frontend, "src", "app", "chat-crypto-smoke");
const nextDir = join(frontend, ".next");
const ROUTE_PATH = "/chat-crypto-smoke";

const HARNESS = `"use client";
// Temporary: written and removed by scripts/chat-crypto-smoke.mjs. Never commit.
import { testDoublesForbidden } from "@/vendor/chat-crypto/js/index.js";
import { CryptoWorkerClient } from "@/vendor/chat-crypto/js/worker-protocol/index.js";

async function run() {
    const steps: { step: string; ok: boolean; detail?: unknown }[] = [];
    const record = (step: string, result: { ok: boolean; value?: unknown; error?: unknown }) => {
        steps.push({ step, ok: result.ok, detail: result.ok ? undefined : result.error });
        return result;
    };
    const productionRefusesDoubles = testDoublesForbidden();
    const client = new CryptoWorkerClient({
        spawn: () => {
            const worker = new Worker(new URL("../lib/chat/crypto.worker.ts", import.meta.url), { type: "module" });
            return { endpoint: worker, terminate: () => worker.terminate() };
        },
        transport: {
            send: async () => ({ ok: false as const, retryable: false, message: "no homeserver in the smoke test" }),
        },
    });
    const started = performance.now();
    try {
        record("open (memory)", await client.open({ userId: "@smoke:localhost", deviceId: "SMOKEMEM", storeName: null, passphrase: null }));
        const health = record("health (memory)", await client.health());
        record("close (memory)", await client.close());
        const store = "chat-crypto-smoke-" + Date.now();
        const passphrase = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
        record("open (IndexedDB)", await client.open({ userId: "@smoke:localhost", deviceId: "SMOKEIDB", storeName: store, passphrase }));
        record("health (IndexedDB)", await client.health());
        record("close (IndexedDB)", await client.close());
        record("destroy (IndexedDB)", await client.destroy(store));
        return { steps, productionRefusesDoubles, health: health.ok ? health.value : null, ms: Math.round(performance.now() - started) };
    } finally {
        client.terminate();
    }
}

if (typeof window !== "undefined") {
    (window as unknown as { __chatCryptoSmoke: typeof run }).__chatCryptoSmoke = run;
}

export default function ChatCryptoSmoke() {
    return <p>chat-crypto smoke</p>;
}
`;

const children = new Set();
let cleaned = false;
function cleanup() {
    if (cleaned) return;
    cleaned = true;
    for (const child of children) {
        // Our own server, by the process group we started it in.
        try {
            process.kill(-child.pid, "SIGTERM");
        } catch {
            // already gone
        }
    }
    rmSync(route, { recursive: true, force: true });
    if (existsSync(nextDir)) {
        for (const entry of readdirSync(nextDir)) if (entry !== "cache") rmSync(join(nextDir, entry), { recursive: true, force: true });
    }
}
for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
        cleanup();
        process.exit(signal === "SIGINT" ? 130 : 143);
    });
}

function freePort() {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

async function waitFor(url, ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
        try {
            const res = await fetch(url, { redirect: "manual" });
            if (res.status < 500) return;
        } catch {
            // not listening yet
        }
        await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`${url} did not answer within ${ms / 1000}s`);
}

const failures = [];
const check = (ok, message) => {
    console.log(`${ok ? "✓" : "✗"} ${message}`);
    if (!ok) failures.push(message);
};

async function main() {
    if (existsSync(route)) throw new Error(`${route} exists: remove it first (a smoke run did not finish?)`);
    const copied = copyChatCrypto();
    if (!copied.ok) throw new Error(`the release does not match its manifest:\n  ${copied.problems.join("\n  ")}`);

    mkdirSync(route, { recursive: true });
    writeFileSync(join(route, "page.tsx"), HARNESS);

    console.log("• next build (with the temporary harness route)…");
    const nextBin = join(frontend, "node_modules", ".bin", "next");
    const built = spawnSync(nextBin, ["build"], { cwd: frontend, stdio: "inherit", env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" } });
    if (built.status !== 0) throw new Error(`next build exited ${built.status}`);

    const found = findCryptoInBuild(nextDir);
    check(found.some((f) => f.marker === "chat-crypto.forbid-test-doubles"), "the harness build contains the worker (the postbuild check would refuse it: a control)");
    check(!found.some((f) => TEST_DOUBLE_MARKERS.includes(f.marker)), "no file of the build carries the test double");

    const port = await freePort();
    const server = spawn(nextBin, ["start", "-p", String(port), "-H", "127.0.0.1"], {
        cwd: frontend,
        detached: true,
        stdio: ["ignore", "ignore", "inherit"],
        env: { ...process.env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" },
    });
    children.add(server);
    const origin = `http://127.0.0.1:${port}`;
    await waitFor(`${origin}${ROUTE_PATH}`, 60_000);

    // The repository's Playwright (root devDependency) with its pinned Chromium, already in the cache.
    const require = createRequire(join(frontend, "..", "package.json"));
    const { chromium } = require("@playwright/test");
    const browser = await chromium.launch({ headless: true });
    try {
        const context = await browser.newContext();
        const seen = [];
        context.on("response", (res) => seen.push(res));

        // An existing route first: nothing crypto is requested.
        const login = await context.newPage();
        await login.goto(`${origin}/login`, { waitUntil: "networkidle" });
        const loginUrls = seen.map((r) => r.url());
        seen.length = 0;
        const loginCrypto = loginUrls.filter((u) => /\.wasm|turbopack-worker|crypto/.test(u));
        check(loginCrypto.length === 0, `/login requests no worker, crypto or .wasm file (${loginUrls.length} requests${loginCrypto.length ? `: ${loginCrypto.join(", ")}` : ""})`);
        await login.close();

        const page = await context.newPage();
        const errors = [];
        page.on("pageerror", (e) => errors.push(String(e)));
        await page.goto(`${origin}${ROUTE_PATH}`, { waitUntil: "load" });
        await page.waitForFunction(() => typeof window.__chatCryptoSmoke === "function", null, { timeout: 60_000 });
        const result = await page.evaluate(() => window.__chatCryptoSmoke());
        for (const s of result.steps) check(s.ok, `${s.step}${s.ok ? "" : `: ${JSON.stringify(s.detail)}`}`);
        check(result.steps.length === 7, "all seven calls answered");
        check(result.productionRefusesDoubles === true, "testDoublesForbidden() is true in the production bundle (FakeCrypto's constructor refuses)");
        console.log(`  first open to destroy: ${result.ms} ms; health: ${JSON.stringify(result.health)}`);
        check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join("; ")}` : ""}`);

        // A worker's response bodies are not readable through Playwright: fetch the same URLs again.
        const loginSet = new Set(loginUrls);
        const assets = [...new Set(seen.map((r) => r.url()))].filter((u) => !loginSet.has(u) && /\/_next\/static\//.test(u));
        const wasmUrl = assets.find((u) => u.endsWith(".wasm"));
        check(!!wasmUrl, "the .wasm was fetched");
        for (const url of assets) {
            const res = await fetch(url, { headers: { "accept-encoding": "gzip" } });
            const body = Buffer.from(await res.arrayBuffer());
            const path = new URL(url).pathname;
            console.log(
                `  ${path}: ${res.headers.get("content-type")}; cache-control: ${res.headers.get("cache-control")}; content-encoding: ${res.headers.get("content-encoding") ?? "none"}; ${body.length} B raw, ${gzipSync(body, { level: 9 }).length} B gzip -9`,
            );
            if (url === wasmUrl) {
                check(res.headers.get("content-type") === "application/wasm", "the .wasm is served as application/wasm");
                const want = JSON.parse(readFileSync(join(frontend, "src/vendor/chat-crypto/release-manifest.json"), "utf8")).files["binding/pkg/matrix_sdk_crypto_wasm_bg.wasm"].sha256;
                check(createHash("sha256").update(body).digest("hex") === want, "the served .wasm is the release's, byte for byte");
            }
        }
        await context.close();
    } finally {
        await browser.close();
    }
}

try {
    await main();
} catch (error) {
    failures.push(String(error?.message ?? error));
    console.error(`✗ ${error?.message ?? error}`);
} finally {
    cleanup();
}
if (existsSync(route)) failures.push("the harness route was not removed");
console.log(failures.length ? `✗ ${failures.length} failure(s)` : "✓ the vendored crypto works in headless Chromium from a production build");
process.exit(failures.length ? 1 : 0);
