import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The sender's own connectors (MCP, Google Drive, Gmail, Calendar) and
// computer act as them, and what they return lands in the transcript. In a
// turn other people can see (a chat shared with people, an org chat, a chat in
// a shared project) or a guest's turn in someone else's thread, none of them
// may be offered to the model or run if it names one anyway. Every personal
// source here is configured and online for the sender, so a turn that leaks
// would show it.

type ToolCall = { id: string; function: { name: string; arguments: string } };
type Schema = { type: "function"; function: { name: string; description: string; parameters: object } };

const schema = (name: string, description: string): Schema => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties: {} } },
});

const { streamChatWithTools, runToolCalls, builders, offered } = vi.hoisted(() => ({
  streamChatWithTools: vi.fn(async (_params: StreamChatCall) => ({ fullText: "" })),
  runToolCalls: vi.fn(async (calls: ToolCall[]) => ({
    toolResults: calls.map((call) => ({
      role: "tool",
      tool_call_id: call.id,
      content: JSON.stringify({ ran: call.function.name }),
    })),
    docsRead: [],
    docsFound: [],
    docsCreated: [],
    docsReplicated: [],
    workflowsApplied: [],
    docsEdited: [],
    askInputsEvents: [],
    courtlistenerEvents: [],
    caseCitationEvents: [],
    mcpEvents: [],
  })),
  builders: {
    mcp: vi.fn(),
    drive: vi.fn(),
    workspace: vi.fn(),
    devices: vi.fn(),
  },
  offered: { tools: null as string[] | null },
}));

vi.mock("../../../../lib/llm", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("../../../../lib/llm/models")),
  streamChatWithTools: (params: StreamChatCall) => streamChatWithTools(params),
}));
vi.mock("../../../../lib/mcpConnectors", () => ({
  buildUserMcpTools: (...args: unknown[]) => builders.mcp(...args),
}));
vi.mock("../../../../lib/integrations/googleDrive", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../lib/integrations/googleDrive")>()),
  buildGoogleDriveTools: (...args: unknown[]) => builders.drive(...args),
}));
vi.mock("../../../../lib/integrations/googleWorkspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../lib/integrations/googleWorkspace")>()),
  buildGoogleWorkspaceTools: (...args: unknown[]) => builders.workspace(...args),
}));
vi.mock("../../../computers/computers.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../computers/computers.service")>()),
  listOnlineDevices: (...args: unknown[]) => builders.devices(...args),
  takeComputerScreenshot: () => null,
}));
vi.mock("../tools/toolDispatcher", () => ({ runToolCalls: (calls: ToolCall[]) => runToolCalls(calls) }));
// What a delegated subagent inherits: the parent's offered tools.
vi.mock("../subagents/subagentHost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../subagents/subagentHost")>();
  return {
    ...actual,
    createSubagentHost: async (args: Parameters<typeof actual.createSubagentHost>[0]) => {
      offered.tools = args.offeredTools.map((tool) => tool.function.name);
      return actual.createSubagentHost(args);
    },
  };
});

import { kernels } from "../../../../lib/codemode";
import { COMPUTER_TOOL_NAMES } from "../../../computers/computers.tools";
import { runLLMStream } from "../streaming";
import { isPersonalTool } from "../tools/personalTools";
import { localKernelDir, pythonToolNames } from "./pythonToolIndex";

type RunToolsFn = (
  calls: { id: string; name: string; input: Record<string, unknown> }[],
) => Promise<{ tool_use_id: string; content: string }[]>;

type StreamChatCall = {
  tools: { function: { name: string } }[];
  turnContext?: { key: string; text: string }[];
  runTools?: RunToolsFn;
  [key: string]: unknown;
};

const PERSONAL = {
  mcp: "mcp_notes_search_notes",
  drive: "google_drive_search_files",
  gmail: "gmail_search_messages",
  calendar: "google_calendar_list_events",
  computer: "computer_observe",
  deliver: "deliver_to_thread",
} as const;
const PERSONAL_NAMES = Object.values(PERSONAL);
// What each source would put in front of the model besides a tool name.
const PERSONAL_MARKERS = ["Sender's private notes", "Sender's Drive", "Sender's mail", "Sender's calendar", "Studio Mac"];

function configureSender() {
  builders.mcp.mockResolvedValue([schema(PERSONAL.mcp, "Search the Sender's private notes.")]);
  builders.drive.mockResolvedValue([schema(PERSONAL.drive, "Search the Sender's Drive.")]);
  builders.workspace.mockResolvedValue([
    schema(PERSONAL.gmail, "Search the Sender's mail."),
    schema(PERSONAL.calendar, "List the Sender's calendar."),
  ]);
  builders.devices.mockResolvedValue([
    { id: "d1", name: "Studio Mac", platform: "macos", capabilities: {} },
  ]);
}

