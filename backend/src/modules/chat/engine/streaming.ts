import { buildGoogleWorkspaceTools } from "../../../lib/integrations/googleWorkspace";
import {
  streamChatWithTools,
  resolveModel,
  type LlmMessage,
  type LlmUserContent,
  type NormalizedToolCall,
  type NormalizedToolResult,
  type OpenAIToolSchema,
  type StreamChatResult,
} from "../../../lib/llm";
import { resolveRequestedModel } from "../../../lib/routerModels";
import { UserFacingError } from "../../../lib/userFacingError";
import { InvalidApiKeyError } from "../../../lib/llm/apiKeyErrors";
import { reportError } from "../../../lib/observability/sentry";
import type { Db } from "../../../lib/db";
import { buildUserMcpTools, type McpToolEvent } from "../../../lib/mcpConnectors";
import type { SourceDocument } from "../../../lib/sourceDocuments";
import { buildGoogleDriveTools } from "../../../lib/integrations/googleDrive";
import {
  COURTLISTENER_TOOLS,
  type CaseCitationEvent,
  type CourtlistenerToolEvent,
} from "./tools/courtlistenerTools";
import {
  type DocStore,
  type DocIndex,
  type TabularCellStore,
  type WorkflowStore,
  type ToolCall,
  type AskInputResponseItem,
  type AskInputsEvent,
  type EditAnnotation,
  devLog,
  resolveDocLabel,
  TOOL_ERROR_MESSAGE,
} from "./types";
import {
  AGENT_TOOL_NAMES,
  AGENT_TOOLS,
  CHILD_AGENT_TOOLS,
  HISTORY_TOOLS,
  MEMORY_TOOLS,
  TOOLS,
  WORKFLOW_TOOLS,
  VAULT_TOOLS,
  PUBLISH_TOOLS,
  CORPUS_PUBLISH_TOOLS,
  DELIVER_THREAD_TOOLS,
  computerToolsFor,
  WORKSTATION_TOOLS,
  CHOIR_TOOLS,
  CODE_TOOLS,
  CODE_READONLY_TOOLS,
  toolName,
  isDocumentMutatingTool,
  withoutDocumentMutatingTools,
} from "./tools/toolSchemas";
import {
  parseCitationsWithDiagnostics,
  parsePartialCitationObjects,
  createCitation,
  CITATIONS_OPEN_TAG,
  type ParsedCitation,
} from "./citations";
import { InlineCitationStream } from "./citations.inline";
import { endAtLastUser, mergeConsecutiveUserTurns } from "../../../lib/llm/userTurns";
import { runToolCalls } from "./tools/toolDispatcher";
import { parseAskInputs } from "./tools/askInputs";
import {
  expandAccountDocContext,
  moveToolActivityToInput,
  skillsPromptSection,
} from "./contextBuilders";
import { voiceTurnContext } from "./prompts";
import {
  syncWorkspaceOncePerTurn,
  syncWorkspaceToChoirOncePerTurn,
} from "../../workspace/workspace.service";
import {
  getCachedCaseOpinionTexts,
  type CourtlistenerTurnState,
} from "./tools/courtlistenerTurnState";
import {
  documentModelFor,
  readDocumentContent,
  type TurnEditState,
  type TurnReadState,
} from "./tools/documentOps";
import { verifyCitations } from "./verifyCitations";
import { buildMemoryTurn } from "../../../lib/memory/prompt";
import type { MemoryEditTarget } from "../../memory/memory.service";
import { TURN_CONTEXT_PROMPT, type TurnContextSection } from "../../../lib/llm/turnContext";
import { assertModelAllowed } from "../../../lib/privateMode";
import { safeError } from "../../../lib/safeError";
import { getWebSnapshot } from "../../../lib/search/engine";
import { storeCitationSnapshot } from "../../../lib/citationSnapshots";
import { attachWebSnapshots } from "./webSnapshots";
import {
  resolveWorkstation,
  snapshotOncePerTurn,
  workstationCapabilitiesSection,
  type WorkstationProvisioningFailure,
} from "../../../lib/workstation";
import { vaultEnabled } from "../../../lib/vault/client";
import { choirCorpusPublishConfigured, resolveChoirGatewayForUser } from "../../choir/choir.service";
import { publishingConfig } from "../../publications/publications.service";
import { agentThreadsEnabled } from "../../agent-threads/agentThreads.service";
import { DELIVER_TO_THREAD_TOOL_NAME } from "./tools/deliverThreadTools";
import { listOnlineDevices, takeComputerScreenshot, type ComputerImage } from "../../computers/computers.service";
import { endOwnerTurn, startGuestTurn } from "../../../lib/vault/occupancy";
import {
  cellResultContent,
  DEFAULT_CELL_TIMEOUT_MS,
  kernelLauncherFor,
  kernels,
  MAX_CELL_TIMEOUT_MS,
  CODE_MODE_GUIDE,
  pythonSessionPromptSection,
  pythonToolIndex,
  pythonToolSpecs,
  RUN_PYTHON_SCHEMA,
  RUN_PYTHON_TOOL,
  cellSummary,
  type HostReply,
  type KernelToolSpec,
} from "../../../lib/codemode";
import { createSubagentHost, delegateToolSchema } from "./subagents/subagentHost";
import { isPersonalTool } from "./tools/personalTools";
import { StepSummariser, requestText, summariserFor } from "./stepSummaries";
import { READ_MEMORY_TOOL } from "../../../lib/memory/editTool";
import { getAutoModeDecisionModel, getAutocompactTokensFor } from "../../user/user.service";
import {
  AUTO_MODE_SAFE_DEFAULTS,
  carriesExternalContent,
  classifyToolCall,
  injectionNotice,
  injectionSignals,
  inScopeForContainer,
  isParallelSafeTool,
  resultText,
  tierForTool,
} from "../../../lib/guardrails";

export type { AssistantEvent } from "@mike/contracts";
import type { AssistantEvent, AssistantErrorCode, CodeApprovalEvent, CodeCellEvent, ReasoningEvent } from "@mike/contracts";

/** How much of a cell's code and output the chat keeps (CodeCellEvent). */
const MAX_CELL_EVENT_CHARS = 20_000;
const MAX_APPROVAL_SUMMARY_CHARS = 2_000;
/** How often a turn that is working without output says it is still alive. */
export const KEEP_ALIVE_MS = 30_000;

/** A guest asking a thread's host to run commands in the host's workstation. */
export type GuestCodeApproval = {
  /** The host's display name, for the waiting line and the model's note. */
  hostName: string | null;
  /** The host already allowed this guest for the rest of the thread. */
  standing: boolean;
  /** Ask the host and wait: allowed once, for the thread, refused, or no answer. */
  request: (summary: string, signal?: AbortSignal) => Promise<"once" | "thread" | "denied" | "expired">;
};

/**
 * Every conversation runs in a workstation: code mode is the only mode, so a
 * turn with nowhere to run Python does not start. What the person is told
 * when the cause is not one resolveWorkstation already explained.
 */
const NO_WORKSTATION_MESSAGE =
  "Your workstation is not available right now, so this conversation can't continue. Please try again in a moment.";
/** A shared thread whose starter's account is gone: its workstation went with it. */
export const WORKSTATION_GONE_MESSAGE =
  "The workstation this conversation ran in no longer exists, so it can't continue. Start a new conversation.";
/** A sender who does not own the thread's workstation, on a surface that cannot ask its owner. */
export const GUEST_WORKSTATION_UNREACHABLE_MESSAGE =
  "This conversation runs in another person's workstation, which can't be used from here.";

