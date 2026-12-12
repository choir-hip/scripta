// Decides whether the gating CI run must rebuild the browser crypto release
// (packages/chat-crypto/release/) in its pinned container and compare every
// byte (ci.yml, job "Crypto release reproduces"). The web image ships the
// release, so a commit that changes the release files and their manifest
// together, which the copy script's hash check cannot see, must not reach a
// deploy unless the rebuild reproduced the bytes.
//
// The rebuild runs (about 7 minutes) when anything under ROOTS changed
// between a trusted base and this commit, and otherwise is skipped:
//
//   push to main:  the base is the newest commit whose CI run (a) was a push
//                  or a workflow_dispatch, (b) ran on this repository's own
//                  `main` (the API's head_repository and head_branch, not a
//                  CLI filter: a fork's pull request from its own `main` also
//                  has head_branch "main"), (c) succeeded, and whose job
//                  JOB_NAME succeeded, and (d) is an ancestor of this commit.
//                  By induction the release at such a base is one a rebuild
//                  reproduced: that run rebuilt it, or nothing changed since
//                  an earlier such base (a workflow_dispatch run always
//                  rebuilds). A red run in between does not move the base, so
//                  a release change in a failed push is still rebuilt by the
//                  next push. The scan stops at the first ancestor without
//                  this gate: no run before the gate can have its job, so the
//                  first push after the gate lands costs one API call, not one
//                  per older run (and then rebuilds).
//   pull request:  the base is the merge base with the target branch (a pull
//                  request does not deploy; main's own run decides again).
//   anything else (workflow_dispatch, an unknown event), no base found, the
//   API or git failing, or any doubt: rebuild.
//
// ci.yml also forces the rebuild, in shell before this script runs, when the
// gate itself or ci.yml changed in the pushed range, so this script cannot
// vouch for a change to itself (docs/ci.md).
//
//   node scripts/ci/chat-crypto-release-gate.mjs   (in CI; writes rebuild=true|false to $GITHUB_OUTPUT)
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Everything the release is built from, the release itself, and the gate (release-manifest.mjs's input sets lie inside these). */
export const ROOTS = [
    "packages/chat-crypto/",
    "packages/matrix-crypto/",
    "packages/pqolm/",
    "LICENSE",
    "scripts/ci/chat-crypto-release-gate.mjs",
    "scripts/ci/chat-crypto-release-gate.test.mjs",
    ".github/workflows/ci.yml",
];
export const GATE_FILE = "scripts/ci/chat-crypto-release-gate.mjs";
/** The job in ci.yml that runs this gate and the rebuild; a base's run must show it succeeded. */
export const JOB_NAME = "Crypto release reproduces";

export const touchesRelease = (path) => ROOTS.some((root) => (root.endsWith("/") ? path.startsWith(root) : path === root));

/**
 * The decision, from facts the caller gathered. `base` is the trusted base
 * commit or null; `baseIsAncestor` describes it; `changed` is the list of
 * paths changed from the base to this commit, or null when git could not say.
 * (A base without the gate needs no rule of its own: the gate file is under
 * ROOTS, so its appearance since such a base is itself a change that
 * rebuilds.)
 */
export function decide({ event, base, baseIsAncestor, changed, why }) {
    if (event !== "push" && event !== "pull_request") return { rebuild: true, reason: `event ${event || "(none)"}: always rebuild` };
    if (!base) return { rebuild: true, reason: `no trusted base commit${why ? ` (${why})` : ""}: rebuild` };
    if (!baseIsAncestor) return { rebuild: true, reason: `the base ${base} is not an ancestor of this commit: rebuild` };
    if (!Array.isArray(changed)) return { rebuild: true, reason: "git could not list the changes: rebuild" };
    const hits = changed.filter(touchesRelease);
    if (hits.length) return { rebuild: true, reason: `${hits.length} release input(s) changed since ${base}, e.g. ${hits.slice(0, 5).join(", ")}` };
    return { rebuild: false, reason: `no release input changed since ${base}` };
}

/** The real `git` and `gh api`, for CI. Both throw on failure. */
export const realDeps = {
    git: (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
    gh: (path) => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })),
};

/** Paths changed from `base` to `head`, NUL-separated so no name is quoted; a rename counts as both of its paths. */
export function changedPaths(git, base, head) {
    return git("diff", "--name-only", "-z", "--no-renames", base, head).split("\0").filter(Boolean);
}

function isAncestor(git, sha, head) {
    try {
        git("merge-base", "--is-ancestor", sha, head);
        return true;
    } catch {
        return false;
    }
}

function hasGate(git, sha) {
    try {
        git("cat-file", "-e", `${sha}:${GATE_FILE}`);
        return true;
    } catch {
        return false;
    }
}

/** The facts for decide(). Throws when the API or git fails in a way that leaves the base unknown; run() then rebuilds. */
export function gather(env, { git, gh }) {
    const event = env.GITHUB_EVENT_NAME;
    const head = git("rev-parse", "HEAD").trim();
    let base = null;
    let why;
    if (event === "pull_request") {
        if (env.PR_BASE_SHA) base = git("merge-base", env.PR_BASE_SHA, head).trim();
        else why = "no pull request base";
    } else if (event === "push") {
        const repo = env.GITHUB_REPOSITORY;
        if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
        const runs = gh(`repos/${repo}/actions/workflows/ci.yml/runs?branch=main&status=success&per_page=100`).workflow_runs;
        if (!Array.isArray(runs)) throw new Error("the API's answer has no workflow_runs");
        const own = runs.filter(
            (r) =>
                (r.event === "push" || r.event === "workflow_dispatch") &&
                r.head_branch === "main" &&
                r.conclusion === "success" &&
                r.head_repository?.full_name === repo &&
                typeof r.head_sha === "string",
        );
        for (const run of own) {
            if (run.head_sha === head || !isAncestor(git, run.head_sha, head)) continue;
            // Older than the gate: neither this run nor any before it can have run its job.
            if (!hasGate(git, run.head_sha)) {
                why = `the newest earlier run on main, run ${run.id} (${run.head_sha}), predates this gate`;
                break;
            }
            const jobs = gh(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`).jobs;
            if (!Array.isArray(jobs)) throw new Error(`the API's answer for run ${run.id} has no jobs`);
            const job = jobs.find((j) => j.name === JOB_NAME);
            // Not proven by this run: an older one may be.
            if (job?.conclusion !== "success") continue;
            base = run.head_sha;
            break;
        }
        if (!base && !why) why = `no successful push run on ${repo}'s main with a successful "${JOB_NAME}" among the last ${runs.length} green runs`;
    }
    if (!base) return { event, base: null, why };
    return {
        event,
        base,
        baseIsAncestor: isAncestor(git, base, head),
        changed: changedPaths(git, base, head),
    };
}

/** gather() then decide(); any failure rebuilds. */
export function run(env, deps = realDeps) {
    try {
        return decide(gather(env, deps));
    } catch (error) {
        return { rebuild: true, reason: `the gate could not decide (${String(error?.message ?? error).split("\n")[0]}): rebuild` };
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const decision = run(process.env);
    console.log(`${decision.rebuild ? "rebuild" : "skip"}: ${decision.reason}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `rebuild=${decision.rebuild}\n`);
}
