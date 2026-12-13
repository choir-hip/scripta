// After `next build` (`postbuild`): enforces chat-crypto bundle isolation
// (Mission 21 S5):
// - No file anywhere in the build (browser or server) may contain any test
//   double (`FakeCrypto`, `chat_crypto_test_double`, `x.test-double`).
// - No non-chat route (and no shared root/layout/SSR-sync chunk) may load or
//   reference the crypto worker, `@/vendor/chat-crypto`, the worker protocol,
//   or its `.wasm`.
// - Only `/chat` and `/chat/[roomId]` (via lazy client dynamic chunks) may
//   reference the crypto worker / binding / `.wasm`.
//
// Exits 1, naming each violating file and marker, after removing the build
// (everything in NEXT_DIR except Next's compile cache) so `next start` cannot
// serve it.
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

const ALLOWED_CHAT_ROUTE_KEYS = new Set([
    "/(pages)/chat/page",
    "/(pages)/chat/[roomId]/page",
]);

const ALLOWED_CHAT_MANIFEST_RE =
    /^server\/app\/\(pages\)\/chat(\/\[roomId\])?\/page(_client-reference-manifest\.js|\/(react-loadable-manifest|build-manifest)\.json)$/;

const STATIC_REF_RE = /(?:\/_next\/)?(static\/(?:chunks|media)\/[A-Za-z0-9._-]+)/g;

