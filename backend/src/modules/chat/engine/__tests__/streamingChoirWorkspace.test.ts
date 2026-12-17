import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mission 22 E1: an actual Scripta code-mode turn calls
// await tools.write_choir_file(...), which reaches the Scripta Choir gateway
// through `CHOIR_TEST_CONNECTIONS_FILE`. The kernel is the local python3
// standing in for the workstation (same pattern as
// streamingCodeModeWorkspace.test.ts). The model runner is scripted here; the
// tool path, kernel host request, gateway, and Choir files route are real.

const { streamChatWithTools, syncWorkspaceOncePerTurn, syncWorkspaceToChoirOncePerTurn } = vi.hoisted(() => ({
  streamChatWithTools: vi.fn(),
  syncWorkspaceOncePerTurn: vi.fn(),
  syncWorkspaceToChoirOncePerTurn: vi.fn(),
}));

vi.mock("../../../../lib/llm", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("../../../../lib/llm/models")),
  streamChatWithTools: (params: unknown) => streamChatWithTools(params),
}));
vi.mock("../../../../lib/mcpConnectors", () => ({ buildUserMcpTools: vi.fn(async () => []) }));
vi.mock("../../../workspace/workspace.service", () => ({
  syncWorkspaceOncePerTurn,
  syncWorkspaceToChoirOncePerTurn,
}));

const kernelDir = mkdtempSync(path.join(tmpdir(), "mike-kernel-choir-"));
vi.mock("../../../../lib/codemode", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/codemode")>("../../../../lib/codemode");
  return { ...actual, kernelLauncherFor: () => actual.localKernelLauncher(kernelDir) };
});
vi.mock("../../../../lib/workstation", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("../../../../lib/workstation")),
  resolveWorkstation: vi.fn(async () => ({ host: "vm", user: "agent", identityFile: "/keys/dev" })),
  snapshotOncePerTurn: vi.fn(async () => undefined),
}));

import type { Db } from "../../../../lib/db";
import { kernels } from "../../../../lib/codemode";
import { runLLMStream } from "../streaming";
import {
  choirGatewayForUser,
  resolveChoirGatewayForUser,
  sealChoirCredential,
  type ChoirComputerGateway,
} from "../../../choir/choir.service";

const configFile = process.env.CHOIR_TEST_CONNECTIONS_FILE;
const linkConfigFile = process.env.CHOIR_TEST_LINK_CONFIG_FILE;

type TurnParams = {
  turnContext?: { key: string; text: string }[];
  runTools: (calls: unknown[]) => Promise<{ tool_use_id: string; content: string }[]>;
};

async function turn(code: string, marker: string, db: Db): Promise<{ results: { tool_use_id: string; content: string }[]; params: TurnParams | null; outcome: unknown }> {
  let results: { tool_use_id: string; content: string }[] = [];
  let params: TurnParams | null = null;
  streamChatWithTools.mockImplementationOnce(async (incoming: TurnParams) => {
    params = incoming;
    results = await incoming.runTools([
      {
        id: "p1",
        name: "run_python",
        input: { code, summary: "write a Choir Workspace file" },
      },
    ]);
    return { fullText: `Wrote ${marker}.` };
  });
  const outcome = await runLLMStream({
    model: "gemini-3-flash-preview",
    apiMessages: [{ role: "user", content: "write a marker file into my Choir Workspace" }],
    docStore: new Map(),
    docIndex: {},
    userId: "u1",
    userEmail: "me@example.com",
    conversationId: `c-${Math.random()}`,
    db,
    write: vi.fn(),
  } as never);
  return { results, params, outcome };
}

beforeEach(() => {
  vi.clearAllMocks();
  syncWorkspaceOncePerTurn.mockResolvedValue({ ok: true });
  syncWorkspaceToChoirOncePerTurn.mockResolvedValue({ ok: true, files: 0, written: 0, deleted: 0, skipped: 0, view: new Map() });
});
afterEach(() => vi.unstubAllEnvs());
afterAll(() => kernels.closeAll());

