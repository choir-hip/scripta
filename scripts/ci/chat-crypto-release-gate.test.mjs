// node --test scripts/ci/chat-crypto-release-gate.test.mjs (run by CI's gate job and npm run verify)
//
// The decision alone, then the whole gate against temporary git repositories
// and recorded GitHub API answers (the `gh` and `git` calls are injected).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { GATE_FILE, JOB_NAME, decide, run, touchesRelease } from "./chat-crypto-release-gate.mjs";

const trusted = { base: "abc", baseIsAncestor: true, baseHasGate: true };

test("a change to the release, anything it is built from, or the gate rebuilds", () => {
    for (const path of [
        "packages/chat-crypto/release/binding/pkg/matrix_sdk_crypto_wasm_bg.wasm",
        "packages/chat-crypto/release/release-manifest.json",
        "packages/chat-crypto/src/driver.ts",
        "packages/matrix-crypto/patches/sdk/0001.patch",
        "packages/matrix-crypto/wasm-binding/Dockerfile",
        "packages/pqolm/src/lib.rs",
        "LICENSE",
        "scripts/ci/chat-crypto-release-gate.mjs",
        "scripts/ci/chat-crypto-release-gate.test.mjs",
        ".github/workflows/ci.yml",
    ]) {
        assert.equal(touchesRelease(path), true, path);
        assert.equal(decide({ event: "push", ...trusted, changed: ["frontend/x.ts", path] }).rebuild, true, path);
        assert.equal(decide({ event: "pull_request", ...trusted, changed: [path] }).rebuild, true, path);
    }
});

test("other changes skip the rebuild", () => {
    for (const path of ["frontend/src/app/page.tsx", "backend/src/app.ts", "packages/brand/brand.json", "LICENSE.md", "packages/chat-cryptography/x", ".github/workflows/nightly.yml"]) {
        assert.equal(touchesRelease(path), false, path);
    }
    assert.deepEqual(decide({ event: "push", ...trusted, changed: ["frontend/x.ts"] }), { rebuild: false, reason: "no release input changed since abc" });
    assert.equal(decide({ event: "pull_request", ...trusted, changed: [] }).rebuild, false);
});

test("anything uncertain rebuilds", () => {
    assert.equal(decide({ event: "workflow_dispatch", ...trusted, changed: [] }).rebuild, true);
    assert.equal(decide({ event: "schedule", ...trusted, changed: [] }).rebuild, true);
    assert.equal(decide({ event: undefined, ...trusted, changed: [] }).rebuild, true);
    assert.equal(decide({ event: "push", base: null, changed: [] }).rebuild, true);
    assert.equal(decide({ event: "push", ...trusted, baseIsAncestor: false, changed: [] }).rebuild, true);
    assert.equal(decide({ event: "push", ...trusted, baseHasGate: false, changed: [] }).rebuild, true);
    assert.equal(decide({ event: "push", ...trusted, changed: null }).rebuild, true);
    assert.equal(decide({ event: "pull_request", base: null, changed: [] }).rebuild, true);
});

// ---------------------------------------------------------------------------
// The gate end to end: real git in a temporary repository, recorded API answers.

const REPO = "owner/repo";
const roots = [];
after(() => {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function makeRepo() {
    const dir = mkdtempSync(join(tmpdir(), "chat-crypto-gate-test-"));
    roots.push(dir);
    const sh = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    sh("init", "-q", "-b", "main");
    sh("config", "user.email", "gate@test.invalid");
    sh("config", "user.name", "gate test");
    sh("config", "commit.gpgsign", "false");
    const commit = (files, message, remove = []) => {
        for (const [path, text] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, path)), { recursive: true });
            writeFileSync(join(dir, path), text);
        }
        for (const path of remove) sh("rm", "-q", path);
        sh("add", "-A");
        sh("commit", "-q", "--allow-empty", "-m", message);
        return sh("rev-parse", "HEAD");
    };
    const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return { dir, sh, commit, git };
}

/** A recorded API: `runs` newest first, `jobs` by run id. Every call is logged. */
function api({ runs, jobs = {}, fail = false }) {
    const calls = [];
    const gh = (path) => {
        calls.push(path);
        if (fail) throw new Error("HTTP 502");
        const m = /^repos\/owner\/repo\/actions\/runs\/(\d+)\/jobs/.exec(path);
        if (m) return { jobs: jobs[m[1]] ?? [] };
        if (path.startsWith(`repos/${REPO}/actions/workflows/ci.yml/runs?`)) return { workflow_runs: runs };
        throw new Error(`unexpected API call ${path}`);
    };
    return { gh, calls };
}

