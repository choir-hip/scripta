// The port in headless Chrome: serves the built package (dist/), the built
// binding and the shared homeserver on 127.0.0.1, starts Chrome with a
// fresh profile, loads page.html (Alice and Bob, each a CryptoWorkerClient
// over a dedicated worker running WasmCrypto on IndexedDB with a
// passphrase), reloads it, and checks what each load reports; then the
// owner lock across several tabs of one origin (tabs-runner.mjs). Driven over
// the DevTools protocol with Node's own WebSocket: no dependencies. The
// Chrome launch and DevTools client follow the binding's own browser test
// (packages/matrix-crypto/wasm-binding/tests/browser.mjs).
//
// Chrome runs sandboxed. Only in CI (CI=true), and only if a sandboxed
// start fails, it is started again with --no-sandbox; the page then still
// runs only our own files from 127.0.0.1.
//
//   npm run build && node test/chrome/run.mjs [binding package dir]
//   npm run build && node test/chrome/run.mjs --measure   (measure.html: timings, not a test)
//   ... --measure --quiet [--throttle=6]   (quiet syncs only)
//
// Chrome: $CHROME, else Google Chrome or Chromium where they usually are.
// The binding: the argument, else $HYBRID_BINDING_PKG, else the shared
// build folder's (binding.sh), checked to be built from this checkout. Exits non-zero on any failure.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Homeserver } from "../../../matrix-crypto/test-support/homeserver.mjs";
import { ownerLockTest } from "./tabs-runner.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const MEASURE = process.argv.includes("--measure");
// --throttle=N: Chrome's CPU slowed N times (DevTools' CPU throttling), for the measurement.
// --quiet (with --measure): only the quiet-sync timings.
const QUIET = process.argv.includes("--quiet");
const THROTTLE = Number(process.argv.find((a) => a.startsWith("--throttle="))?.slice("--throttle=".length) ?? 1);
const pkgArg = process.argv.slice(2).find((a) => !a.startsWith("--"));
// The same check as verify.sh and the Node tests (binding.sh --check): a missing build, or one from other sources, stops here.
const checked = spawnSync("bash", [fileURLToPath(new URL("../../binding.sh", import.meta.url)), "--check"], {
    encoding: "utf8",
    env: pkgArg ? { ...process.env, HYBRID_BINDING_PKG: pkgArg } : process.env,
});
if (checked.status !== 0) {
    console.error(checked.stderr.trim());
    process.exit(1);
}
const pkg = checked.stdout.trim();
const dist = fileURLToPath(new URL("../../dist/", import.meta.url));
const TIMEOUT_MS = Number(process.env.HYBRID_BROWSER_TIMEOUT_MS ?? (MEASURE ? 3_600_000 : 600_000));

function findChrome() {
    if (process.env.CHROME) return process.env.CHROME;
    const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if (existsSync(mac)) return mac;
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
        const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
        if (found) return found;
    }
    throw new Error("Chrome not found: set CHROME");
}

const TYPES = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" };

/**
 * The owner-lock test's homeserver: one for every tab (tabs.mjs), here.
 * POST /hs/answer answers a request; /hs/sync-input gives a device's next
 * sync (the same one again until /hs/sync-done says it succeeded, as a
 * server delivers a sync again from the same position). /hs/observe keeps
 * what a worker reports by synchronous XHR, /hs/observed gives it back.
 */
function tabsHomeserver() {
    const hs = new Homeserver();
    const tokens = {};
    const pending = {};
    /** What workers reported by synchronous XHR (worker.mjs, from their loss on). */
    const observed = [];
    return (path, q) => {
        if (path === "observe") {
            observed.push(q);
            return null;
        }
        if (path === "observed") return observed.filter((x) => x.label === q.label);
        const key = `${q.user}|${q.device}`;
        if (path === "answer") return hs.answer(q.kind, q.user, q.device, q.body, q.eventType);
        if (path === "sync-done") {
            tokens[key] = (tokens[key] ?? 0) + 1;
            delete pending[key];
            return null;
        }
        if (path === "sync-input") {
            const n = tokens[key] ?? 0;
            pending[key] ??= {
                since: n === 0 ? null : `s${n}`,
                nextBatch: `s${n + 1}`,
                toDevice: hs.takeInbox(q.user, q.device),
                deviceLists: { changed: hs.changedSince(q.user, q.device), left: [] },
                oneTimeKeyCounts: hs.counts(q.user, q.device),
                unusedFallbackKeyTypes: hs.unusedFallbacks(q.user, q.device),
            };
            // Low counts make the machine upload keys: a sync with a request in it.
            if (!q.lowCounts) return pending[key];
            return { ...pending[key], oneTimeKeyCounts: Object.fromEntries(Object.keys({ signed_curve25519: 0, ...pending[key].oneTimeKeyCounts }).map((k) => [k, 0])) };
        }
        throw new Error(`no such homeserver call: ${path}`);
    };
}

