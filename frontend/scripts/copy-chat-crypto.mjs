// Copies the checked-in browser crypto release (packages/chat-crypto/release/)
// into the web app, after checking every file against the release's manifest.
// Run first by `predev` and `prebuild`, and by `pretypecheck`, `pretest` and
// `pretest:coverage` (the worker entry's types and its test read the copy).
// docs/chat-client.md says why and what the copy is for.
//
//   src/vendor/chat-crypto/    every file of the release, for the bundler:
//                              the worker entry (src/app/lib/chat/
//                              crypto.worker.ts) imports from here, and
//                              Turbopack emits the .wasm fingerprinted
//                              under /_next/static/media/.
//   public/licences/chat-crypto/  THIRD-PARTY-NOTICES.txt, LICENSE.txt and
//                              NOTICE.txt (the binding's), served as they are.
//
// Both folders are generated and ignored by git. The script refuses (exit 1,
// naming each file) when a listed file is missing or differs in size or
// sha256, when the release holds a file the manifest does not list, when a
// path is not a plain relative path inside the release, when anything in the
// release is a symbolic link, or when the manifest does not record a clean
// build or lists a test double. Before checking it removes both copies, so a
// release that fails leaves nothing behind for `next dev` to serve. It only
// reads the release and only writes its two folders. When the copy already
// matches the release exactly it is left alone, so a running `next dev` does
// not reload for nothing.
//
// This checks the files, not whether the release is current for the sources
// in this checkout: that is `node packages/matrix-crypto/wasm-binding/
// release-manifest.mjs check` (CI's chat-crypto-release.yml, job `stale`),
// which needs the package sources the image does not have.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MANIFEST = "release-manifest.json";
const FORMAT = 2;
/** Far above the real manifest (about 10 KB, 48 files); a manifest past these is refused unread. */
export const MAX_MANIFEST_BYTES = 1 << 20;
export const MAX_FILES = 2000;

/** The release's files the web app serves as notices, and the names they are served under. */
export const NOTICES = {
    "THIRD-PARTY-NOTICES.txt": "THIRD-PARTY-NOTICES.txt",
    "binding/LICENSE": "LICENSE.txt",
    "binding/NOTICE": "NOTICE.txt",
};

