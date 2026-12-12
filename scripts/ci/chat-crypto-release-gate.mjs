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
//   push to main:  the base is the newest commit on main whose CI run passed
//                  and which already had this gate. A green run there means
//                  the release was rebuilt in that run or had not changed since
//                  an earlier green one, so the release at the base is one a
//                  rebuild reproduced. A red run in between does not move the
//                  base, so a release change in a failed push is still
//                  rebuilt by the next push.
//   pull request:  the base is the merge base with the target branch (a pull
//                  request does not deploy; main's own run decides again).
//   anything else (workflow_dispatch, an unknown event), no base found, a
//   base that is not an ancestor, a base without this gate, or git failing:
//                  rebuild.
//
//   node scripts/ci/chat-crypto-release-gate.mjs   (in CI; writes rebuild=true|false to $GITHUB_OUTPUT)
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

/** Everything the release is built from, and the release itself (release-manifest.mjs's input sets lie inside these). */
export const ROOTS = ["packages/chat-crypto/", "packages/matrix-crypto/", "packages/pqolm/", "LICENSE", "scripts/ci/chat-crypto-release-gate.mjs"];
export const GATE_FILE = "scripts/ci/chat-crypto-release-gate.mjs";

export const touchesRelease = (path) => ROOTS.some((root) => (root.endsWith("/") ? path.startsWith(root) : path === root));

/**
 * The decision, from facts the caller gathered. `base` is the trusted base
 * commit or null; `baseIsAncestor` and `baseHasGate` describe it; `changed`
 * is the list of paths changed from the base to this commit, or null when
 * git could not say.
 */
export function decide({ event, base, baseIsAncestor, baseHasGate, changed }) {
    if (event !== "push" && event !== "pull_request") return { rebuild: true, reason: `event ${event || "(none)"}: always rebuild` };
    if (!base) return { rebuild: true, reason: "no trusted base commit: rebuild" };
    if (!baseIsAncestor) return { rebuild: true, reason: `the base ${base} is not an ancestor of this commit: rebuild` };
    if (event === "push" && !baseHasGate) return { rebuild: true, reason: `the base ${base} predates this gate, so its release was never rebuilt by it: rebuild` };
    if (!Array.isArray(changed)) return { rebuild: true, reason: "git could not list the changes: rebuild" };
    const hits = changed.filter(touchesRelease);
    if (hits.length) return { rebuild: true, reason: `${hits.length} release input(s) changed since ${base}, e.g. ${hits.slice(0, 5).join(", ")}` };
    return { rebuild: false, reason: `no release input changed since ${base}` };
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const tryGit = (...args) => {
    try {
        return git(...args);
    } catch {
        return null;
    }
};

/** The newest commit on main with a successful CI run, newest first; the gh CLI is on GitHub's runners. */
function greenMainCommits() {
    const out = execFileSync(
        "gh",
        ["run", "list", "--workflow", "ci.yml", "--branch", "main", "--status", "success", "--limit", "50", "--json", "headSha"],
        { encoding: "utf8" },
    );
    return JSON.parse(out).map((r) => r.headSha);
}

function gather(env) {
    const event = env.GITHUB_EVENT_NAME;
    const head = git("rev-parse", "HEAD");
    let base = null;
    if (event === "pull_request") {
        base = env.PR_BASE_SHA ? tryGit("merge-base", env.PR_BASE_SHA, head) : null;
    } else if (event === "push") {
        let candidates = [];
        try {
            candidates = greenMainCommits();
        } catch (error) {
            console.log(`could not list CI's green runs on main (${error.message.split("\n")[0]})`);
        }
        // The newest green commit that is an ancestor of this one and has the gate.
        base =
            candidates.find(
                (sha) => sha !== head && tryGit("merge-base", "--is-ancestor", sha, head) !== null && tryGit("cat-file", "-e", `${sha}:${GATE_FILE}`) !== null,
            ) ?? null;
    }
    if (!base) return { event, base: null };
    const baseIsAncestor = tryGit("merge-base", "--is-ancestor", base, head) !== null;
    const baseHasGate = tryGit("cat-file", "-e", `${base}:${GATE_FILE}`) !== null;
    const diff = tryGit("diff", "--name-only", "--no-renames", base, head);
    return { event, base, baseIsAncestor, baseHasGate, changed: diff === null ? null : diff.split("\n").filter(Boolean) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    let decision;
    try {
        decision = decide(gather(process.env));
    } catch (error) {
        decision = { rebuild: true, reason: `the gate failed to decide (${error.message.split("\n")[0]}): rebuild` };
    }
    console.log(`${decision.rebuild ? "rebuild" : "skip"}: ${decision.reason}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `rebuild=${decision.rebuild}\n`);
}