/** /binding/* the built binding, /dist/* the built package, /chrome/* this directory, /test-support/* the shared homeserver, /hs/* the tabs' homeserver; nothing else. */
function serve() {
    if (!existsSync(join(dist, "worker-protocol", "index.js"))) throw new Error("build the package first (npm run build)");
    const roots = { binding: pkg, dist, chrome: here, "test-support": fileURLToPath(new URL("../../../matrix-crypto/test-support/", import.meta.url)) };
    const tabsHs = tabsHomeserver();
    const server = createServer((req, res) => {
        const [, root, ...rest] = new URL(req.url, "http://x").pathname.split("/");
        if (root === "hs" && req.method === "POST") {
            let body = "";
            req.on("data", (d) => (body += d));
            req.on("end", () => {
                try {
                    const answer = tabsHs(rest.join("/"), JSON.parse(body));
                    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer ?? null));
                } catch (e) {
                    res.writeHead(500).end(String(e?.stack ?? e));
                }
            });
            return;
        }
        const base = roots[root];
        const file = base && resolve(base, ...rest);
        if (!file || !file.startsWith(resolve(base) + sep) || !existsSync(file)) {
            res.writeHead(404).end();
            return;
        }
        res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
        res.end(readFileSync(file));
    });
    return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/** A DevTools protocol connection to the browser, with flat sessions. */
async function devtools(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error("could not connect to Chrome's DevTools"));
    });
    let next = 0;
    const pending = new Map();
    const listeners = [];
    ws.onmessage = ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.id !== undefined && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) reject(new Error(`${msg.error.message}`));
            else resolve(msg.result);
        } else {
            for (const l of listeners) l(msg);
        }
    };
    return {
        send(method, params = {}, sessionId) {
            const id = ++next;
            ws.send(JSON.stringify({ id, method, params, sessionId }));
            return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
        },
        on(listener) {
            listeners.push(listener);
        },
        close() {
            ws.close();
        },
    };
}

/** Starts Chrome; resolves to the process and its DevTools URL. */
function launch(profile, extra) {
    const chrome = spawn(
        findChrome(),
        ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", ...extra, "about:blank"],
        { stdio: ["ignore", "ignore", "pipe"] },
    );
    const url = new Promise((resolve, reject) => {
        let err = "";
        chrome.stderr.on("data", (d) => {
            err += d;
            const m = err.match(/DevTools listening on (ws:\/\/\S+)/);
            if (m) resolve(m[1]);
        });
        chrome.on("exit", (code) => reject(new Error(`Chrome exited (${code}): ${err}`)));
    });
    return { chrome, url };
}

/** The current page's log, printed if the whole test times out. */
let currentLog = [];

