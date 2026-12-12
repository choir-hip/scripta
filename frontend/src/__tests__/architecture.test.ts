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
//      script reads it, only the worker entry imports the copy at run time
//      (other production files may import its types), no production file
//      imports packages/chat-crypto or the package by name, nothing starts
//      the worker yet, and no test double is in the copy or imported by
//      production code.
//
// Test files may import shared fixtures and add-in sources from outside
// `frontend/`; rule 3 is what keeps them out of the image. The faithful check
// is `.github/workflows/docker-images.yml`, which builds the real image; this
// test is the fast one that names the offending import.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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

interface ImportUse {
    spec: string;
    typeOnly: boolean;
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
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
            uses.push({ spec: node.argument.literal.text, typeOnly: true });
        } else if (
            (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) ||
            (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL") ||
            (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require")
        ) {
            const first = node.arguments?.[0];
            if (first && ts.isStringLiteralLike(first)) uses.push({ spec: first.text, typeOnly: false });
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

/**
 * Rule 4's import checks over production sources ({ rel: path relative to
 * frontend/, source }): what each file may not name.
 */
function cryptoImportViolations(files: { rel: string; source: string }[]): string[] {
    const out: string[] = [];
    for (const { rel, source } of files) {
        if (under(rel, VENDOR)) continue; // the copy's own files import each other
        for (const { spec, typeOnly, computed } of moduleUses(rel, source)) {
            if (computed) {
                if (/vendor\/chat-crypto|chat-crypto|crypto\.worker|hybrid-crypto-wasm/.test(spec)) {
                    out.push(`${rel} -> ${spec}: a computed import of the crypto release or its worker; name the module with one plain string`);
                }
                continue;
            }
            const at = landsAt(rel, spec);
            if (under(at, VENDOR) && !typeOnly && rel !== WORKER_ENTRY) {
                out.push(`${rel} -> ${spec}: only ${WORKER_ENTRY} may import the vendored release at run time`);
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
            if (/crypto\.worker/.test(spec) && rel !== WORKER_ENTRY) {
                out.push(`${rel} -> ${spec}: nothing starts the crypto worker yet (docs/chat-client.md)`);
            }
        }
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
 * module with one string literal. The files below load a URL chosen at run
 * time on purpose, with the bundler told to leave it alone.
 */
const COMPUTED_LOAD_ALLOWED: Record<string, string> = {
    "src/app/lib/voice/browserModels.phonon.ts":
        "imports the phonon-tts module from its URL under /phonon-tts/ at run time (turbopackIgnore), copied there by scripts/copy-phonon-tts.mjs",
    "src/app/lib/voice/web/vad.worker.ts":
        "imports ONNX Runtime Web from the URL the page sends (turbopackIgnore), under /voice-web/ort/ (scripts/copy-voice-web.mjs)",
};

function computedLoads(rel: string, source: string): string[] {
    const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true);
    const out: string[] = [];
    const visit = (node: ts.Node) => {
        let arg: ts.Expression | undefined;
        if (
            ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        )
            arg = node.arguments[0];
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" && node.arguments?.[1]) {
            const base = node.arguments[1];
            if (ts.isPropertyAccessExpression(base) && ts.isMetaProperty(base.expression) && base.name.text === "url") arg = node.arguments[0];
        }
        if (arg && !ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg)) {
            out.push(`${rel}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText(sf).replace(/\s+/g, " ").slice(0, 100)}`);
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
}

function computedLoadProblems(files: { rel: string; source: string }[], allowed = COMPUTED_LOAD_ALLOWED): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const { rel, source } of files) {
        if (!rel.startsWith("src/") || under(rel, VENDOR)) continue;
        const loads = computedLoads(rel, source);
        if (loads.length && allowed[rel]) seen.add(rel);
        else out.push(...loads.map((l) => `${l}: name the module with one string literal`));
    }
    for (const rel of Object.keys(allowed)) if (!seen.has(rel)) out.push(`${rel}: allowed a computed load but has none (or is gone): remove it from COMPUTED_LOAD_ALLOWED`);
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
 * Both are resolved by symbol with the TypeScript checker, so a shadowing
 * name does not count, and `serveCryptoPort` may be used only by calling it.
 * (Other production files cannot import the release at run time at all.)
 * The package's own lock refuses an unwrapped persistent store too; this is
 * the second guard. Until a regenerated release exports it, this asks nothing.
 */
function lockWrapperProblems(protocolDeclarations: string, workerSource: string): string[] {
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

    let wrap: ts.Symbol | undefined;
    let serve: ts.Symbol | undefined;
    for (const statement of sf.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        if (!statement.moduleSpecifier.text.endsWith("chat-crypto/js/worker-protocol/index.js")) continue;
        const clause = statement.importClause;
        if (!clause || clause.isTypeOnly) continue;
        if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) say("imports the worker protocol as a namespace; import serveCryptoPort and withStoreLocks by name");
        if (!clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
        for (const element of clause.namedBindings.elements) {
            if (element.isTypeOnly) continue;
            const imported = (element.propertyName ?? element.name).text;
            if (imported === "withStoreLocks") wrap = checker.getSymbolAtLocation(element.name);
            if (imported === "serveCryptoPort") serve = checker.getSymbolAtLocation(element.name);
        }
    }
    if (!wrap) say("does not import withStoreLocks (as a value) from the worker protocol");
    if (!serve) say("does not import serveCryptoPort from the worker protocol");
    if (!wrap || !serve) return problems;

    const serveCalls: ts.CallExpression[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isIdentifier(node) && !ts.isImportSpecifier(node.parent) && checker.getSymbolAtLocation(node) === serve) {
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
        const wrapped =
            !!returned && ts.isCallExpression(returned) && ts.isIdentifier(strip(returned.expression)) && checker.getSymbolAtLocation(strip(returned.expression)) === wrap;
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
        const sample = (rel: string, source: string) => computedLoadProblems([{ rel, source }], {});
        // The split string Turbopack bundled, which the text check above cannot see.
        expect(sample("src/app/lib/chat/x.ts", 'const m = await import("@/vendor/chat-" + "crypto/js/worker-protocol/index.js");')).toHaveLength(1);
        expect(cryptoImportViolations([{ rel: "src/app/lib/chat/x.ts", source: 'const m = await import("@/vendor/chat-" + "crypto/js/worker-protocol/index.js");' }])).toEqual([]);
        expect(sample("src/app/lib/chat/x.ts", "const m = await import(`@/vendor/${name}`);")).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", "const m = await import(name);")).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", "const m = require(name);")).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", 'new Worker(new URL("./crypto." + "worker.ts", import.meta.url));')).toHaveLength(1);
        // One literal passes; a URL not relative to the module is not a load.
        expect(sample("src/app/lib/chat/x.ts", 'await import("@/app/lib/x"); await import(`@/app/lib/y`); require("z"); new URL("./w.ts", import.meta.url);')).toEqual([]);
        expect(sample("src/app/lib/chat/x.ts", "new URL(path, window.location.href);")).toEqual([]);
        // Outside src/ (scripts, tests' fixtures) is not this rule's.
        expect(sample("scripts/x.mjs", "await import(name);")).toEqual([]);
        // The allow-list: an allowed file passes; a stale entry fails.
        expect(computedLoadProblems([{ rel: "src/a.ts", source: "await import(url);" }], { "src/a.ts": "reason" })).toEqual([]);
        expect(computedLoadProblems([{ rel: "src/a.ts", source: 'await import("x");' }], { "src/a.ts": "reason" })).toHaveLength(1);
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
        // Starting the worker.
        expect(sample("src/app/(pages)/x/page.tsx", 'new Worker(new URL("@/app/lib/chat/crypto.worker.ts", import.meta.url));')).toHaveLength(1);
        expect(sample("src/app/lib/chat/x.ts", 'new Worker(new URL("./crypto.worker.ts", import.meta.url), { type: "module" });')).toHaveLength(1);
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
        // The copy's own files are not checked; the worker entry may import it.
        expect(sample(`${VENDOR}/js/index.js`, 'export * from "./port.js";')).toEqual([]);
        expect(sample(WORKER_ENTRY, 'import * as binding from "@/vendor/chat-crypto/binding/index";')).toEqual([]);
    });

    it("once the release exports the owner lock's wrapper, the worker entry serves only wrapped ports", () => {
        const protocol = readFileSync(join(REPO, "packages/chat-crypto/release/js/worker-protocol/index.d.ts"), "utf8");
        const worker = readFileSync(join(FRONTEND, WORKER_ENTRY), "utf8");
        // Today's release exports no wrapper and re-exports nothing: the rule asks nothing.
        expect(lockWrapperProblems(protocol, worker)).toEqual([]);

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
