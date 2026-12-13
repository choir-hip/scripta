#!/usr/bin/env node
// Run what the gating CI workflow (.github/workflows/ci.yml) runs, before a
// push. A red CI on main skips the staging deploy, so run this first.
//
//   npm run verify                  everything ci.yml runs except the Docker images
//   npm run verify -- --full        also build the three Docker images
//   npm run verify -- backend       one package: backend or frontend
//   npm run verify -- pqolm         the handshake package (packages/pqolm/verify.sh);
//                                   not part of the default run, as it does not
//                                   gate CI (its own workflow, pqolm.yml)
//   npm run verify -- matrix-crypto the upstream crypto patch series
//                                   (packages/matrix-crypto/verify.sh); opt-in
//                                   too (its own workflow, matrix-crypto.yml)
//   npm run verify -- chat-crypto   the crypto port over the binding
//                                   (packages/chat-crypto/verify.sh; needs the
//                                   binding built by matrix-crypto); opt-in (run
//                                   by matrix-crypto.yml after the binding)
//   npm run verify -- matrix-local  the two-home Matrix federation harness
//                                   (infra/matrix-local/verify.sh; needs
//                                   Docker); opt-in (its own workflow,
//                                   matrix-local.yml)
//   npm run verify -- --workers 2   cap the test workers (a shared machine)
//
// Quick checks (types, lint, builds) run before the test suites, the way CI
// reports them first, and the run stops at the first failure. Nothing here
// installs dependencies: run `npm ci` in a package whose lockfile changed.
// See docs/ci.md.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const full = args.includes("--full");
const workersAt = args.indexOf("--workers");
const workers = workersAt === -1 ? null : Number(args[workersAt + 1]);
if (workersAt !== -1 && !(workers > 0)) usage("--workers needs a positive number");
const packages = args.filter((arg, i) => !arg.startsWith("--") && (workersAt === -1 || i !== workersAt + 1));
for (const name of packages) if (!["backend", "frontend", "pqolm", "matrix-crypto", "chat-crypto", "matrix-local"].includes(name)) usage(`unknown package ${name}`);
const wants = (name) => packages.length === 0 || packages.includes(name);
// Opt-in only: named on the command line, never part of the default run.
const named = (name) => packages.includes(name);

const testArgs = workers ? ["--", `--maxWorkers=${workers}`] : [];
const steps = [];
const npm = (cwd, script, extra = []) => steps.push({ label: `${cwd}: npm run ${script}`, cwd, command: "npm", args: ["run", script, ...extra] });

// Quick checks first, in CI's order within each job.
if (packages.length === 0) steps.push({ label: "npm run typecheck:e2e", cwd: ".", command: "npm", args: ["run", "typecheck:e2e"] });
// The brand's generated surfaces and its scripts' tests (packages/brand,
// docs/renaming.md): a second or two, no network, no dependencies.
if (packages.length === 0) steps.push({ label: "npm run brand:check", cwd: ".", command: "npm", args: ["run", "brand:check"] });
if (packages.length === 0) steps.push({ label: "npm run brand:test", cwd: ".", command: "npm", args: ["run", "brand:test"] });
// The gate that decides when CI rebuilds the browser crypto release (ci.yml,
// "Crypto release reproduces"); the rebuild itself needs Docker and runs in CI.
if (packages.length === 0) steps.push({ label: "chat-crypto release gate and deploy condition tests", cwd: ".", command: "node", args: ["--test", "scripts/ci/chat-crypto-release-gate.test.mjs", "scripts/ci/deploy-condition.test.mjs"] });
if (named("pqolm")) steps.push({ label: "packages/pqolm/verify.sh", cwd: "packages/pqolm", command: "bash", args: ["verify.sh"] });
if (named("matrix-crypto")) steps.push({ label: "packages/matrix-crypto/verify.sh", cwd: "packages/matrix-crypto", command: "bash", args: ["verify.sh"] });
if (named("chat-crypto")) steps.push({ label: "packages/chat-crypto/verify.sh", cwd: "packages/chat-crypto", command: "bash", args: ["verify.sh"] });
if (named("matrix-local")) steps.push({ label: "infra/matrix-local/verify.sh", cwd: "infra/matrix-local", command: "bash", args: ["verify.sh"] });
if (wants("backend")) {
    npm("backend", "typecheck:test");
    npm("backend", "typecheck:contracts");
    npm("backend", "build");
}
if (wants("frontend")) {
    npm("frontend", "typecheck");
    npm("frontend", "lint");
    npm("frontend", "build");
    npm("frontend", "catalog:build");
}
// Then the suites, with their coverage floors: judged by exit code.
if (wants("backend")) npm("backend", "test:coverage", testArgs);
if (wants("frontend")) npm("frontend", "test:coverage", testArgs);
if (full) {
    for (const image of ["frontend", "backend", "word-addin"]) {
        const buildArgs = image === "word-addin"
            ? ["--build-arg", "REACT_APP_WEB_APP_URL=https://app.example.com", "--build-arg", "WORD_ADDIN_PUBLIC_URL=https://word.example.com"]
            : [];
        steps.push({
            label: `docker build ${image}`,
            cwd: ".",
            command: "docker",
            args: ["build", "-f", `${image}/Dockerfile`, ...buildArgs, "."],
        });
    }
}

const started = Date.now();
for (const [index, step] of steps.entries()) {
    console.log(`\n▶ [${index + 1}/${steps.length}] ${step.label}`);
    const stepStarted = Date.now();
    const result = spawnSync(step.command, step.args, { cwd: path.join(root, step.cwd), stdio: "inherit" });
    const seconds = Math.round((Date.now() - stepStarted) / 1000);
    if (result.status !== 0) {
        console.error(`\n✗ ${step.label} failed after ${seconds}s. CI would fail the same way.`);
        process.exit(result.status ?? 1);
    }
    console.log(`✓ ${step.label} (${seconds}s)`);
}
console.log(`\n✓ All ${steps.length} checks passed in ${Math.round((Date.now() - started) / 1000)}s.`);

function usage(message) {
    console.error(`${message}\nusage: npm run verify -- [backend|frontend|pqolm|matrix-crypto|chat-crypto|matrix-local] [--full] [--workers N]`);
    process.exit(2);
}
