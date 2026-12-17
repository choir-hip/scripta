// Pull-request preparation, review, and approved execution for coding tasks
// (Mission 22 E2). A change is always reviewed as a branch + diff in the chat;
// approval pushes that branch and opens a PR with `gh`. The base/main branch
// is never pushed.

import crypto from "node:crypto";
import type {
  ConnectorApprovalItem,
  ConnectorApprovalBinding,
  McpToolEvent,
} from "@mike/contracts";
import type { Db } from "../../lib/db";
import { resolveWorkstation, type WorkstationTarget } from "../../lib/workstation";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import {
  listCodeRepositories,
  quoteCodeArg,
  resolveCodeRepository,
  type CodeReposDeps,
  type CodeRepository,
  type CodeRunner,
  runCodeCommand,
} from "./code.repos";

const MAX_TITLE = 200;
const MAX_BODY = 8_000;
const MAX_PREVIEW = 4_000;
const MAX_STAT = 4_000;
const PROTECTED_BRANCHES = new Set(["main", "master"]);

export type CodePullRequestPlan = {
  repository: CodeRepository & { slug: string };
  branch: string;
  base: string;
  head: string;
  title: string;
  body: string;
  diff_digest: string;
  stat: string;
  files: { status: string; path: string }[];
  preview: string;
};

export type CodeChangeDeps = CodeReposDeps & {
  run?: CodeRunner;
  now?: () => Date;
};

type InspectPayload = {
  ok?: boolean;
  error?: string;
  branch?: string;
  base?: string;
  head?: string;
  default_branch?: string | null;
  slug?: string | null;
  stat?: string;
  files?: { status?: string; path?: string }[];
  diff_digest?: string;
  diff_preview?: string;
};

