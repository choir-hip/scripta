// After `next build` (`postbuild`): the production build ships none of the
// chat's crypto. Package F2 vendors the release and adds the worker entry
// (src/app/lib/chat/crypto.worker.ts), but nothing may start it yet, so no
// browser asset may contain the worker, the binding or its .wasm, and no
// file of the build, browser or server, may contain the package's test
// double. Exits 1, naming each file and what it found, after removing the
// build (everything in NEXT_DIR but Next's cache), so `next start` cannot
// serve it: npm stops after a failed `postbuild`, but the output would
// otherwise stay on disk, servable.
//
// When the chat's route starts the worker (docs/chat-client.md), the browser
// markers are allowed in the chunks that route loads and nowhere else; this
// check must then learn the route's chunks from the build's manifests rather
// than be dropped.
//
//   node scripts/check-chat-crypto-unloaded.mjs [NEXT_DIR]   (default .next)
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** What only the worker, the binding or its .wasm put into a browser asset. */
export const WORKER_MARKERS = [
    // guard.js's realm flag, which forbidTestDoubles() sets: a string, so minifying keeps it.
    "chat-crypto.forbid-test-doubles",
    // The binding's file names and its own error text.
    "matrix_sdk_crypto_wasm",
    // The worker entry's name, in a dev chunk or the source Turbopack publishes beside it.
    "crypto.worker",
    // The worker protocol (js/worker-protocol/index.js), which carries none of
    // the above: its own error messages, one shared and one from each side
    // (CryptoWorkerClient, serveCryptoPort), so a bundle of either half is found.
    "the client and the crypto side speak different protocol versions",
    "the crypto side sent a malformed result",
    "the client sent a malformed transport answer",
];
/** What only the test double (FakeCrypto) carries. */
export const TEST_DOUBLE_MARKERS = ["chat_crypto_test_double", "x.test-double", "FakeCrypto"];

// The build's own cache holds every module Turbopack has seen; it is not served.
const SKIP = new Set(["cache"]);

function* files(dir, rel = "") {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!rel && SKIP.has(entry.name)) continue;
        const path = join(dir, entry.name);
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        const stat = lstatSync(path);
        if (stat.isDirectory()) yield* files(path, relPath);
        else if (stat.isFile()) yield { path, rel: relPath };
    }
}

/** Every file of the build that carries a marker it must not: [{ file, marker }]. */
export function findCryptoInBuild(nextDir) {
    if (!existsSync(join(nextDir, "static"))) throw new Error(`no build at ${nextDir} (no static/ folder): run next build first`);
    const found = [];
    for (const { path, rel } of files(nextDir)) {
        const browser = rel.startsWith("static/");
        const markers = browser ? [...WORKER_MARKERS, ...TEST_DOUBLE_MARKERS] : TEST_DOUBLE_MARKERS;
        const name = rel.split("/").pop();
        const text = readFileSync(path).toString("latin1");
        for (const marker of markers) {
            if (name.includes(marker) || text.includes(marker)) found.push({ file: rel, marker });
        }
    }
    return found;
}

/** Removes a build, keeping only Next's compile cache (not servable: `next start` needs BUILD_ID and the rest). */
export function removeBuild(nextDir) {
    for (const entry of readdirSync(nextDir)) if (!SKIP.has(entry)) rmSync(join(nextDir, entry), { recursive: true, force: true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const nextDir = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..", ".next"));
    const found = findCryptoInBuild(nextDir);
    if (found.length) {
        console.error("chat-crypto: the production build ships crypto that nothing may load yet (docs/chat-client.md):");
        for (const { file, marker } of found) console.error(`  ${file}: ${marker}`);
        removeBuild(nextDir);
        console.error(`chat-crypto: removed the build in ${nextDir} (its cache kept), so it cannot be served`);
        process.exit(1);
    }
    console.log("chat-crypto: no route loads the crypto worker or its .wasm, and no test double is in the build");
}
