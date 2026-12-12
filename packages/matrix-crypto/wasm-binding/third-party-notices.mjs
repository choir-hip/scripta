// Writes the release's third-party notice (stdout): every crate linked into
// the WebAssembly module and every crate used only to build it, from the
// release build's resolved graph, each with its version, source and
// declared licence, then the licence texts the crates ship (each distinct
// text once, naming the crates that carry it), then this repository's own
// licence for its first-party crates. A report of the gaps (a licence
// missing or not a plain SPDX expression, a copyleft licence, no licence
// file in the crate) goes to stderr and into the notice.
//
//   node third-party-notices.mjs     (from build-release.sh, after the build)
//
// It reads only Cargo's own output (`cargo tree` for the graph as the
// wasm32 build resolves it, with feature resolver 2; `cargo metadata` for
// each crate's licence and folder), offline and --locked, so it needs the
// crates the build just downloaded. No licence tool is added. This is a
// record of what the crates declare and ship, not a legal opinion
// (D-LICENCE: counsel decides what redistribution requires).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const binding = dirname(fileURLToPath(import.meta.url));
const repo = join(binding, "..", "..", "..");
const upstream = join(binding, "..", ".upstream");
const TARGET = "wasm32-unknown-unknown";
const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const cargo = (args) =>
    execFileSync("cargo", [...args, "--locked", "--offline"], { cwd: binding, encoding: "utf8", maxBuffer: 256 << 20, stdio: ["ignore", "pipe", "inherit"] });

/** "name version" of every crate cargo tree prints for these edge kinds. */
function tree(edges) {
    const out = cargo(["tree", "--target", TARGET, "-e", edges, "--prefix", "none", "-f", "{p}"]);
    const set = new Set();
    for (const line of out.split("\n")) {
        const m = line.match(/^(\S+) v(\S+)/);
        if (m) set.add(`${m[1]} ${m[2]}`);
    }
    return set;
}

const metadata = JSON.parse(cargo(["metadata", "--format-version", "1"]));
const packages = new Map();
for (const p of metadata.packages) {
    const key = `${p.name} ${p.version}`;
    if (packages.has(key)) throw new Error(`two packages are ${key}; the notice cannot tell them apart`);
    packages.set(key, p);
}
const linked = tree("normal,no-proc-macro");
const all = tree("normal,build");
const buildOnly = new Set([...all].filter((k) => !linked.has(k)));
for (const k of all) if (!packages.has(k)) throw new Error(`cargo tree names ${k}, cargo metadata does not`);

