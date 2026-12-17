import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorApprovalItem } from "@mike/contracts";

const mocks = vi.hoisted(() => ({ code: vi.fn() }));
vi.mock("../../../code/code.service", () => ({
  executeApprovedCodePullRequest: (...args: unknown[]) => mocks.code(...args),
}));

import {
  appendAskInputsResponseToAssistantMessage,
} from "../contextBuilders";
import {
  FENCED_APPROVAL_RESULT,
  runApprovedConnectorActions,
} from "../tools/connectorApprovals";

const codeItem: ConnectorApprovalItem = {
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

function messageDb(content: Record<string, unknown>[]) {
  const row = { id: "assistant-1", chat_id: "chat-1", role: "assistant", content, citations: null, author_user_id: "user-1", created_at: "2026-01-01T00:00:00Z" };
  const db = {
    from: () => {
      const builder = {
        select: () => builder,
        eq: () => builder,
        not: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => Promise.resolve({ data: row, error: null }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: [row], error: null }).then(resolve),
      };
      return builder;
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === "append_chat_ask_inputs_response") row.content = [...row.content, args.p_response as never];
      if (name === "append_chat_assistant_events") row.content = [...row.content, ...(args.p_events as never[])];
      return { data: "appended", error: null };
    },
  };
  return { db: db as never, row };
}

beforeEach(() => vi.clearAllMocks());

describe("code pull request approvals", () => {
  it("runs an approved code_pr item from the persisted event and records its outcome", async () => {
    const { db, row } = messageDb([{ type: "ask_inputs", event_id: "ask-1", items: [codeItem] }]);
    expect(
      await appendAskInputsResponseToAssistantMessage(
        db,
        "chat-1",
        {
          assistant_message_id: "assistant-1",
          ask_event_id: "ask-1",
          responses: [{ id: "approve-code", kind: "approval", decision: "approve" }],
        },
        "user-1",
      ),
    ).toBe("appended");
    mocks.code.mockResolvedValue({
      content: JSON.stringify({ ok: true, opened: true, url: "https://github.com/acme/scripta/pull/7" }),
      event: {
        type: "mcp_tool_call",
        connector_id: "acme/scripta",
        connector_name: "Git repository (acme/scripta)",
        tool_name: "open_code_pull_request",
        openai_tool_name: "open_code_pull_request",
        status: "ok",
      },
    });
    const events = await runApprovedConnectorActions({
      db,
      chatId: "chat-1",
      messageId: "assistant-1",
      askEventId: "ask-1",
      userId: "user-1",
    });
    expect(mocks.code).toHaveBeenCalledWith(db, "user-1", codeItem);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tool_name: "open_code_pull_request",
      status: "ok",
      approval_id: "approve-code",
    });
    expect(JSON.stringify(row.content)).toContain("/pull/7");
  });

  it("refuses a code_pr approval once the thread is shared or the viewer is a guest", async () => {
    const { db } = messageDb([{ type: "ask_inputs", event_id: "ask-1", items: [codeItem] }]);
    await appendAskInputsResponseToAssistantMessage(
      db,
      "chat-1",
      {
        assistant_message_id: "assistant-1",
        ask_event_id: "ask-1",
        responses: [{ id: "approve-code", kind: "approval", decision: "approve" }],
      },
      "user-1",
    );
    const events = await runApprovedConnectorActions({
      db,
      chatId: "chat-1",
      messageId: "assistant-1",
      askEventId: "ask-1",
      userId: "user-1",
      personalToolsFenced: true,
    });
    expect(mocks.code).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ status: "error", result: FENCED_APPROVAL_RESULT });
  });
});