async function main() {
    const server = await serve();
    const origin = `http://127.0.0.1:${server.address().port}`;
    const profile = mkdtempSync(join(tmpdir(), "chat-crypto-chrome-"));
    // The profile is removed on every way out: after Chrome has exited, and (synchronously) at process exit.
    const removeProfile = () => {
        for (let i = 0; i < 5 && existsSync(profile); i++) {
            try {
                rmSync(profile, { recursive: true, force: true });
            } catch {
                // Chrome may still be closing a file; try again.
            }
        }
    };
    process.on("exit", removeProfile);
    let { chrome, url } = launch(profile, []);
    // Interrupted (Ctrl-C, or a runner stopping the job): stop the Chrome this run started, by its PID (never by
    // name), wait for it to exit so it no longer writes to the profile, then remove the profile.
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
        process.once(signal, () => {
            const started = chrome;
            const exited = started.exitCode !== null || started.signalCode !== null ? Promise.resolve() : new Promise((r) => started.once("exit", r));
            if (started.pid !== undefined) {
                try {
                    process.kill(started.pid, "SIGKILL");
                } catch {
                    // Already gone.
                }
            }
            void Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]).then(() => {
                removeProfile();
                console.error(`✗ stopped by ${signal}: Chrome (pid ${started.pid}) stopped and its profile removed`);
                process.exit(code);
            });
        });
    }
    const timer = setTimeout(() => {
        for (const line of currentLog) console.log(line);
        console.error(`✗ the browser test did not finish within ${TIMEOUT_MS / 1000} s`);
        chrome.kill("SIGKILL");
        process.exit(1);
    }, TIMEOUT_MS);
    try {
        let wsUrl;
        try {
            wsUrl = await url;
        } catch (e) {
            if (process.env.CI !== "true") throw e;
            console.log(`  Chrome did not start sandboxed (${String(e.message).split("\n")[0]}); in CI, starting it with --no-sandbox`);
            ({ chrome, url } = launch(profile, ["--no-sandbox"]));
            wsUrl = await url;
        }
        const cdp = await devtools(wsUrl);
        const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
        const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
        const page = (method, params) => cdp.send(method, params, sessionId);
        let loaded = () => {};
        /** Settles a page whose module could not even load (a syntax error): it will never set window.done. */
        let broken = () => {};
        // What each page logs (some cases panic on purpose, and the panic
        // hook logs at length): printed only for a page that fails.
        let pageLog = [];
        currentLog = pageLog;
        cdp.on((msg) => {
            if (msg.sessionId !== sessionId) return;
            if (msg.method === "Page.loadEventFired") loaded();
            if (msg.method === "Runtime.consoleAPICalled") {
                pageLog.push(`  [page ${msg.params.type}] ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
            }
            if (msg.method === "Log.entryAdded") pageLog.push(`  [page log ${msg.params.entry.level}] ${msg.params.entry.text} ${msg.params.entry.url ?? ""}`);
            if (msg.method === "Runtime.exceptionThrown") {
                const text = msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text;
                pageLog.push(`  [page exception] ${text}`);
                if (/^SyntaxError/.test(String(text))) broken({ error: `the page's script did not load: ${text}` });
            }
        });
        await page("Page.enable");
        await page("Runtime.enable");
        await page("Log.enable");
        if (THROTTLE > 1) await page("Emulation.setCPUThrottlingRate", { rate: THROTTLE });

        const load = async (action) => {
            pageLog = [];
            currentLog = pageLog;
            const done = new Promise((resolve) => (loaded = resolve));
            const unloadable = new Promise((resolve) => (broken = resolve));
            await action();
            await done;
            // The page's module sets window.done; wait for it, then its result (or fail at once on a page that cannot load).
            const finished = page("Runtime.evaluate", {
                expression: "new Promise((r) => { const t = setInterval(() => { if (window.done) { clearInterval(t); r(window.done); } }, 20); })",
                awaitPromise: true,
                returnByValue: true,
            }).then(({ result }) => result.value);
            return Promise.race([finished, unloadable]);
        };
        let failed = false;
        let checks = 0;
        const report = (r) => {
            if (!r || r.error) {
                for (const line of pageLog) console.log(line);
                console.error(`✗ ${r?.error ?? "the page reported nothing"}`);
                failed = true;
                return;
            }
            console.log(`${r.phase}:`);
            for (const p of r.passed) console.log(`  ✓ ${p}`);
            checks += r.passed.length;
        };
        const t0 = Date.now();
        report(await load(() => page("Page.navigate", { url: `${origin}/chrome/${MEASURE ? "measure" : "page"}.html${QUIET ? "?quiet" : ""}` })));
        if (!failed && !MEASURE) report(await load(() => page("Page.reload", { ignoreCache: true })));
        if (!failed && !MEASURE) {
            const r = await ownerLockTest({ cdp, origin });
            if (r.error) pageLog = r.log;
            report(r);
        }
        cdp.close();
        if (failed) process.exitCode = 1;
        else if (!MEASURE) {
            console.log(`✓ the port in headless Chrome: workers on IndexedDB, a reload, a trap and a new worker, the owner lock across tabs (${checks} checks, ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
        }
    } finally {
        clearTimeout(timer);
        const exited = chrome.exitCode !== null || chrome.signalCode !== null ? Promise.resolve() : new Promise((r) => chrome.once("exit", r));
        chrome.kill();
        server.close();
        // Chrome writes to its profile while it closes: remove it once Chrome has exited (or after 10 s, then at exit).
        await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
        removeProfile();
    }
}

main().catch((e) => {
    console.error(`✗ ${e.stack ?? e}`);
    process.exit(1);
});
