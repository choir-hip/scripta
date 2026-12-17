import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorApprovalItem } from "@mike/contracts";

const mocks = vi.hoisted(() => ({ list: vi.fn(), propose: vi.fn() }));
vi.mock("../../../code/code.service", () => ({
  listCodeRepositories: (...args: unknown[]) => mocks.list(...args),
  proposeCodePullRequest: (...args: unknown[]) => mocks.propose(...args),
}));

import { runToolCalls } from "../tools/toolDispatcher";

const workstation = { host: "vm", user: "agent", identityFile: "/keys/dev" };
const item: ConnectorApprovalItem = {
  id: "approve-code",
  kind: "approval",
  connector_name: "Git repository (acme/scripta)",
  tool_name: "open_code_pull_request",
  title: "Open pull request in acme/scripta",
  arguments: { repository: "acme/scripta", branch: "feature (base main)" },
  binding: {
    type: "code_pr",
    repo_path: "/home/agent/repos/scripta",
    repo_slug: "acme/scripta",
    branch: "feature",
    base: "main",
    head_sha: "abc123",
    diff_digest: "digest",
    title: "Do the thing",
    body: "Body",
  },
};

function call(name: string, args: Record<string, unknown> = {}) {
  return [{ id: "c1", function: { name, arguments: JSON.stringify(args) } }];
}

function dispatch(name: string, args: Record<string, unknown>, options: Record<string, unknown>) {
  return runToolCalls(
    call(name, args),
    new Map(),
    "u1",
    {} as never,
    vi.fn(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options,
  );
}

beforeEach(() => vi.clearAllMocks());

describe("code repository tools in the dispatcher", () => {
  it("lists repositories in the user's own workstation", async () => {
    mocks.list.mockResolvedValue({
      ok: true,
      data: { repositories: [{ path: "/home/agent/repos/scripta", slug: "acme/scripta", branch: "feature", default_branch: "main", dirty: false }] },
    });
    const result = await dispatch("list_code_repositories", {}, { workstation, workspaceOwned: true, connectorApprovals: true });
    expect(mocks.list).toHaveBeenCalledWith(workstation);
    expect(JSON.parse(String((result.toolResults[0] as { content: string }).content))).toMatchObject({
      ok: true,
      repositories: [{ slug: "acme/scripta" }],
    });
  });

  it("turns a proposal into an approval item and refuses without a pause-capable surface", async () => {
    mocks.propose.mockResolvedValue({
      ok: true,
      data: { item, content: JSON.stringify({ ok: false, status: "awaiting_approval" }) },
    });
    const paused = await dispatch(
      "open_code_pull_request",
      { title: "Do the thing", description: "Body" },
      { workstation, workspaceOwned: true, connectorApprovals: true },
    );
    expect(mocks.propose).toHaveBeenCalledWith(workstation, { title: "Do the thing", description: "Body" });
    expect(paused.askInputsEvents[0]?.items).toEqual([item]);
    expect(paused.toolResults[0]).toMatchObject({ role: "tool" });

    const noPause = await dispatch(
      "open_code_pull_request",
      { title: "Do the thing" },
      { workstation, workspaceOwned: true, connectorApprovals: false },
    );
    expect(mocks.propose).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String((noPause.toolResults[0] as { content: string }).content)).error).toContain("cannot pause");
  });

  it("refuses both tools outside the user's own workstation", async () => {
    const listed = await dispatch("list_code_repositories", {}, { workstation: null, workspaceOwned: false, connectorApprovals: true });
    expect(JSON.parse(String((listed.toolResults[0] as { content: string }).content)).error).toContain("your own workstation");
    const opened = await dispatch("open_code_pull_request", { title: "x" }, { workstation, workspaceOwned: false, connectorApprovals: true });
    expect(JSON.parse(String((opened.toolResults[0] as { content: string }).content)).error).toContain("your own workstation");
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.propose).not.toHaveBeenCalled();
  });
});
