// The release folder's manifest (packages/chat-crypto/release/
// release-manifest.json): every file's sha256 and size, and the inputs it
// was built from. One definition of the inputs, used three ways:
//
//   node release-manifest.mjs write RELEASE TOOLS.json BUILD.json
//       (inside the build container, by build-release.sh) writes
//       RELEASE/release-manifest.json from the files in RELEASE, the inputs
//       of the source tree this script sits in, the tool versions, and how
//       the build ran (BUILD.json: { clean, cache }).
//   node release-manifest.mjs check [--allow-warm] [RELEASE]
//       (no build: packages/chat-crypto/verify.sh and CI) fails unless the
//       files in RELEASE (default: packages/chat-crypto/release) are exactly
//       the manifest's, byte for byte, the manifest's inputs are this
//       checkout's (a changed source, lockfile, pin, patch or build script
//       makes the release stale), and the manifest records a clean build
//       (only a clean build's output may be committed; --allow-warm lifts
//       that for build-release.sh's own check of a --warm build).
//   node release-manifest.mjs compare CHECKED_IN REBUILT
//       (CI, after a rebuild) fails unless the two manifests are identical,
//       naming each file that differs.
//
// The inputs are hashes of files git sees (tracked, or untracked and not
// ignored): in a checkout, `git ls-files`; inside the container, the tree
// build-release.sh copied in, which is the same list.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const binding = dirname(fileURLToPath(import.meta.url));
const repo = join(binding, "..", "..", "..");
const MANIFEST = "release-manifest.json";
const FORMAT = 2;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// What each recorded input covers: repository-relative paths, a trailing
// "/" for a whole folder. Only what the release build reads: a README or a
// test edit does not make the release stale.
const SETS = {
    "packages/matrix-crypto": [
        "packages/matrix-crypto/UPSTREAM",
        "packages/matrix-crypto/rust-toolchain.toml",
        "packages/matrix-crypto/lib.sh",
        "packages/matrix-crypto/apply.sh",
        "packages/matrix-crypto/patches/",
        "packages/matrix-crypto/locks/",
        "packages/matrix-crypto/glue/Cargo.toml",
        "packages/matrix-crypto/glue/src/",
        "packages/matrix-crypto/wasm-binding/Cargo.toml",
        "packages/matrix-crypto/wasm-binding/Cargo.lock",
        "packages/matrix-crypto/wasm-binding/src/",
        "packages/matrix-crypto/wasm-binding/build.sh",
        "packages/matrix-crypto/wasm-binding/package.json",
        "packages/matrix-crypto/wasm-binding/package-lock.json",
        "packages/matrix-crypto/wasm-binding/package-json.mjs",
        "packages/matrix-crypto/wasm-binding/NOTICE",
        "packages/matrix-crypto/wasm-binding/Dockerfile",
        "packages/matrix-crypto/wasm-binding/build-release.sh",
        "packages/matrix-crypto/wasm-binding/release-manifest.mjs",
        "packages/matrix-crypto/wasm-binding/third-party-notices.mjs",
    ],
    "packages/pqolm": [
        "packages/pqolm/Cargo.toml",
        "packages/pqolm/Cargo.lock",
        "packages/pqolm/rust-toolchain.toml",
        "packages/pqolm/build.rs",
        "packages/pqolm/src/",
    ],
    "packages/chat-crypto": [
        "packages/chat-crypto/package.json",
        "packages/chat-crypto/package-lock.json",
        "packages/chat-crypto/tsconfig.json",
        "packages/chat-crypto/tsconfig.build.json",
        "packages/chat-crypto/src/",
        "!packages/chat-crypto/src/native/",
    ],
    // This repository's licence, reproduced in THIRD-PARTY-NOTICES.txt.
    LICENSE: ["LICENSE"],
};
const LOCKFILES = [
    "packages/matrix-crypto/locks/sdk.Cargo.lock",
    "packages/matrix-crypto/locks/wasm.Cargo.lock",
    "packages/matrix-crypto/wasm-binding/Cargo.lock",
    "packages/matrix-crypto/wasm-binding/package-lock.json",
    "packages/pqolm/Cargo.lock",
    "packages/chat-crypto/package-lock.json",
];
// Folders a build makes inside the copied tree; never inputs.
const BUILT = new Set([".upstream", "target", "node_modules", "dist", "release", ".git"]);