const pushRun = (id, sha, extra = {}) => ({ id, head_sha: sha, event: "push", head_branch: "main", conclusion: "success", head_repository: { full_name: REPO }, ...extra });
const okJob = [{ name: JOB_NAME, conclusion: "success" }];
const pushEnv = { GITHUB_EVENT_NAME: "push", GITHUB_REPOSITORY: REPO };

/** A main with the gate and a release, its CI green with the job: the trusted base. */
function baseRepo() {
    const r = makeRepo();
    const base = r.commit({ [GATE_FILE]: "gate", "packages/chat-crypto/release/release-manifest.json": "{}", "frontend/a.ts": "a" }, "base");
    return { ...r, base };
}

test("the fork pull request from its own main never becomes the trusted base", () => {
    const r = baseRepo();
    // Push N changes the release; its CI (and so its rebuild) failed.
    const n = r.commit({ "packages/chat-crypto/release/release-manifest.json": '{"changed":true}' }, "N: release changed");
    // A fork's pull request from its own `main`, built on N, touching only the frontend, went green.
    r.sh("checkout", "-q", "-b", "fork-main");
    const p = r.commit({ "frontend/a.ts": "b" }, "P: fork change");
    r.sh("checkout", "-q", "main");
    r.sh("merge", "-q", "--no-ff", "-m", "M: merge the fork's pull request", "fork-main");
    const { gh } = api({
        runs: [
            { id: 30, head_sha: p, event: "pull_request", head_branch: "main", conclusion: "success", head_repository: { full_name: "fork/repo" } },
            pushRun(20, n, { conclusion: "failure" }),
            pushRun(10, r.base),
        ],
        jobs: { 30: okJob, 20: [{ name: JOB_NAME, conclusion: "failure" }], 10: okJob },
    });
    const decision = run(pushEnv, { git: r.git, gh });
    assert.equal(decision.rebuild, true, decision.reason);
    assert.match(decision.reason, new RegExp(`changed since ${r.base}`));
});

test("only push or dispatch runs on this repository's own main count, with the job green", () => {
    const r = baseRepo();
    const head = r.commit({ "packages/chat-crypto/release/x": "1" }, "release change");
    const later = r.commit({ "frontend/a.ts": "c" }, "frontend only");
    // Each candidate below would hide the release change if trusted: they all sit on `head`.
    const decoys = [
        pushRun(51, head, { event: "pull_request" }), // a pull request run from this repository
        pushRun(52, head, { head_branch: "feature" }), // a push to another branch
        pushRun(53, head, { head_repository: { full_name: "fork/repo" } }), // a fork's run
        pushRun(54, head, { conclusion: "failure" }), // a failed run (as `--status completed` would return)
        pushRun(55, head, { head_repository: null }), // no head repository in the answer
        pushRun(56, head), // green, but its job failed
        pushRun(57, head), // green, but no such job
    ];
    const jobs = { 10: okJob, 51: okJob, 52: okJob, 53: okJob, 54: okJob, 55: okJob, 56: [{ name: JOB_NAME, conclusion: "failure" }], 57: [] };
    const decision = run(pushEnv, { git: r.git, gh: api({ runs: [...decoys, pushRun(10, r.base)], jobs }).gh });
    assert.equal(decision.rebuild, true, decision.reason);
    assert.match(decision.reason, new RegExp(`since ${r.base}`));
    // Control: the same green push run with its job green is trusted, and nothing changed since it.
    const ok = run(pushEnv, { git: r.git, gh: api({ runs: [pushRun(60, head)], jobs: { 60: okJob } }).gh });
    assert.deepEqual(ok, { rebuild: false, reason: `no release input changed since ${head}` });
    // A workflow_dispatch run on main (which always rebuilds) counts too.
    const dispatch = run(pushEnv, { git: r.git, gh: api({ runs: [pushRun(61, head, { event: "workflow_dispatch" })], jobs: { 61: okJob } }).gh });
    assert.equal(dispatch.rebuild, false, dispatch.reason);
    void later;
});

