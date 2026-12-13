// Architecture fitness test — the frontend's build-boundary rules, executable.
//
// The production image is built from a Docker context that holds the frontend
// plus an explicit allowlist of sibling directories (see `frontend/Dockerfile`).
// A file that `next build` type-checks and that reaches outside that allowlist
// compiles on a developer machine and in the host-side CI build, where every
// sibling directory exists, and fails only inside `docker compose up --build`
// on a fresh install. That happened three times (24dc0f97 for backend/src,
// #457 for word-addin/src, #501 for packages/pdf-text-order) before this test
// existed, because nothing tied the Dockerfile's allowlist to the import graph.
//
// The rules:
//
//   1. Every file in the production build program (`tsconfig.build.json`, the
//      config `next build` uses) stays inside `frontend/`: no relative import
//      may resolve to a path outside it.
//   2. Production code reaches outside `frontend/` only through a `paths`
//      alias, and every alias target outside `frontend/` must be copied by
//      the Dockerfile to exactly the path the alias resolves to in the image.
//   3. The build program excludes test-only files and nothing else. Every
//      other file tsconfig.json sees must still be in the build, so an
//      exclude pattern cannot quietly drop production code from type-checking.
//   4. The browser crypto release (docs/chat-client.md) reaches the app only
//      as the hash-checked copy in src/vendor/chat-crypto/: that folder is
//      ignored by git, the Dockerfile copies the release where the copy
//      script reads it, only the worker entry imports the binding/WASM at run
//      time, only browserPlatform.ts imports the owner lock/worker-protocol
//      and spawns crypto.worker.ts, only LiveChatGate.tsx imports
//      browserPlatform.ts, and only ChatRouteEntry.tsx dynamically loads
//      LiveChatGate.tsx. No production file imports packages/chat-crypto or
//      the package by name, and no test double is in the copy or imported by
//      production code.
//
// Test files may import shared fixtures and add-in sources from outside
// `frontend/`; rule 3 is what keeps them out of the image. The faithful check
// is `.github/workflows/docker-images.yml`, which builds the real image; this
// test is the fast one that names the offending import.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const FRONTEND = resolve(__dirname, "../..");
const REPO = resolve(FRONTEND, "..");

const toPosix = (p: string) => p.split(sep).join("/");
const relToFrontend = (file: string) => toPosix(relative(FRONTEND, file));

function isInside(dir: string, file: string): boolean {
    const rel = relative(dir, file);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function loadProgram(configName: string): ts.ParsedCommandLine {
    const configPath = join(FRONTEND, configName);
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    expect(read.error, `${configName} must parse`).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, FRONTEND);
    expect(parsed.fileNames.length, `${configName} must include files`).toBeGreaterThan(0);
    return parsed;
}

const IMPORT_RE =
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

function importSpecifiers(file: string): string[] {
    const source = readFileSync(file, "utf8");
    const out: string[] = [];
    for (const match of source.matchAll(IMPORT_RE)) {
        out.push(match[1] ?? match[2]);
    }
    return out;
}

const isTestOnly = (rel: string) =>
    /\.(test|spec)\.tsx?$/.test(rel) ||
    /(^|\/)__tests__\//.test(rel) ||
    rel === "vitest.config.mts" ||
    rel === "vitest.setup.ts";

// The Dockerfile, reduced to what matters here: where the frontend lands in
// the image and which repository paths are copied where.
function readDockerfile() {
    const lines = readFileSync(join(FRONTEND, "Dockerfile"), "utf8").split("\n");
    let workdir = "/";
    const copies: { src: string; dst: string }[] = [];
    for (const raw of lines) {
        const line = raw.trim();
        const wd = /^WORKDIR\s+(\S+)/.exec(line);
        if (wd) {
            workdir = posix.resolve(workdir, wd[1]);
            continue;
        }
        const cp = /^COPY\s+(?:--\S+\s+)*(\S+)\s+(\S+)\s*$/.exec(line);
        if (cp) {
            copies.push({
                src: posix.normalize(cp[1]).replace(/\/$/, ""),
                dst: posix.resolve(workdir, cp[2]),
            });
        }
    }
    const app = copies.find((c) => c.src === "frontend");
    expect(app, "Dockerfile must COPY frontend/ into the image").toBeDefined();
    return { app: app!.dst, copies: copies.filter((c) => !c.src.includes("*")) };
}

