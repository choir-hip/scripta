// Typechecks test/consumer/consumer.ts against the built package (dist/),
// reached by its name through package.json "exports", twice:
//
// - with this package's TypeScript and strict settings (tsconfig.json
//   here: bundler resolution, ES2017, `skipLibCheck: false`, so the
//   emitted declarations themselves are checked);
// - with the web app's TypeScript version and its compiler settings, read
//   from frontend/package.json and frontend/tsconfig.json now (so they
//   cannot drift unseen). That version is installed here as the dev
//   dependency `typescript-frontend`; if the web app moves to another, this
//   fails, naming the version to pin.
//
// Run after `npm run build` (verify.sh does).
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const pkg = fileURLToPath(new URL("../../", import.meta.url));
const frontend = fileURLToPath(new URL("../../../../frontend/", import.meta.url));

/** Typechecks consumer.ts in a temporary project with `compilerOptions`, by the `tsc` given. Returns whether it passed. */
function check(label, tsc, compilerOptions) {
    const dir = mkdtempSync(join(tmpdir(), "chat-crypto-consumer-"));
    try {
        cpSync(join(here, "consumer.ts"), join(dir, "consumer.ts"));
        writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions, files: ["consumer.ts"] }, null, 2));
        mkdirSync(join(dir, "node_modules"));
        symlinkSync(pkg, join(dir, "node_modules", "chat-crypto"), "dir");
        const r = spawnSync(process.execPath, [tsc, "-p", join(dir, "tsconfig.json")], { encoding: "utf8" });
        process.stdout.write(r.stdout);
        process.stderr.write(r.stderr);
        console.log(`${r.status === 0 ? "✓" : "✗"} a consumer typechecks all four entry points against dist/: ${label}`);
        return r.status === 0;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

const own = JSON.parse(readFileSync(join(here, "tsconfig.json"), "utf8")).compilerOptions;
const ownVersion = JSON.parse(readFileSync(join(pkg, "node_modules", "typescript", "package.json"), "utf8")).version;
let ok = check(`this package's TypeScript ${ownVersion} and strict settings`, join(pkg, "node_modules", "typescript", "bin", "tsc"), own);

// The web app's settings, less what belongs to its own project (its paths, plugins, incremental cache and ambient types).
const app = JSON.parse(readFileSync(join(frontend, "tsconfig.json"), "utf8")).compilerOptions;
const { paths: _paths, plugins: _plugins, incremental: _incremental, types: _types, ...appOptions } = app;
const appVersion = JSON.parse(readFileSync(join(frontend, "package.json"), "utf8")).devDependencies?.typescript;
const pinned = JSON.parse(readFileSync(join(pkg, "node_modules", "typescript-frontend", "package.json"), "utf8")).version;
if (appVersion !== pinned) {
    console.error(`✗ the web app uses TypeScript ${appVersion}, this check pins ${pinned}: set "typescript-frontend": "npm:typescript@${appVersion}" in package.json`);
    ok = false;
} else {
    ok = check(`the web app's TypeScript ${pinned} and frontend/tsconfig.json`, join(pkg, "node_modules", "typescript-frontend", "bin", "tsc"), { ...appOptions, types: [], noEmit: true }) && ok;
}
if (!ok) process.exit(1);
