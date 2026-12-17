// Repo discovery and routing for coding tasks in a user's workstation
// (Mission 22 E2: repo-agnostic coding orchestration).
//
// Scripta chat is not bound to a folder or a repository. The agent asks the
// workstation which git checkouts exist, their remotes/branches, and routes
// each change to the repository that owns it. Discovery output is sanitized:
// remote URLs (which may carry credentials) never leave the host; only the
// GitHub slug is returned.

import { shellQuote, runInWorkstation, type RunCommandResult, type WorkstationTarget } from "../../lib/workstation";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";

export type CodeRepository = {
  /** Absolute path inside the user's workstation. */
  path: string;
  /** owner/repo when origin is a GitHub remote, else null. */
  slug: string | null;
  /** Checked-out branch, or null when detached. */
  branch: string | null;
  /** origin's default branch when it can be read, else null. */
  default_branch: string | null;
  /** Uncommitted or untracked changes in the checkout. */
  dirty: boolean;
};

export type CodeRunner = (target: WorkstationTarget, command: string, timeoutMs?: number) => Promise<RunCommandResult>;

export const runCodeCommand: CodeRunner = (target, command, timeoutMs = 90_000) =>
  runInWorkstation(target, { command, timeoutMs, maxOutputChars: 200_000 });

export type CodeReposDeps = { run?: CodeRunner };

// Prints one JSON array. It never prints an origin URL, only its GitHub slug.
const DISCOVER_SCRIPT = String.raw`
import json, os, re, subprocess

ROOTS = [
    "~/repos",
    "~/mike/repos",
    "~/src",
    "~/workspace/repos",
    "/workspace/repos",
    "/workspace/platform",
]
SKIP = {".git", "node_modules", "vendor", ".venv", "venv", "__pycache__", ".cache", "dist", "build"}

def git(path, *args):
    try:
        p = subprocess.run(["git", "-C", path, *args], capture_output=True, text=True, timeout=10)
        return p.stdout.strip() if p.returncode == 0 else ""
    except Exception:
        return ""

def slug_of(url):
    if not url:
        return None
    m = re.match(r"^git@github\.com:(.+?)(?:\.git)?/?$", url)
    if m:
        return m.group(1)
    m = re.match(r"^(?:https?|ssh)://(?:[^@/]+@)?github\.com/(.+?)(?:\.git)?/?$", url)
    if m:
        return m.group(1)
    return None

seen = set()
out = []

def add(path):
    rp = os.path.realpath(path)
    if rp in seen:
        return
    if not os.path.exists(os.path.join(rp, ".git")):
        return
    seen.add(rp)
    remote = git(rp, "config", "--get", "remote.origin.url")
    default = git(rp, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
    if default.startswith("origin/"):
        default = default[len("origin/"):]
    out.append({
        "path": rp,
        "slug": slug_of(remote),
        "branch": git(rp, "symbolic-ref", "--short", "HEAD") or None,
        "default_branch": default or None,
        "dirty": bool(git(rp, "status", "--porcelain=v1")),
    })

for root in ROOTS:
    root = os.path.expanduser(root)
    if not os.path.isdir(root):
        continue
    for dirpath, dirnames, filenames in os.walk(root):
        if ".git" in dirnames or ".git" in filenames:
            add(dirpath)
            dirnames[:] = []
            continue
        rel = os.path.relpath(dirpath, root)
        depth = 0 if rel == "." else rel.count(os.sep) + 1
        if depth >= 4:
            dirnames[:] = []
        else:
            dirnames[:] = [
                d for d in dirnames
                if d not in SKIP and not d.startswith(".") and not os.path.islink(os.path.join(dirpath, d))
            ]

out.sort(key=lambda r: r["path"])
print(json.dumps(out))
`;

export async function listCodeRepositories(
  target: WorkstationTarget,
  deps: CodeReposDeps = {},
): Promise<ServiceResult<{ repositories: CodeRepository[] }>> {
  const run = deps.run ?? runCodeCommand;
  let result: RunCommandResult;
  try {
    result = await run(target, `python3 - <<'PY'\n${DISCOVER_SCRIPT}\nPY`, 60_000);
  } catch {
    return internalFailure(new Error("repository discovery failed"));
  }
  if (!result.ok) return failure("unavailable", "Your workstation could not list its repositories.", "workstation_unavailable");
  if (result.exitCode !== 0) {
    return failure("unavailable", "Your workstation could not list its repositories.", "workstation_unavailable");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.trim() || "[]");
  } catch {
    return internalFailure(new Error("repository discovery returned invalid JSON"));
  }
  if (!Array.isArray(parsed)) return internalFailure(new Error("repository discovery was not a list"));
  const repositories: CodeRepository[] = [];
  for (const row of parsed) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    if (typeof r.path !== "string" || !r.path.startsWith("/")) continue;
    repositories.push({
      path: r.path,
      slug: typeof r.slug === "string" && r.slug ? r.slug : null,
      branch: typeof r.branch === "string" && r.branch ? r.branch : null,
      default_branch: typeof r.default_branch === "string" && r.default_branch ? r.default_branch : null,
      dirty: r.dirty === true,
    });
  }
  return ok({ repositories });
}

/**
 * Match the repository the model named: an exact path, a path suffix
 * (repos/scripta), or a GitHub owner/repo slug. Never returns a path that was
 * not discovered in the workstation, so a model cannot name an arbitrary path.
 */
export function resolveCodeRepository(
  repositories: CodeRepository[],
  query: string,
): ServiceResult<CodeRepository> {
  const wanted = query.trim().replace(/\/+$/, "");
  if (!wanted) {
    return failure("validation", "Name a repository by path or owner/repo.", "code_repo_required");
  }
  const exact = repositories.filter((repo) => repo.path === wanted || repo.slug === wanted);
  if (exact.length === 1) return ok(exact[0]!);
  const suffix = repositories.filter(
    (repo) => repo.path.endsWith(`/${wanted}`) || (repo.slug && repo.slug.toLowerCase() === wanted.toLowerCase()),
  );
  const matches = exact.length > 1 ? exact : suffix;
  const unique = [...new Map(matches.map((repo) => [repo.path, repo])).values()];
  if (unique.length === 1) return ok(unique[0]!);
  if (unique.length > 1) {
    return failure(
      "conflict",
      `More than one repository matches ${wanted}: ${unique.map((repo) => repo.path).join(", ")}. Name the full path.`,
      "code_repo_ambiguous",
    );
  }
  const available = repositories.length
    ? repositories.map((repo) => `${repo.slug ?? repo.path} (${repo.path})`).join(", ")
    : "none";
  return failure("not_found", `No workspace repository matches ${wanted}. Available: ${available}.`, "code_repo_not_found");
}

/** Shell-safe quote re-used by the git scripts. */
export const quoteCodeArg = shellQuote;
