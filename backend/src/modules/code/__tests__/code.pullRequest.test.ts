import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { git, installFakeGh, localCodeRunner, makeFixtureRepo, testTarget } from "./code.gitFixture";
import {
  executeApprovedCodePullRequest,
  listCodeRepositories,
  proposeCodePullRequest,
} from "../code.service";
import type { ConnectorApprovalItem } from "@mike/contracts";

function fixture() {
  const repo = makeFixtureRepo({
    slug: "acme/scripta",
    dirName: "scripta",
    branch: "mission-22-demo",
    files: {
      "backend/src/demo.ts": "export const value = 42;\n",
      "README.md": "# scripta\nupdated\n",
    },
  });
  const bin = path.join(repo.home, "bin");
  const gh = installFakeGh(bin, "https://github.com/acme/scripta/pull/7");
  const run = localCodeRunner({
    home: repo.home,
    bin,
    extraEnv: { GH_LOG: gh.log, GH_BODY: gh.body },
  });
  return { repo, run, bin, gh };
}

afterEach(() => vi.unstubAllEnvs());

describe("repo-agnostic pull request proposal and approval", () => {
  it("prepares a reviewable branch diff and only pushes/opens the PR after approval", async () => {
    const { repo, run, gh } = fixture();
    const proposed = await proposeCodePullRequest(
      testTarget,
      { title: "Add the Mission 22 demo", description: "Adds a demo and updates the readme." },
      { run },
    );
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    const item = proposed.data.item;
    expect(item.kind).toBe("approval");
    expect(item.tool_name).toBe("open_code_pull_request");
    expect(item.binding).toMatchObject({
      type: "code_pr",
      repo_slug: "acme/scripta",
      branch: "mission-22-demo",
      base: "main",
      title: "Add the Mission 22 demo",
      body: "Adds a demo and updates the readme.",
    });
    expect(item.arguments.repository).toBe("acme/scripta");
    expect(String(item.arguments.branch)).toContain("mission-22-demo (base main)");
    expect(String(item.arguments.files)).toContain("A\tbackend/src/demo.ts");
    expect(String(item.arguments.diff)).toContain("backend/src/demo.ts");
    expect(existsSync(gh.log)).toBe(false);
    expect(git(repo.remote, repo.home, ["for-each-ref", "--format=%(refname)", "refs/heads/mission-22-demo"])).toBe("");

    vi.stubEnv("WORKSTATION_USER_IDS", "u1");
    vi.stubEnv("WORKSTATION_NAME", "dev-vm");
    vi.stubEnv("WORKSTATION_SSH_IDENTITY_FILE", "/keys/dev");
    vi.stubEnv("WORKSTATION_SSH_HOST", "vm");
    const outcome = await executeApprovedCodePullRequest({} as never, "u1", item, { run });
    expect(outcome.event.status).toBe("ok");
    expect(outcome.content).toContain("https://github.com/acme/scripta/pull/7");
    const head = git(repo.checkout, repo.home, ["rev-parse", "HEAD"]);
    expect(git(repo.remote, repo.home, ["rev-parse", "refs/heads/mission-22-demo"])).toBe(head);
    // main was not moved by the approval.
    expect(git(repo.remote, repo.home, ["rev-parse", "refs/heads/main"])).toBe(repo.baseHead);
    expect(readFileSync(gh.log, "utf8")).toContain(
      "pr create --repo acme/scripta --base main --head mission-22-demo --title Add the Mission 22 demo --body-file -",
    );
    expect(readFileSync(gh.body, "utf8")).toBe("Adds a demo and updates the readme.");
  });

  it("refuses to review changes on main, with uncommitted work, or with no commits ahead", async () => {
    const repo = makeFixtureRepo({
      slug: "acme/scripta",
      dirName: "scripta",
      branch: "feature",
      files: { "a.txt": "a\n" },
    });
    const run = localCodeRunner({ home: repo.home });
    // Uncommitted work is refused.
    writeFileSync(path.join(repo.checkout, "a.txt"), "dirty\n");
    expect(await proposeCodePullRequest(testTarget, { title: "Dirty" }, { run })).toMatchObject({
      ok: false,
      detail: expect.stringContaining("commit all changes"),
    });
    git(repo.checkout, repo.home, ["checkout", "--", "a.txt"]);
    // No commits ahead is refused.
    git(repo.checkout, repo.home, ["checkout", "-b", "empty-feature", "main"]);
    expect(await proposeCodePullRequest(testTarget, { title: "Empty" }, { run })).toMatchObject({
      ok: false,
      detail: expect.stringContaining("no commits ahead"),
    });
    // Work on main is refused.
    git(repo.checkout, repo.home, ["checkout", "main"]);
    writeFileSync(path.join(repo.checkout, "main.txt"), "not allowed\n");
    git(repo.checkout, repo.home, ["add", "main.txt"]);
    git(repo.checkout, repo.home, ["commit", "-m", "main change"]);
    expect(await proposeCodePullRequest(testTarget, { title: "Main change" }, { run })).toMatchObject({
      ok: false,
      detail: expect.stringContaining("never on the base or main branch"),
    });
  });

  it("refuses approval when the branch changed after review or the binding targets main", async () => {
    const { repo, run, gh } = fixture();
    const proposed = await proposeCodePullRequest(
      testTarget,
      { title: "Add demo", description: "body" },
      { run },
    );
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    const item = proposed.data.item;
    vi.stubEnv("WORKSTATION_USER_IDS", "u1");
    vi.stubEnv("WORKSTATION_NAME", "dev-vm");
    vi.stubEnv("WORKSTATION_SSH_IDENTITY_FILE", "/keys/dev");
    vi.stubEnv("WORKSTATION_SSH_HOST", "vm");

    // Another commit after review invalidates the approval.
    writeFileSync(path.join(repo.checkout, "backend/src/demo.ts"), "export const value = 43;\n");
    git(repo.checkout, repo.home, ["add", "."]);
    git(repo.checkout, repo.home, ["commit", "-m", "late change"]);
    const changed = await executeApprovedCodePullRequest({} as never, "u1", item, { run });
    expect(changed.event.status).toBe("error");
    expect(changed.content).toContain("changed since this pull request was reviewed");
    expect(existsSync(gh.log)).toBe(false);

    // A forged binding that tries to push main is refused.
    const mainItem: ConnectorApprovalItem = {
      ...item,
      binding: {
        ...(item.binding as Extract<ConnectorApprovalItem["binding"], { type: "code_pr" }>),
        branch: "main",
      },
    };
    const forged = await executeApprovedCodePullRequest({} as never, "u1", mainItem, { run });
    expect(forged.event.status).toBe("error");
    expect(existsSync(gh.log)).toBe(false);
    expect(git(repo.remote, repo.home, ["rev-parse", "refs/heads/main"])).toBe(repo.baseHead);
  });

  it("asks the model to name the owning repo when several are checked out", async () => {
    const repo = makeFixtureRepo({
      slug: "acme/scripta",
      dirName: "scripta",
      branch: "feature",
      files: { "a.txt": "a\n" },
    });
    const secondCheckout = path.join(repo.home, "repos", "go-choir");
    mkdirSync(secondCheckout, { recursive: true });
    git(secondCheckout, repo.home, ["init", "-b", "main"]);
    writeFileSync(path.join(secondCheckout, "go.mod"), "module example.com/go-choir\n");
    git(secondCheckout, repo.home, ["add", "."]);
    git(secondCheckout, repo.home, ["commit", "-m", "init"]);
    const run = localCodeRunner({ home: repo.home });
    const proposed = await proposeCodePullRequest(testTarget, { title: "Ambiguous" }, { run });
    expect(proposed).toMatchObject({
      ok: false,
      detail: expect.stringContaining("Several repositories are checked out"),
    });
    expect(proposed.ok === false && proposed.kind !== "error" && proposed.detail).toContain("acme/scripta");
  });

it("runs one repo-agnostic orchestration pass across two checkouts and records evidence", async () => {
  const scripta = makeFixtureRepo({
    slug: "acme/scripta",
    dirName: "scripta",
    branch: "mission-22-scripta-change",
    files: { "backend/src/choir/example.ts": "export const choir = true;\n" },
  });
  const choir = makeFixtureRepo({
    slug: "acme/go-choir",
    dirName: "go-choir",
    branch: "mission-22-choir-change",
    files: { "internal/example/change.go": "package example\n" },
    home: scripta.home,
  });
  const bin = path.join(scripta.home, "bin");
  const gh = installFakeGh(bin);
  const run = localCodeRunner({ home: scripta.home, bin });
  const discovery = await listCodeRepositories(testTarget, { run });
  expect(discovery.ok).toBe(true);
  if (!discovery.ok) return;
  const slugs = discovery.data.repositories.map((repo) => repo.slug).filter(Boolean).sort();
  expect(slugs).toEqual(["acme/go-choir", "acme/scripta"]);

  const proposals: ConnectorApprovalItem[] = [];
  for (const [repository, title] of [
    ["acme/scripta", "Mission 22 Scripta change"],
    ["acme/go-choir", "Mission 22 go-choir change"],
  ] as const) {
    const proposed = await proposeCodePullRequest(
      testTarget,
      { repository, title, description: `Disposable local probe for ${repository}.` },
      { run },
    );
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    proposals.push(proposed.data.item);
  }
  expect(existsSync(gh.log)).toBe(false);

  vi.stubEnv("WORKSTATION_USER_IDS", "u1");
  vi.stubEnv("WORKSTATION_NAME", "dev-vm");
  vi.stubEnv("WORKSTATION_SSH_IDENTITY_FILE", "/keys/dev");
  vi.stubEnv("WORKSTATION_SSH_HOST", "vm");
  const approvals = [];
  for (const item of proposals) {
    const outcome = await executeApprovedCodePullRequest({} as never, "u1", item, { run });
    expect(outcome.event.status).toBe("ok");
    approvals.push({ item, outcome });
  }
  const scriptaHead = git(scripta.checkout, scripta.home, ["rev-parse", "HEAD"]);
  const choirHead = git(choir.checkout, choir.home, ["rev-parse", "HEAD"]);
  expect(git(scripta.remote, scripta.home, ["rev-parse", "refs/heads/mission-22-scripta-change"])).toBe(scriptaHead);
  expect(git(choir.remote, choir.home, ["rev-parse", "refs/heads/mission-22-choir-change"])).toBe(choirHead);
  expect(git(scripta.remote, scripta.home, ["rev-parse", "refs/heads/main"])).toBe(scripta.baseHead);
  expect(git(choir.remote, choir.home, ["rev-parse", "refs/heads/main"])).toBe(choir.baseHead);
  const ghLog = readFileSync(gh.log, "utf8");
  expect(ghLog).toContain("--repo acme/scripta");
  expect(ghLog).toContain("--repo acme/go-choir");

  const evidenceFile = process.env.MISSION22_E2_EVIDENCE_FILE;
  if (evidenceFile) {
    mkdirSync(path.dirname(evidenceFile), { recursive: true });
    writeFileSync(
      evidenceFile,
      JSON.stringify(
        {
          recorded_at: new Date().toISOString(),
          environment: "local disposable git checkouts with bare remotes and a fake gh CLI; no GitHub network call",
          evidence_class: "local test",
          discovered_repositories: discovery.data.repositories.map((repo) => ({
            slug: repo.slug,
            branch: repo.branch,
            base: repo.default_branch,
            path: repo.path,
          })),
          proposals: proposals.map((item) => ({
            kind: item.kind,
            tool_name: item.tool_name,
            title: item.title,
            repository: item.arguments.repository,
            branch: item.arguments.branch,
            files: item.arguments.files,
            binding: item.binding,
          })),
          approvals: approvals.map(({ item, outcome }) => ({
            repository: item.binding.type === "code_pr" ? item.binding.repo_slug : null,
            status: outcome.event.status,
            content: outcome.content,
          })),
          pushed_branches: {
            "acme/scripta": {
              branch: "mission-22-scripta-change",
              head: scriptaHead,
              base_unchanged: scripta.baseHead,
            },
            "acme/go-choir": {
              branch: "mission-22-choir-change",
              head: choirHead,
              base_unchanged: choir.baseHead,
            },
          },
          gh_cli_calls: ghLog.trim().split("\n"),
          no_push_before_approval: true,
        },
        null,
        2,
      ) + "\n",
    );
  }
});

});