const inside = (dir, root) => {
    const r = relative(root, dir);
    return r === "" || (!r.startsWith("..") && !r.startsWith(sep));
};
const firstParty = (p) => p.source === null && !inside(dirname(p.manifest_path), upstream);
const where = (p) => {
    if (p.source?.startsWith("registry+")) return "crates.io";
    if (p.source) return p.source.replace(/#.*$/, "");
    const dir = dirname(p.manifest_path);
    if (inside(dir, upstream)) return `${relative(upstream, dir).split(sep)[0]} at its pinned commit, with the patch series`;
    return `this repository (${relative(repo, dir).split(sep).join("/")})`;
};

const LICENCE_FILE = /^(licen[cs]e|copying|copyright|notice|unlicense|authors)([-._].*)?$/i;
/** The licence files a crate ships: its folder's, or for an upstream path crate, the nearest folder above it that has one (its repository's root). */
function licenceFiles(p) {
    const files = [];
    if (p.license_file) files.push(join(dirname(p.manifest_path), p.license_file));
    let dir = dirname(p.manifest_path);
    for (;;) {
        const found = readdirSync(dir)
            .filter((f) => LICENCE_FILE.test(f) && !/^authors/i.test(f) && statSync(join(dir, f)).isFile())
            .sort(byKey)
            .map((f) => join(dir, f));
        for (const f of found) if (!files.includes(f)) files.push(f);
        if (files.length || p.source !== null || !inside(dirname(dir), upstream) || dirname(dir) === upstream) break;
        dir = dirname(dir);
    }
    return files;
}

// SPDX identifiers seen in permissive and weak-copyleft Rust crates; anything
// else is reported as non-standard.
const KNOWN = new Set(["MIT", "MIT-0", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Zlib", "Unicode-3.0", "Unicode-DFS-2016",
    "BSL-1.0", "MPL-2.0", "CC0-1.0", "Unlicense", "0BSD", "CDLA-Permissive-2.0", "AGPL-3.0-only", "LLVM-exception", "OpenSSL"]);
const COPYLEFT = /^(MPL|GPL|LGPL|AGPL|EPL|CDDL|EUPL|OSL|CECILL)-/;
function assess(expr) {
    if (!expr) return { ids: [], notes: ["no licence in Cargo.toml"] };
    const notes = [];
    if (expr.includes("/")) notes.push(`old "/" syntax (read as OR): ${expr}`);
    const ids = expr.replace(/[()]/g, " ").split(/\s+|\//).filter((t) => t && !["AND", "OR", "WITH"].includes(t));
    for (const id of ids) if (!KNOWN.has(id)) notes.push(`not a recognised SPDX identifier: ${id}`);
    const copyleft = ids.filter((id) => COPYLEFT.test(id));
    if (copyleft.length) {
        const choice = /\bOR\b|\//.test(expr) && ids.some((id) => !COPYLEFT.test(id));
        notes.push(`copyleft: ${copyleft.join(", ")}${choice ? " (offered with a permissive alternative)" : ""}`);
    }
    return { ids, notes };
}

const rows = [];
const texts = new Map(); // normalised hash → { text, crates }
const gaps = [];
const keys = [...all].sort(byKey);
for (const key of keys) {
    const p = packages.get(key);
    const mine = firstParty(p);
    const kind = linked.has(key) ? "linked" : "build";
    const { notes } = assess(p.license);
    const files = mine ? [join(repo, "LICENSE")] : licenceFiles(p);
    if (!mine && files.length === 0) notes.push("ships no licence file");
    if (!mine && !notes.some((n) => n.startsWith("copyleft: AGPL")) && /AGPL/.test(p.license ?? "")) notes.push("AGPL outside this repository");
    for (const f of mine ? [] : files) {
        const text = readFileSync(f, "utf8").replace(/\r\n/g, "\n").trimEnd() + "\n";
        const id = createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex");
        const entry = texts.get(id) ?? { text, name: f.split(sep).pop(), crates: [] };
        entry.crates.push(key);
        texts.set(id, entry);
    }
    rows.push({ key, p, kind, mine, notes });
    for (const n of notes) if (!mine) gaps.push(`${key} (${kind === "linked" ? "linked" : "build time only"}): ${n}`);
}

// ---- The Rust standard library. core, alloc, std and the crates they use are
// linked into the module too, but come from the toolchain, not from the Cargo
// graph above. Which ones: the rlibs the toolchain ships built for the
// target (its sysroot), restricted to those std depends on according to the
// standard library's own Cargo.lock (the rust-src component, the same
// toolchain version); their declared licences from their Cargo.toml in
// rust-src; their licence texts from the crates' own files (rust-src's
// library/vendor/ for crates.io crates), and for the crates that ship none,
// the toolchain's licence texts (share/doc/rust/licenses/) for the
// identifiers they declare.
const rustc = (args) => execFileSync("rustc", args, { cwd: binding, encoding: "utf8" }).trim();
const sysroot = rustc(["--print", "sysroot"]);
const rustVersion = rustc(["--version"]);
// The build image keeps the rust-src component at /opt/rust-src, out of
// rustc's sight (Dockerfile); elsewhere it is where rustup puts it.
const rustSrc = existsSync("/opt/rust-src/library") ? "/opt/rust-src" : join(sysroot, "lib", "rustlib", "src", "rust");
const library = join(rustSrc, "library");
const rustDoc = join(sysroot, "share", "doc", "rust");
for (const f of [join(library, "Cargo.lock"), join(rustDoc, "COPYRIGHT-library.html"), join(rustDoc, "licenses")])
    if (!existsSync(f)) throw new Error(`no ${f}: the build image needs the rust-src component (Dockerfile)`);
const underscored = (n) => n.replace(/-/g, "_");
const builtForTarget = new Set(
    readdirSync(join(sysroot, "lib", "rustlib", TARGET, "lib"))
        .map((f) => f.match(/^lib(.+)-[0-9a-f]+\.rlib$/)?.[1])
        .filter(Boolean),
);
const stdLock = readFileSync(join(library, "Cargo.lock"), "utf8")
    .split(/\n\[\[package\]\]\n/)
    .slice(1)
    .map((b) => ({
        name: b.match(/^name = "(.+)"$/m)[1],
        version: b.match(/^version = "(.+)"$/m)[1],
        source: b.match(/^source = "(.+)"$/m)?.[1] ?? null,
        deps: [...(b.match(/^dependencies = \[([\s\S]*?)\]/m)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1].split(" ")),
    }));
const stdFind = ([name, version]) => stdLock.find((q) => q.name === name && (!version || q.version === version));
const stdCrates = new Map();
const stdVisit = (pkg) => {
    if (!pkg || stdCrates.has(`${pkg.name} ${pkg.version}`) || !builtForTarget.has(underscored(pkg.name))) return;
    stdCrates.set(`${pkg.name} ${pkg.version}`, pkg);
    for (const d of pkg.deps) stdVisit(stdFind(d));
};
stdVisit(stdFind(["std"]));
if (!stdCrates.has("core 0.0.0")) throw new Error("the standard library's graph has no core: rust-src's Cargo.lock is not what this script expects");
/** In-tree crates: the folder under library/ whose Cargo.toml names the crate. */
const inTree = new Map();
const scan = (dir, depth) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name === "vendor" || e.name.startsWith(".")) continue;
        const toml = join(dir, e.name, "Cargo.toml");
        if (existsSync(toml)) {
            const m = readFileSync(toml, "utf8").match(/^\[package\][\s\S]*?^name\s*=\s*["'](.+?)["']/m);
            if (m && !inTree.has(m[1])) inTree.set(m[1], join(dir, e.name));
        }
        if (depth > 0) scan(join(dir, e.name), depth - 1);
    }
};
scan(library, 3);
const stdRows = [];
for (const [key, pkg] of [...stdCrates].sort((a, b) => byKey(a[0], b[0]))) {
    const vendored = pkg.source !== null;
    const dir = vendored ? join(library, "vendor", `${pkg.name}-${pkg.version}`) : inTree.get(pkg.name);
    if (!dir || !existsSync(dir)) throw new Error(`no source folder in rust-src for ${key}`);
    const toml = readFileSync(join(dir, "Cargo.toml"), "utf8");
    let licence = toml.match(/^license\s*=\s*["'](.+?)["']/m)?.[1] ?? null;
    if (!licence && /^license\.workspace\s*=\s*true/m.test(toml))
        licence = readFileSync(join(library, "Cargo.toml"), "utf8").match(/^\[workspace\.package\][\s\S]*?^license\s*=\s*["'](.+?)["']/m)?.[1] ?? null;
    const files = [];
    for (let d = dir; files.length === 0 && inside(d, library) && (vendored ? d === dir : true); d = dirname(d)) {
        if (d === library) break;
        for (const f of readdirSync(d).sort(byKey)) if (LICENCE_FILE.test(f) && !/^authors/i.test(f) && statSync(join(d, f)).isFile()) files.push(join(d, f));
    }
    const notes = assess(licence).notes;
    if (files.length === 0) {
        // The toolchain's own texts for the identifiers the crate declares.
        const ids = assess(licence).ids.filter((id) => existsSync(join(rustDoc, "licenses", `${id}.txt`)));
        for (const id of ids) files.push(join(rustDoc, "licenses", `${id}.txt`));
        if (ids.length === 0) notes.push("no licence text in rust-src or the toolchain");
    }
    const label = `${key} (Rust standard library, ${rustVersion.split(" ").slice(0, 2).join(" ")})`;
    for (const f of files) {
        const text = readFileSync(f, "utf8").replace(/\r\n/g, "\n").trimEnd() + "\n";
        const id = createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex");
        const entry = texts.get(id) ?? { text, name: f.split(sep).pop(), crates: [] };
        entry.crates.push(label);
        texts.set(id, entry);
    }
    stdRows.push({ key, licence, where: vendored ? `crates.io, vendored in rust-src (library/vendor/${pkg.name}-${pkg.version})` : `the Rust repository (${relative(rustSrc, dir).split(sep).join("/")})` });
    for (const n of notes) gaps.push(`${key} (linked, Rust standard library): ${n}`);
}
// The Rust project's own notice for the library's in-tree files (the part of
// COPYRIGHT-library.html before its out-of-tree crates, which are covered
// above), as plain text.
const copyrightHtml = readFileSync(join(rustDoc, "COPYRIGHT-library.html"), "utf8");
const cut = copyrightHtml.indexOf("Out-of-tree dependencies");
if (cut < 0) throw new Error("COPYRIGHT-library.html has no out-of-tree section: its layout changed");
const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const inTreeNotice = copyrightHtml
    .slice(0, cut)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr|pre|details|summary)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&(\w+);/g, (m, n) => entities[n] ?? m)
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const out = [];
const w = (s = "") => out.push(s);
const section = (title) => {
    w();
    w("=".repeat(78));
    w(title);
    w("=".repeat(78));
    w();
};
const table = (list) => {
    for (const r of list) w(`${r.key}  |  ${r.p.license ?? "(none declared)"}  |  ${where(r.p)}`);
};
const linkedRows = rows.filter((r) => r.kind === "linked");
const buildRows = rows.filter((r) => r.kind === "build");
const mineRows = rows.filter((r) => r.mine);

w("THIRD-PARTY NOTICES: the browser crypto module (binding/ and js/ in this folder)");
w();
w("Generated by packages/matrix-crypto/wasm-binding/third-party-notices.mjs inside");
w(`the pinned release container, from the release build's resolved Cargo graph for`);
w(`${TARGET} (cargo tree, feature resolver 2; licences from cargo metadata).`);
w("It records what each crate declares and ships. It is not a legal opinion:");
w("what a redistributor must include is for counsel to settle.");
w();
w("The module and its JavaScript are one combined work under the GNU Affero");
w("General Public License, version 3 only (AGPL-3.0-only), whose text is the");
w("last section of this file. Its corresponding source is the repository it was");
w("built from, at the upstream commits and patch series named in");
w("binding/BUILD-INFO and release-manifest.json.");
w();
w(`Crates linked into the module: ${linkedRows.length} from the Cargo graph, and ${stdRows.length} of the`);
w(`Rust standard library from the toolchain (${rustVersion}; section 4).`);
w(`Crates used only to build it (procedural macros, build scripts and their`);
w(`dependencies; none of their code is linked): ${buildRows.length}. First-party crates`);
w(`(this repository): ${mineRows.map((r) => r.p.name).join(", ")}.`);

section("1. Licences declared in the Cargo graph, by crate count (linked / build time only)");
const count = new Map();
for (const r of rows) {
    const k = r.p.license ?? "(none declared)";
    const c = count.get(k) ?? [0, 0];
    c[r.kind === "linked" ? 0 : 1]++;
    count.set(k, c);
}
for (const [k, [l, b]] of [...count].sort((a, b) => b[1][0] + b[1][1] - (a[1][0] + a[1][1]) || byKey(a[0], b[0]))) w(`${String(l).padStart(4)} / ${String(b).padStart(3)}  ${k}`);

section("2. Gaps to review (a licence missing or not plain SPDX, copyleft, no licence file)");
w("Also not covered: whether this file is all a redistributor must include (counsel).");
w();
if (gaps.length) for (const g of gaps) w(`- ${g}`);
else w("None.");

section("3. Crates linked into the WebAssembly module (name version | licence | source)");
table(linkedRows);

section(`4. The Rust standard library, linked from the toolchain (${rustVersion})`);
w("Not in the Cargo graph: the toolchain's prebuilt crates for the target. The list");
w(`is the rlibs in the sysroot's lib/rustlib/${TARGET}/lib/ that std depends on`);
w("according to the standard library's Cargo.lock in the rust-src component of the");
w("same toolchain; licences from each crate's Cargo.toml there; texts from each");
w("crate's own files (library/vendor/ for crates.io crates) or, where a crate ships");
w("none, the toolchain's share/doc/rust/licenses/ for the identifiers it declares");
w("(section 7). Link-time optimisation drops what the module does not call, so this");
w("is the most that is linked. (name version | licence | source)");
w();
for (const r of stdRows) w(`${r.key}  |  ${r.licence ?? "(none declared)"}  |  ${r.where}`);
w();
w("The Rust project's notice for the library's in-tree files (the part of the");
w("toolchain's share/doc/rust/COPYRIGHT-library.html before its out-of-tree crates,");
w("which are listed above), as plain text:");
w();
w(inTreeNotice);

section("5. Crates used only at build time, not linked (name version | licence | source)");
table(buildRows);

section("6. JavaScript");
w("js/ is packages/chat-crypto's TypeScript emit (this repository, AGPL-3.0-only).");
w("It bundles no npm package: the package has no runtime dependencies.");
w();
w("binding/index.mjs, index.cjs, index-wasm-esm.mjs, node.mjs, node.cjs and");
w("index.d.ts are matrix-sdk-crypto-wasm's loaders, copied unchanged from the pinned");
w("commit (Apache License 2.0, binding/LICENSE). binding/pkg/matrix_sdk_crypto_wasm_bg.cjs");
w("is the generated glue below with Babel's CommonJS transform applied.");
w("binding/pkg/*.js and *.d.ts are generated by the wasm-bindgen CLI from the module");
w("(the wasm-bindgen crates are listed in section 3).");

section("7. Licence texts shipped by the crates (each distinct text once)");
const sortedTexts = [...texts.values()].sort((a, b) => byKey(a.crates[0], b.crates[0]) || byKey(a.name, b.name));
for (const t of sortedTexts) {
    w("-".repeat(78));
    w(`${t.name}, from: ${t.crates.join(", ")}`);
    w("-".repeat(78));
    w(t.text.trimEnd());
    w();
}

section(`8. This repository's licence (${mineRows.map((r) => r.p.name).join(", ")}, js/, and the combined work)`);
w(readFileSync(join(repo, "LICENSE"), "utf8").replace(/\r\n/g, "\n").trimEnd());

process.stdout.write(out.join("\n") + "\n");
console.error(`• third-party notice: ${linkedRows.length} linked, ${stdRows.length} standard library, ${buildRows.length} build-time-only crates, ${texts.size} distinct licence texts, ${gaps.length} gap(s)`);
for (const g of gaps) console.error(`  gap: ${g}`);
if (!existsSync(join(repo, "LICENSE"))) throw new Error("no LICENSE at the repository root");