const frontend = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULTS = {
    /** The targets must lie inside this folder, reached through no symbolic link below it. */
    root: frontend,
    release: join(frontend, "..", "packages", "chat-crypto", "release"),
    vendor: join(frontend, "src", "vendor", "chat-crypto"),
    notices: join(frontend, "public", "licences", "chat-crypto"),
};

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function inside(dir, path) {
    const rel = relative(dir, path);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * The keys that appear more than once in one object of a JSON text, as
 * "<object path> › <key>". JSON.parse keeps the last of them silently, so a
 * manifest could list a file twice and be checked against one entry.
 */
export function duplicateKeys(text) {
    const found = [];
    const stack = []; // { keys: Set | null (an array), key: last key, path }
    let i = 0;
    const readString = () => {
        const start = i;
        i++; // opening quote
        while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
        i++; // closing quote
        return JSON.parse(text.slice(start, i));
    };
    while (i < text.length) {
        const c = text[i];
        if (c === "{" || c === "[") {
            const top = stack[stack.length - 1];
            const path = !top ? "" : top.keys ? (top.path ? `${top.path} › ${top.key}` : top.key) : `${top.path}[]`;
            stack.push({ keys: c === "{" ? new Set() : null, key: null, path });
            i++;
        } else if (c === "}" || c === "]") {
            stack.pop();
            i++;
        } else if (c === '"') {
            const value = readString();
            const top = stack[stack.length - 1];
            let j = i;
            while (/\s/.test(text[j] ?? "")) j++;
            if (top?.keys && text[j] === ":") {
                if (top.keys.has(value)) found.push(`${top.path || "(top)"} › ${value}`);
                top.keys.add(value);
                top.key = value;
            }
        } else i++;
    }
    return found;
}

/** Why a manifest path is not a plain relative path inside the folder, or null. */
function badPath(path) {
    if (typeof path !== "string" || path === "") return "an empty path";
    if (path.includes("\\") || path.includes("\0")) return "a backslash or NUL in the path";
    if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "an absolute path";
    const parts = path.split("/");
    if (parts.some((p) => p === "" || p === "." || p === "..")) return "an empty, '.' or '..' segment";
    if (path === MANIFEST) return "the manifest listing itself";
    return null;
}

/**
 * Every entry under `dir`, relative with "/" separators, by kind. Symbolic
 * links are reported, never followed.
 */
function walk(dir) {
    const files = [];
    const links = [];
    const other = [];
    const visit = (abs, rel) => {
        for (const entry of readdirSync(abs, { withFileTypes: true })) {
            const path = rel ? `${rel}/${entry.name}` : entry.name;
            const full = join(abs, entry.name);
            const stat = lstatSync(full);
            if (stat.isSymbolicLink()) links.push(path);
            else if (stat.isDirectory()) visit(full, path);
            else if (stat.isFile()) files.push(path);
            else other.push(path);
        }
    };
    visit(dir, "");
    return { files, links, other };
}

/**
 * Checks a release folder against its manifest. Returns the problems (empty
 * when it may be copied) and, when there are none, each listed file's bytes
 * as they were hashed, so the copy writes exactly what was checked.
 */
export function checkRelease(release) {
    const problems = [];
    const manifestPath = join(release, MANIFEST);
    if (!existsSync(release)) return { problems: [`no release folder at ${release}`] };
    if (lstatSync(release).isSymbolicLink()) return { problems: [`the release folder is a symbolic link: ${release}`] };
    if (!lstatSync(release).isDirectory()) return { problems: [`not a folder: ${release}`] };
    if (!existsSync(manifestPath)) return { problems: [`missing: ${MANIFEST}`] };
    if (lstatSync(manifestPath).isSymbolicLink()) return { problems: [`a symbolic link: ${MANIFEST}`] };
    if (!lstatSync(manifestPath).isFile()) return { problems: [`not a regular file: ${MANIFEST}`] };
    if (lstatSync(manifestPath).size > MAX_MANIFEST_BYTES) return { problems: [`${MANIFEST} is larger than ${MAX_MANIFEST_BYTES} bytes`] };
    const manifestBytes = readFileSync(manifestPath);
    let manifest;
    try {
        manifest = JSON.parse(manifestBytes.toString("utf8"));
    } catch {
        return { problems: [`${MANIFEST} is not JSON`] };
    }
    const duplicates = duplicateKeys(manifestBytes.toString("utf8"));
    if (duplicates.length) return { problems: duplicates.map((d) => `a key twice in ${MANIFEST}: ${d}`) };
    if (manifest?.format !== FORMAT) return { problems: [`${MANIFEST} has format ${manifest?.format}, this script reads ${FORMAT}`] };
    if (manifest.build?.clean !== true) problems.push(`${MANIFEST} does not record a clean build (build.clean is not true)`);
    const listed = manifest.files;
    if (!listed || typeof listed !== "object" || Array.isArray(listed) || Object.keys(listed).length === 0)
        return { problems: [...problems, `${MANIFEST} lists no files`] };
    if (Object.keys(listed).length > MAX_FILES) return { problems: [...problems, `${MANIFEST} lists more than ${MAX_FILES} files`] };
    // Two names for one file on a case-insensitive or normalising file system (macOS's).
    const folded = new Map();
    for (const path of Object.keys(listed)) {
        const key = path.normalize("NFC").toLowerCase();
        if (folded.has(key)) problems.push(`a file listed twice (differing only in case or Unicode form): ${folded.get(key)} and ${path}`);
        else folded.set(key, path);
    }

    const bytes = new Map();
    for (const [path, want] of Object.entries(listed)) {
        const bad = badPath(path);
        if (bad) {
            problems.push(`not a path inside the release (${bad}): ${JSON.stringify(path)}`);
            continue;
        }
        if (/^js\/testing(\/|$)/i.test(path.normalize("NFC"))) {
            problems.push(`a test double in the release: ${path}`);
            continue;
        }
        if (!want || typeof want.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(want.sha256) || !Number.isInteger(want.size) || want.size < 0) {
            problems.push(`no valid sha256 and size in the manifest: ${path}`);
            continue;
        }
        const abs = join(release, ...path.split("/"));
        if (!inside(release, abs)) {
            problems.push(`not a path inside the release: ${path}`);
            continue;
        }
        let stat;
        try {
            stat = lstatSync(abs);
        } catch {
            problems.push(`missing: ${path}`);
            continue;
        }
        // Reported by the walk below; never read through a link.
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        const data = readFileSync(abs);
        if (data.length !== want.size) {
            problems.push(`size differs: ${path} (manifest ${want.size} B, file ${data.length} B)`);
            continue;
        }
        const have = sha256(data);
        if (have !== want.sha256) {
            problems.push(`sha256 differs: ${path} (manifest ${want.sha256.slice(0, 12)}…, file ${have.slice(0, 12)}…)`);
            continue;
        }
        bytes.set(path, data);
    }

    const found = walk(release);
    for (const path of found.links) problems.push(`a symbolic link: ${path}`);
    for (const path of found.other) problems.push(`not a regular file: ${path}`);
    for (const path of found.files) if (path !== MANIFEST && !Object.hasOwn(listed, path)) problems.push(`not in the manifest: ${path}`);
    for (const [path] of Object.entries(NOTICES)) if (!Object.hasOwn(listed, path)) problems.push(`the manifest does not list the notice ${path}`);

    return problems.length ? { problems } : { problems, manifestBytes, bytes };
}

/** Whether `dir` holds exactly `want` (path → bytes) and nothing else. */
function holdsExactly(dir, want) {
    if (!existsSync(dir) || lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) return false;
    const found = walk(dir);
    if (found.links.length || found.other.length || found.files.length !== want.size) return false;
    for (const path of found.files) {
        const data = want.get(path);
        if (!data || !data.equals(readFileSync(join(dir, ...path.split("/"))))) return false;
    }
    return true;
}

/**
 * Refuses a target outside `root`, or one reached through a symbolic link
 * at or below `root` (the folder itself, or any folder on the way to it):
 * a link there would send the copy somewhere else. Paths above `root` may be
 * links (macOS's /var and /tmp are). Containment is checked on real paths.
 */
function targetProblem(root, target) {
    const rel = relative(resolve(root), resolve(target));
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return `a target must be inside ${root}: ${target}`;
    let cur = resolve(root);
    for (const segment of rel.split(sep)) {
        cur = join(cur, segment);
        let stat;
        try {
            stat = lstatSync(cur);
        } catch {
            break; // not made yet: nothing below it exists either
        }
        if (stat.isSymbolicLink()) return `a symbolic link on the way to the target: ${cur}`;
        if (!stat.isDirectory()) return `not a folder on the way to the target: ${cur}`;
    }
    return null;
}

function writeAll(root, dir, files) {
    const problem = targetProblem(root, dir);
    if (problem) throw new Error(problem);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    // Defence in depth, not reachable in a test without a race: targetProblem()
    // above already refused a link on the way, so these two real-path checks
    // fail only if a link appears between that check and the writes.
    const realDir = realpathSync(dir);
    if (!inside(realpathSync(root), realDir)) throw new Error(`the target resolves outside ${root}: ${dir}`);
    for (const [path, data] of files) {
        const abs = join(dir, ...path.split("/"));
        if (!inside(dir, abs)) throw new Error(`refusing to write outside ${dir}: ${path}`);
        mkdirSync(dirname(abs), { recursive: true });
        if (!inside(realDir, join(realpathSync(dirname(abs)), "x"))) throw new Error(`refusing to write outside ${dir}: ${path}`);
        writeFileSync(abs, data, { flag: "wx" });
    }
}

/**
 * Checks the release and copies it. Returns { ok, problems, copied }: with
 * problems, both targets have been removed and nothing was written.
 */
export function copyChatCrypto({ release = DEFAULTS.release, vendor = DEFAULTS.vendor, notices = DEFAULTS.notices, root = DEFAULTS.root } = {}) {
    const real = (p) => {
        // The real path of p's deepest existing ancestor, with the rest appended.
        const rest = [];
        let cur = resolve(p);
        while (!existsSync(cur)) {
            rest.unshift(basename(cur));
            cur = dirname(cur);
        }
        return join(realpathSync(cur), ...rest);
    };
    for (const target of [vendor, notices]) {
        const problem = targetProblem(root, target);
        if (problem) throw new Error(problem);
        const [t, r] = [real(target), real(release)];
        if (t === r || inside(t, r) || inside(r, t)) throw new Error(`a target must be apart from the release: ${target}`);
    }
    const checked = checkRelease(release);
    if (checked.problems.length) {
        rmSync(vendor, { recursive: true, force: true });
        rmSync(notices, { recursive: true, force: true });
        return { ok: false, problems: checked.problems, copied: false };
    }
    const vendorFiles = new Map(checked.bytes);
    vendorFiles.set(MANIFEST, checked.manifestBytes);
    const noticeFiles = new Map(Object.entries(NOTICES).map(([from, to]) => [to, checked.bytes.get(from)]));
    let copied = false;
    if (!holdsExactly(vendor, vendorFiles)) {
        writeAll(root, vendor, vendorFiles);
        copied = true;
    }
    if (!holdsExactly(notices, noticeFiles)) {
        writeAll(root, notices, noticeFiles);
        copied = true;
    }
    return { ok: true, problems: [], copied, files: checked.bytes.size };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const result = copyChatCrypto();
    const where = relative(frontend, DEFAULTS.vendor).split(sep).join("/");
    if (!result.ok) {
        console.error("chat-crypto: the release does not match its manifest; refusing to copy (packages/chat-crypto/release):");
        for (const p of result.problems) console.error(`  ${p}`);
        process.exit(1);
    }
    console.log(
        result.copied
            ? `chat-crypto: ${result.files} files checked and copied to ${where} (notices in public/licences/chat-crypto)`
            : `chat-crypto: ${result.files} files checked; ${where} already matches`,
    );
}