function baseParams() {
  return {
    model: "gemini-3-flash-preview",
    apiMessages: [{ role: "user", content: "hi" }],
    docStore: new Map(),
    docIndex: {},
    userId: "sender",
    db: {} as never,
    write: vi.fn(),
    conversationId: "chat-1",
    includeSubagents: true,
  };
}

const request = (n = 0) => streamChatWithTools.mock.calls[n]![0];

/** A guest's turn runs in the host's workstation (here, a static SSH target). */
function guest() {
  vi.stubEnv("WORKSTATION_USER_IDS", "host");
  vi.stubEnv("WORKSTATION_SSH_HOST", "127.0.0.1");
  vi.stubEnv("WORKSTATION_SSH_PORT", "2222");
  vi.stubEnv("WORKSTATION_SSH_IDENTITY_FILE", "/keys/dev");
  return {
    workstationUserId: "host",
    guestCode: { hostName: "Pat", standing: true, request: vi.fn(async () => "once" as const) },
  };
}

/** The same guest where there are no VMs (development, e2e): a local kernel. */
function guestOnLocalKernel() {
  return {
    workstationUserId: "host",
    guestCode: { hostName: "Pat", standing: true, request: vi.fn(async () => "once" as const) },
  };
}

// The audiences as the routes hand them to the engine (the derivations
// themselves are pinned in the chat and project-chat route tests).
const AUDIENCES: [string, () => Record<string, unknown>][] = [
  ["a chat shared with specific people", () => ({ memorySharedAudience: true })],
  ["an org chat", () => ({ memorySharedAudience: true, projectId: "org-project", memoryProjectId: "org-project" })],
  ["a chat in a shared project", () => ({ memorySharedAudience: true, projectId: "shared-project", memoryProjectId: "shared-project" })],
  ["a guest's turn in someone else's thread", guest],
  ["a guest's turn in someone else's thread, on local kernels", guestOnLocalKernel],
];

/** Every personal tool, named directly, plus one ordinary tool as a witness. */
const forcedCalls = () => [
  ...PERSONAL_NAMES.map((name, i) => ({ id: `forced-${i}`, name, input: {} })),
  { id: "witness", name: "read_document", input: { doc_id: "doc-0" } },
];

async function forceCalls(extra: Record<string, unknown>) {
  let results: Awaited<ReturnType<RunToolsFn>> = [];
  streamChatWithTools.mockImplementationOnce(async (params: StreamChatCall) => {
    results = (await params.runTools?.(forcedCalls())) ?? [];
    return { fullText: "" };
  });
  await runLLMStream({ ...baseParams(), ...extra } as never);
  return results;
}

const dispatched = () => runToolCalls.mock.calls.flatMap(([calls]) => calls.map((call) => call.function.name));

const kernelDir = localKernelDir();
beforeEach(() => {
  vi.clearAllMocks();
  offered.tools = null;
  vi.stubEnv("CODE_MODE_LOCAL_KERNEL_DIR", kernelDir);
  vi.stubEnv("CHAT_AGENTS_ENABLED", "true");
  vi.stubEnv("MATRIX_IDENTITY_ENABLED", "true");
  configureSender();
});
afterEach(() => vi.unstubAllEnvs());
afterAll(() => kernels.closeAll());

describe("isPersonalTool", () => {
  it("covers every name the dispatcher routes to a connector or the computer", () => {
    for (const name of PERSONAL_NAMES) expect(isPersonalTool(name)).toBe(true);
    for (const name of COMPUTER_TOOL_NAMES) expect(isPersonalTool(name)).toBe(true);
    for (const name of ["read_document", "run_python", "delegate", "web_search", "publish_document"]) {
      expect(isPersonalTool(name)).toBe(false);
    }
  });
});

describe("a private turn (control)", () => {
  it("offers the sender's connectors, computer, and deliver_to_thread", async () => {
    await runLLMStream(baseParams() as never);
    const names = pythonToolNames(request());
    for (const name of PERSONAL_NAMES) expect(names).toContain(name);
    expect(JSON.stringify(request().turnContext)).toContain("Studio Mac");
    expect(builders.mcp).toHaveBeenCalledWith("sender", expect.anything());
    expect(builders.devices).toHaveBeenCalledWith(expect.anything(), "sender");
    for (const name of PERSONAL_NAMES) expect(offered.tools).toContain(name);
  });

  it("withholds and refuses deliver_to_thread when CHAT_AGENTS_ENABLED is off, in Auto Mode, or non-interactive", async () => {
    for (const [envAgents, extra] of [
      ["false", {}],
      ["true", { autoMode: true }],
      ["true", { includeAskInputs: false }],
    ] as const) {
      vi.clearAllMocks();
      vi.stubEnv("CHAT_AGENTS_ENABLED", envAgents);
      await runLLMStream({ ...baseParams(), ...extra } as never);
      expect(pythonToolNames(request())).not.toContain(PERSONAL.deliver);

      const results = await forceCalls(extra);
      expect(dispatched()).not.toContain(PERSONAL.deliver);
      const deliverResult = results.find(
        (r) => r.tool_use_id === `forced-${PERSONAL_NAMES.indexOf(PERSONAL.deliver)}`,
      );
      expect(deliverResult?.content).toBe(
        JSON.stringify({ error: `Tool '${PERSONAL.deliver}' is not available.` }),
      );
    }
  });

  it("runs a call for one", async () => {
    const results = await forceCalls({});
    expect(dispatched()).toEqual([...PERSONAL_NAMES, "read_document"]);
    expect(results.map((r) => r.content)).not.toContainEqual(expect.stringContaining("not available"));
  });
});