describe.skipIf(!configFile && !linkConfigFile)("Mission 22 E1 Scripta agent turn", () => {
  it("creates a Workspace file from code mode and opens it through the Choir files route", async () => {
    const loaded = readConnection();
    const linkDb = linkConfigFile ? makeLinkDb(loaded.computer_id) : null;
    const gateway = linkDb
      ? await resolveChoirGatewayForUser(linkDb, "u1", {})
      : choirGatewayForUser("u1");
    expect(gateway).not.toBeNull();
    if (!gateway) return;

    const marker = `mission22-agent-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const contents = `Scripta agent-turn marker ${marker}\n`;
    const code = [
      "import json",
      `r = await tools.write_choir_file(path="out/${marker}.txt", content=${JSON.stringify(contents)})`,
      "print(json.dumps(r))",
    ].join("\n");

    const { results, params } = await turn(code, marker, linkDb ?? ({} as never));
    const toolIndex = params?.turnContext?.find((section) => section.key === "tool-index")?.text ?? "";
    expect(toolIndex).toContain("write_choir_file");
    expect(results).toHaveLength(1);
    expect(results[0]!.content).toContain('"ok": true');
    expect(results[0]!.content).toContain(marker);

    const relative = `out/${marker}.txt`;
    const listed = await gateway.listDirectory("out");
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw new Error(listed.kind === "error" ? "chunk error" : listed.detail);
    expect(listed.data.some((entry) => entry.name === `${marker}.txt` && entry.size === Buffer.byteLength(contents))).toBe(true);

    const read = await gateway.readFile(relative);
    expect(read.ok).toBe(true);
    if (!read.ok) throw new Error(read.kind === "error" ? "chunk error" : read.detail);
    expect(read.data.toString()).toBe(contents);

    const openUrl = gateway.openInChoirNewsUrl(relative);
    const opened = await fetch(openUrl, {
      headers: {
        Authorization: `Bearer ${loaded.api_key}`,
        "X-Choir-Computer": loaded.computer_id,
      },
    });
    expect(opened.status).toBe(200);
    expect(await opened.text()).toBe(contents);

    const evidenceFile = process.env.MISSION22_AGENT_EVIDENCE_FILE;
    if (evidenceFile) {
      mkdirSync(path.dirname(evidenceFile), { recursive: true });
      writeFileSync(
        evidenceFile,
        JSON.stringify(
          {
            recorded_at: new Date().toISOString(),
            environment: loaded.base_url.includes("choir.news") ? "staging-test-account" : "local-fixture",
            mapping: linkConfigFile ? "durable-link-tables (in-memory test db)" : "explicit env test mapping",
            computer_id: loaded.computer_id,
            file_path: `Workspace/${relative}`,
            file_bytes: Buffer.byteLength(contents),
            tool_index_offered: true,
            agent_turn_tool_result_ok: true,
            listing_entry_seen: true,
            inline_url: openUrl,
            inline_status: opened.status,
            inline_body_sha256: "sha256:" + createHash("sha256").update(contents).digest("hex"),
            corpus_index_check: "separate Choir search check in the E1 cycle record",
          },
          null,
          2,
        ) + "\n",
      );
    }
  }, 180_000);
});

function readConnection() {
  if (linkConfigFile) {
    const config = JSON.parse(readFileSync(linkConfigFile, "utf8")) as {
      base_url: string;
      computer_id: string;
      api_key: string;
    };
    if (!config.base_url || !config.computer_id || !config.api_key) {
      throw new Error("CHOIR_TEST_LINK_CONFIG_FILE is missing base_url/computer_id/api_key");
    }
    return config;
  }
  const raw = JSON.parse(readFileSync(configFile!, "utf8")) as Record<
    string,
    { base_url: string; computer_id: string; api_key: string }
  >;
  const config = raw.u1;
  if (!config) throw new Error("u1 missing from CHOIR_TEST_CONNECTIONS_FILE");
  return config;
}

/** In-memory choir_identity_links + choir_computer_links rows for the link resolver. */
function makeLinkDb(computerId: string): Db {
  process.env.USER_API_KEYS_ENCRYPTION_SECRET ??= "mission22-link-test-secret-0123456789abcdef";
  const config = readConnection();
  const sealed = sealChoirCredential(config.api_key);
  const rows: Record<string, unknown> = {
    choir_identity_links: {
      scripta_user_id: "u1",
      choir_host: config.base_url,
      choir_user_id: "choir-u1",
      state: "linked",
      proof: "explicit_claim",
      ...sealed,
    },
    choir_computer_links: {
      scripta_user_id: "u1",
      choir_host: config.base_url,
      choir_computer_id: computerId,
      desktop_id: "primary",
      state: "active",
      files_subroot: "Workspace",
    },
  };
  const makeBuilder = (table: string) => {
    const state: { single?: boolean } = {};
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      is: () => builder,
      gt: () => builder,
      gte: () => builder,
      lt: () => builder,
      order: () => builder,
      limit: () => builder,
      in: () => builder,
      or: () => builder,
      update: () => builder,
      insert: () => builder,
      delete: () => builder,
      upsert: () => builder,
      maybeSingle: () => {
        state.single = true;
        return Promise.resolve({ data: rows[table] ?? null, error: null });
      },
      single: () => {
        state.single = true;
        return Promise.resolve({ data: rows[table] ?? null, error: null });
      },
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve({ data: table in rows ? [rows[table]] : [], error: null }).then(resolve, reject),
    };
    return builder;
  };
  return { from: (table: string) => makeBuilder(table), rpc: async () => ({ data: null, error: null }) } as unknown as Db;
}