describe("frontend build boundaries", () => {
    const build = loadProgram("tsconfig.build.json");
    const full = loadProgram("tsconfig.json");

    it("rule 1: nothing in the production build program imports from outside frontend/", () => {
        const violations: string[] = [];
        for (const file of build.fileNames) {
            for (const spec of importSpecifiers(file)) {
                if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
                const target = resolve(dirname(file), spec);
                if (!isInside(FRONTEND, target)) {
                    violations.push(`${relToFrontend(file)} -> ${spec}`);
                }
            }
        }
        expect(
            violations,
            "A file `next build` type-checks reaches outside frontend/. The Docker " +
                "image is built from an allowlisted context and will not contain the " +
                "target. Import it through a tsconfig `paths` alias whose target the " +
                "Dockerfile copies, or, if it is a test, name it so " +
                "tsconfig.build.json excludes it.",
        ).toEqual([]);
    });

    it("rule 2: every tsconfig alias that leaves frontend/ is copied to the same path in the image", () => {
        const { app, copies } = readDockerfile();
        const paths = build.options.paths ?? {};
        const base = build.options.baseUrl ?? FRONTEND;
        const missing: string[] = [];
        for (const [alias, targets] of Object.entries(paths)) {
            for (const target of targets) {
                const abs = resolve(base, target);
                if (isInside(FRONTEND, abs)) continue;
                const repoRel = toPosix(relative(REPO, abs));
                const imagePath = posix.join(app, toPosix(relative(FRONTEND, abs)));
                const covered = copies.some(
                    (c) =>
                        (repoRel === c.src || repoRel.startsWith(`${c.src}/`)) &&
                        posix.join(c.dst, repoRel.slice(c.src.length)) === imagePath,
                );
                if (!covered) missing.push(`${alias} -> ${target} (expected ${imagePath} in the image)`);
            }
        }
        expect(
            missing,
            "A tsconfig `paths` alias points outside frontend/ but frontend/Dockerfile " +
                "does not COPY its target to the path the alias resolves to under the " +
                "image's WORKDIR.",
        ).toEqual([]);
    });

    it("rule 3: the build program excludes test-only files and nothing else", () => {
        const inBuild = new Set(build.fileNames);
        const dropped = full.fileNames
            .filter((f) => !inBuild.has(f))
            .map(relToFrontend)
            .filter((rel) => !isTestOnly(rel));
        expect(
            dropped,
            "tsconfig.build.json excludes a file that is not test-only, so `next build` " +
                "no longer type-checks it.",
        ).toEqual([]);

        const testsInBuild = build.fileNames.map(relToFrontend).filter(isTestOnly);
        expect(testsInBuild, "tsconfig.build.json must exclude every test-only file").toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// Rule 4: the browser crypto release.

const VENDOR = "src/vendor/chat-crypto";
const WORKER_ENTRY = "src/app/lib/chat/crypto.worker.ts";
const WORKER_CLIENT = "src/app/lib/chat/browserPlatform.ts";
const CHAT_LIVE_GATE = "src/app/components/directchat/LiveChatGate.tsx";
const CHAT_ROUTE_ENTRY = "src/app/(pages)/chat/ChatRouteEntry.tsx";

const WORKER_CLIENT_ALLOWED_VENDOR = new Set([
    `${VENDOR}/js/index.js`,
    `${VENDOR}/js/worker-protocol/index.js`,
]);

interface ImportUse {
    spec: string;
    typeOnly: boolean;
    dynamic?: boolean;
    /** import(), require() or new URL() with an argument that is not one plain string: its source text. */
    computed?: boolean;
}

/** Every module a source names: static imports and re-exports (with whether they are type-only), import(), and new URL(...). */
function moduleUses(fileName: string, source: string): ImportUse[] {
    const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
    const uses: ImportUse[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            const clause = node.importClause;
            const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings : undefined;
            const typeOnly =
                !!clause &&
                (clause.isTypeOnly ||
                    (!clause.name && !!named && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly)));
            uses.push({ spec: node.moduleSpecifier.text, typeOnly });
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
            uses.push({ spec: node.moduleSpecifier.text, typeOnly: node.isTypeOnly });
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            const e = node.moduleReference.expression;
            uses.push(ts.isStringLiteralLike(e) ? { spec: e.text, typeOnly: node.isTypeOnly } : { spec: e.getText(sf), typeOnly: false, computed: true });
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
            uses.push({ spec: node.argument.literal.text, typeOnly: true });
        } else if (
            (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) ||
            (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL") ||
            (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require")
        ) {
            const isDynamicImport = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
            const first = node.arguments?.[0];
            if (first && ts.isStringLiteralLike(first)) uses.push({ spec: first.text, typeOnly: false, ...(isDynamicImport ? { dynamic: true } : {}) });
            // A template with substitutions, a concatenation, a variable: the
            // bundler may still resolve it (a template's static prefix becomes a
            // context of every matching file), so its text is judged instead.
            else if (first) uses.push({ spec: first.getText(sf), typeOnly: false, computed: true });
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return uses;
}

/** Where a specifier lands, relative to frontend/ ("@/x" is src/x), or null for a package name. */
function landsAt(fromRel: string, spec: string): string | null {
    if (spec.startsWith("@/")) return posix.join("src", spec.slice(2));
    if (spec.startsWith("./") || spec.startsWith("../")) return relToFrontend(resolve(FRONTEND, dirname(fromRel), spec));
    return null;
}

const under = (rel: string | null, dir: string) => !!rel && (rel === dir || rel.startsWith(`${dir}/`));

/** Rule 4: the worker entry runs no code from a string: no eval, no Function constructor, by name or as a property. */
function evalUses(rel: string, source: string): string[] {
    const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true);
    const out: string[] = [];
    const banned = new Set(["eval", "Function"]);
    const visit = (node: ts.Node) => {
        const name =
            ts.isIdentifier(node) ? node.text : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
        if (name && banned.has(name) && !(ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node)) {
            out.push(`${rel}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${name}: the worker entry may not run code from a string (eval, new Function)`);
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
}

/**
 * Rule 4's import checks over production sources ({ rel: path relative to
 * frontend/, source }): what each file may not name.
 */
function cryptoImportViolations(files: { rel: string; source: string }[]): string[] {
    const out: string[] = [];
    for (const { rel, source } of files) {
        if (under(rel, VENDOR)) continue; // the copy's own files import each other
        for (const { spec, typeOnly, dynamic, computed } of moduleUses(rel, source)) {
            if (computed) {
                if (/vendor\/chat-crypto|chat-crypto|crypto\.worker|hybrid-crypto-wasm|browserPlatform|LiveChatGate/.test(spec)) {
                    out.push(`${rel} -> ${spec}: a computed import of the crypto release or its worker; name the module with one plain string`);
                }
                continue;
            }
            const at = landsAt(rel, spec);
            if (under(at, VENDOR) && !typeOnly) {
                if (rel === WORKER_CLIENT) {
                    if (!WORKER_CLIENT_ALLOWED_VENDOR.has(at!)) {
                        out.push(`${rel} -> ${spec}: ${WORKER_CLIENT} may import only js/index.js and js/worker-protocol/index.js`);
                    }
                } else if (rel !== WORKER_ENTRY) {
                    out.push(`${rel} -> ${spec}: only ${WORKER_ENTRY} may import the vendored release at run time`);
                }
            }
            if (at?.startsWith("../packages/chat-crypto") || /(^|\/)packages\/chat-crypto(\/|$)/.test(spec)) {
                out.push(`${rel} -> ${spec}: production code takes the release from ${VENDOR}, never from packages/chat-crypto`);
            }
            if (/^(chat-crypto|hybrid-crypto-wasm)(\/|$)/.test(spec)) {
                out.push(`${rel} -> ${spec}: the package is not a dependency of the web app; import ${VENDOR}`);
            }
            if (/chat-crypto\/(js\/|src\/)?testing(\/|$)|(^|\/)testing\/fake-|fake-core/.test(spec) || (under(at, VENDOR) && /\/testing(\/|$)/.test(at!))) {
                out.push(`${rel} -> ${spec}: a test double in production code`);
            }
            if (/crypto\.worker/.test(spec) && rel !== WORKER_ENTRY && rel !== WORKER_CLIENT) {
                out.push(`${rel} -> ${spec}: only ${WORKER_CLIENT} may spawn the crypto worker`);
            }
            if ((at === "src/app/lib/chat/browserPlatform" || at === WORKER_CLIENT) && !typeOnly && rel !== CHAT_LIVE_GATE) {
                out.push(`${rel} -> ${spec}: only ${CHAT_LIVE_GATE} may import ${WORKER_CLIENT}`);
            }
            if ((at === "src/app/components/directchat/LiveChatGate" || at === CHAT_LIVE_GATE) && !typeOnly) {
                if (rel !== CHAT_ROUTE_ENTRY || !dynamic) {
                    out.push(`${rel} -> ${spec}: only ${CHAT_ROUTE_ENTRY} may dynamically load ${CHAT_LIVE_GATE}`);
                }
            }
        }
        if (rel === WORKER_ENTRY) out.push(...evalUses(rel, source));
        if (/\b(FakeCrypto|testTransport)\b/.test(source.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, ""))) {
            out.push(`${rel}: names the test double (FakeCrypto or testTransport)`);
        }
    }
    return out;
}

/**
 * Rule 4: a module loaded by a computed name. A bundler still resolves a
 * template's or a concatenation's static parts (Turbopack bundled
 * `import("@/vendor/chat-" + "crypto/js/worker-protocol/index.js")`), so a
 * text check of the argument is not enough: in production code under src/,
 * an import(), a require() or a new URL(x, import.meta.url) must name its
 * module with one string literal, and `require` may not be used other than
 * by calling it directly (an alias, `const r = require`, or a parenthesised
 * `(require)(x)` hides the call from this check; a probe build on 2026-12-12
 * showed Turbopack bundles the module in both forms). The call sites below load
 * a URL chosen at run time on purpose, with the bundler told to leave it
 * alone: each entry allows exactly one import() in its file, whose argument
 * is exactly `argument` and carries a `turbopackIgnore: true` comment. Any
 * other computed load in those files fails, as does an entry that matches
 * nothing.
 */
interface AllowedLoad {
    rel: string;
    argument: string;
    reason: string;
}
const COMPUTED_LOAD_ALLOWED: AllowedLoad[] = [
    {
        rel: "src/app/lib/voice/browserModels.phonon.ts",
        argument: "PHONON_PACKAGE_URL",
        reason: "imports the phonon-tts module from its URL under /phonon-tts/ at run time (turbopackIgnore), copied there by scripts/copy-phonon-tts.mjs",
    },
    {
        rel: "src/app/lib/voice/web/vad.worker.ts",
        argument: "message.ortUrl",
        reason: "imports ONNX Runtime Web from the URL the page sends (turbopackIgnore), under /voice-web/ort/ (scripts/copy-voice-web.mjs)",
    },
];

interface ComputedLoad {
    /** "file:line text", for the message. */
    where: string;
    /** The import()'s argument text, or null for anything that is not an import() (require, new URL, a bare require). */
    importArgument: string | null;
    /** Whether the argument carries a `turbopackIgnore: true` comment. */
    ignored: boolean;
}

function computedLoads(rel: string, source: string): ComputedLoad[] {
    const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true);
    const out: ComputedLoad[] = [];
    const where = (node: ts.Node) => `${rel}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText(sf).replace(/\s+/g, " ").slice(0, 100)}`;
    const isLiteral = (e: ts.Expression | undefined) => !!e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e));
    const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            const arg = node.arguments[0];
            if (!isLiteral(arg)) {
                // The trivia between `(` and the argument: only comments and space.
                const trivia = arg ? source.slice(arg.getFullStart(), arg.getStart(sf)) : "";
                out.push({
                    where: where(node),
                    importArgument: arg ? arg.getText(sf) : null,
                    ignored: /\/\*\s*turbopackIgnore:\s*true\s*\*\//.test(trivia),
                });
            }
        }
        if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            out.push({ where: `${where(node)} (import = require(): use an ES import)`, importArgument: null, ignored: false });
        }
        if (ts.isPropertyAccessExpression(node) && node.name.text === "require" && ts.isIdentifier(node.expression) && node.expression.text === "module") {
            out.push({ where: `${where(node)} (module.require)`, importArgument: null, ignored: false });
        }
        if (ts.isIdentifier(node) && node.text === "createRequire") {
            out.push({ where: `${where(node)} (createRequire)`, importArgument: null, ignored: false });
        }
        if (ts.isIdentifier(node) && node.text === "require" && !ts.isExternalModuleReference(node.parent)) {
            const parent = node.parent;
            const isName =
                (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
                (ts.isPropertyAssignment(parent) && parent.name === node) ||
                (ts.isMethodDeclaration(parent) && parent.name === node) ||
                (ts.isPropertySignature(parent) && parent.name === node);
            const directCall = ts.isCallExpression(parent) && parent.expression === node;
            if (directCall ? !isLiteral(parent.arguments[0]) : !isName) out.push({ where: where(directCall ? parent : node), importArgument: null, ignored: false });
        }
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" && node.arguments?.[1]) {
            const base = node.arguments[1];
            if (ts.isPropertyAccessExpression(base) && ts.isMetaProperty(base.expression) && base.name.text === "url" && !isLiteral(node.arguments[0])) {
                out.push({ where: where(node), importArgument: null, ignored: false });
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
}

function computedLoadProblems(files: { rel: string; source: string }[], allowed: AllowedLoad[] = COMPUTED_LOAD_ALLOWED): string[] {
    const out: string[] = [];
    const used = new Set<AllowedLoad>();
    for (const { rel, source } of files) {
        if (!rel.startsWith("src/") || under(rel, VENDOR)) continue;
        for (const load of computedLoads(rel, source)) {
            const entry = allowed.find((a) => a.rel === rel && !used.has(a) && load.ignored && load.importArgument === a.argument);
            if (entry) used.add(entry);
            else out.push(`${load.where}: name the module with one string literal, and call require only directly`);
        }
    }
    for (const entry of allowed) if (!used.has(entry)) out.push(`${entry.rel}: COMPUTED_LOAD_ALLOWED allows import(${entry.argument}) with turbopackIgnore, but there is none: remove or correct the entry`);
    return out;
}

/** Rule 4: manifest paths that are a test double's entry (any case). */
const testingEntries = (listed: string[]) => listed.filter((p) => /(^|\/)testing(\/|$)/i.test(p));

/**
 * Rule 4: once the release's worker-protocol entry exports the cross-tab
 * owner lock's worker-side wrapper (`withStoreLocks`, S3.7e), or re-exports
 * anything with `export *` (it may then export it), the worker entry must
 * serve only wrapped ports: every call of the imported `serveCryptoPort` must
 * take, as its factory, an arrow or function whose returned expression is
 * directly a call of the imported `withStoreLocks`, as the package documents:
 * `serveCryptoPort(self, (transport) => withStoreLocks(new WasmCrypto(...)))`.
 * Every import specifier is resolved to its file in the checked-in release
 * (a query, `./`, a missing extension or a folder's index all land on the
 * same file), and every name bound to either export, across all import
 * statements and aliases, is collected; each is then followed by symbol with
 * the TypeScript checker, so a shadowing name does not count, and a
 * `serveCryptoPort` may be used only by calling it. The protocol may be
 * reached only by a static named import of the protocol's own file: a
 * namespace or default import of it, a dynamic import() or require() of it
 * or of any release module that re-exports it, a computed import(), a named
 * import of either export from a module that re-exports it, or a re-export
 * from the worker entry all fail. (Other production files cannot import the
 * release at run time at all, so no local module can re-export it.) The
 * package's own lock refuses an unwrapped persistent store too; this is the
 * second guard. Until a regenerated release exports it, this asks nothing.
 */
const RELEASE_DIR = realpathSync(join(REPO, "packages/chat-crypto/release"));
/** Release files to read as other text, or to add (absolute path -> text): the rule's tests plant a re-export with it. */
type Overlay = Record<string, string>;
const PROTOCOL_FILE = realpathSync(join(RELEASE_DIR, "js/worker-protocol/index.js"));
const LOCK_NAMES = new Set(["serveCryptoPort", "withStoreLocks"]);

/** The release file (real path) a file in the release resolves `spec` to, the way a bundler would: extension or folder index added. */
function releaseFileAt(path: string, overlay: Overlay = {}): string | null {
    for (const candidate of [path, `${path}.js`, `${path}.mjs`, join(path, "index.js"), join(path, "index.mjs")]) {
        if (candidate in overlay) return candidate;
        if (existsSync(candidate) && statSync(candidate).isFile()) return realpathSync(candidate);
    }
    return null;
}

/** Where a worker entry's specifier lands in the checked-in release (real path), "unresolved" for a release path with no file, or null outside the release. */
function workerSpecFile(spec: string, overlay: Overlay = {}): string | "unresolved" | null {
    const at = landsAt(WORKER_ENTRY, spec.replace(/[?#][^]*$/, ""));
    if (!at) return null;
    const normal = posix.normalize(at);
    if (!under(normal, VENDOR)) return null;
    return releaseFileAt(join(RELEASE_DIR, normal.slice(VENDOR.length)), overlay) ?? "unresolved";
}

/** Whether a release file is the protocol or re-exports it, directly or through other re-exports. */
/**
 * Every module a release file loads, parsed (so comments and strings cannot
 * hide one): import and export-from declarations, `import x = require()`,
 * import() and require(). A computed import() or require() is "computed".
 */
function releaseFileLoads(file: string, text: string): string[] {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
    const specs: string[] = [];
    const visit = (node: ts.Node) => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) specs.push(node.moduleSpecifier.text);
        else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            const e = node.moduleReference.expression;
            specs.push(ts.isStringLiteralLike(e) ? e.text : "computed");
        } else if (
            ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
            const first = node.arguments[0];
            specs.push(first && ts.isStringLiteralLike(first) ? first.text : "computed");
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return specs;
}

// The checked-in release does not change during a run; the binding's glue alone is large, so parse each file once.
const releaseLoadsCache = new Map<string, string[]>();
function checkedInLoads(file: string): string[] {
    let loads = releaseLoadsCache.get(file);
    if (!loads) releaseLoadsCache.set(file, (loads = releaseFileLoads(file, readFileSync(file, "utf8"))));
    return loads;
}

/**
 * Whether a release file is the protocol or loads it, directly or through
 * any chain of release modules that import or re-export (under any name, as
 * a default, or by a namespace). Following imports as well as re-exports is
 * the strict reading: a module that imports the protocol can hand
 * `serveCryptoPort` on under any name. A computed load, or a relative path
 * with no file, counts as reaching it; a package name lies outside the
 * release.
 */
function reachesProtocol(file: string, overlay: Overlay = {}, seen = new Set<string>()): boolean {
    if (file === PROTOCOL_FILE) return true;
    if (seen.has(file)) return false;
    seen.add(file);
    for (const spec of file in overlay ? releaseFileLoads(file, overlay[file]) : checkedInLoads(file)) {
        if (spec === "computed") return true;
        if (!spec.startsWith(".") && !spec.startsWith("/")) continue;
        const target = releaseFileAt(resolve(dirname(file), spec.replace(/[?#][^]*$/, "")), overlay);
        if (!target || reachesProtocol(target, overlay, seen)) return true;
    }
    return false;
}

function lockWrapperProblems(protocolDeclarations: string, workerSource: string, overlay: Overlay = {}): string[] {
    const mayExport = /\bexport\s*\*|\bexport\s+(declare\s+)?(function|const|let|var)\s+withStoreLocks\b|export\s*\{[^}]*\bwithStoreLocks\b/.test(protocolDeclarations);
    if (!mayExport) return [];
    const fileName = join(FRONTEND, "lock-rule-sample.ts");
    const options: ts.CompilerOptions = { noResolve: true, noLib: true, types: [], target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext };
    const host = ts.createCompilerHost(options, true);
    const getSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (name, language, ...rest) =>
        name === fileName ? ts.createSourceFile(name, workerSource, language, true) : getSourceFile(name, language, ...rest);
    const fileExists = host.fileExists.bind(host);
    host.fileExists = (name) => name === fileName || fileExists(name);
    const program = ts.createProgram([fileName], options, host);
    const checker = program.getTypeChecker();
    const sf = program.getSourceFile(fileName)!;
    const problems: string[] = [];
    const say = (what: string) => problems.push(`the release may export withStoreLocks: ${WORKER_ENTRY} ${what}`);
    const strip = (e: ts.Expression): ts.Expression => {
        while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
        return e;
    };

    const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    const wraps = new Set<ts.Symbol>();
    const serves = new Set<ts.Symbol>();
    const bind = (set: Set<ts.Symbol>, name: ts.Identifier) => {
        const symbol = checker.getSymbolAtLocation(name);
        if (symbol) set.add(symbol);
    };
    const visitLoads = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            const spec = node.moduleSpecifier.text;
            const file = workerSpecFile(spec, overlay);
            const clause = node.importClause;
            if (file === "unresolved") say(`imports ${spec}, which is no file of the release (line ${lineOf(node)})`);
            else if (file && !clause && file !== PROTOCOL_FILE && reachesProtocol(file, overlay))
                say(`imports ${spec}, which loads the worker protocol, for its effects (line ${lineOf(node)})`);
            else if (file && clause && !clause.isTypeOnly && reachesProtocol(file, overlay)) {
                const named = clause.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings : undefined;
                if (file !== PROTOCOL_FILE) {
                    // Any value from a module that reaches the protocol may be serveCryptoPort under another name.
                    const values = !!clause.name || (!!clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) || (named?.elements ?? []).some((e) => !e.isTypeOnly);
                    if (values)
                        say(`imports a value from ${spec}, which loads the worker protocol (line ${lineOf(node)}); take only types from it, and serveCryptoPort and withStoreLocks from the protocol by name`);
                } else {
                    if (clause.name) say(`imports the worker protocol's default (line ${lineOf(node)}); import serveCryptoPort and withStoreLocks by name`);
                    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))
                        say(`imports the worker protocol as a namespace (line ${lineOf(node)}); import serveCryptoPort and withStoreLocks by name`);
                    for (const element of named?.elements ?? []) {
                        if (element.isTypeOnly) continue;
                        const imported = (element.propertyName ?? element.name).text;
                        if (imported === "withStoreLocks") bind(wraps, element.name);
                        if (imported === "serveCryptoPort") bind(serves, element.name);
                    }
                }
            }
        } else if (
            ts.isExportDeclaration(node) ||
            ts.isExportAssignment(node) ||
            (ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
        ) {
            // The worker entry is loaded as a worker, never imported: it exports nothing, so it cannot hand the protocol on.
            say(`exports from the worker entry (line ${lineOf(node)}); the worker entry exports nothing`);
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            say(`uses import = require() (line ${lineOf(node)}); use an ES import`);
        } else if (
            ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
            const first = node.arguments[0];
            if (!first || !ts.isStringLiteralLike(first)) say(`loads a module by a computed name (line ${lineOf(node)})`);
            else {
                const file = workerSpecFile(first.text, overlay);
                if (file === "unresolved" || (file && reachesProtocol(file, overlay)))
                    say(`loads ${first.text} at run time (line ${lineOf(node)}); import serveCryptoPort and withStoreLocks statically, by name`);
            }
        }
        ts.forEachChild(node, visitLoads);
    };
    visitLoads(sf);
    if (wraps.size === 0) say("does not import withStoreLocks (as a value) from the worker protocol");
    if (serves.size === 0) say("does not import serveCryptoPort from the worker protocol");
    if (wraps.size === 0 || serves.size === 0) return problems;

    const serveCalls: ts.CallExpression[] = [];
    const visit = (node: ts.Node) => {
        const symbol = ts.isIdentifier(node) && !ts.isImportSpecifier(node.parent) ? checker.getSymbolAtLocation(node) : undefined;
        if (symbol && serves.has(symbol)) {
            if (ts.isCallExpression(node.parent) && node.parent.expression === node) serveCalls.push(node.parent);
            else say(`uses serveCryptoPort other than by calling it (line ${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1})`);
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    if (serveCalls.length === 0) say("never calls serveCryptoPort");
    for (const call of serveCalls) {
        const line = sf.getLineAndCharacterOfPosition(call.getStart()).line + 1;
        const factory = call.arguments[1] && strip(call.arguments[1]);
        let returned: ts.Expression | undefined;
        if (factory && (ts.isArrowFunction(factory) || ts.isFunctionExpression(factory))) {
            if (!ts.isBlock(factory.body)) returned = strip(factory.body);
            else if (factory.body.statements.length === 1) {
                const only = factory.body.statements[0];
                if (ts.isReturnStatement(only) && only.expression) returned = strip(only.expression);
            }
        }
        const callee = returned && ts.isCallExpression(returned) ? strip(returned.expression) : undefined;
        const calleeSymbol = callee && ts.isIdentifier(callee) ? checker.getSymbolAtLocation(callee) : undefined;
        const wrapped = !!calleeSymbol && wraps.has(calleeSymbol);
        if (!wrapped) say(`serves a port that is not withStoreLocks(...) at line ${line}: write serveCryptoPort(self, (transport) => withStoreLocks(new WasmCrypto({ binding, transport })))`);
    }
    return problems;
}

/** Rule 4's Dockerfile check: the release is copied to where the copy script reads it, before the build. */
function releaseCopyProblems(dockerfile: string, app: string): string[] {
    const want = posix.resolve(app, "../packages/chat-crypto/release");
    const lines = dockerfile.split("\n").map((l) => l.trim());
    const copyAt = lines.findIndex((l) => {
        const cp = /^COPY\s+(?:--\S+\s+)*(\S+)\s+(\S+)\s*$/.exec(l);
        return !!cp && posix.normalize(cp[1]).replace(/\/$/, "") === "packages/chat-crypto/release" && posix.normalize(cp[2]).replace(/\/$/, "") === want;
    });
    const buildAt = lines.findIndex((l) => /^RUN\s+npm run build\b/.test(l));
    if (copyAt === -1) return [`no COPY packages/chat-crypto/release ${want}`];
    if (buildAt !== -1 && copyAt > buildAt) return ["the release is copied after RUN npm run build"];
    return [];
}

describe("the browser crypto release (rule 4)", () => {
    const build = loadProgram("tsconfig.build.json");
    const production = build.fileNames
        .map((f) => ({ rel: relToFrontend(f), source: readFileSync(f, "utf8") }))
        .filter((f) => !under(f.rel, VENDOR));

    it("the copy and the served notices are ignored by git, and none is tracked", () => {
        for (const path of [`frontend/${VENDOR}/js/index.js`, "frontend/public/licences/chat-crypto/LICENSE.txt"]) {
            // check-ignore exits 0 when the path is ignored, 1 when it is not.
            expect(() => execFileSync("git", ["-C", REPO, "check-ignore", "-q", "--no-index", path]), path).not.toThrow();
        }
        const tracked = execFileSync("git", ["-C", REPO, "ls-files", `frontend/${VENDOR}`, "frontend/public/licences/chat-crypto"], {
            encoding: "utf8",
        });
        expect(tracked.trim(), "copied release files are checked in").toBe("");
        // Control: a path beside them is not ignored.
        expect(() => execFileSync("git", ["-C", REPO, "check-ignore", "-q", "--no-index", "frontend/src/vendor/other/x.js"])).toThrow();
    });

    it("the Dockerfile copies the release to where the copy script reads it, before the build", () => {
        const { app } = readDockerfile();
        const dockerfile = readFileSync(join(FRONTEND, "Dockerfile"), "utf8");
        expect(releaseCopyProblems(dockerfile, app)).toEqual([]);
        // Controls.
        expect(releaseCopyProblems("RUN npm run build\n", app)).toEqual([`no COPY packages/chat-crypto/release ${posix.resolve(app, "../packages/chat-crypto/release")}`]);
        expect(releaseCopyProblems("COPY packages/chat-crypto/release /app/release\nRUN npm run build\n", app)).toHaveLength(1);
        expect(releaseCopyProblems("RUN npm run build\nCOPY packages/chat-crypto/release /packages/chat-crypto/release\n", app)).toEqual([
            "the release is copied after RUN npm run build",
        ]);
        // And the script reads the same place.
        expect(readFileSync(join(FRONTEND, "scripts/copy-chat-crypto.mjs"), "utf8")).toContain(
            'join(frontend, "..", "packages", "chat-crypto", "release")',
        );
    });

    it("only the worker entry imports the copy at run time; nothing imports the package, a test double, or the worker", () => {
        expect(production.map((f) => f.rel)).toContain(WORKER_ENTRY);
        expect(cryptoImportViolations(production)).toEqual([]);
    });

    it("production code names every dynamically loaded module with one string literal", () => {
        expect(computedLoadProblems(production)).toEqual([]);
        const sample = (rel: string, source: string) => computedLoadProblems([{ rel, source }], []);
        // The split string Turbopack bundled, which the text check above cannot see.
        expect(sample("src/app/lib/chat/x.ts", 'const m = await import("@/vendor/chat-" + "crypto/js/worker-protocol/index.js");')).toHaveLength(1);
        expect(cryptoImportViolations([{ rel: "src/app/lib/chat/x.ts", source: 'const m = await import("@/vendor/chat-" + "crypto/js/worker-protocol/index.js");' }])).toEqual([]);
        expect(sample("src/app/lib/chat/x.ts", "const m = await import(`@/vendor/${name}`);")).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", "const m = await import(name);")).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", "const m = require(name);")).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", 'new Worker(new URL("./crypto." + "worker.ts", import.meta.url));')).toHaveLength(1);
        // require aliased or parenthesised, even with a literal.
        expect(sample("src/app/lib/chat/x.ts", 'const r = require;\nconst m = r("@/vendor/chat-crypto/js/index.js");')).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", 'const m = (require)("@/vendor/chat-crypto/js/index.js");')).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", "load(require);")).toHaveLength(1);
        // import = require(), module.require and createRequire, named in the message.
        expect(sample("src/app/lib/chat/x.ts", 'import m = require("x");')).toEqual([expect.stringContaining("import = require(): use an ES import")]);
        expect(sample("src/app/lib/chat/x.ts", 'const m = module.require("x");')).toEqual([expect.stringContaining("(module.require)")]);
        expect(sample("src/app/lib/chat/x.ts", 'import { createRequire } from "node:module";\nconst m = createRequire(import.meta.url)("x");')).toHaveLength(2);
        expect(sample("src/app/lib/chat/x.ts", "const o = { module: 1 }; other.require;")).toEqual([]);
        // One literal passes; a URL not relative to the module is not a load; `require` as a property name is not require.
        expect(sample("src/app/lib/chat/x.ts", 'await import("@/app/lib/x"); await import(`@/app/lib/y`); require("z"); new URL("./w.ts", import.meta.url);')).toEqual([]);
        expect(sample("src/app/lib/chat/x.ts", "new URL(path, window.location.href);")).toEqual([]);
        expect(sample("src/app/lib/chat/x.ts", "const o = { require: 1 }; o.require; interface I { require: number }")).toEqual([]);
        // Outside src/ (scripts, tests' fixtures) is not this rule's.
        expect(sample("scripts/x.mjs", "await import(name);")).toEqual([]);
        // The allow-list names one call site: its exact argument, with turbopackIgnore.
        const entry = { rel: "src/a.ts", argument: "url", reason: "r" };
        const ignored = "await import(/* turbopackIgnore: true */ url);";
        expect(computedLoadProblems([{ rel: "src/a.ts", source: ignored }], [entry])).toEqual([]);
        // Another computed load in the same file fails: a split-string import of the release, a second ignored load, a require.
        expect(computedLoadProblems([{ rel: "src/a.ts", source: `${ignored}\nawait import("@/vendor/chat-" + "crypto/js/index.js");` }], [entry])).toHaveLength(1);
        expect(computedLoadProblems([{ rel: "src/a.ts", source: `${ignored}\n${ignored}` }], [entry])).toHaveLength(1);
        expect(computedLoadProblems([{ rel: "src/a.ts", source: `${ignored}\nrequire(url);` }], [entry])).toHaveLength(1);
        // The same argument without the comment, or another argument with it, is not the allowed site (and the entry is then stale).
        expect(computedLoadProblems([{ rel: "src/a.ts", source: "await import(url);" }], [entry])).toHaveLength(2);
        expect(computedLoadProblems([{ rel: "src/a.ts", source: "await import(/* turbopackIgnore: true */ other);" }], [entry])).toHaveLength(2);
        // In another file, the entry allows nothing.
        expect(computedLoadProblems([{ rel: "src/b.ts", source: ignored }], [entry])).toHaveLength(2);
        // A stale entry fails.
        expect(computedLoadProblems([{ rel: "src/a.ts", source: 'await import("x");' }], [entry])).toHaveLength(1);
    });

    it("controls: each import rule fails on a sample that breaks it", () => {
        const sample = (rel: string, source: string) => cryptoImportViolations([{ rel, source }]);
        // A value import of the copy outside the worker entry; a type-only one passes.
        expect(sample("src/app/lib/chat/x.ts", 'import { CryptoWorkerClient } from "@/vendor/chat-crypto/js/worker-protocol/index.js";')).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", 'import { WasmCrypto } from "../../../vendor/chat-crypto/js/wasm/index.js";')).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", 'export { forbidTestDoubles } from "@/vendor/chat-crypto/js/index.js";')).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", 'const m = await import("@/vendor/chat-crypto/js/index.js");')).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", 'import type { CryptoPort } from "@/vendor/chat-crypto/js/index.js";')).toEqual([]);
        expect(sample("src/app/lib/chat/x.ts", 'import { type CryptoPort } from "@/vendor/chat-crypto/js/index.js";')).toEqual([]);
        expect(sample("src/app/lib/chat/x.ts", 'type P = import("@/vendor/chat-crypto/js/index.js").CryptoPort;')).toEqual([]);
        // The package outside frontend/, or by name.
        expect(sample("src/app/lib/chat/x.ts", 'import type { CryptoPort } from "../../../../../packages/chat-crypto/src/port";')).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", 'import { WasmCrypto } from "chat-crypto/wasm";')).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", 'import * as b from "hybrid-crypto-wasm";')).toHaveLength(1);
        // A test double.
        expect(sample(WORKER_ENTRY, 'import { FakeCrypto } from "@/vendor/chat-crypto/js/testing/index.js";').length).toBeGreaterThan(0);
        expect(sample(WORKER_ENTRY, "new FakeCrypto({ transport });")).toHaveLength(1);
        // Starting the worker outside browserPlatform.ts, importing binding/wasm into browserPlatform.ts, or statically importing LiveChatGate.
        expect(sample("src/app/(pages)/x/page.tsx", 'new Worker(new URL("@/app/lib/chat/crypto.worker.ts", import.meta.url));')).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", 'new Worker(new URL("./crypto.worker.ts", import.meta.url), { type: "module" });')).toHaveLength(1);
        expect(sample(WORKER_CLIENT, 'import { WasmCrypto } from "@/vendor/chat-crypto/js/wasm/index.js";')).toHaveLength(1);
        expect(sample(WORKER_CLIENT, 'import * as binding from "@/vendor/chat-crypto/binding/index";')).toHaveLength(1);
        expect(sample("src/app/(pages)/assistant/page.tsx", 'import { createBrowserChatSession } from "@/app/lib/chat/browserPlatform";')).toHaveLength(1);
        expect(sample("src/app/(pages)/assistant/page.tsx", 'import { LiveChatGate } from "@/app/components/directchat/LiveChatGate";')).toHaveLength(1);
        expect(sample(CHAT_ROUTE_ENTRY, 'import { LiveChatGate } from "@/app/components/directchat/LiveChatGate";')).toHaveLength(1);
        expect(sample(CHAT_ROUTE_ENTRY, 'const m = await import("@/app/components/directchat/LiveChatGate");')).toEqual([]);
        expect(sample(CHAT_LIVE_GATE, 'import { createBrowserChatSession } from "@/app/lib/chat/browserPlatform";')).toEqual([]);
        // A computed import, in any file, the worker entry's included.
        expect(sample("src/app/lib/chat/x.ts", "const m = await import(`@/vendor/chat-crypto/js/${leaf}`);")).toHaveLength(1);
        expect(sample(WORKER_ENTRY, 'const m = await import("@/vendor/chat-crypto/js/" + leaf);')).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", "new Worker(new URL(`./crypto.worker.${ext}`, import.meta.url));")).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", "const m = await import(`@/app/lib/${leaf}`);")).toEqual([]);
        // require() is read like import().
        expect(sample("src/app/lib/chat/x.ts", 'const m = require("@/vendor/chat-crypto/js/index.js");')).toEqual([
            "src/app/lib/chat/x.ts -> @/vendor/chat-crypto/js/index.js: only src/app/lib/chat/crypto.worker.ts may import the vendored release at run time",
        ]);
        expect(sample("src/app/lib/chat/x.ts", "const m = require(`@/vendor/chat-crypto/${leaf}`);")).toHaveLength(1);
        // The test-double import path on its own, with no test double named.
        expect(sample(WORKER_ENTRY, 'import { makeDouble } from "@/vendor/chat-crypto/js/testing/index.js";')).toEqual([
            `${WORKER_ENTRY} -> @/vendor/chat-crypto/js/testing/index.js: a test double in production code`,
        ]);
        expect(sample(WORKER_ENTRY, 'import "../../../../../packages/chat-crypto/src/testing/fake-core";')).toContain(
            `${WORKER_ENTRY} -> ../../../../../packages/chat-crypto/src/testing/fake-core: a test double in production code`,
        );
        // The worker entry runs no code from a string; other files are not this rule's (lint's).
        for (const code of ['eval("x");', 'new Function("x");', "Function('x')();", 'globalThis.eval("x");', 'self["eval"]("x");', "const F = Function;"]) {
            expect(sample(WORKER_ENTRY, code), code).toHaveLength(1);
        }
        expect(sample(WORKER_ENTRY, "evaluate(); const o = { evaluation: 1 }; o.evaluation;")).toEqual([]);
        expect(sample("src/app/lib/chat/x.ts", 'eval("x");')).toEqual([]);
        // import x = require() is read like an import.
        expect(sample("src/app/lib/chat/x.ts", 'import m = require("@/vendor/chat-crypto/js/index.js");')).toEqual([
            "src/app/lib/chat/x.ts -> @/vendor/chat-crypto/js/index.js: only src/app/lib/chat/crypto.worker.ts may import the vendored release at run time",
        ]);
        // The copy's own files are not checked; the worker entry may import it.
        expect(sample(`${VENDOR}/js/index.js`, 'export * from "./port.js";')).toEqual([]);
        expect(sample(WORKER_ENTRY, 'import * as binding from "@/vendor/chat-crypto/binding/index";')).toEqual([]);
    });

    it("once the release exports the owner lock's wrapper, the worker entry serves only wrapped ports", () => {
        const protocol = readFileSync(join(REPO, "packages/chat-crypto/release/js/worker-protocol/index.d.ts"), "utf8");
        const real = readFileSync(join(FRONTEND, WORKER_ENTRY), "utf8");
        // The checked-in release exports the wrapper, and the real worker entry serves a wrapped port.
        expect(lockWrapperProblems(protocol, real)).toEqual([]);
        // The cases below start from the entry as it was before the wrapper: an unwrapped serve.
        const REAL_IMPORT = 'import { serveCryptoPort, withStoreLocks } from "@/vendor/chat-crypto/js/worker-protocol/index.js";';
        const REAL_SERVE = /serveCryptoPort\(self,\s*\(transport\)\s*=>\s*withStoreLocks\([\s\S]*?\)\s*,?\s*\);/;
        expect(real).toContain(REAL_IMPORT);
        expect(real).toMatch(REAL_SERVE);
        const worker = real
            .replace(REAL_IMPORT, 'import { serveCryptoPort } from "@/vendor/chat-crypto/js/worker-protocol/index.js";')
            .replace(REAL_SERVE, "serveCryptoPort(self, (transport) => new WasmCrypto({ binding, transport }));");
        // The real release refuses that entry.
        expect(lockWrapperProblems(protocol, worker)).not.toEqual([]);

        const withLock = `${protocol}\nexport declare function withStoreLocks(port: unknown): unknown;\n`;
        const reExporting = `${protocol}\nexport * from "./store-locks.js";\n`;
        const IMPORT = 'import { serveCryptoPort } from "@/vendor/chat-crypto/js/worker-protocol/index.js";';
        const SERVE = "serveCryptoPort(self, (transport) => new WasmCrypto({ binding, transport }));";
        expect(worker).toContain(IMPORT);
        expect(worker).toContain(SERVE);
        const make = (imports: string, body: string) => worker.replace(IMPORT, imports).replace(SERVE, body);
        const both = 'import { serveCryptoPort, withStoreLocks } from "@/vendor/chat-crypto/js/worker-protocol/index.js";';
        const documented = make(both, "serveCryptoPort(self, (transport) => withStoreLocks(new WasmCrypto({ binding, transport })));");

        // Passing: the package's documented shape, a block body, an alias, a declaration that re-exports.
        expect(lockWrapperProblems(withLock, documented)).toEqual([]);
        expect(lockWrapperProblems(reExporting, documented)).toEqual([]);
        expect(
            lockWrapperProblems(withLock, make(both, "serveCryptoPort(self, function (transport) { return withStoreLocks(new WasmCrypto({ binding, transport })); });")),
        ).toEqual([]);
        expect(
            lockWrapperProblems(
                withLock,
                make(
                    'import { serveCryptoPort as serve, withStoreLocks as wrap } from "@/vendor/chat-crypto/js/worker-protocol/index.js";',
                    "serve(self, (transport) => wrap(new WasmCrypto({ binding, transport })));",
                ),
            ),
        ).toEqual([]);

        // Failing.
        const fails = (protocolText: string, source: string) => expect(lockWrapperProblems(protocolText, source).length).toBeGreaterThan(0);
        fails(withLock, worker); // today's worker
        fails(reExporting, worker); // `export *` may export it: the rule applies
        fails(withLock, make(both, `withStoreLocks(new WasmCrypto({ binding, transport: null as never }));\n${SERVE}`)); // wrapped, but the unwrapped one served
        fails(withLock, make(both, `if (false) withStoreLocks(new WasmCrypto({ binding, transport: null as never }));\n${SERVE}`));
        fails(withLock, make(both, "serveCryptoPort(self, (transport, withStoreLocks = (p: unknown) => p) => withStoreLocks(new WasmCrypto({ binding, transport })));")); // shadowed
        fails(withLock, make(both, "serveCryptoPort(self, (transport) => { const port = new WasmCrypto({ binding, transport }); withStoreLocks(port); return port; });"));
        fails(withLock, make(both, "serveCryptoPort(self, (transport) => { if (Math.random() > 2) return new WasmCrypto({ binding, transport }); return withStoreLocks(new WasmCrypto({ binding, transport })); });")); // an unwrapped early return
        fails(withLock, make(both, "const factory = (transport: never) => withStoreLocks(new WasmCrypto({ binding, transport }));\nserveCryptoPort(self, factory);")); // not an inline factory
        fails(withLock, documented.replace("serveCryptoPort(self, (transport) => withStoreLocks", "serveCryptoPort(self, (transport) => withStoreLocks").concat(`\n${SERVE}\n`)); // a second, unwrapped serve
        fails(withLock, documented.concat("\nconst s = serveCryptoPort;\ns(self, (transport) => new WasmCrypto({ binding, transport }));\n")); // served through another name
        fails(withLock, documented.replace(both, 'import { serveCryptoPort, type withStoreLocks } from "@/vendor/chat-crypto/js/worker-protocol/index.js";'));
        fails(withLock, documented.replace(both, `${IMPORT}\nimport type { withStoreLocks } from "@/vendor/chat-crypto/js/worker-protocol/index.js";`));
        fails(withLock, `import * as protocol from "@/vendor/chat-crypto/js/worker-protocol/index.js";\n${documented}`);
        fails(withLock, make(IMPORT, `${SERVE}\n// serveCryptoPort(self, (transport) => withStoreLocks(new WasmCrypto({ binding, transport })));`)); // a comment
        fails(withLock, make(IMPORT, "function withStoreLocks(p: unknown) { return p; }\nserveCryptoPort(self, (transport) => withStoreLocks(new WasmCrypto({ binding, transport })));")); // a local stand-in

        // Every binding counts: a second name for serveCryptoPort, in the same import or another, serving an unwrapped port.
        const UNWRAPPED_S2 = "s2(self, (t) => new WasmCrypto({ binding, transport: t }));";
        const P = "@/vendor/chat-crypto/js/worker-protocol";
        fails(withLock, `${documented.replace(both, `import { serveCryptoPort as s2, serveCryptoPort, withStoreLocks } from "${P}/index.js";`)}\n${UNWRAPPED_S2}\n`);
        fails(withLock, `${documented.replace(both, `${both}\nimport { serveCryptoPort as s2 } from "${P}/index.js";`)}\n${UNWRAPPED_S2}\n`);
        // The same file by another spelling: each still binds s2, so its unwrapped serve is seen.
        for (const spelling of [P, `${P}/./index.js`, `${P}/index`, `${P}/index.js?x`, `${P}/index.js#x`, "../../../vendor/chat-crypto/js/worker-protocol/index.js"]) {
            const source = `${documented.replace(both, `${both}\nimport { serveCryptoPort as s2 } from "${spelling}";`)}\n${UNWRAPPED_S2}\n`;
            expect(lockWrapperProblems(withLock, source), spelling).toEqual([expect.stringMatching(/serves a port that is not withStoreLocks/)]);
            // Control: the same spelling serving a wrapped port passes, so the spelling itself is resolved, not refused.
            expect(lockWrapperProblems(withLock, source.replace(UNWRAPPED_S2, "s2(self, (t) => withStoreLocks(new WasmCrypto({ binding, transport: t })));")), spelling).toEqual([]);
        }
        // A wrapper bound under a second name counts as the wrapper (control).
        expect(
            lockWrapperProblems(
                withLock,
                documented.replace(both, `${both}\nimport { withStoreLocks as lock } from "${P}";`).replace("=> withStoreLocks(", "=> lock("),
            ),
        ).toEqual([]);
        // Every binding of the wrapper counts too: the first of two names for it, in one import.
        expect(
            lockWrapperProblems(
                withLock,
                documented
                    .replace(both, `import { serveCryptoPort, withStoreLocks as lock, withStoreLocks } from "${P}/index.js";`)
                    .replace("=> withStoreLocks(", "=> lock("),
            ),
        ).toEqual([]);
        // A path into the release that is no file.
        fails(withLock, documented.replace(both, `${both}\nimport { serveCryptoPort as s2 } from "${P}/missing.js";`));
        // Dynamic loads of the protocol, used directly or destructured; any computed load.
        fails(withLock, `${documented}\n(await import("${P}/index.js")).serveCryptoPort(self, (t: never) => new WasmCrypto({ binding, transport: t }));\n`);
        fails(withLock, `${documented}\nconst { serveCryptoPort: s3 } = await import("${P}/index.js");\ns3(self, (t: never) => new WasmCrypto({ binding, transport: t }));\n`);
        fails(withLock, `${documented}\nconst { serveCryptoPort: s3 } = require("${P}");\n`);
        fails(withLock, `${documented}\nconst m = await import(name);\n`);
        // A module that re-exports the protocol (as the package's index might one day): whole, dynamically or by name.
        expect(reachesProtocol(realpathSync(join(RELEASE_DIR, "js/index.js")))).toBe(false);
        expect(reachesProtocol(PROTOCOL_FILE)).toBe(true);
        // Planted: the package's index re-exports the protocol.
        const indexFile = realpathSync(join(RELEASE_DIR, "js/index.js"));
        const planted = { [indexFile]: `${readFileSync(indexFile, "utf8")}\nexport * from "./worker-protocol/index.js";\n` };
        expect(reachesProtocol(indexFile, planted)).toBe(true);
        // Through a second module: the index re-exports a relay, which re-exports the protocol.
        const relay = join(dirname(indexFile), "relay.js");
        const twoSteps = { [indexFile]: `${readFileSync(indexFile, "utf8")}\nexport { serveCryptoPort } from "./relay";\n`, [relay]: 'export * from "./worker-protocol/index.js";\n' };
        expect(reachesProtocol(indexFile, twoSteps)).toBe(true);
        expect(lockWrapperProblems(withLock, `${documented}\nimport { serveCryptoPort as s7 } from "@/vendor/chat-crypto/js/index.js";\n`, twoSteps).length).toBeGreaterThan(0);
        const INDEX = "@/vendor/chat-crypto/js/index.js";
        const failsPlanted = (source: string) => expect(lockWrapperProblems(withLock, source, planted).length).toBeGreaterThan(0);
        failsPlanted(`${documented}\nimport { serveCryptoPort as s5 } from "${INDEX}";\ns5(self, (t) => withStoreLocks(new WasmCrypto({ binding, transport: t })));\n`);
        failsPlanted(`import * as all from "${INDEX}";\n${documented}`);
        failsPlanted(`${documented}\nconst { serveCryptoPort: s6 } = await import("${INDEX}");\n`);
        failsPlanted(`${documented}\nexport * from "${INDEX}";\n`);
        // Strict: once a module reaches the protocol, even a harmless value from it fails (the worker would
        // then take forbidTestDoubles from js/guard.js); a type-only import from it passes.
        failsPlanted(documented);
        const typeOnlyFromIndex = documented.replace(
            'import { forbidTestDoubles } from "@/vendor/chat-crypto/js/index.js";',
            'import type { CryptoPort } from "@/vendor/chat-crypto/js/index.js";\nimport { forbidTestDoubles } from "@/vendor/chat-crypto/js/guard.js";',
        );
        expect(typeOnlyFromIndex).not.toEqual(documented);
        expect(lockWrapperProblems(withLock, typeOnlyFromIndex, planted)).toEqual([]);
        // None of the real worker's imports reaches the protocol, so today's entry passes (above).
        for (const leaf of ["js/index.js", "js/wasm/index.js", "binding/index.mjs", "js/guard.js"]) expect(reachesProtocol(realpathSync(join(RELEASE_DIR, leaf))), leaf).toBe(false);

        // The third review's shapes, each planted in the release, each serving an unwrapped port.
        const jsDir = dirname(indexFile);
        const indexText = readFileSync(indexFile, "utf8");
        const UNWRAPPED = (name: string) => `${name}(self, (t) => new WasmCrypto({ binding, transport: t }));`;
        const shape = (overlay: Overlay, imports: string, name: string) => lockWrapperProblems(withLock, `${imports}\n${typeOnlyFromIndex}\n${UNWRAPPED(name)}\n`, overlay);
        // A three-step renaming chain: index -> r1 (renames) -> r2 (export *) -> r3/ (a folder) -> the protocol.
        const chain = {
            [indexFile]: `${indexText}\nexport { a as b } from "./r1.js";\n`,
            [join(jsDir, "r1.js")]: 'export { serveCryptoPort as a } from "./r2";\n',
            [join(jsDir, "r2.js")]: 'export * from "./r3/";\n',
            [join(jsDir, "r3/index.js")]: 'export * from "../worker-protocol/index.js";\n',
        };
        expect(shape(chain, 'import { b } from "@/vendor/chat-crypto/js/index.js";', "b")).toEqual([expect.stringMatching(/imports a value from .*, which loads the worker protocol/)]);
        // Import, then export the local name.
        const importThenExport = { [indexFile]: `${indexText}\nimport { serveCryptoPort as q } from "./worker-protocol/index.js";\nexport { q };\n` };
        expect(shape(importThenExport, 'import { q } from "@/vendor/chat-crypto/js/index.js";', "q")).toEqual([expect.stringMatching(/imports a value from .*, which loads the worker protocol/)]);
        // A default export, and a property of a namespace import, from new release modules.
        const viaDefault = { [join(jsDir, "d.js")]: 'import { serveCryptoPort } from "./worker-protocol/index.js";\nexport default serveCryptoPort;\n' };
        expect(shape(viaDefault, 'import d from "@/vendor/chat-crypto/js/d.js";', "d")).toEqual([expect.stringMatching(/imports a value from .*, which loads the worker protocol/)]);
        const viaNamespace = { [join(jsDir, "e.js")]: 'import * as wp from "./worker-protocol/index.js";\nexport const s = wp.serveCryptoPort;\n' };
        expect(shape(viaNamespace, 'import { s } from "@/vendor/chat-crypto/js/e.js";', "s")).toEqual([expect.stringMatching(/imports a value from .*, which loads the worker protocol/)]);
        // A comment inside the re-export.
        const commented = { [indexFile]: `${indexText}\nexport /* c */ * from "./worker-protocol/index.js";\n` };
        expect(reachesProtocol(indexFile, commented)).toBe(true);
        expect(shape(commented, 'import { serveCryptoPort as c } from "@/vendor/chat-crypto/js/index.js";', "c")).toEqual([expect.stringMatching(/imports a value from .*, which loads the worker protocol/)]);
        // Controls: with the same overlays, a worker that takes nothing from the planted modules passes.
        for (const overlay of [chain, importThenExport, viaDefault, viaNamespace, commented]) expect(lockWrapperProblems(withLock, typeOnlyFromIndex, overlay)).toEqual([]);
        // A release module that loads by a computed name, or a relative path with no file, counts as reaching the protocol.
        expect(reachesProtocol(join(jsDir, "f.js"), { [join(jsDir, "f.js")]: "const m = await import(name);\n" })).toBe(true);
        expect(reachesProtocol(join(jsDir, "g.js"), { [join(jsDir, "g.js")]: 'export * from "./nowhere.js";\n' })).toBe(true);
        expect(reachesProtocol(join(jsDir, "h.js"), { [join(jsDir, "h.js")]: 'import x from "some-package";\nexport { x };\n' })).toBe(false);
        expect(reachesProtocol(join(jsDir, "i.js"), { [join(jsDir, "i.js")]: 'import wp = require("./worker-protocol/index.js");\nexport const s = wp.serveCryptoPort;\n' })).toBe(true);
        // A release module that loads the protocol, imported for its effects.
        expect(lockWrapperProblems(withLock, `import "@/vendor/chat-crypto/js/d.js";\n${typeOnlyFromIndex}`, viaDefault)).toEqual([
            expect.stringMatching(/imports @\/vendor\/chat-crypto\/js\/d\.js, which loads the worker protocol, for its effects/),
        ]);
        // Re-exports from the worker entry, of a module or of a local name, and any other export; a default import.
        fails(withLock, `${documented}\nexport { serveCryptoPort as s4 } from "${P}/index.js";\n`);
        fails(withLock, `${documented}\nexport { serveCryptoPort };\n`);
        fails(withLock, `${documented}\nexport default serveCryptoPort;\n`);
        fails(withLock, `${documented}\nexport const s8 = serveCryptoPort;\n`);
        fails(withLock, `${documented}\nimport wp = require("${P}/index.js");\n`);
        fails(withLock, `import protocol from "${P}/index.js";\n${documented}`);
        // Control: importing other release modules dynamically or whole is not this rule's concern when they do not reach the protocol.
        expect(lockWrapperProblems(withLock, `${documented}\nconst g = await import("@/vendor/chat-crypto/js/index.js");\n`)).toEqual([]);
    });

    it("the release and its copy have no test double entry", () => {
        const release = join(REPO, "packages/chat-crypto/release");
        expect(existsSync(join(release, "js/index.js")), "the release is checked in").toBe(true);
        expect(existsSync(join(release, "js/testing"))).toBe(false);
        const listed = Object.keys(JSON.parse(readFileSync(join(release, "release-manifest.json"), "utf8")).files);
        expect(testingEntries(listed)).toEqual([]);
        // Control: a planted entry is found, in any case.
        expect(testingEntries([...listed, "js/testing/index.js", "js/Testing/fake-core.js"])).toEqual(["js/testing/index.js", "js/Testing/fake-core.js"]);
        // The copy exists whenever this runs through npm (pretest).
        if (existsSync(join(FRONTEND, VENDOR))) {
            expect(existsSync(join(FRONTEND, VENDOR, "js/index.js"))).toBe(true);
            expect(existsSync(join(FRONTEND, VENDOR, "js/testing"))).toBe(false);
        }
    });
});