describe.each(AUDIENCES)("%s", (_label, audience) => {
  it("does not load or offer the sender's connectors or computer", async () => {
    await runLLMStream({ ...baseParams(), ...audience() } as never);
    expect(streamChatWithTools).toHaveBeenCalledTimes(1);
    const names = pythonToolNames(request());
    expect(names).toContain("read_document");
    for (const name of PERSONAL_NAMES) expect(names).not.toContain(name);
    // Nothing that names them reaches the model: tools, index, any section.
    const seen = JSON.stringify(request());
    for (const name of PERSONAL_NAMES) expect(seen).not.toContain(name);
    for (const marker of PERSONAL_MARKERS) expect(seen).not.toContain(marker);
    // Not even read: no connector or device lookup for the sender.
    expect(builders.mcp).not.toHaveBeenCalled();
    expect(builders.drive).not.toHaveBeenCalled();
    expect(builders.workspace).not.toHaveBeenCalled();
    expect(builders.devices).not.toHaveBeenCalled();
  });

  it("refuses a call for one that arrives anyway, with an ordinary tool error", async () => {
    const results = await forceCalls(audience());
    expect(dispatched()).toEqual(["read_document"]);
    for (const [i, name] of PERSONAL_NAMES.entries()) {
      expect(results[i]).toEqual({
        tool_use_id: `forced-${i}`,
        content: JSON.stringify({ error: `Tool '${name}' is not available.` }),
      });
    }
    expect(results.at(-1)).toEqual({ tool_use_id: "witness", content: JSON.stringify({ ran: "read_document" }) });
  });

  it("holds in Auto Mode, before any classifier sees the call", async () => {
    const results = await forceCalls({ ...audience(), autoMode: true });
    expect(dispatched()).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(mcp_|google_|gmail_|computer_|deliver_to_thread)/)]),
    );
    for (const [i, name] of PERSONAL_NAMES.entries()) {
      expect(results[i]!.content).toBe(JSON.stringify({ error: `Tool '${name}' is not available.` }));
    }
  });
});

// The guest on local kernels can run Python too (the plain guest has no kernel).
describe.each([...AUDIENCES.slice(0, 3), AUDIENCES[4]])("%s, in Python", (_label, audience) => {
  it("has no function for one, and a subagent inherits none", async () => {
    let result = "";
    streamChatWithTools.mockImplementationOnce(async (params: StreamChatCall) => {
      const [answer] = (await params.runTools?.([
        {
          id: "p1",
          name: "run_python",
          input: {
            code: [
              "for name in ['" + PERSONAL_NAMES.join("', '") + "']:",
              "    try:",
              "        await getattr(tools, name)()",
              "        print('ran', name)",
              "    except Exception as error:",
              "        print('refused', name)",
            ].join("\n"),
          },
        },
      ])) ?? [];
      result = answer?.content ?? "";
      return { fullText: "" };
    });
    await runLLMStream({ ...baseParams(), ...audience() } as never);
    expect(runToolCalls).not.toHaveBeenCalled();
    for (const name of PERSONAL_NAMES) expect(result).toContain(`refused ${name}`);
    expect(result).not.toContain("ran ");
    expect(offered.tools).not.toBeNull();
    for (const name of PERSONAL_NAMES) expect(offered.tools).not.toContain(name);
  });
});

describe("corpus publication consent tool", () => {
  it("offers publish_to_corpus only when configured for a private interactive turn", async () => {
    vi.stubEnv("CHOIR_CORPUS_PUBLISH_URL", "https://choir.example/api/platform/corpus/publications");
    await runLLMStream(baseParams() as never);
    expect(pythonToolNames(request())).toContain("publish_to_corpus");

    streamChatWithTools.mockClear();
    await runLLMStream({ ...baseParams(), memorySharedAudience: true } as never);
    expect(pythonToolNames(request())).not.toContain("publish_to_corpus");

    streamChatWithTools.mockClear();
    await runLLMStream({ ...baseParams(), autoMode: true } as never);
    expect(pythonToolNames(request())).not.toContain("publish_to_corpus");

    streamChatWithTools.mockClear();
    await runLLMStream({ ...baseParams(), includeAskInputs: false } as never);
    expect(pythonToolNames(request())).not.toContain("publish_to_corpus");
  });
});