/** Every file git sees under the sets' roots, repository-relative, with "/" separators. */
function visibleFiles() {
    const roots = ["packages/matrix-crypto", "packages/pqolm", "packages/chat-crypto", "LICENSE"];
    if (existsSync(join(repo, ".git"))) {
        const out = execFileSync("git", ["-C", repo, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...roots], {
            encoding: "utf8",
            maxBuffer: 64 << 20,
        });
        return out.split("\0").filter((f) => f && existsSync(join(repo, f)) && statSync(join(repo, f)).isFile());
    }
    // Inside the container: the tree build-release.sh copied in (git's
    // list on the host), less what the build itself adds.
    const files = [];
    const walk = (dir) => {
        for (const entry of readdirSync(join(repo, dir), { withFileTypes: true })) {
            const path = dir ? `${dir}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                if (!BUILT.has(entry.name)) walk(path);
            } else if (entry.isFile()) files.push(path);
        }
    };
    for (const root of roots) {
        if (!existsSync(join(repo, root))) continue;
        if (statSync(join(repo, root)).isFile()) files.push(root);
        else walk(root);
    }
    return files;
}

/** sha256 over "<sha256 of file>  <path>\n" lines in byte order: names and contents both count. */
function treeHash(files) {
    const lines = files
        .slice()
        .sort(byPath)
        .map((f) => `${sha256(readFileSync(join(repo, f)))}  ${f}\n`);
    return { files: files.length, sha256: sha256(lines.join("")) };
}

/** lib.sh's series_hash, the same bytes: the pin, then each patch's name and contents, in name order. */
function seriesHash(name, pin) {
    const dir = join(repo, "packages/matrix-crypto/patches", name);
    const patches = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".patch")).sort(byPath) : [];
    const h = createHash("sha256").update(`${pin}\n`);
    for (const p of patches) h.update(`${p}\n`).update(readFileSync(join(dir, p)));
    return h.digest("hex");
}

/** The inputs a release was built from, from this source tree alone. */
export function inputs() {
    const files = visibleFiles();
    const matches = (f, p) => (p.endsWith("/") ? f.startsWith(p) : f === p);
    const sources = {};
    for (const [name, patterns] of Object.entries(SETS)) {
        const include = patterns.filter((p) => !p.startsWith("!"));
        const exclude = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
        const set = files.filter((f) => include.some((p) => matches(f, p)) && !exclude.some((p) => matches(f, p)));
        if (set.length === 0) throw new Error(`no files for the input set ${name}`);
        sources[name] = treeHash(set);
    }
    const upstream = Object.fromEntries(
        readFileSync(join(repo, "packages/matrix-crypto/UPSTREAM"), "utf8")
            .split("\n")
            .filter((l) => /^[A-Z_]+=/.test(l))
            .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
    const dockerfile = readFileSync(join(binding, "Dockerfile"), "utf8");
    const from = dockerfile.match(/^FROM\s+(\S+)/m);
    if (!from || !/@sha256:[0-9a-f]{64}$/.test(from[1])) throw new Error("the Dockerfile's FROM is not pinned by digest");
    return {
        image: { base: from[1], platform: "linux/amd64", dockerfile_sha256: sha256(dockerfile) },
        upstream: {
            "matrix-rust-sdk": { url: upstream.SDK_URL, commit: upstream.SDK_SHA, series_sha256: seriesHash("sdk", upstream.SDK_SHA) },
            "matrix-sdk-crypto-wasm": { url: upstream.WASM_URL, commit: upstream.WASM_SHA, series_sha256: seriesHash("wasm", upstream.WASM_SHA) },
        },
        sources,
        lockfiles: Object.fromEntries(LOCKFILES.map((f) => [f, sha256(readFileSync(join(repo, f)))])),
    };
}

/** Every file in a release folder but the manifest: path → { sha256, size }. */
function releaseFiles(dir) {
    const out = {};
    const walk = (d) => {
        for (const entry of readdirSync(d, { withFileTypes: true })) {
            const path = join(d, entry.name);
            if (entry.isDirectory()) walk(path);
            else {
                const rel = relative(dir, path).split(sep).join("/");
                if (rel === MANIFEST) continue;
                const data = readFileSync(path);
                out[rel] = { sha256: sha256(data), size: data.length };
            }
        }
    };
    walk(dir);
    return Object.fromEntries(Object.keys(out).sort(byPath).map((k) => [k, out[k]]));
}

const stable = (v) => JSON.stringify(v, null, 2) + "\n";

function write(dir, toolsFile, buildFile) {
    const build = JSON.parse(readFileSync(buildFile, "utf8"));
    if (typeof build.clean !== "boolean") throw new Error(`${buildFile} does not say whether the build was clean`);
    const manifest = {
        format: FORMAT,
        what: "The browser crypto module's release: binding/ (the built binding package, its package.json `files` only), js/ (packages/chat-crypto's emit without testing/), THIRD-PARTY-NOTICES.txt. Built by packages/matrix-crypto/wasm-binding/build-release.sh in its pinned container; checked by release-manifest.mjs.",
        inputs: inputs(),
        build,
        tools: JSON.parse(readFileSync(toolsFile, "utf8")),
        files: releaseFiles(dir),
    };
    writeFileSync(join(dir, MANIFEST), stable(manifest));
    console.error(`• ${MANIFEST}: ${Object.keys(manifest.files).length} files`);
}

/** The keys of a and b whose JSON differs, as dotted paths. */
function differences(a, b, at = "") {
    if (JSON.stringify(a) === JSON.stringify(b)) return [];
    if (a && b && typeof a === "object" && typeof b === "object") {
        const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(byPath);
        return keys.flatMap((k) => differences(a[k], b[k], at ? `${at} › ${k}` : k));
    }
    return [`${at}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`];
}

function fileProblems(want, have) {
    const problems = [];
    for (const [f, w] of Object.entries(want)) {
        const h = have[f];
        if (!h) problems.push(`missing: ${f}`);
        else if (h.sha256 !== w.sha256 || h.size !== w.size)
            problems.push(`differs: ${f} (manifest ${w.sha256.slice(0, 12)}…, ${w.size} B; file ${h.sha256.slice(0, 12)}…, ${h.size} B)`);
    }
    for (const f of Object.keys(have)) if (!want[f]) problems.push(`not in the manifest: ${f}`);
    return problems;
}

function check(dir, allowWarm) {
    const path = join(dir, MANIFEST);
    if (!existsSync(path)) fail(`no ${MANIFEST} in ${dir}`, []);
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    if (manifest.format !== FORMAT) fail(`${MANIFEST} has format ${manifest.format}, this script reads ${FORMAT}`, []);
    if (manifest.build?.clean !== true && !allowWarm)
        fail("the release is not from a clean build (its manifest's build.clean is not true): only a clean build's output may be committed; regenerate it with packages/matrix-crypto/wasm-binding/build-release.sh", []);
    const problems = fileProblems(manifest.files, releaseFiles(dir));
    if (problems.length) fail("the release's files do not match its manifest", problems);
    const stale = differences(manifest.inputs, inputs()).map((d) => `input ${d}  (manifest ≠ this checkout)`);
    if (stale.length)
        fail(
            "the release is stale: it was built from other inputs than this checkout's; regenerate it with packages/matrix-crypto/wasm-binding/build-release.sh",
            stale,
        );
    console.log(`✓ the release matches its manifest (${Object.keys(manifest.files).length} files) and this checkout's inputs`);
}

function compare(checkedIn, rebuilt) {
    const a = JSON.parse(readFileSync(join(checkedIn, MANIFEST), "utf8"));
    const b = JSON.parse(readFileSync(join(rebuilt, MANIFEST), "utf8"));
    const problems = [
        ...fileProblems(a.files, b.files).map((p) => p.replace("file ", "rebuilt ").replace("missing", "missing from the rebuild").replace("not in the manifest", "only in the rebuild")),
        ...differences({ format: a.format, inputs: a.inputs, build: a.build, tools: a.tools }, { format: b.format, inputs: b.inputs, build: b.build, tools: b.tools }).map((d) => `${d}  (checked in ≠ rebuilt)`),
    ];
    if (problems.length || stable(a) !== stable(b)) fail("the rebuilt release differs from the checked-in one", problems);
    console.log(`✓ the rebuild is byte-identical to the checked-in release (${Object.keys(a.files).length} files)`);
}

function fail(message, lines) {
    console.error(`✗ ${message}${lines.length ? ":" : ""}`);
    for (const l of lines) console.error(`  ${l}`);
    process.exit(1);
}

const [command, ...args] = process.argv.slice(2);
const defaultRelease = join(repo, "packages/chat-crypto/release");
switch (command) {
    case "write":
        write(args[0], args[1], args[2]);
        break;
    case "check": {
        const allowWarm = args[0] === "--allow-warm";
        const rest = allowWarm ? args.slice(1) : args;
        check(rest[0] ?? defaultRelease, allowWarm);
        break;
    }
    case "compare":
        compare(args[0], args[1]);
        break;
    case "inputs":
        process.stdout.write(stable(inputs()));
        break;
    default:
        console.error(`usage: ${basename(process.argv[1])} write RELEASE TOOLS.json BUILD.json | check [--allow-warm] [RELEASE] | compare CHECKED_IN REBUILT | inputs`);
        process.exit(2);
}