/** What the model is told when a guest's message runs in the host's workstation. */
export function guestWorkstationPrompt(hostName: string | null, allowed: boolean): string {
  const host = hostName ?? "the person who started this thread";
  return allowed
    ? `# Workstation\nThis thread's code runs in ${host}'s workstation, and ${host} has allowed this user's messages to use it. Its files and Python state belong to ${host}.`
    : `# Workstation\nThis thread's code runs in ${host}'s workstation, not this user's. The first run_python in each message asks ${host} for permission and waits for their answer.`;
}
const capText = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}\n[... cut at ${max.toLocaleString("en-US")} characters ...]` : text;

/**
 * What a subagent's tool calls put in front of the user: anything that changed
 * a document, made one, applied a workflow or reached a connector. Its reads
 * and searches are not shown in the parent's timeline.
 */
const SURFACED_CHILD_EVENTS: ReadonlySet<string> = new Set([
  "doc_edited",
  "doc_created",
  "doc_replicated",
  "workflow_applied",
  "mcp_tool_call",
]);
const SURFACED_CHILD_FRAMES: ReadonlySet<string> = new Set([
  ...SURFACED_CHILD_EVENTS,
  "doc_edited_start",
  "doc_created_start",
  "doc_replicate_start",
  "mcp_tool_start",
  "mcp_tool_result",
]);

/** The call that produced a dispatcher result (stepSources.ts stamps it). */
function callIdOf(result: object): { call_id?: string } {
  const callId = (result as { call_id?: unknown }).call_id;
  return typeof callId === "string" ? { call_id: callId } : {};
}

function isSurfacedChildFrame(chunk: string): boolean {
  const match = /^data: (\{.*\})\n\n$/s.exec(chunk);
  if (!match) return false;
  try {
    const type = (JSON.parse(match[1]) as { type?: unknown }).type;
    return typeof type === "string" && SURFACED_CHILD_FRAMES.has(type);
  } catch {
    return false;
  }
}

/**
 * Tools the model can call that execute outside this process — in the Word
 * task pane. The adapter owns forwarding the call to the client and awaiting
 * its posted result; the loop treats the returned content exactly like a
 * server-side tool result.
 */
export interface ClientToolsAdapter {
  schemas: OpenAIToolSchema[];
  owns: (name: string) => boolean;
  execute: (
    call: import("../../../lib/llm").NormalizedToolCall,
  ) => Promise<{ content: string; events: AssistantEvent[] }>;
}

export class AssistantStreamError extends Error {
  fullText: string;
  events: AssistantEvent[];

  constructor(
    message: string,
    fullText: string,
    events: AssistantEvent[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AssistantStreamError";
    this.fullText = fullText;
    this.events = events;
  }
}

export const ASSISTANT_ERROR_MESSAGE =
  "The response could not be completed. Please try again.";

/**
 * What to tell the client about a failed stream.
 *
 * The engine already decided whether a failure is safe to show (a rejected API
 * key, an unavailable model) and tagged it on the error event. Every streaming
 * route has to forward that verdict rather than flattening to "try again",
 * which sends the user to retry something that cannot succeed — so the choice
 * lives here once instead of in each route's catch.
 */
export function assistantStreamErrorPayload(error: unknown): {
  message: string;
  safe_to_display?: true;
  code?: AssistantErrorCode;
} {
  const safe =
    error instanceof AssistantStreamError
      ? [...error.events]
          .reverse()
          .find(
            (event): event is Extract<AssistantEvent, { type: "error" }> =>
              event.type === "error" && event.safe_to_display === true,
          )
      : undefined;
  if (!safe) return { message: ASSISTANT_ERROR_MESSAGE };
  return {
    message: safe.message,
    safe_to_display: true,
    ...(safe.code ? { code: safe.code } : {}),
  };
}

function sanitizeAssistantEvent(event: AssistantEvent): AssistantEvent {
  if (event.type === "error") {
    return event.safe_to_display
      ? event
      : { ...event, message: ASSISTANT_ERROR_MESSAGE };
  }
  if ("error" in event && typeof event.error === "string" && event.error) {
    return { ...event, error: TOOL_ERROR_MESSAGE };
  }
  return event;
}

export function sanitizeAssistantSseChunk(chunk: string): string {
  if (!chunk.startsWith("data: ")) return chunk;
  const payload = chunk.slice(6).trim();
  if (!payload || payload === "[DONE]") return chunk;
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return chunk;
    }
    const sanitized = sanitizeAssistantEvent(parsed as AssistantEvent);
    return `data: ${JSON.stringify(sanitized)}\n\n`;
  } catch {
    return chunk;
  }
}

export class AssistantStreamAbortError extends AssistantStreamError {
  constructor(fullText: string, events: AssistantEvent[]) {
    super("Stream aborted.", fullText, events);
    this.name = "AbortError";
  }
}

class AssistantStreamAskInputsPause extends Error {
  constructor() {
    super("Waiting for user input.");
    this.name = "AssistantStreamAskInputsPause";
  }
}

function isAskInputsPause(error: unknown): boolean {
  if (error instanceof AssistantStreamAskInputsPause) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as {
    name?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (
    record.name === "AssistantStreamAskInputsPause" ||
    record.message === "Waiting for user input."
  ) {
    return true;
  }
  return record.cause !== error && isAskInputsPause(record.cause);
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: unknown; message?: unknown };
  return record.name === "AbortError" || record.message === "Stream aborted.";
}

function throwIfAborted(signal?: AbortSignal) {
  if (!signal?.aborted) return;
  const err = new Error("Stream aborted.");
  err.name = "AbortError";
  throw err;
}

/**
 * The turn's own words: the last user message, flattened to text. Auto Mode's
 * classifier judges a tool call against what the USER asked for, so the intent
 * is read from the user's message alone — assistant prose is model-written and
 * must never be able to argue a call into an allow.
 */
function lastUserIntent(apiMessages: unknown[]): string {
  for (let index = apiMessages.length - 1; index >= 0; index -= 1) {
    const message = apiMessages[index];
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      continue;
    }
    if (!("role" in message) || message.role !== "user") continue;
    if (!("content" in message)) continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .map((part) => {
        if (!part || typeof part !== "object" || !("text" in part)) return "";
        return typeof part.text === "string" ? part.text : "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * The deterministic answer Auto Mode gives to a model-emitted `ask_inputs`
 * call. In Auto Mode the tool is not advertised, so this only fires if the
 * model names it from memory; there is no user to pause for, so every item
 * gets the least committal answer (AUTO_MODE_SAFE_DEFAULTS): the first
 * offered option for a choice, an empty string for free text, a skip for
 * document requests — Auto Mode cannot upload a file — and a rejection for
 * approval items, because Auto Mode never approves a write on the user's
 * behalf. The questions are read exactly as the dispatcher reads them
 * (parseAskInputs), so an unusable call gets the same error either way.
 */
function autoAnswerAskInputs(args: Record<string, unknown>):
  | { ok: true; event: AskInputsEvent; responses: AskInputResponseItem[] }
  | { ok: false; error: string; responses: AskInputResponseItem[] } {
  const rawItems = Array.isArray(args.items) ? args.items : [];
  // Approval items are the server's to create, never the model's; one the
  // model wrote is denied (AUTO_MODE_SAFE_DEFAULTS.approval) and never runs.
  const isApproval = (item: unknown) =>
    !!item &&
    typeof item === "object" &&
    (item as Record<string, unknown>).kind === "approval";
  const responses: AskInputResponseItem[] = rawItems
    .filter(isApproval)
    .map((item, index) => {
      const rawId = (item as Record<string, unknown>).id;
      const id =
        typeof rawId === "string" && rawId.trim()
          ? rawId.trim().slice(0, 80)
          : `auto-approval-${index + 1}`;
      return { id, kind: "approval" as const, decision: "reject" as const };
    });
  const questions = rawItems.filter((item) => !isApproval(item));
  const items: AskInputsEvent["items"] = [];
  if (questions.length > 0 || responses.length === 0) {
    const parsed = parseAskInputs(
      Array.isArray(args.items) ? { ...args, items: questions } : args,
    );
    if (!parsed.ok) return { ok: false, error: parsed.error, responses };
    for (const item of parsed.items) {
      if (item.kind === "documents") {
        // Nothing can be attached without a human: documents → "skip".
        items.push(item);
        responses.push({ id: item.id, kind: "documents", filenames: [], skipped: true });
      } else if (item.kind === "text") {
        items.push(item);
        responses.push({
          id: item.id,
          kind: "text",
          question: item.question,
          answer: AUTO_MODE_SAFE_DEFAULTS.text,
        });
      } else if (item.kind === "multi_choice") {
        // choice / multi_choice → "first_option".
        items.push({ ...item, allow_other: false });
        responses.push({
          id: item.id,
          kind: "multi_choice",
          question: item.question,
          answers: [item.options[0].value],
        });
      } else if (item.kind === "choice") {
        items.push({ ...item, allow_other: false });
        responses.push({
          id: item.id,
          kind: "choice",
          question: item.question,
          answer: item.options[0].value,
        });
      }
    }
  }

  return {
    ok: true,
    event: { type: "ask_inputs", event_id: crypto.randomUUID(), items },
    responses,
  };
}

export async function runLLMStream(params: {
  apiMessages: unknown[];
  docStore: DocStore;
  docIndex: DocIndex;
  userId: string;
  /**
   * The caller's authenticated email. Direct (email-keyed) grants are part of
   * the per-document role check edit_document runs before it writes, so a
   * surface that omits it only lets the model edit documents the caller
   * reaches as creator or organization member.
   */
  userEmail?: string | null;
  db: Db;
  write: (s: string) => void;
  extraTools?: unknown[];
  includeResearchTools?: boolean;
  /** Expose ask_inputs only to clients that can render and answer it. */
  includeAskInputs?: boolean;
  /**
   * The surface continues a paused turn from an ask_inputs_response, so a
   * connector write can wait there for the user's approval. Surfaces without
   * that continuation refuse writes that need approval instead.
   */
  connectorApprovals?: boolean;
  /**
   * May this turn WRITE documents (edit_document, replicate_document, the
   * generate_* family)? Defaults to true; pass false and those tools are
   * neither advertised to the model nor executed if it asks for one anyway.
   *
   * The caller decides this from the role the caller holds on the CONTAINER
   * whose documents the tools would touch — not from their standing in the
   * chat. The two come apart: a project viewer named on one chat's share
   * list writes in that thread as a member, and without this partition the
   * thread would hand them edit_document over every document in the project.
   */
  allowDocumentMutation?: boolean;
  /**
   * Auto Mode: run the turn with no human in the loop, so nothing may pause
   * for one. Every tool call is judged on the server before it runs
   * (lib/guardrails): reads run, document writes run only where the caller
   * may mutate documents and the call stays inside the turn's container, and
   * everything with external egress needs the on-route classifier's allow.
   * A refusal is an in-band tool result the model can read — never a throw —
   * `ask_inputs` is neither advertised nor able to pause the turn, and
   * connector approvals are recorded without pausing. Defaults to false;
   * callers that omit it keep their exact behavior.
   */
  autoMode?: boolean;
  /**
   * What Auto Mode judges tool calls against, when the turn's prompt is not
   * the person's (chat.prepare.ts autoModeIntentFor). Defaults to the last
   * user message.
   */
  autoModeIntent?: string;
  /**
   * A turn answering background subagents: the work the assistant gave them,
   * which Auto Mode weighs as context beside the person's words.
   */
  autoModeDelegatedWork?: string;
  /**
   * A hands-free voice turn: the answer is read aloud as it streams. Adds the
   * voice section (prompts.ts) as turn context, never to the system prompt,
   * which stays fixed for the chat. Defaults to false.
   */
  voice?: boolean;
  workflowStore?: WorkflowStore;
  tabularStore?: TabularCellStore;
  /** Tools executed by the connected client (Word add-in) instead of here. */
  clientTools?: ClientToolsAdapter;
  /**
   * Tool-loop iteration budget (default 10). Surfaces whose tools are built
   * around retry round-trips (Word client edits: propose → fail → re-read →
   * retry) need headroom, or the loop ends before the model's summary.
   */
  maxIterations?: number;
  buildCitations?: (fullText: string) => unknown[];
  model?: string;
  /** Reasoning effort for this interactive request. */
  reasoning?: import("../../../lib/llm").ReasoningLevel;
  apiKeys?: import("../../../lib/llm").UserApiKeys;
  signal?: AbortSignal;
  /** Let a route persist the completed turn before it signals stream success. */
  emitDone?: boolean;
  /** Add read-only app/project memory as an earliest untrusted reference turn. */
  includeMemory?: boolean;
  /** Memory scope is independent from generated-document destination. */
  memoryProjectId?: string | null;
  /** Tell the memory policy whether other people can see the persisted turn. */
  memorySharedAudience?: boolean;
  /**
   * Which memory this conversation may change with edit_memory: app memory
   * when it is the person's private conversation, and the project's when they
   * may edit its content. Absent, or nothing writable, offers no tool.
   */
  memoryEdit?: Omit<MemoryEditTarget, "userId"> | null;
  /**
   * If set, generate_docx will attach created docs to this project so
   * they appear in the project sidebar. Leave null for general chats —
   * generated docs still get persisted, but as standalone documents.
   */
  projectId?: string | null;
  /** Spotlighting nonce — generated by the caller and passed here so that
   *  the same nonce fences both the system-prompt filenames (added by
   *  buildMessages) and the document bodies returned by tools. */
  nonce?: string;
  /** Durable conversation id, forwarded to the provider as a cache hint. */
  conversationId?: string | null;
  /** The stored identity of this turn (see StreamChatParams.turn). */
  turn?: import("../../../lib/llm").TurnIdentity;
  /** The paused answer an ask_inputs continuation resumes (see StreamChatParams.continuesAnswer). */
  continuesAnswer?: string;
  /** Make the turn survive a restart, or drive one that did (see StreamChatParams.durableTurn). */
  durableTurn?: import("../../../lib/llm").StreamChatParams["durableTurn"];
  /**
   * Offer the delegate tool: the model may hand self-contained, read-only
   * tasks to subagents (./subagents). Defaults to false.
   */
  includeSubagents?: boolean;
  /**
   * The person's setting for background subagents (user_profiles
   * .background_agents): with subagents offered and a durable turn to wake
   * the chat with, `delegate` takes `background`, and the turn gets the
   * functions that list, message, collect and stop them. Not for a guest's
   * turn: the subagent would run on in the host's workstation.
   */
  backgroundAgents?: boolean;
  /**
   * Whose workstation this turn's code runs in. A shared thread's code runs
   * in the VM of the person who started it, so its Python state and files
   * stay in one place whoever sends the message. Defaults to the sender;
   * null means the starter's account is gone, and the turn does not run.
   */
  workstationUserId?: string | null;
  /**
   * For a sender who does not own that workstation: asks its owner to allow
   * the sender's commands (modules/chat/chat.codeApprovals.ts). Without it,
   * such a sender's turn does not run.
   */
  guestCode?: GuestCodeApproval | null;
  /**
   * Whether document tools may lazily resolve across the acting sender's
   * authorized projects, library and templates. Defaults to true only in
   * private owner execution (`!isGuest && !memorySharedAudience && !projectId`).
   */
  allowAccountDocAccess?: boolean;
}): Promise<{
  fullText: string;
  events: AssistantEvent[];
  citations: unknown[];
}> {
  const {
    apiMessages,
    docStore,
    docIndex,
    userId,
    userEmail,
    db,
    write: unsafeWrite,
    extraTools,
    includeResearchTools = true,
    includeAskInputs = true,
    connectorApprovals = false,
    allowDocumentMutation = true,
    autoMode = false,
    workflowStore,
    tabularStore,
    clientTools,
    buildCitations,
    model,
    apiKeys,
    signal,
    projectId,
    includeMemory = false,
    memoryProjectId,
    memorySharedAudience = false,
    memoryEdit = null,
    nonce,
    conversationId,
  } = params;
  const write = (chunk: string) =>
    unsafeWrite(sanitizeAssistantSseChunk(chunk));
  const researchTools = includeResearchTools ? COURTLISTENER_TOOLS : [];
  // Auto Mode has no one to answer a question, so `ask_inputs` is withheld
  // exactly as it is for surfaces that cannot render it. Enforcement for a
  // call the model emits anyway is in the `runTools` wrapper below.
  const conversationTools =
    includeAskInputs && !autoMode
      ? TOOLS
      : TOOLS.filter((tool) => tool.function.name !== "ask_inputs");
  const workstationOwner = params.workstationUserId === undefined ? userId : params.workstationUserId;
  const guestCode = workstationOwner && workstationOwner !== userId ? params.guestCode ?? null : null;
  const isGuest = !!workstationOwner && workstationOwner !== userId;
  // The sender's own connectors (MCP, Google Drive, Gmail, Calendar) and
  // computer act as them, and what they return lands in the transcript. In a
  // turn other people can see, or a guest's turn in someone else's thread,
  // they are not loaded, so the model is never shown them; `runTurnTools`
  // refuses a call for one that arrives anyway (isPersonalTool).
  const personalToolsFenced = memorySharedAudience || isGuest;
  const mcpTools = personalToolsFenced ? [] : await buildUserMcpTools(userId, db);
  const googleDriveTools = personalToolsFenced ? [] : await buildGoogleDriveTools(userId, db);
  const googleWorkspaceTools = personalToolsFenced ? [] : await buildGoogleWorkspaceTools(userId, db);
  // The person's own computer, while its helper app is connected.
  const computers = userId && !personalToolsFenced ? await listOnlineDevices(db, userId) : [];
  // Choir computer gateway from the explicit test-user mapping (Mission 22 E1);
  // replaced by the reviewed account/computer link when that lands.
  const choirConnection =
    userId && !personalToolsFenced
      ? await resolveChoirGatewayForUser(db, userId)
      : null;
  const workstationProvisioning: {
    failure: WorkstationProvisioningFailure | null;
  } = { failure: null };
  const workstation = !workstationOwner || (isGuest && !guestCode)
    ? null
    : await resolveWorkstation(db, workstationOwner, undefined, (failure) => {
        workstationProvisioning.failure = failure;
      });
  // before their first cell in each message (workstationGate).
  let guestAllowed = !isGuest || !!guestCode?.standing;
  // A guest runs code in the host's workstation but cannot save its files
  // into Scripta, and the host's documents are not re-synced for them.
  const codeTools =
    !workstation || isGuest || personalToolsFenced
      ? []
      : params.connectorApprovals
        ? CODE_TOOLS
        : CODE_READONLY_TOOLS;
  const workstationTools = !workstation || isGuest
    ? []
    : [...WORKSTATION_TOOLS, ...(vaultEnabled() ? VAULT_TOOLS : []), ...codeTools];
  // Code mode is the only mode: the model works through run_python in a
  // persistent kernel in the user's workstation (lib/codemode), and every
  // tool below is a function there. A turn with no kernel to run in does
  // not start: it is refused below, before the model is called. A guest's
  // kernel is the host's, found the same way as the host's own turn finds it
  // (in development with no VMs, the local kernel): only a surface that
  // cannot ask the host for permission leaves a guest without one.
  const kernelLauncher = isGuest && !guestCode ? null : kernelLauncherFor(workstation);
  const backgroundAgents =
    !!params.backgroundAgents && !!params.includeSubagents && !isGuest && !!params.durableTurn && !!conversationId;
  const memoryEditTarget: MemoryEditTarget | null =
    includeMemory && memoryEdit && (memoryEdit.appWritable || memoryEdit.projectId)
      ? { ...memoryEdit, userId }
      : null;
  const baseTools = [
    ...conversationTools,
    ...researchTools,
    ...WORKFLOW_TOOLS,
    ...(includeMemory ? [READ_MEMORY_TOOL] : []),
    ...(memoryEditTarget ? MEMORY_TOOLS : []),
    // A saved conversation's own history, compacted messages included.
    ...(conversationId ? HISTORY_TOOLS : []),
    ...(params.includeSubagents ? [delegateToolSchema(backgroundAgents)] : []),
    ...(backgroundAgents ? AGENT_TOOLS : []),
    ...workstationTools,
    // Publishing pauses for the person, like ask_inputs.
    ...(includeAskInputs && !autoMode && !isGuest && publishingConfig().enabled ? PUBLISH_TOOLS : []),
    ...(includeAskInputs && !autoMode && !isGuest && !personalToolsFenced && choirCorpusPublishConfigured()
      ? CORPUS_PUBLISH_TOOLS
      : []),
    // Thread delivery acts as the owner and pauses for approval (never in shared, guest, Auto Mode, or non-interactive turns).
    ...(includeAskInputs && !autoMode && !isGuest && !personalToolsFenced && agentThreadsEnabled()
      ? DELIVER_THREAD_TOOLS
      : []),
    // Never in a shared or guest turn: it is the signed-in person's computer.
    ...(computers.length > 0 ? computerToolsFor(computers) : []),
    ...(choirConnection ? CHOIR_TOOLS : []),
  ];
  const advertisedTools = [
    ...baseTools,
    ...mcpTools,
    ...googleDriveTools,
    ...googleWorkspaceTools,
    ...(extraTools ?? []),
    ...(clientTools?.schemas ?? []),
  ];
  // Hiding the schema is the first half of the gate: a tool the model was
  // never shown is a tool it will not plan around. The second half is in
  // `runTools` below, because "not advertised" is not "not callable" — a
  // model can name a tool from memory.
  const activeTools = allowDocumentMutation
    ? advertisedTools
    : withoutDocumentMutatingTools(advertisedTools);
  // The model sees run_python alone. The calls its code makes come back
  // through runTurnTools and pass every gate.
  const pythonSpecs = pythonToolSpecs(activeTools);
  const pythonToolNames = new Set(pythonSpecs.map((spec) => spec.name));
  const modelTools = [RUN_PYTHON_SCHEMA];
  // Memory as it is now: for tools.read_memory, and for the summary each
  // compaction writes, which replaces the thread's first message.
  const memoryNow = async () =>
    (
      await buildMemoryTurn({
        db,
        userId,
        systemPrompt: "",
        include: true,
        projectId: memoryProjectId,
        sharedAudience: memorySharedAudience,
      })
    ).message?.content ?? null;
  const readMemory = async () => (await memoryNow()) ?? "No memory is enabled for this conversation.";

  // Extract system prompt; pass remaining turns to the adapter as
  // plain user/assistant messages.
  const rawMsgs = apiMessages as {
    role: string;
    content: string | LlmUserContent | null;
    turnContext?: TurnContextSection[];
  }[];
  const firstMsg = rawMsgs[0];
  const baseSystemPrompt =
    firstMsg?.role === "system" && typeof firstMsg.content === "string"
      ? firstMsg.content
      : "";
  const memory = await buildMemoryTurn({
    db,
    userId,
    systemPrompt: baseSystemPrompt
      ? `${baseSystemPrompt}\n\n${TURN_CONTEXT_PROMPT}`
      : TURN_CONTEXT_PROMPT,
    include: includeMemory,
    projectId: memoryProjectId,
    sharedAudience: memorySharedAudience,
  });
  // The system prompt is byte-identical for the life of a chat: the
  // surface's fixed text, how turn context works, and the memory policy.
  // Providers cache a prompt's prefix only while it is unchanged, and a
  // changed system prompt re-prefills the whole conversation. Everything that
  // varies from turn to turn is turn context (lib/llm/turnContext.ts), which
  // the runtime sends with the user's message only when it changed.
  const systemPrompt = memory.systemPrompt;
  const pythonSession = conversationId
    ? pythonSessionPromptSection(kernels.knownNames(conversationId))
    : null;
  const turnContext: TurnContextSection[] = [
    ...(firstMsg?.role === "system" && Array.isArray(firstMsg.turnContext)
      ? firstMsg.turnContext
      : []),
    ...(memory.audience ? [memory.audience] : []),
    // The user's skills, listed so a chat finds one unprompted.
    ...(workflowStore
      ? [{ key: "skills", text: skillsPromptSection(workflowStore, { workstation: !!workstation && !isGuest }) }]
      : []),
    // Code mode: the guide, fixed, and the tool index, which changes only
    // when the tool set does (a connector added, say), so only it is re-sent.
    { key: "code-mode", text: CODE_MODE_GUIDE },
    { key: "tool-index", text: pythonToolIndex(pythonSpecs) },
    ...(pythonSession ? [{ key: "python-session", text: pythonSession }] : []),
    ...(isGuest && kernelLauncher
      ? [{ key: "workstation", text: guestWorkstationPrompt(guestCode?.hostName ?? null, guestAllowed) }]
      : []),
    // Accepted inputs and the on-demand layer list, at the point of use.
    ...(workstation
      ? [{ key: "capabilities", text: workstationCapabilitiesSection() }]
      : []),
    // A voice turn: spoken answers (prompts.ts). A typed turn after one
    // withdraws it, because the section is no longer desired.
    ...voiceTurnContext(params.voice),
  ];
  const turns: LlmMessage[] = mergeConsecutiveUserTurns(rawMsgs
    .filter((m) => m.role !== "system")
    .map(
      (m): LlmMessage =>
        m.role === "assistant"
          ? {
              role: "assistant",
              content: typeof m.content === "string" ? m.content : "",
            }
          : { role: "user", content: m.content ?? "" },
    )
    // An assistant turn with no text (an error, a cancellation, or a client
    // that keeps prose in events) carries nothing for the model, and Anthropic
    // rejects the entire request over one empty text block. A user turn with
    // array content survives as long as one part carries text or an image —
    // the adapter decides later whether the image becomes a file part or its
    // fallback text.
    .filter((m) => {
      if (m.role === "assistant") return m.content.trim().length > 0;
      return typeof m.content === "string"
        ? m.content.trim().length > 0
        : m.content.some(
            (part) => part.type === "image" || part.text.trim().length > 0,
          );
    }));
  // The turn answers the newest user message; an answer that failed or was cut
  // off and came back with the retry is not part of what it continues from.
  const { messages: chatMessages, dropped } = endAtLastUser(turns);
  if (dropped > 0) {
    console.warn("[chat/stream] dropped assistant messages after the prompt", { dropped });
  }
  // A continuation resumes the paused answer where the runtime left it, so
  // what the person answered goes with the input that resumes it.
  if (params.continuesAnswer) chatMessages.splice(0, chatMessages.length, ...moveToolActivityToInput(chatMessages));
  // Before every real turn: see MemoryTurn for why it goes there.
  if (memory.message) chatMessages.unshift(memory.message);

  const events: AssistantEvent[] = [];
  // Side-model summaries of the turn's steps (stepSummaries.ts), when the
  // chat's provider has a summariser.
  let stepSummaries: StepSummariser | null = null;
  let reasoningBlocks = 0;
  // Unique across the turns that build one answer (a paused answer resumes
  // in a new run), so a summary finds only its own block.
  const reasoningPrefix = crypto.randomUUID().slice(0, 8);
  // One assistant turn produces at most one document_versions row per
  // edited doc. `runToolCalls` fires once per tool-call batch; the model
  // may emit multiple batches in a single turn, so this map persists
  // across batches to let subsequent edit_document calls overwrite the
  // turn's existing version instead of creating a new one.
  const turnEditState: TurnEditState = new Map();
  // Documents Python's `docs` has loaded this turn, so each shows as read once.
  const modelsRead = new Set<string>();
  // A conversation's kernel is keyed by its id; a turn without one gets its own.
  const turnKernelId = crypto.randomUUID();
  // The screenshot each run_python cell took last, by the cell's call id.
  const cellImages = new Map<string, ComputerImage>();
  // Suppress repeated full-document reads for the same document/version in
  // one assistant response. The guard is invalidated when edit_document
  // changes that document so a post-edit verification read can still happen.
  const turnReadState: TurnReadState = new Map();
  const courtlistenerTurnState: CourtlistenerTurnState = {
    casesByClusterId: new Map(),
  };
  let fullText = "";
  let iterText = "";
  let iterVisibleText = "";
  let iterReasoning = "";
  let visibleTailBuffer = "";
  let citationsOpenSeen = false;
  let streamingCitationsBuffer = "";
  let streamedCitationCount = 0;

  // Inline `<cite>` tags (citations.inline.ts): the server numbers the
  // markers and keeps every citation they issued across the turn's text
  // segments. Surfaces with their own builder (Word chat, tabular) keep the
  // trailing block and get no inline processing.
  const inlineCitations = buildCitations
    ? null
    : new InlineCitationStream(
        (label) =>
          Object.prototype.hasOwnProperty.call(docIndex, label) || docStore.has(label),
      );
  const inlineParsed: ParsedCitation[] = [];

  const buildCitationData = (c: ParsedCitation) =>
    createCitation(
      c,
      docIndex,
      courtlistenerTurnState.casesByClusterId,
      docStore,
      (url) => getWebSnapshot(url)?.title?.trim() || null,
    );

  const emitCitationStreamSnapshot = (
    status: "started" | "partial",
    citations: unknown[],
  ) => {
    if (buildCitations) return;
    write(
      `data: ${JSON.stringify({ type: "citations", status, citations })}\n\n`,
    );
  };

  const streamHiddenCitationContent = (delta: string) => {
    // A block is ignored once tags have issued markers: its refs would collide.
    if (buildCitations || !delta || inlineParsed.length) return;
    streamingCitationsBuffer += delta;
    const partial = parsePartialCitationObjects(streamingCitationsBuffer);
    if (partial.length <= streamedCitationCount) return;
    streamedCitationCount = partial.length;
    emitCitationStreamSnapshot("partial", partial.map(buildCitationData));
  };

  // Visible text goes through the inline-tag pass: markers replace the tags
  // and the citations they name reach the client before the marker does.
  const showVisible = (text: string, emit = true) => {
    const result = inlineCitations ? inlineCitations.push(text) : { text, citations: [] };
    emitInline(result, emit);
  };

  const emitInline = (
    result: { text: string; citations: ParsedCitation[] },
    emit: boolean,
  ) => {
    if (result.citations.length) {
      inlineParsed.push(...result.citations);
      if (emit) emitCitationStreamSnapshot("partial", inlineParsed.map(buildCitationData));
    }
    if (!result.text) return;
    iterVisibleText += result.text;
    if (emit) {
      write(
        `data: ${JSON.stringify({ type: "content_delta", text: result.text })}\n\n`,
      );
    }
  };

  const streamVisibleContent = (delta: string) => {
    if (!delta) return;
    if (citationsOpenSeen) {
      streamHiddenCitationContent(delta);
      return;
    }

    const combined = visibleTailBuffer + delta;
    const markerIdx = combined.indexOf(CITATIONS_OPEN_TAG);
    if (markerIdx >= 0) {
      const visible = combined.slice(0, markerIdx);
      if (visible) showVisible(visible);
      if (inlineCitations) emitInline(inlineCitations.end(), true);
      visibleTailBuffer = "";
      citationsOpenSeen = true;
      streamingCitationsBuffer = "";
      streamedCitationCount = 0;
      if (!inlineParsed.length) emitCitationStreamSnapshot("started", []);
      streamHiddenCitationContent(
        combined.slice(markerIdx + CITATIONS_OPEN_TAG.length),
      );
      return;
    }

    const keep = Math.min(CITATIONS_OPEN_TAG.length - 1, combined.length);
    const visible = combined.slice(0, combined.length - keep);
    visibleTailBuffer = combined.slice(combined.length - keep);
    if (visible) showVisible(visible);
  };

  const flushVisibleTail = (opts: { emit?: boolean } = {}) => {
    const emit = opts.emit ?? true;
    if (!citationsOpenSeen && visibleTailBuffer) {
      showVisible(visibleTailBuffer, emit);
    }
    visibleTailBuffer = "";
    // The segment is over: held text is released, an open tag is dropped.
    if (!citationsOpenSeen && inlineCitations) emitInline(inlineCitations.end(), emit);
  };

  const flushText = (opts: { emit?: boolean } = {}) => {
    if (!iterText) return;
    fullText += iterText;
    flushVisibleTail(opts);
    if (iterVisibleText) {
      events.push({ type: "content", text: iterVisibleText });
    }
    iterText = "";
    iterVisibleText = "";
    visibleTailBuffer = "";
    citationsOpenSeen = false;
    streamingCitationsBuffer = "";
    streamedCitationCount = 0;
  };

  const flushPartialTurn = (opts: { emit?: boolean } = {}) => {
    flushText(opts);
    if (iterReasoning) {
      events.push({ type: "reasoning", text: iterReasoning });
      iterReasoning = "";
    }
  };
  // A turn that failed or was stopped leaves no work running: the stored
  // transcript must not show a subagent or a cell spinning forever.
  const settleUnfinished = () => {
    for (const event of events) {
      if (event.type === "subagent" && event.status === "running") event.status = "stopped";
      else if (event.type === "code_cell" && event.status === "running") event.status = "failed";
      else if (event.type === "code_approval" && event.status === "waiting") event.status = "expired";
    }
  };

  // Auto Mode bookkeeping for the whole turn: the intent every classifier
  // call is judged against, and the tool names already attempted — allowed or
  // denied — so a refused call cannot be laundered through a second,
  // differently-named one.
  const autoModeIntent = autoMode ? (params.autoModeIntent ?? lastUserIntent(apiMessages)) : "";
  const priorToolNames: string[] = [];
  // The user's chosen judge for Auto Mode tool calls, read once per turn;
  // null keeps the on-route classifier.
  const autoModeDecisionModel = autoMode
    ? await getAutoModeDecisionModel(db, userId).catch(() => null)
    : null;
  if (autoMode) {
    devLog("[chat/stream] auto mode turn", {
      userId,
      conversationId: conversationId ?? null,
    });
  }

  // Work in progress is not a hang. The run's idle deadline (lib/streamRuns)
  // stops a turn that sends nothing for five minutes, but a tool, a Python
  // cell, a subagent or a wait for the thread's starter can run far longer
  // without a frame. While any of those is under way, a keep-alive comment
  // goes out every 30 s; each has its own time limit, and the run's lifetime
  // remains the backstop.
  let toolsInFlight = 0;
  const working = () =>
    toolsInFlight > 0 ||
    events.some(
      (event) =>
        (event.type === "subagent" && event.status === "running") ||
        (event.type === "code_cell" && event.status === "running") ||
        (event.type === "code_approval" && event.status === "waiting"),
    );
  let endGuestTurn: (() => Promise<void>) | null = null;
  const keepAlive = setInterval(() => {
    if (working()) unsafeWrite(": working\n\n");
  }, KEEP_ALIVE_MS);
  keepAlive.unref?.();

  let turnUsage: StreamChatResult["usage"];
  // The turn stopped to ask the user (ask_inputs, a publish card, a secret).
  let waitingOnUser = false;
  try {
    throwIfAborted(signal);
    // No workstation, no turn. resolveWorkstation says why when it knows
    // (the pool is full, the VM is resetting or could not be reached).
    if (!kernelLauncher) {
      throw new UserFacingError(
        !workstationOwner
          ? WORKSTATION_GONE_MESSAGE
          : isGuest && !guestCode
            ? GUEST_WORKSTATION_UNREACHABLE_MESSAGE
            : workstationProvisioning.failure?.message ?? NO_WORKSTATION_MESSAGE,
      );
    }
    // A guest working in the host's VM could read anything lent to it: the
    // vault revokes the VM's leases now, lends it nothing until this turn
    // finishes, and keeps them paused until the host allows them again. If
    // the vault cannot confirm that, the turn does not run (a user-facing
    // error, below).
    if (isGuest && workstation?.vm) endGuestTurn = await startGuestTurn(workstation.vm);
    // Single request-time choke point for every runLLMStream caller (chat,
    // project chat, Word chat, tabular): router-prefixed models must be in the
    // user's saved selection.
    //
    // This lives INSIDE the try because it touches the database. Above it, a
    // read failure escaped as a bare rejection — before any error event was
    // pushed and before AssistantStreamError could carry the partial turn — so
    // the SSE client saw the socket end with no explanation. Inside, a blip
    // takes the same path as any other mid-stream failure.
    //
    // "throw" (not silent fallback) because `model` here is what the caller
    // asked for in THIS request. Stored task models are validated by their
    // route before they arrive here, but this guard keeps every caller safe.
    const requestedModel = resolveModel(model, "");
    if (!requestedModel) {
      throw new UserFacingError(
        model
          ? `Model "${model}" is not available. Select another model.`
          : "Select a model before sending a message.",
      );
    }
    const selectedModel = await resolveRequestedModel(
      requestedModel,
      "",
      userId,
      db,
      "throw",
    );
    // Strict private mode (lib/privateMode): this resolution is the one
    // request-time choke point shared by every streaming surface (chat,
    // project chat, Word chat, tabular), so the lane check belongs here —
    // after the user's saved selection is applied, before any provider or
    // stored BYOK key can be spent. No-op outside strict mode.
    assertModelAllowed(selectedModel);
    const summariser = summariserFor(selectedModel);
    if (summariser) {
      stepSummaries = new StepSummariser({
        model: summariser,
        request: requestText(chatMessages),
        write,
        ...(apiKeys ? { apiKeys } : {}),
      });
    }
    // Writes from concurrent subagents take turns, so edits to one document
    // build on each other's versions instead of racing (the parent's own
    // writes already run their round in order).
    let writeQueue: Promise<unknown> = Promise.resolve();
    const inWriteOrder = <T,>(run: () => Promise<T>): Promise<T> => {
      const next = writeQueue.then(run, run);
      writeQueue = next.catch(() => undefined);
      return next;
    };

    /**
     * Runs one batch of this turn's tool calls: the parent's own, or a
     * subagent's (scope "child"). A child's calls pass the same guardrails
     * and share the turn's edit and read state. Only what it produced for the
     * user (edits, new or copied documents, applied workflows, connector
     * calls) reaches the parent's stream and record; its lookups are in its
     * own transcript.
     */
    /**
     * Every batch's results, as the model will read them: a result from a
     * tool that carries outside text (web, workstation, documents,
     * connectors, scripts) and reads like instructions to an AI gets a
     * notice after it (lib/guardrails/injection.ts). Inner calls of a
     * script are not flagged one by one; the script's own result is.
     */
    const runTurnTools = async (
      calls: NormalizedToolCall[],
      scope: "parent" | "child",
    ): Promise<NormalizedToolResult[]> => {
      toolsInFlight += 1;
      let results: NormalizedToolResult[];
      try {
        results = await runTurnToolsInOrder(calls, scope);
      } finally {
        toolsInFlight -= 1;
      }
      const nameOf = new Map(calls.map((call) => [call.id, call.name]));
      return results.map((result) => {
        const name = nameOf.get(result.tool_use_id);
        if (!name || !carriesExternalContent(name)) return result;
        const signals = injectionSignals(resultText(result.content));
        if (signals.length === 0) return result;
        console.info("[guardrails] injection flag", { tool: name, signals, scope });
        return { ...result, content: `${result.content}\n\n${injectionNotice(name, signals)}` };
      });
    };
    const runTurnToolsInOrder = async (
      calls: NormalizedToolCall[],
      scope: "parent" | "child",
    ): Promise<NormalizedToolResult[]> => {
      if (calls.some((call) => call.name === RUN_PYTHON_TOOL)) {
        // Cells run in the model's call order with the calls around them,
        // and outside the write queue: their own writes queue there.
        const results: NormalizedToolResult[] = [];
        let pending: NormalizedToolCall[] = [];
        for (const call of calls) {
          if (call.name !== RUN_PYTHON_TOOL) {
            pending.push(call);
            continue;
          }
          if (pending.length) results.push(...(await runTurnToolsInOrder(pending, scope)));
          pending = [];
          const content = await runPythonCall(call, scope);
          const image = cellImages.get(call.id);
          cellImages.delete(call.id);
          results.push({ tool_use_id: call.id, content, ...(image ? { images: [image] } : {}) });
        }
        if (pending.length) results.push(...(await runTurnToolsInOrder(pending, scope)));
        return results;
      }
      if (scope === "child" && !calls.every((call) => isParallelSafeTool(call.name))) {
        return inWriteOrder(() => runTurnToolsNow(calls, scope));
      }
      return runTurnToolsNow(calls, scope);
    };
    /**
     * A guest's code in the host's workstation: the first cell in a turn
     * waits for the host to allow it, unless the host already allowed this
     * guest for the thread. Returns why it may not run, or null when it may.
     */
    const workstationGate = isGuest && guestCode
      ? async (callId: string, summary: string): Promise<string | null> => {
          if (guestAllowed) return null;
          const approval: CodeApprovalEvent = {
            type: "code_approval",
            call_id: callId,
            status: "waiting",
            host_name: guestCode.hostName,
            summary: capText(summary, MAX_APPROVAL_SUMMARY_CHARS),
          };
          flushText();
          events.push(approval);
          write(`data: ${JSON.stringify(approval)}\n\n`);
          let outcome: Awaited<ReturnType<GuestCodeApproval["request"]>>;
          try {
            outcome = await guestCode.request(summary, signal);
          } catch (error) {
            if (isAbortError(error) || signal?.aborted) throw error;
            console.error("[workstation] approval request failed", safeError(error));
            outcome = "expired";
          }
          const allowed = outcome === "once" || outcome === "thread";
          approval.status = allowed ? "allowed" : outcome === "denied" ? "denied" : "expired";
          write(`data: ${JSON.stringify(approval)}\n\n`);
          if (allowed) {
            guestAllowed = true;
            return null;
          }
          const host = guestCode.hostName ?? "The person who started this thread";
          return outcome === "denied"
            ? `${host} did not allow running code in their workstation. Do not try again in this message; answer without it, or tell the user to ask them.`
            : `${host} did not answer the request to run code in their workstation. Do not try again in this message; answer without it, or tell the user to ask them.`;
        }
      : undefined;
    /**
     * Python's `docs` (goals/mission-14-document-model.md): the list of
     * documents this turn can read, and one document as the common reading
     * model. A load is a read, so it shows in the transcript like one.
     */
    /** `callId` names the step: `<cell call_id>.docs` for a read through `docs`. */
    const allowAccountDocAccess =
      params.allowAccountDocAccess ??
      (!isGuest && !memorySharedAudience && !projectId);
    let accountDocsLoading: Promise<void> | null = null;
    const ensureAccountDocs = async () => {
      if (!allowAccountDocAccess) return;
      accountDocsLoading ??= expandAccountDocContext(
        db,
        { id: userId, email: userEmail },
        docStore,
        docIndex,
      );
      await accountDocsLoading;
    };
    const documentsRequest = async (data: Record<string, unknown>, callId?: string): Promise<HostReply> => {
      if (data.op === "list") {
        await ensureAccountDocs();
        const documents = [...docStore.entries()]
          .filter(([, info]) => info.inline_text === undefined)
          .map(([docId, info]) => ({
            doc_id: docId,
            filename: info.filename,
            file_type: info.file_type ?? null,
            version_id: docIndex?.[docId]?.version_id ?? null,
            ...(info.workspace_path ? { path: info.workspace_path } : {}),
          }));
        return { ok: true, content: JSON.stringify(documents) };
      }
      if (data.op !== "load" || typeof data.doc_id !== "string") {
        return { ok: false, error: "documents requests are list, or load with a doc_id" };
      }
      let docLabel = resolveDocLabel(data.doc_id, docStore, docIndex);
      if (!docLabel && allowAccountDocAccess) {
        await ensureAccountDocs();
        docLabel = resolveDocLabel(data.doc_id, docStore, docIndex);
      }
      docLabel ??= data.doc_id;
      const loaded = await documentModelFor({ docLabel, docStore, docIndex, db });
      if (!loaded.ok) return { ok: false, error: loaded.error };
      const readKey = `${docLabel}@${loaded.versionId ?? ""}`;
      if (!modelsRead.has(readKey)) {
        modelsRead.add(readKey);
        const read: AssistantEvent = {
          type: "doc_read",
          ...(callId ? { call_id: callId } : {}),
          filename: loaded.filename,
          document_id: loaded.readIdentity?.documentId ?? docIndex?.[docLabel]?.document_id,
          version_id: loaded.versionId,
          version_number: loaded.readIdentity?.versionNumber ?? docIndex?.[docLabel]?.version_number ?? null,
        } as AssistantEvent;
        flushText();
        events.push(read);
        write(`data: ${JSON.stringify(read)}\n\n`);
      }
      return {
        ok: true,
        content: JSON.stringify({
          doc_id: docLabel,
          filename: loaded.filename,
          version_id: loaded.versionId,
          ...loaded.model,
        }),
      };
    };
    /**
     * Runs one `run_python` cell, in the conversation's kernel or a
     * subagent's own. Each `await tools.x(...)` the cell makes is an
     * ordinary call in this turn: same guardrails, same mutation gate, same
     * events, with writes taking turns. A question for the user (ask_inputs,
     * a connector approval) ends the cell with UserQuestionPending and then
     * pauses the turn; the kernel keeps its variables for the answer in the
     * next message.
     */
    const runPythonCall = async (
      call: NormalizedToolCall,
      scope: "parent" | "child",
      /** A subagent's own kernel and functions; the conversation's by default. */
      child?: { key: string; tools: KernelToolSpec[] },
    ): Promise<string> => {
      if ((scope === "child") !== !!child) {
        return JSON.stringify({ error: `Tool '${RUN_PYTHON_TOOL}' is not available.` });
      }
      const code = typeof call.input.code === "string" ? call.input.code : "";
      if (!code.trim()) return JSON.stringify({ error: "code is empty" });
      const refusal = workstationGate ? await workstationGate(call.id, code) : null;
      if (refusal) return `[error]\n${refusal}`;
      const key = child?.key ?? conversationId ?? `turn-${turnKernelId}`;
      const specs = child?.tools ?? pythonSpecs;
      const names = child ? new Set(specs.map((spec) => spec.name)) : pythonToolNames;
      if (call.input.reset === true) kernels.discard(key);
      if (workstation) await snapshotOncePerTurn(turnEditState, workstation.snapshot);
      // Workspace documents and skills: once per turn, in the user's own
      // Choir computer when linked, else the legacy workstation (~/mike).
      const sync = choirConnection && !isGuest
        ? await syncWorkspaceToChoirOncePerTurn(
            turnEditState,
            db,
            { id: userId, email: userEmail },
            choirConnection,
          )
        : workstation && !isGuest
          ? await syncWorkspaceOncePerTurn(turnEditState, db, { id: userId, email: userEmail }, workstation)
          : null;
      let session;
      try {
        session = await kernels.acquire(key, kernelLauncher, specs);
      } catch (error) {
        console.error("[code-mode] kernel unavailable", safeError(error));
        return "[error]\nThe Python workstation is unavailable right now, so no tool can run. Tell the user their workstation could not be reached and that they can try again in a minute.";
      }
      // The cell's line in the chat: shown as it starts, updated when it ends.
      const summary = cellSummary(code, call.input.summary);
      const cellEvent: CodeCellEvent = {
        type: "code_cell",
        call_id: call.id,
        code: capText(code, MAX_CELL_EVENT_CHARS),
        status: "running",
        ...(summary ? { summary } : {}),
      };
      // A subagent's cells are its own work, shown in its transcript.
      const showCell = scope === "parent";
      if (showCell) {
        flushText();
        events.push(cellEvent);
        write(`data: ${JSON.stringify(cellEvent)}\n\n`);
      }
      let seq = 0;
      let stopTurn: unknown = null;
      const onHostRequest = async (data: Record<string, unknown>): Promise<HostReply> => {
        if (stopTurn) return { ok: false, error: "the turn is ending" };
        if (data.type === "documents") return documentsRequest(data, `${call.id}.docs`);
        const name = typeof data.name === "string" ? data.name : "";
        if (data.type !== "tool" || !names.has(name)) {
          return { ok: false, error: `No tool named '${name}'.` };
        }
        const args = data.args && typeof data.args === "object" && !Array.isArray(data.args)
          ? (data.args as Record<string, unknown>)
          : {};
        // Answered by the turn itself, not the dispatcher: memory as it is
        // now, and a subagent started from this cell's call (the runtime's).
        if (name === "read_memory") {
          try {
            return { ok: true, content: await readMemory() };
          } catch (error) {
            console.error("[code-mode] read_memory failed", safeError(error));
            return { ok: false, error: "memory could not be read" };
          }
        }
        if (name === "history_search" || name === "history_read") {
          if (!call.history) return { ok: false, error: "This conversation's history is not available here." };
          const reply = await (name === "history_search" ? call.history.search(args) : call.history.read(args));
          return reply.isError ? { ok: false, error: reply.content } : { ok: true, content: reply.content };
        }
        if (AGENT_TOOL_NAMES.has(name)) {
          const agents = call.agents;
          const op = !agents
            ? undefined
            : name === "list_agents"
              ? () => agents.list()
              : name === "message_agent"
                ? () => agents.send(args)
                : name === "agent_inbox"
                  ? agents.inbox && (() => agents.inbox!(args))
                  : agents.stop && (() => agents.stop!(args));
          if (!op) return { ok: false, error: "Background subagents are not available here." };
          const reply = await op();
          return reply.isError ? { ok: false, error: reply.content } : { ok: true, content: reply.content };
        }
        if (name === "delegate") {
          if (!call.delegate) return { ok: false, error: "Delegation is not available here." };
          const report = await call.delegate(args);
          return report.isError ? { ok: false, error: report.content } : { ok: true, content: report.content };
        }
        const inner: NormalizedToolCall = { id: `${call.id}.${++seq}`, name, input: args };
        const run = () => runTurnToolsNow([inner], scope);
        try {
          const [answer] = isParallelSafeTool(name) ? await run() : await inWriteOrder(run);
          // A screenshot reaches the model as an image on this cell's
          // result, never through the kernel; the cell's last one wins.
          const shot = name === "computer_observe" ? takeComputerScreenshot(inner.id) : null;
          if (shot && scope === "parent") cellImages.set(call.id, shot);
          return { ok: true, content: answer?.content ?? JSON.stringify({ error: `${name} returned nothing` }) };
        } catch (error) {
          if (isAskInputsPause(error)) {
            stopTurn = error;
            return { paused: true, message: "The user has been asked; their answer arrives in the next message." };
          }
          if (isAbortError(error)) {
            stopTurn = error;
            return { ok: false, error: "the turn was cancelled" };
          }
          console.error("[code-mode] tool call failed", { tool: name, ...safeError(error) });
          return { ok: false, error: "the tool call failed" };
        }
      };
      const timeoutSeconds = Number(call.input.timeout_seconds);
      const outcome = await session.execute(code, {
        timeoutMs: Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
          ? Math.min(timeoutSeconds * 1000, MAX_CELL_TIMEOUT_MS)
          : DEFAULT_CELL_TIMEOUT_MS,
        onHostRequest,
        signal,
      });
      console.info("[code-mode] cell", {
        status: outcome.status,
        tool_calls: outcome.hostRequests,
        duration_ms: outcome.durationMs,
        timed_out: outcome.timedOut,
        kernel_lost: outcome.kernelLost,
      });
      if (!outcome.kernelLost && !child) void kernels.afterCell(key, kernelLauncher);
      const content = sync && !sync.ok
        ? `[note] Your documents and skills could not all be brought up to date in ~/mike and ~/skills this turn; what is there may be out of date.\n${cellResultContent(outcome)}`
        : cellResultContent(outcome);
      // A cell that stopped to ask the user ended as designed: its line shows
      // what it printed, not the UserQuestionPending traceback.
      const asked = isAskInputsPause(stopTurn) && outcome.error?.ename === "UserQuestionPending";
      Object.assign(cellEvent, {
        status: outcome.status === "ok" || asked ? "ok" : "failed",
        output: capText(asked ? cellResultContent({ ...outcome, error: null }) : content, MAX_CELL_EVENT_CHARS),
        tool_calls: outcome.hostRequests,
        duration_ms: outcome.durationMs,
      } satisfies Partial<CodeCellEvent>);
      if (showCell) {
        write(`data: ${JSON.stringify(cellEvent)}\n\n`);
        stepSummaries?.cell(cellEvent);
      }
      if (stopTurn) throw stopTurn;
      return content;
    };
    const runTurnToolsNow = async (
      calls: NormalizedToolCall[],
      scope: "parent" | "child",
    ): Promise<{ tool_use_id: string; content: string }[]> => {
      const record = (...added: AssistantEvent[]) => {
        for (const event of added) {
          if (scope === "parent" || SURFACED_CHILD_EVENTS.has(event.type)) {
            events.push(event);
          }
        }
      };
      const emit =
        scope === "parent"
          ? write
          : (chunk: string) => {
              if (isSurfacedChildFrame(chunk)) write(chunk);
            };
      throwIfAborted(signal);
      // Emit any text the model produced before this tool turn so the
      // UI sees it before the tool results stream in.
      flushText();

      // Client-executed tools (Word add-in) round-trip through the SSE
      // stream and never enter the server dispatcher. They run before the
      // server batch and sequentially among themselves: each call mutates
      // or reads the live document, so order is part of their semantics.
      const clientResultByCallId = new Map<string, string>();
      // Results for calls the Auto Mode guardrails refuse or answer
      // themselves. Keyed by tool_call_id and merged into the batch's
      // results below, so every tool_use the model sent gets an answer.
      const guardrailResultByCallId = new Map<string, string>();

      // Auto Mode: judge every call before it can reach the dispatcher, and
      // return the refusal as a tool RESULT the model can read and react
      // to — a throw here would end the turn.
      //   Tier 1 — reads; always allowed.
      //   Tier 2 — document writes; allowed only where the caller may
      //            mutate documents AND the arguments stay inside this
      //            turn's container.
      //   Tier 3 — connector writes, anything with external egress, and
      //            every unknown tool; allowed only when the on-route
      //            classifier says so, judged against the user's own words
      //            and the tools already tried.
      // A model-emitted ask_inputs call is answered here deterministically:
      // Auto Mode has nobody to pause for.
      const applyAutoModeGuardrails = async (
        call: NormalizedToolCall,
        history: string[],
      ): Promise<string | null> => {
        const denied = (reason: string) =>
          JSON.stringify({
            error: `Auto Mode guardrail denied ${call.name}: ${reason}`,
          });

        if (call.name === "ask_inputs") {
          const answered = autoAnswerAskInputs(call.input);
          const { responses } = answered;
          if (!answered.ok) {
            return JSON.stringify({
              ok: false,
              error: answered.error,
              ...(responses.length
                ? {
                    responses,
                    message:
                      "Auto Mode rejected the approval items: nothing was approved. Do not retry the approvals.",
                  }
                : {}),
            });
          }
          const { event } = answered;
          // Mirror the dispatcher: a call with nothing to ask is no
          // question, so it leaves no event behind.
          if (event.items.length > 0) {
            emit(`data: ${JSON.stringify(event)}\n\n`);
            record(event);
            const answerEvent: AssistantEvent = {
              type: "ask_inputs_response",
              // The assistant row this turn becomes is reserved by the
              // route, not known here; the pairing that matters in the
              // transcript is ask_event_id.
              assistant_message_id: "",
              ask_event_id: event.event_id,
              responses,
            };
            emit(`data: ${JSON.stringify(answerEvent)}\n\n`);
            record(answerEvent);
          }
          const approvalDenied = responses.some(
            (response) =>
              response.kind === "approval" && response.decision === "reject",
          );
          return JSON.stringify({
            ok: true,
            auto_answered: true,
            responses,
            message: approvalDenied
              ? "Auto Mode answered these itself and rejected the approval items: nothing was approved. Do not ask again or retry the approvals."
              : "Auto Mode answered these itself — no user is present. Continue with the answers above and do not ask again.",
          });
        }

        const tier = tierForTool(call.name);
        if (tier === 1) return null;
        if (tier === 2) {
          if (!allowDocumentMutation) {
            return denied(
              "this conversation does not allow changing documents",
            );
          }
          if (!inScopeForContainer(call.input, projectId ?? null)) {
            return denied(
              "the call targets a container outside this conversation",
            );
          }
          return null;
        }

        let verdict: Awaited<ReturnType<typeof classifyToolCall>>;
        try {
          verdict = await classifyToolCall({
            decisionModel: autoModeDecisionModel,
            userIntent: autoModeIntent,
            ...(params.autoModeDelegatedWork ? { delegatedWork: params.autoModeDelegatedWork } : {}),
            toolName: call.name,
            toolArgs: call.input,
            history,
            model: selectedModel,
            apiKeys,
          });
        } catch {
          // `classifyToolCall` fails closed by contract; this catch is the
          // second belt, because a throw here would end the whole turn.
          verdict = { verdict: "deny", reason: "classifier unavailable", tier: 3 };
        }
        // The decision log: tool, outcome and which risks fired, never the
        // arguments or a model-written reason (either may hold the secret
        // the gate just stopped).
        console.info("[auto-mode] gate", {
          tool: call.name,
          verdict: verdict.verdict,
          tier: verdict.tier,
          ...(verdict.gate ?? { model: autoModeDecisionModel ? "unavailable" : "on-route classifier" }),
        });
        if (verdict.verdict === "allow") return null;
        return denied(verdict.reason || "the classifier did not allow it");
      };

      // Enforcement, not just omission: a document-writing call from a
      // caller who may not write is dropped before dispatch, on the server
      // side and the client side alike. It falls through to the
      // "Tool 'x' is not available." answer below, which every tool_use
      // without a result already gets, so the model is told plainly rather
      // than left waiting on a call that silently did nothing.
      //
      // The same holds for the sender's personal connectors and computer in a
      // shared or guest turn: the call never reaches a gate, classifier or
      // the dispatcher, and the model reads the ordinary "not available".
      const canDeliverToThread =
        scope === "parent" &&
        includeAskInputs &&
        !autoMode &&
        !personalToolsFenced &&
        agentThreadsEnabled();
      const reachableCalls = calls.filter(
        (c) =>
          !(personalToolsFenced && isPersonalTool(c.name)) &&
          !(c.name === DELIVER_TO_THREAD_TOOL_NAME && !canDeliverToThread),
      );
      let permittedCalls: NormalizedToolCall[];
      if (autoMode) {
        // Every call in the round is judged at once: the gate runs before
        // each Tier 3 call, so a round of searches waits for the slowest
        // verdict, not the sum. Each call still sees the tools before it.
        const before = [...priorToolNames];
        const refusals = await Promise.all(
          reachableCalls.map((call, index) =>
            applyAutoModeGuardrails(call, [
              ...before,
              ...reachableCalls.slice(0, index).map((earlier) => earlier.name),
            ]),
          ),
        );
        permittedCalls = [];
        reachableCalls.forEach((call, index) => {
          const refusal = refusals[index];
          if (refusal === null) permittedCalls.push(call);
          else guardrailResultByCallId.set(call.id, refusal);
          priorToolNames.push(call.name);
        });
      } else {
        permittedCalls = allowDocumentMutation
          ? reachableCalls
          : reachableCalls.filter((c) => !isDocumentMutatingTool(c.name));
      }
      const serverCalls = clientTools
        ? permittedCalls.filter((c) => !clientTools.owns(c.name))
        : permittedCalls;
      if (clientTools) {
        for (const call of permittedCalls) {
          if (!clientTools.owns(call.name)) continue;
          const { content, events: clientEvents } =
            await clientTools.execute(call);
          clientResultByCallId.set(call.id, content);
          record(...clientEvents);
          throwIfAborted(signal);
        }
      }

      const toolCalls: ToolCall[] = serverCalls.map((c) => ({
        id: c.id,
        function: {
          name: c.name,
          arguments: JSON.stringify(c.input),
        },
      }));
      const {
        toolResults,
        docsRead,
        docsFound,
        docsCreated,
        docsReplicated,
        workflowsApplied,
        docsEdited,
        mediaEvents = [],
        askInputsEvents,
        courtlistenerEvents,
        caseCitationEvents,
        mcpEvents,
        memoryUpdates = [],
        webEvents = [],
      } = await runToolCalls(
        toolCalls,
        docStore,
        userId,
        db,
        emit,
        workflowStore,
        tabularStore,
        docIndex,
        turnEditState,
        turnReadState,
        projectId,
        courtlistenerTurnState,
        apiKeys,
        nonce,
        // A child cannot pause for the user, so an approval-gated
        // connector call is refused rather than turned into a question.
        {
          connectorApprovals:
            scope === "parent" && connectorApprovals && includeAskInputs,
          userEmail,
          model,
          workstation,
          choirConnection,
          workspaceOwned: !!workstation && !isGuest,
          chatId: conversationId ?? null,
          // Memory is the person's: a delegated subagent does not change it.
          memoryEdit: scope === "parent" ? memoryEditTarget : null,
          signal,
          allowAccountDocAccess,
          ensureAccountDocs,
          deliverToThreadStandingDisabled: !canDeliverToThread,
        },
      );
      throwIfAborted(signal);
      for (const r of docsRead) {
        record({
          type: "doc_read",
          ...callIdOf(r),
          filename: r.filename,
          document_id: r.document_id,
          version_id: r.version_id,
          version_number: r.version_number,
        });
      }
      for (const f of docsFound) {
        record({
          type: "doc_find",
          ...callIdOf(f),
          filename: f.filename,
          document_id: f.document_id,
          version_id: f.version_id,
          version_number: f.version_number,
          query: f.query,
          total_matches: f.total_matches,
        });
      }
      for (const dl of docsCreated) {
        record({
          type: "doc_created",
          ...callIdOf(dl),
          filename: dl.filename,
          download_url: dl.download_url,
          document_id: dl.document_id,
          version_id: dl.version_id,
          version_number: dl.version_number ?? null,
        });
      }
      for (const event of mediaEvents) {
        record(event);
      }
      for (const r of docsReplicated) {
        record({
          type: "doc_replicated",
          ...callIdOf(r),
          filename: r.filename,
          count: r.count,
          copies: r.copies,
        });
      }
      for (const wf of workflowsApplied) {
        record({
          type: "workflow_applied",
          ...callIdOf(wf),
          workflow_id: wf.workflow_id,
          title: wf.title,
          ...(wf.action ? { action: wf.action, version_number: wf.version_number } : {}),
        });
      }
      for (const update of memoryUpdates) {
        record(update);
      }
      for (const e of docsEdited) {
        record({
          type: "doc_edited",
          ...callIdOf(e),
          filename: e.filename,
          document_id: e.document_id,
          version_id: e.version_id,
          version_number: e.version_number,
          download_url: e.download_url,
          annotations: e.annotations,
        });
      }
      for (const askInputsEvent of askInputsEvents) {
        emit(`data: ${JSON.stringify(askInputsEvent)}\n\n`);
        record(askInputsEvent);
      }
      for (const event of courtlistenerEvents) {
        record(event);
      }
      for (const event of mcpEvents) {
        record(event);
      }
      for (const event of webEvents) {
        record(event);
      }
      for (const event of caseCitationEvents) {
        record(event);
      }

      // Auto Mode never pauses for input. The events above still stream and
      // persist (a connector approval can be answered from the transcript
      // later), but the turn continues toward the model's summary; a pause
      // would park the run on a user who is not there.
      if (askInputsEvents.length > 0 && !autoMode) {
        throw new AssistantStreamAskInputsPause();
      }

      // Index alignment would break if any tool branch skips its
      // push (unhandled tool name, disabled store, guard failure).
      // Each tool_result already carries its tool_call_id, so key off
      // that directly — and fall back to an error result for any
      // tool_use that didn't produce one, so Claude's next request
      // has a tool_result for every tool_use it sent.
      const resultByCallId = new Map<string, string>(clientResultByCallId);
      for (const [callId, content] of guardrailResultByCallId) {
        resultByCallId.set(callId, content);
      }
      for (const r of toolResults) {
        const row = r as {
          tool_call_id: string;
          content?: unknown;
        };
        resultByCallId.set(row.tool_call_id, String(row.content ?? ""));
      }
      // Answer every tool_use the model sent — client and server alike —
      // in the model's original call order.
      return calls.map((c) => ({
        tool_use_id: c.id,
        content:
          resultByCallId.get(c.id) ??
          JSON.stringify({
            error: `Tool '${c.name}' is not available.`,
          }),
      }));
    };

    let delegation: Awaited<ReturnType<typeof createSubagentHost>> | null = null;
    if (params.includeSubagents) {
      try {
        delegation = await createSubagentHost({
          db,
          userId,
          apiKeys,
          chatModel: selectedModel,
          reasoning: params.reasoning ?? "high",
          docIndex,
          offeredTools: activeTools as OpenAIToolSchema[],
          runPython: (call, kernel) => runPythonCall(call, "child", kernel),
          discardKernel: (key) => kernels.discard(key),
          write,
          events,
          ...(backgroundAgents ? { background: true, childAgentTools: CHILD_AGENT_TOOLS as OpenAIToolSchema[] } : {}),
        });
      } catch (error) {
        // Delegation is an extra; the turn runs without it.
        console.error("[subagents] could not offer delegation", safeError(error));
      }
    }
    // The person's `/autocompact` threshold for this model; unset (or
    // unreadable) leaves the runtime's default.
    let autocompactTokens: number | undefined;
    try {
      autocompactTokens = await getAutocompactTokensFor(db, userId, selectedModel);
    } catch {
      autocompactTokens = undefined;
    }
    turnUsage = (await streamChatWithTools({
      model: selectedModel,
      ...(autocompactTokens ? { autocompactTokens } : {}),
      systemPrompt,
      // The subagent list names the chat's model, which can change mid-chat,
      // so it is turn context like the rest.
      turnContext: delegation
        ? [...turnContext, { key: "subagents", text: delegation.promptSection }]
        : turnContext,
      subagents: delegation?.host,
      messages: chatMessages,
      tools: modelTools as OpenAIToolSchema[],
      // Keep in step with DEFAULT_MAX_ROUNDS in llm/pi/runtime.mts. A literal,
      // not an import: tests mock the "../llm" barrel, and the runtime is an
      // ESM module loaded only on demand.
      maxIterations: params.maxIterations ?? 1_000,
      apiKeys,
      reasoning: params.reasoning ?? "high",
      abortSignal: signal,
      conversationId,
      turn: params.turn,
      ...(params.continuesAnswer ? { continuesAnswer: params.continuesAnswer } : {}),
      durableTurn: params.durableTurn,
      memoryMessage: memory.message ?? undefined,
      ...(includeMemory ? { memoryAtCompaction: memoryNow } : {}),
      callbacks: {
        onContentDelta: (delta) => {
          iterText += delta;
          streamVisibleContent(delta);
        },
        onReasoningDelta: (delta) => {
          iterReasoning += delta;
          write(
            `data: ${JSON.stringify({ type: "reasoning_delta", text: delta })}\n\n`,
          );
        },
        onReasoningBlockEnd: () => {
          if (!iterReasoning) return;
          const reasoningEvent: ReasoningEvent = {
            type: "reasoning",
            text: iterReasoning,
            id: `reasoning-${reasoningPrefix}-${++reasoningBlocks}`,
          };
          events.push(reasoningEvent);
          write(`data: ${JSON.stringify({ type: "reasoning_block_end", id: reasoningEvent.id })}\n\n`);
          stepSummaries?.reasoning(reasoningEvent, reasoningEvent.id!);
          iterReasoning = "";
        },
        // Fires after Claude's turn ends with stop_reason=tool_use, before
        // the tool actually runs. Flushes any buffered assistant text so
        // it's emitted in chronological order, then signals the client so
        // it can open a fresh PreResponseWrapper (shows "Working…") while
        // the tool executes — avoids the dead gap between message_stop
        // and the first tool-specific event.
        onToolCallStart: (call) => {
          flushText();
          write(
            `data: ${JSON.stringify({
              type: "tool_call_start",
              name: call.name,
            })}\n\n`,
          );
        },
      },
      runTools: (calls) => runTurnTools(calls, "parent"),
    })).usage;
  } catch (err) {
    // The response is ending: a summary still being written must not reach
    // it, or the stored events, afterwards.
    stepSummaries?.stop();
    if (isAskInputsPause(err)) {
      waitingOnUser = true;
      // The ask_inputs event has already been emitted and persisted in `events`.
      // Stop this assistant turn here so the model does not add redundant
      // prose telling the user to answer the picker or attach documents.
    } else if (isAbortError(err) || signal?.aborted) {
      // The run was stopped (Stop, or one of its deadlines): the durable
      // runtime reports that as "could not be completed (aborted)", which
      // is a stop, not a failure. The route says which kind it was.
      flushPartialTurn({ emit: false });
      settleUnfinished();
      throw new AssistantStreamAbortError(
        fullText,
        events.map(sanitizeAssistantEvent),
      );
    } else {
      flushPartialTurn();
      settleUnfinished();
      const safeToDisplay = err instanceof UserFacingError;
      // The response already started, so the HTTP 500 path never sees this:
      // it is the one report of the turn's failure. Reporting it HERE, before
      // any console.error, is what lets the console bridge recognise every
      // later log of it — this line's, and the route's log of the
      // AssistantStreamError below, whose `cause` is `err` — as already sent.
      // A UserFacingError (rejected or missing API key, model not allowed)
      // is the user's configuration rather than our bug: still one event, so
      // operators see a rejected key with its provider_error tag, but a
      // warning, not an error. (Left unreported, the console bridge filed it
      // anyway, at error level, as MIKE-BACKEND-E.)
      reportError(err, {
        tags: { component: "chat-stream" },
        ...(safeToDisplay ? { level: "warning" as const } : {}),
      });
      console.error("[chat/stream] model stream failed", err);
      const message = safeToDisplay ? err.message : ASSISTANT_ERROR_MESSAGE;
      events.push({
        type: "error",
        message,
        ...(safeToDisplay ? { safe_to_display: true } : {}),
        // A rejected key is worth naming: the client turns this into a prompt
        // to go fix the key rather than a suggestion to retry.
        ...(err instanceof InvalidApiKeyError
          ? { code: "invalid_api_key" as const }
          : {}),
      });
      throw new AssistantStreamError(
        message,
        fullText,
        events.map(sanitizeAssistantEvent),
        { cause: err },
      );
    }
  } finally {
    clearInterval(keepAlive);
    await endGuestTurn?.();
    // Leases last one turn: whatever this turn was lent ends with it.
    if (!isGuest && workstation?.vm && vaultEnabled()) {
      await endOwnerTurn({ userId, vm: workstation.vm, chatId: conversationId ?? null });
    }
  }

  flushText();

  // The step summaries still being written get a few seconds; then the run's
  // own summary, written from them, goes before the usage line.
  const runSummary = await stepSummaries?.finish({ waitingOnUser });
  if (runSummary) events.push(runSummary);

  if (turnUsage) {
    const usageEvent: AssistantEvent = { type: "turn_usage", ...turnUsage };
    events.push(usageEvent);
    write(`data: ${JSON.stringify(usageEvent)}\n\n`);
  }

  // The citations come from the inline tags. TODO(inline-citations): once
  // tags have run on staging for two weeks without a fallback to the block,
  // delete the block path (CITATIONS_*, parseCitationsWithDiagnostics, the
  // hold-back in streamVisibleContent).
  const { citations: blockCitations, diagnostics: citationDiagnostics } =
    parseCitationsWithDiagnostics(fullText);
  // A turn with tags ignores a trailing block (its refs would collide); a
  // turn without any still gets the block parsed.
  const parsedCitations = inlineParsed.length ? inlineParsed : blockCitations;
  let citations: unknown[];
  if (buildCitations) {
    // Custom builders (tabular) bypass document-citation verification.
    citations = buildCitations(fullText);
  } else {
    const rawCitations = parsedCitations.map(buildCitationData);
    // Server-side quote verification. Fetch each document's extracted source
    // text at most once per turn (memoized by doc_id), reading only bytes
    // already in storage with emitEvents:false. Case citations are matched
    // against the opinion text cached during this turn.
    const sourceTextByDocId = new Map<string, Promise<string>>();
    const getSourceText = (docId: string): Promise<string> => {
      let pending = sourceTextByDocId.get(docId);
      if (!pending) {
        const label = resolveDocLabel(docId, docStore, docIndex);
        pending = label
          ? readDocumentContent(label, docStore, () => {}, docIndex, db, {
              emitEvents: false,
              // Quote verification compares against the whole source; a
              // bounded window would mark every quote past it unverified.
              fullText: true,
              // List numbers ("23.7.1") are text the model read and quotes.
              readingText: true,
            })
          : Promise.resolve("");
        sourceTextByDocId.set(docId, pending);
      }
      return pending;
    };
    citations = await verifyCitations(
      rawCitations,
      getSourceText,
      async (clusterId) =>
        getCachedCaseOpinionTexts(courtlistenerTurnState, clusterId),
      undefined,
      inlineParsed.length
        ? {
            docIds: Object.keys(docIndex),
            recreate: (annotation, docId) =>
              buildCitationData({
                kind: "document",
                ref: annotation.ref as number,
                doc_id: docId,
                page: annotation.page as number | string,
                quote: annotation.quote as string,
                sheet: annotation.sheet as string | undefined,
                cell: annotation.cell as string | undefined,
                quotes: annotation.quotes as never,
              }),
          }
        : undefined,
    );
    // Web citations keep the page they were checked against, for the reader.
    citations = await attachWebSnapshots(citations, getWebSnapshot, (snapshot) =>
      storeCitationSnapshot(db, snapshot),
    );
  }
  devLog("[chat/stream] final citations", {
    inlineCitationCount: inlineParsed.length,
    droppedInlineTags: inlineCitations?.dropped ?? [],
    hasCitationsBlock: citationDiagnostics.hasBlock,
    citationsBlockLength: citationDiagnostics.rawLength,
    parseError: citationDiagnostics.error,
    parsedCitationCount: parsedCitations.length,
    emittedCitationCount: citations.length,
    usedCustomCitationBuilder: !!buildCitations,
  });
  write(
    `data: ${JSON.stringify({ type: "citations", status: "final", citations })}\n\n`,
  );
  if (params.emitDone !== false) {
    write("data: [DONE]\n\n");
  }

  return {
    fullText,
    events: events.map(sanitizeAssistantEvent),
    citations,
  };
}
