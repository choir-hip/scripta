// Typechecks test/consumer/consumer.ts against the built package (dist/),
// reached by its name through package.json "exports", with the web app's
// compiler settings. Run after `npm run build` (verify.sh does).
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const pkg = fileURLToPath(new URL("../../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "chat-crypto-consumer-"));
try {
    cpSync(join(here, "consumer.ts"), join(dir, "consumer.ts"));
    cpSync(join(here, "tsconfig.json"), join(dir, "tsconfig.json"));
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(pkg, join(dir, "node_modules", "chat-crypto"), "dir");
    const tsc = join(pkg, "node_modules", "typescript", "bin", "tsc");
    const r = spawnSync(process.execPath, [tsc, "-p", join(dir, "tsconfig.json")], { encoding: "utf8" });
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    if (r.status !== 0) {
        console.error("✗ a consumer with bundler resolution and ES2017 does not typecheck against dist/");
        process.exit(1);
    }
    console.log("✓ a consumer (bundler resolution, ES2017) typechecks all four entry points against dist/");
} finally {
    rmSync(dir, { recursive: true, force: true });
}