test("a green run on a commit that is not an ancestor is not the base", () => {
    const r = baseRepo();
    // A side branch made the same release change and went green.
    r.sh("checkout", "-q", "-b", "side");
    const side = r.commit({ "packages/chat-crypto/release/x": "1", [GATE_FILE]: "gate" }, "side: same release change");
    r.sh("checkout", "-q", "main");
    r.commit({ "packages/chat-crypto/release/x": "1" }, "main: release change");
    const decision = run(pushEnv, { git: r.git, gh: api({ runs: [pushRun(70, side), pushRun(10, r.base)], jobs: { 70: okJob, 10: okJob } }).gh });
    assert.equal(decision.rebuild, true, decision.reason);
    assert.match(decision.reason, new RegExp(`since ${r.base}`));
});

test("a base without the gate is not trusted", () => {
    const r = makeRepo();
    const old = r.commit({ "frontend/a.ts": "a" }, "before the gate");
    r.commit({ [GATE_FILE]: "gate", "frontend/a.ts": "b" }, "the gate");
    const decision = run(pushEnv, { git: r.git, gh: api({ runs: [pushRun(80, old)], jobs: { 80: okJob } }).gh });
    assert.equal(decision.rebuild, true, decision.reason);
});

test("the API failing, or anything in the gate throwing, rebuilds", () => {
    const r = baseRepo();
    r.commit({ "frontend/a.ts": "x" }, "frontend only");
    const failed = run(pushEnv, { git: r.git, gh: api({ runs: [], fail: true }).gh });
    assert.equal(failed.rebuild, true);
    assert.match(failed.reason, /could not decide \(HTTP 502\)/);
    // A malformed answer.
    assert.equal(run(pushEnv, { git: r.git, gh: () => ({ message: "Not Found" }) }).rebuild, true);
    // git failing.
    const broken = run(pushEnv, {
        git: () => {
            throw new Error("not a git repository");
        },
        gh: api({ runs: [pushRun(10, r.base)], jobs: { 10: okJob } }).gh,
    });
    assert.equal(broken.rebuild, true);
    assert.match(broken.reason, /could not decide/);
    // No repository named.
    assert.equal(run({ GITHUB_EVENT_NAME: "push" }, { git: r.git, gh: api({ runs: [] }).gh }).rebuild, true);
    // Control: the same history with a working API skips.
    assert.equal(run(pushEnv, { git: r.git, gh: api({ runs: [pushRun(10, r.base)], jobs: { 10: okJob } }).gh }).rebuild, false);
});

test("a rename out of a watched folder counts as a change to it", () => {
    const r = baseRepo();
    r.commit({ "packages/chat-crypto/release/notes.txt": "a long enough text for git to see a rename\n".repeat(20) }, "add");
    const verified = r.sh("rev-parse", "HEAD");
    r.sh("mv", "packages/chat-crypto/release/notes.txt", "frontend/notes.txt");
    r.commit({}, "move it out");
    const decision = run(pushEnv, { git: r.git, gh: api({ runs: [pushRun(90, verified)], jobs: { 90: okJob } }).gh });
    assert.equal(decision.rebuild, true, decision.reason);
    assert.match(decision.reason, /packages\/chat-crypto\/release\/notes\.txt/);
});

test("a file with a non-ASCII name under a watched folder is seen (git would quote it)", () => {
    const r = baseRepo();
    r.commit({ "packages/chat-crypto/release/résumé.txt": "x" }, "non-ASCII");
    const decision = run(pushEnv, { git: r.git, gh: api({ runs: [pushRun(10, r.base)], jobs: { 10: okJob } }).gh });
    assert.equal(decision.rebuild, true, decision.reason);
    assert.match(decision.reason, /release\/résumé\.txt/);
});

test("a pull request is diffed against its merge base, not against itself", () => {
    const r = baseRepo();
    r.sh("checkout", "-q", "-b", "pr");
    r.commit({ "packages/chat-crypto/release/x": "1" }, "pr: release change");
    const env = { GITHUB_EVENT_NAME: "pull_request", PR_BASE_SHA: r.base };
    const decision = run(env, { git: r.git, gh: api({ runs: [] }).gh });
    assert.equal(decision.rebuild, true, decision.reason);
    assert.match(decision.reason, new RegExp(`since ${r.base}`));
    // Control: a frontend-only pull request skips.
    r.sh("checkout", "-q", "-b", "pr2", r.base);
    r.commit({ "frontend/a.ts": "z" }, "pr2");
    assert.equal(run(env, { git: r.git, gh: api({ runs: [] }).gh }).rebuild, false);
    // No base sha given: rebuild.
    assert.equal(run({ GITHUB_EVENT_NAME: "pull_request" }, { git: r.git, gh: api({ runs: [] }).gh }).rebuild, true);
});