// One script does both inspection and execution: arguments arrive as one JSON
// argument, never interpolated into shell code. It prints JSON only.
const GIT_SCRIPT = String.raw`
import json, re, subprocess, sys, hashlib

def git(path, *args, input=None):
    try:
        p = subprocess.run(["git", "-C", path, *args], input=input, capture_output=True, text=True, timeout=120)
        return p.returncode, p.stdout, p.stderr
    except Exception as e:
        return 1, "", str(e)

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

def inspect(a):
    path = a.get("path")
    if not isinstance(path, str) or not path.startswith("/"):
        return {"ok": False, "error": "invalid repository path"}
    code, branch, _ = git(path, "symbolic-ref", "--short", "HEAD")
    branch = branch.strip()
    if code != 0 or not branch:
        return {"ok": False, "error": "the repository is on a detached HEAD; check out a new branch first"}
    code, remote, _ = git(path, "config", "--get", "remote.origin.url")
    slug = slug_of(remote.strip()) if code == 0 else None
    if not slug:
        return {"ok": False, "error": "the repository has no GitHub origin remote"}
    base = a.get("base") if isinstance(a.get("base"), str) and a.get("base").strip() else None
    if base is None:
        code, head_ref, _ = git(path, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
        head_ref = head_ref.strip()
        if code == 0 and head_ref.startswith("origin/"):
            base = head_ref[len("origin/"):]
        else:
            for candidate in ("main", "master"):
                c, _, _ = git(path, "rev-parse", "--verify", "--quiet", "origin/" + candidate)
                if c == 0:
                    base = candidate
                    break
    if not base:
        return {"ok": False, "error": "could not determine the repository's default branch; pass base"}
    if not re.match(r"^[A-Za-z0-9._/-]+$", base) or ".." in base or base.startswith("/"):
        return {"ok": False, "error": "invalid base branch name"}
    if branch in ("main", "master") or branch == base:
        return {"ok": False, "error": "work must be on a feature branch, never on the base or main branch"}
    code, _, _ = git(path, "rev-parse", "--verify", "--quiet", "origin/" + base)
    if code != 0:
        return {"ok": False, "error": "the base branch is not present on origin; fetch the repository first"}
    code, status, _ = git(path, "status", "--porcelain=v1")
    if code != 0:
        return {"ok": False, "error": "could not read the repository status"}
    if status.strip():
        return {"ok": False, "error": "commit all changes to the feature branch before proposing a pull request"}
    base_ref = "origin/" + base
    code, ahead, _ = git(path, "rev-list", "--count", base_ref + "..HEAD")
    if code != 0 or not ahead.strip().isdigit() or int(ahead.strip()) == 0:
        return {"ok": False, "error": "the branch has no commits ahead of the base branch"}
    code, head, _ = git(path, "rev-parse", "HEAD")
    head = head.strip()
    if code != 0 or not head:
        return {"ok": False, "error": "could not read the branch head"}
    code, diff, _ = git(path, "diff", "--no-ext-diff", "--no-color", "--no-textconv", base_ref + "...HEAD")
    if code != 0:
        return {"ok": False, "error": "could not read the branch diff"}
    code, name_status, _ = git(path, "diff", "--name-status", "--no-ext-diff", base_ref + "...HEAD")
    code2, stat, _ = git(path, "diff", "--stat", "--no-ext-diff", "--no-color", base_ref + "...HEAD")
    files = []
    for line in name_status.splitlines():
        parts = line.split("\t")
        if len(parts) >= 2:
            files.append({"status": parts[0], "path": " -> ".join(parts[1:])})
    return {
        "ok": True,
        "branch": branch,
        "base": base,
        "head": head,
        "slug": slug,
        "stat": stat.strip()[:4000],
        "files": files[:200],
        "diff_digest": hashlib.sha256(diff.encode("utf-8")).hexdigest(),
        "diff_preview": diff[:4000],
    }

def main():
    action = sys.argv[1]
    a = json.loads(sys.argv[2])
    if action == "inspect":
        print(json.dumps(inspect(a)))
        return
    if action == "open":
        repo = inspect(a)
        if not repo.get("ok"):
            print(json.dumps(repo)); return
        for field in ("branch", "base", "head", "slug", "diff_digest"):
            if repo.get(field) != a.get(field):
                print(json.dumps({"ok": False, "error": "the repository changed since this pull request was reviewed"})); return
        slug = a.get("slug", "")
        title = a.get("title", "")
        body = a.get("body", "")
        branch = a.get("branch", "")
        base = a.get("base", "")
        if not isinstance(slug, str) or not isinstance(title, str) or not isinstance(body, str) or not isinstance(branch, str) or not isinstance(base, str):
            print(json.dumps({"ok": False, "error": "invalid pull request review"})); return
        code, out, _ = git(a["path"], "push", "--porcelain", "origin", "refs/heads/" + branch + ":refs/heads/" + branch)
        if code != 0:
            print(json.dumps({"ok": False, "error": "the branch could not be pushed to origin"})); return
        try:
            pr = subprocess.run(
                ["gh", "pr", "create", "--repo", slug, "--base", base, "--head", branch, "--title", title, "--body-file", "-"],
                input=body, capture_output=True, text=True, timeout=120,
            )
        except Exception:
            print(json.dumps({"ok": False, "error": "GitHub CLI is not available in the workstation"})); return
        if pr.returncode != 0:
            print(json.dumps({"ok": False, "error": "GitHub CLI could not open the pull request"})); return
        urls = [line.strip() for line in pr.stdout.splitlines() if line.strip().startswith("http")]
        url = urls[-1] if urls else ""
        print(json.dumps({"ok": True, "url": url, "branch": branch, "base": base, "slug": slug}))
        return
    print(json.dumps({"ok": False, "error": "unknown action"}))

main()
`;

function scriptCommand(action: "inspect" | "open", payload: Record<string, unknown>): string {
  return `python3 - ${quoteCodeArg(action)} ${quoteCodeArg(JSON.stringify(payload))} <<'PY'\n${GIT_SCRIPT}\nPY`;
}

async function parseJsonOutput(
  run: CodeRunner,
  target: WorkstationTarget,
  action: "inspect" | "open",
  payload: Record<string, unknown>,
  timeoutMs = 150_000,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  let result;
  try {
    result = await run(target, scriptCommand(action, payload), timeoutMs);
  } catch {
    return { ok: false, error: "the workstation did not answer" };
  }
  if (!result.ok) return { ok: false, error: "the workstation did not answer" };
  if (result.exitCode !== 0) return { ok: false, error: "the repository command failed" };
  try {
    const parsed = JSON.parse(result.stdout.trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null) return { ok: false, error: "the repository command returned an invalid answer" };
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, error: "the repository command returned an invalid answer" };
  }
}