function normalizeStaticPath(ref) {
    if (typeof ref !== "string") return null;
    const stripped = ref.replace(/^\/_next\//, "").replace(/^\/+/, "");
    return stripped.startsWith("static/") ? stripped : null;
}

function addRefs(target, refs) {
    if (!Array.isArray(refs)) return;
    for (const ref of refs) {
        const norm = normalizeStaticPath(ref);
        if (norm) target.add(norm);
    }
}

function parseClientReferenceManifest(text) {
    const marker = "] = ";
    const idx = text.indexOf(marker);
    if (idx === -1) return null;
    const jsonText = text.slice(idx + marker.length).replace(/;\s*$/, "");
    try {
        return JSON.parse(jsonText);
    } catch {
        return null;
    }
}

function collectBuildManifest(json, { rootSet, chatSyncSet, nonChatSet }) {
    addRefs(rootSet, json.polyfillFiles);
    addRefs(rootSet, json.rootMainFiles);
    addRefs(rootSet, json.lowPriorityFiles);
    if (json.pages && typeof json.pages === "object") {
        for (const files of Object.values(json.pages)) {
            addRefs(rootSet, files);
        }
    }
    if (json.pagesChunkGroupBootstrapParams && typeof json.pagesChunkGroupBootstrapParams === "object") {
        for (const [routeKey, params] of Object.entries(json.pagesChunkGroupBootstrapParams)) {
            const target = ALLOWED_CHAT_ROUTE_KEYS.has(routeKey) ? chatSyncSet : nonChatSet;
            addRefs(target, params?.otherChunks);
        }
    }
}

function expandReachable(nextDir, seeds) {
    const visited = new Set();
    const queue = [...seeds];
    while (queue.length > 0) {
        const rel = queue.pop();
        if (!rel || visited.has(rel)) continue;
        visited.add(rel);
        if (!rel.endsWith(".js")) continue;
        const abs = join(nextDir, rel);
        if (!existsSync(abs)) continue;
        const text = readFileSync(abs, "utf8");
        for (const match of text.matchAll(STATIC_REF_RE)) {
            const child = match[1];
            if (child && !visited.has(child)) {
                queue.push(child);
            }
        }
    }
    return visited;
}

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

function collectRouteReachability(nextDir) {
    const rootSet = new Set();
    const nonChatSeeds = new Set();
    const chatSyncSeeds = new Set();
    const chatLazySeeds = new Set();
    const chatClientModuleSeeds = new Set();

    const topManifest = join(nextDir, "build-manifest.json");
    if (existsSync(topManifest)) {
        try {
            collectBuildManifest(JSON.parse(readFileSync(topManifest, "utf8")), {
                rootSet,
                chatSyncSet: chatSyncSeeds,
                nonChatSet: nonChatSeeds,
            });
        } catch {
            // Treat unreadable manifest as empty so unowned checks still fail closed.
        }
    }

    const serverAppDir = join(nextDir, "server", "app");
    if (existsSync(serverAppDir)) {
        for (const { path, rel: subRel } of files(serverAppDir)) {
            const rel = `server/app/${subRel}`;
            const isChatRoute = ALLOWED_CHAT_MANIFEST_RE.test(rel);
            if (rel.endsWith("_client-reference-manifest.js")) {
                const manifest = parseClientReferenceManifest(readFileSync(path, "utf8"));
                if (!manifest) continue;
                if (manifest.clientModules && typeof manifest.clientModules === "object") {
                    for (const mod of Object.values(manifest.clientModules)) {
                        addRefs(isChatRoute ? chatClientModuleSeeds : nonChatSeeds, mod?.chunks);
                    }
                }
                if (manifest.entryJSFiles && typeof manifest.entryJSFiles === "object") {
                    for (const filesList of Object.values(manifest.entryJSFiles)) {
                        addRefs(isChatRoute ? chatSyncSeeds : nonChatSeeds, filesList);
                    }
                }
            } else if (rel.endsWith("/react-loadable-manifest.json")) {
                try {
                    const manifest = JSON.parse(readFileSync(path, "utf8"));
                    const target = isChatRoute ? chatLazySeeds : nonChatSeeds;
                    for (const entry of Object.values(manifest)) {
                        addRefs(target, entry?.files);
                    }
                } catch {
                    // Ignore malformed JSON; unowned check remains fail-closed.
                }
            } else if (rel.endsWith("/build-manifest.json")) {
                try {
                    collectBuildManifest(JSON.parse(readFileSync(path, "utf8")), {
                        rootSet,
                        chatSyncSet: chatSyncSeeds,
                        nonChatSet: nonChatSeeds,
                    });
                } catch {
                    // Ignore malformed JSON; unowned check remains fail-closed.
                }
            }
        }
    }

    const allNonChatSeeds = new Set([...rootSet, ...nonChatSeeds]);
    const nonChatReachable = expandReachable(nextDir, allNonChatSeeds);
    const chatAllowedSeeds =
        chatLazySeeds.size > 0
            ? chatLazySeeds
            : new Set([...chatClientModuleSeeds].filter((c) => !nonChatReachable.has(c)));
    const chatAllowedReachable = expandReachable(nextDir, chatAllowedSeeds);

    return { nonChatReachable, chatSyncSeeds, chatAllowedReachable };
}

/**
 * Every file of the build that carries a marker it must not: [{ file, marker }].
 * - Test double markers are forbidden everywhere in the build.
 * - Worker/crypto/WASM markers in static assets are allowed ONLY in lazy chunks
 *   exclusively reachable from `/chat` or `/chat/[roomId]` (never in shared root
 *   chunks, non-chat routes, or eager entry chunks).
 */
export function findCryptoInBuild(nextDir) {
    if (!existsSync(join(nextDir, "static"))) throw new Error(`no build at ${nextDir} (no static/ folder): run next build first`);
    const found = [];
    const staticWorkerHits = [];
    for (const { path, rel } of files(nextDir)) {
        const browser = rel.startsWith("static/");
        const name = rel.split("/").pop();
        const text = readFileSync(path).toString("latin1");
        for (const marker of TEST_DOUBLE_MARKERS) {
            if (name.includes(marker) || text.includes(marker)) found.push({ file: rel, marker });
        }
        if (browser) {
            for (const marker of WORKER_MARKERS) {
                if (name.includes(marker) || text.includes(marker)) staticWorkerHits.push({ file: rel, marker });
            }
        }
    }
    if (staticWorkerHits.length === 0) return found;

    const { nonChatReachable, chatSyncSeeds, chatAllowedReachable } =
        collectRouteReachability(nextDir);

    for (const hit of staticWorkerHits) {
        const exclusivelyChatLazy =
            chatAllowedReachable.has(hit.file) &&
            !nonChatReachable.has(hit.file) &&
            !chatSyncSeeds.has(hit.file);
        if (!exclusivelyChatLazy) {
            found.push(hit);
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
        console.error("chat-crypto: production build leaked crypto outside lazy /chat chunks or shipped a test double:");
        for (const { file, marker } of found) console.error(`  ${file}: ${marker}`);
        removeBuild(nextDir);
        console.error(`chat-crypto: removed the build in ${nextDir} (its cache kept), so it cannot be served`);
        process.exit(1);
    }
    console.log("chat-crypto: crypto worker/WASM isolated to lazy /chat chunks only, zero non-chat route leaks, and zero test doubles in the build");
}