function cleanTitle(value: unknown): string {
  if (typeof value !== "string") return "";
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length <= MAX_TITLE ? collapsed : collapsed.slice(0, MAX_TITLE);
}

function cleanBody(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, MAX_BODY) : "";
}

export async function inspectCodeRepository(
  target: WorkstationTarget,
  repository: CodeRepository,
  base?: string,
  deps: CodeChangeDeps = {},
): Promise<ServiceResult<CodePullRequestPlan & { slug: string }>> {
  const run = deps.run ?? runCodeCommand;
  const inspected = await parseJsonOutput(run, target, "inspect", {
    path: repository.path,
    ...(base ? { base } : {}),
  });
  if (!inspected.ok) return failure("conflict", inspected.error, "code_repo_inspect_failed");
  const data = inspected.data as InspectPayload;
  if (data.ok !== true) {
    return failure("conflict", typeof data.error === "string" ? data.error : "the repository could not be inspected.", "code_repo_inspect_failed");
  }
  if (
    typeof data.branch !== "string" ||
    typeof data.base !== "string" ||
    typeof data.head !== "string" ||
    typeof data.diff_digest !== "string" ||
    typeof data.slug !== "string" ||
    !data.slug
  ) {
    return internalFailure(new Error("inspection returned an incomplete repository"));
  }
  return ok({
    repository: { ...repository, slug: data.slug },
    slug: data.slug,
    branch: data.branch,
    base: data.base,
    head: data.head,
    title: "",
    body: "",
    diff_digest: data.diff_digest,
    stat: typeof data.stat === "string" ? data.stat.slice(0, MAX_STAT) : "",
    files: Array.isArray(data.files)
      ? data.files
          .filter((file): file is { status: string; path: string } => !!file && typeof file.status === "string" && typeof file.path === "string")
          .slice(0, 200)
      : [],
    preview: typeof data.diff_preview === "string" ? data.diff_preview.slice(0, MAX_PREVIEW) : "",
  });
}

export function codePullRequestApprovalItem(
  plan: CodePullRequestPlan,
  deps: { now?: () => Date } = {},
): ConnectorApprovalItem {
  void deps.now;
  const binding: ConnectorApprovalBinding = {
    type: "code_pr",
    repo_path: plan.repository.path,
    repo_slug: plan.repository.slug,
    branch: plan.branch,
    base: plan.base,
    head_sha: plan.head,
    diff_digest: plan.diff_digest,
    title: plan.title,
    body: plan.body,
  };
  const files = plan.files.map((file) => `${file.status}\t${file.path}`).join("\n");
  const item: ConnectorApprovalItem = {
    id: crypto.randomUUID(),
    kind: "approval",
    connector_name: `Git repository (${plan.repository.slug})`,
    tool_name: "open_code_pull_request",
    title: `Open pull request in ${plan.repository.slug}`,
    arguments: {
      repository: plan.repository.slug,
      branch: `${plan.branch} (base ${plan.base})`,
      pull_request: plan.title,
      files: files || "(no file list)",
      diff: [plan.stat, plan.preview].filter(Boolean).join("\n\n"),
      ...(plan.body ? { description: plan.body } : {}),
    },
    binding,
  };
  return item;
}

export type ProposeCodePullRequestResult = {
  content: string;
  item: ConnectorApprovalItem;
};

export async function proposeCodePullRequest(
  target: WorkstationTarget,
  args: Record<string, unknown>,
  deps: CodeChangeDeps = {},
): Promise<ServiceResult<ProposeCodePullRequestResult>> {
  const run = deps.run ?? runCodeCommand;
  const title = cleanTitle(args.title);
  const body = cleanBody(args.description ?? args.body);
  if (!title) return failure("validation", "Give the pull request a title.", "code_pr_title_required");
  const listed = await listCodeRepositories(target, { ...deps, run });
  if (!listed.ok) return listed;
  const repositories = listed.data.repositories;
  let repository: CodeRepository;
  const query = typeof args.repository === "string" ? args.repository.trim() : "";
  if (query) {
    const resolved = resolveCodeRepository(repositories, query);
    if (!resolved.ok) return resolved;
    repository = resolved.data;
  } else if (repositories.length === 1) {
    repository = repositories[0]!;
  } else if (repositories.length === 0) {
    return failure("not_found", "No git repository is checked out in your workstation.", "code_repo_not_found");
  } else {
    const names = repositories.map((repo) => repo.slug ?? repo.path).join(", ");
    return failure(
      "validation",
      `Several repositories are checked out (${names}); pass repository to name the one that owns this change.`,
      "code_repo_required",
    );
  }
  const base = typeof args.base === "string" && args.base.trim() ? args.base.trim().slice(0, 120) : undefined;
  if (base && !/^[A-Za-z0-9._/-]+$/.test(base)) {
    return failure("validation", "base must be a branch name.", "code_pr_base_invalid");
  }
  const inspected = await inspectCodeRepository(target, repository, base, { ...deps, run });
  if (!inspected.ok) return inspected;
  const plan: CodePullRequestPlan = {
    ...inspected.data,
    title,
    body,
  };
  const item = codePullRequestApprovalItem(plan, deps);
  return ok({
    item,
    content: JSON.stringify({
      ok: false,
      status: "awaiting_approval",
      message:
        "The person has been shown the branch, files, and diff to review. Nothing has been pushed or opened yet; their decision arrives in the next message.",
    }),
  });
}

const CONNECTOR = "Git repository";

function activity(
  toolName: string,
  status: "ok" | "error",
  error?: string,
  connectorId = "",
  connectorName = CONNECTOR,
): McpToolEvent {
  return {
    type: "mcp_tool_call",
    connector_id: connectorId,
    connector_name: connectorName,
    tool_name: toolName,
    openai_tool_name: toolName,
    status,
    ...(error ? { error } : {}),
  };
}

/** Runs after the user approves a code_pr item: rechecks the reviewed state, pushes the branch, opens the PR. */
export async function executeApprovedCodePullRequest(
  db: Db,
  userId: string,
  item: ConnectorApprovalItem,
  deps: CodeChangeDeps = {},
): Promise<{ content: string; event: McpToolEvent }> {
  const binding = item.binding;
  if (binding.type !== "code_pr") throw new Error("not a code approval");
  const refuse = (message: string) => ({
    content: JSON.stringify({ ok: false, error: message }),
    event: activity("open_code_pull_request", "error", message, binding.repo_slug, item.connector_name),
  });
  const target = await resolveWorkstation(db, userId).catch(() => null);
  if (!target) return refuse("The workstation this pull request was reviewed for is no longer available.");
  const run = deps.run ?? runCodeCommand;
  const listed = await listCodeRepositories(target, { ...deps, run });
  if (!listed.ok) return refuse("Your workstation could not list its repositories.");
  const repository = listed.data.repositories.find(
    (repo) => repo.path === binding.repo_path && repo.slug === binding.repo_slug,
  );
  if (!repository) return refuse("The repository changed since this pull request was reviewed.");
  const inspected = await inspectCodeRepository(target, repository, binding.base, { ...deps, run });
  if (!inspected.ok) {
    return refuse(inspected.kind === "error" ? "The repository could not be inspected." : inspected.detail);
  }
  const plan = inspected.data;
  if (
    plan.branch !== binding.branch ||
    plan.base !== binding.base ||
    plan.head !== binding.head_sha ||
    plan.diff_digest !== binding.diff_digest ||
    plan.slug !== binding.repo_slug
  ) {
    return refuse("The repository changed since this pull request was reviewed. Ask again to review the new diff.");
  }
  if (typeof binding.title !== "string" || !binding.title.trim() || typeof binding.body !== "string") {
    return refuse("The pull request review is incomplete.");
  }
  const opened = await parseJsonOutput(run, target, "open", {
    path: binding.repo_path,
    slug: binding.repo_slug,
    branch: binding.branch,
    base: binding.base,
    head: binding.head_sha,
    diff_digest: binding.diff_digest,
    title: binding.title,
    body: binding.body,
  });
  if (!opened.ok) return refuse(opened.error);
  if (opened.data.ok !== true) {
    return refuse(typeof opened.data.error === "string" ? opened.data.error : "The pull request could not be opened.");
  }
  const url = typeof opened.data.url === "string" ? opened.data.url : "";
  return {
    content: JSON.stringify({
      ok: true,
      opened: true,
      repository: binding.repo_slug,
      branch: binding.branch,
      base: binding.base,
      url,
    }),
    event: activity("open_code_pull_request", "ok", undefined, binding.repo_slug, item.connector_name),
  };
}

