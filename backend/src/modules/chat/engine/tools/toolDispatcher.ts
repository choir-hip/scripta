import {
  isGoogleWorkspaceTool,
  executeGoogleWorkspaceToolCall,
} from "../../../../lib/integrations/googleWorkspace";
import { createDocumentVersions } from "../../../documents/documents.service";
import {
  getCourtlistenerCases,
  searchCourtlistenerCaseLaw,
  verifyCourtlistenerCitations,
} from "../../../../lib/courtlistener";
import { normalizeCaseDocument } from "../../../../lib/sourceDocuments";
import {
  COURTLISTENER_TOOL_NAMES,
  type CaseCitationEvent,
  type CourtlistenerToolEvent,
} from "./courtlistenerTools";
import { executeMcpToolCall, type McpToolEvent } from "../../../../lib/mcpConnectors";
import type {
  AssistantEvent,
  MediaEvent,
  WebFetchEvent,
  WebSearchEvent,
} from "@mike/contracts";
import { DEFAULT_WINDOW_CHARS } from "../../../../lib/docx/render";
import { runInWorkstation, snapshotOncePerTurn, DOCUMENT_FORMATS, WORKSTATION_LAYERS, type WorkstationTarget } from "../../../../lib/workstation";
import {
  invalidateWorkspaceTurnSync,
  saveToMike,
  syncSkills,
  syncWorkspaceOncePerTurn,
} from "../../../workspace/workspace.service";
import {
  readSkillFile,
  rememberSkill,
  unreadSkillEdit,
  runInstallSkill,
  runSaveSkill,
  skillFilesNotice,
  skillSavedMessage,
} from "./skillTools";

type MemoryUpdatedEvent = Extract<AssistantEvent, { type: "memory_updated" }>;

/** A skill read, saved or installed in this turn, shown in the chat. */
type WorkflowAppliedResult = {
  workflow_id: string;
  title: string;
  action?: "saved" | "installed";
  version_number?: number;
};
import {
  APPROVAL_UNAVAILABLE_MESSAGE,
  planConnectorToolCall,
} from "./connectorApprovals";
import { runVaultTool, VAULT_TOOL_NAMES } from "./vaultTools";
import { PUBLISH_TOOL_NAME, runPublishTool } from "./publishTools";
import { PUBLISH_TO_CORPUS_TOOL_NAME, runPublishToCorpusTool } from "./corpusPublishTools";
import {
  DELIVER_TO_THREAD_TOOL_NAME,
  runDeliverToThreadTool,
} from "./deliverThreadTools";
import { COMPUTER_TOOL_NAMES, runComputerTool } from "../../../computers/computers.service";
import {
  CHOIR_WRITE_TOOL_NAME,
  CODE_LIST_TOOL_NAME,
  CODE_PULL_REQUEST_TOOL_NAME,
} from "./toolSchemas";
import { listCodeRepositories, proposeCodePullRequest } from "../../../code/code.service";
import { choirWorkspaceSegments, type ChoirComputerGateway } from "../../../choir/choir.service";
import type { MemoryEditTarget } from "../../../memory/memory.service";
import { parseAskInputs } from "./askInputs";
import {
  GOOGLE_DRIVE_TOOL_PREFIX,
  executeGoogleDriveToolCall,
} from "../../../../lib/integrations/googleDrive";
import {
  type DocStore,
  type DocIndex,
  type TabularCellStore,
  type WorkflowStore,
  type ToolCall,
  type AskInputItem,
  type AskInputsEvent,
  devLog,
  resolveDocLabel,
} from "../types";
import { downloadFile, storageKey, uploadFile } from "../../../../lib/storage";
import { convertedPdfKey, docxToPdf } from "../../../../lib/convert";
import { enqueueConversion } from "../../../../lib/queue/conversionQueue";
import {
  contentTypeForDocumentType,
  isAudioFileType,
  isImageFileType,
  isVideoFileType,
  shouldConvertToPdf,
} from "../../../../lib/documentTypes";
import { buildDownloadUrl } from "../../../../lib/downloadTokens";
import { contentSha256, loadActiveVersion } from "../../../../lib/documentVersions";
import { parseEditOps } from "../../../../lib/docx/edit";
import {
  citationReminder,
  generateDocx,
  generateExcel,
  generatePpt,
  generateHtml,
  getTurnReadIdentity,
  duplicateReadDocumentResult,
  clearTurnReadsForDocument,
  readDocumentContent,
  findInDocumentContent,
  findTextMatches,
  runEditDocument,
  runGetDiff,
  safeGeneratedFilename,
  type DocEditedResult,
  type TurnEditState,
  type TurnReadState,
  type DocCreatedResult,
  type DocReplicatedResult,
  type TextMatch,
} from "./documentOps";
import {
  searchWithCorpusFallback as webSearchWithFallback,
  fetchPage as webFetchPage,
  getWebSnapshot,
  type SearchProvider,
} from "../../../../lib/search/index";
import {
  expandAccountDocContext,
  spotlight,
  spotlightFilename,
  spotlightWorkflow,
  stableDocLabel,
} from "../contextBuilders";
import {
  cachedCaseOpinionTexts,
  caseCitationEventFromRecord,
  courtlistenerCaseInputFromFetchedCase,
  courtlistenerFetchedCaseMetadata,
  courtlistenerOpinionCount,
  courtlistenerOpinionMetadata,
  recordFromUnknown,
  stringField,
  upsertCourtlistenerCases,
  type CourtlistenerTurnState,
} from "./courtlistenerTurnState";
import { sourceMarks, stampCallIds, withCallId } from "./stepSources";
import type { Db } from "../../../../lib/db";

function sourceMaterialNotice(
  sourceKind: "document" | "library_template" | "workflow_asset" | undefined,
) {
  if (sourceKind === "library_template") {
    return "Source type: Library Template (immutable). If this template will be edited or filled in, call replicate_document with a new_filename and work from the returned copy; reading it for information needs no copy.";
  }
  if (sourceKind === "workflow_asset") {
    return "Source type: Workflow asset (immutable). If this file will be used as a template — edited or filled in — call replicate_document with a new_filename and work from the returned copy; reading it for information needs no copy.";
  }
  return null;
}

function requestedCourtlistenerOpinionIds(args: Record<string, unknown>) {
  const rawIds = Array.isArray(args.opinionIds)
    ? args.opinionIds
    : Array.isArray(args.opinion_ids)
      ? args.opinion_ids
      : typeof args.opinionId === "number"
        ? [args.opinionId]
        : typeof args.opinion_id === "number"
          ? [args.opinion_id]
          : [];
  return Array.from(
    new Set(
      rawIds
        .filter((value): value is number => typeof value === "number")
        .filter((value) => Number.isFinite(value) && value > 0)
        .map((value) => Math.floor(value)),
    ),
  );
}

type FindInCaseArgs = {
  clusterId: number | null;
  query: string;
  maxResults: number;
  contextChars: number;
};

function parseFindInCaseArgs(args: Record<string, unknown>): FindInCaseArgs {
  return {
    clusterId:
      typeof args.clusterId === "number" && Number.isFinite(args.clusterId)
        ? Math.floor(args.clusterId)
        : typeof args.cluster_id === "number" &&
            Number.isFinite(args.cluster_id)
          ? Math.floor(args.cluster_id)
          : null,
    query: typeof args.query === "string" ? args.query : "",
    maxResults:
      typeof args.max_results === "number"
        ? Math.max(0, Math.floor(args.max_results))
        : 20,
    contextChars:
      typeof args.context_chars === "number"
        ? Math.max(0, Math.floor(args.context_chars))
        : 160,
  };
}

function findInCaseSearchSummary(
  event: Extract<
    CourtlistenerToolEvent,
    { type: "courtlistener_find_in_case" }
  >,
) {
  return {
    cluster_id: event.cluster_id,
    query: event.query,
    total_matches: event.total_matches,
    case_name: event.case_name,
    citation: event.citation,
    error: event.error,
  };
}

function cachedCaseNotFetchedResult(clusterId: number | null) {
  return {
    ok: false,
    cluster_id: clusterId,
    error:
      "Case has not been fetched in this turn. Call courtlistener_get_cases first.",
  };
}

/**
 * A document the assistant made or changed gets an automatic citation check
 * once the turn's edits settle (citations.auto.ts decides whether its
 * citations changed). Never holds up the turn.
 */
function scheduleCitationCheck(db: Db, userId: string, documentId: string | undefined, model: string | null | undefined) {
  if (!documentId) return;
  // Loaded on use, like check_citations below: a static import would be a load-order cycle.
  void import("../../../citations/citations.service.js")
    .then((citations) => citations.scheduleAutoCitationCheck(db, { userId, documentId, model: model ?? null }))
    .catch(() => console.warn("[citations] could not schedule an automatic check", { documentId }));
}

/** Documents one find_in_documents call searches at most. */
const MAX_FIND_DOCUMENTS = 50;
/** fetch_web_page window: the default, and the most one call may return. */
export const DEFAULT_WEB_PAGE_CHARS = 12_000;
export const MAX_WEB_PAGE_CHARS = 40_000;

/** Characters fetch_documents returns across all the documents of one call. */
export const FETCH_DOCUMENTS_BUDGET_CHARS = 60_000;
const MIN_FETCH_WINDOW_CHARS = 8_000;

/** Each document's window when one call reads `count` of them. */
export function fetchWindowChars(count: number): number {
  const share = Math.floor(FETCH_DOCUMENTS_BUDGET_CHARS / Math.max(1, count));
  return Math.max(MIN_FETCH_WINDOW_CHARS, Math.min(DEFAULT_WINDOW_CHARS, share));
}

export async function runToolCalls(
  toolCalls: ToolCall[],
  docStore: DocStore,
  userId: string,
  db: Db,
  writeFrame: (s: string) => void,
  workflowStore?: WorkflowStore,
  tabularStore?: TabularCellStore,
  docIndex?: DocIndex,
  turnEditState?: TurnEditState,
  turnReadState?: TurnReadState,
  projectId?: string | null,
  courtlistenerState?: CourtlistenerTurnState,
  apiKeys?: import("../../../../lib/llm").UserApiKeys,
  nonce?: string,
  options: {
    /**
     * The surface can pause for an approval and continue the same turn.
     * Without it, a connector write that needs approval is refused.
     */
    connectorApprovals?: boolean;
    /**
     * The caller's authenticated email, for the per-document write check
     * edit_document runs (direct grants are keyed by email).
     */
    userEmail?: string | null;
    /** The turn's model, which check_citations' checker uses by default. */
    model?: string | null;
    /** The user's workstation VM, resolved once per turn (lib/workstation); save_to_mike needs it. */
    workstation?: WorkstationTarget | null;
    /** The user's explicit/test Choir computer gateway (Mission 22 E1). */
    choirConnection?: ChoirComputerGateway | null;
    /**
     * The workstation is this user's own (not a host's, for a guest): their
     * documents are synced to ~/mike before the turn's first command, and
     * save_to_mike is offered.
     */
    workspaceOwned?: boolean;
    /** The conversation, which vault leases are issued for (audit only). */
    chatId?: string | null;
    /** The memory edit_memory may change here; null refuses every call. */
    memoryEdit?: MemoryEditTarget | null;
    /** The turn's abort signal: a stopped turn stops waiting on the person's computer. */
    signal?: AbortSignal;
    /**
     * Whether document tools may lazily resolve across the acting sender's
     * authorized projects, library and templates (private owner execution only).
     */
    allowAccountDocAccess?: boolean;
    /** Optional turn-scoped loader for account-wide documents. */
    ensureAccountDocs?: () => Promise<void>;
    /** Disables standing-grant auto-delivery (e.g. non-interactive or fenced turns). */
    deliverToThreadStandingDisabled?: boolean;
  } = {},
): Promise<{
  toolResults: unknown[];
  docsRead: {
    filename: string;
    document_id?: string;
    version_id?: string | null;
    version_number?: number | null;
  }[];
  docsFound: {
    filename: string;
    document_id?: string;
    version_id?: string | null;
    version_number?: number | null;
    query: string;
    total_matches: number;
  }[];
  docsCreated: DocCreatedResult[];
  docsReplicated: DocReplicatedResult[];
  workflowsApplied: WorkflowAppliedResult[];
  docsEdited: DocEditedResult[];
  mediaEvents: MediaEvent[];
  askInputsEvents: AskInputsEvent[];
  courtlistenerEvents: CourtlistenerToolEvent[];
  caseCitationEvents: CaseCitationEvent[];
  mcpEvents: McpToolEvent[];
  memoryUpdates: MemoryUpdatedEvent[];
  webEvents: (WebSearchEvent | WebFetchEvent)[];
}> {
  const toolResults: unknown[] = [];
  const docsRead: {
    filename: string;
    document_id?: string;
    version_id?: string | null;
    version_number?: number | null;
  }[] = [];
  const docsFound: {
    filename: string;
    document_id?: string;
    version_id?: string | null;
    version_number?: number | null;
    query: string;
    total_matches: number;
  }[] = [];
  const docsCreated: DocCreatedResult[] = [];
  const docsReplicated: DocReplicatedResult[] = [];
  const workflowsApplied: WorkflowAppliedResult[] = [];
  const docsEdited: DocEditedResult[] = [];
  const mediaEvents: MediaEvent[] = [];
  const askInputsEvents: AskInputsEvent[] = [];
  const courtlistenerEvents: CourtlistenerToolEvent[] = [];
  const caseCitationEvents: CaseCitationEvent[] = [];
  const mcpEvents: McpToolEvent[] = [];
  const allowAccountDocs = options.allowAccountDocAccess === true;
  let localAccountDocsLoading: Promise<void> | null = null;
  const ensureAccountDocs = async () => {
    if (!allowAccountDocs) return;
    if (options.ensureAccountDocs) {
      await options.ensureAccountDocs();
      return;
    }
    localAccountDocsLoading ??= expandAccountDocContext(
      db,
      { id: userId, email: options.userEmail },
      docStore,
      docIndex,
    );
    await localAccountDocsLoading;
  };
  const resolveTurnDocLabel = async (rawId: string): Promise<string | null> => {
    const existing = resolveDocLabel(rawId, docStore, docIndex);
    if (existing) return existing;
    if (allowAccountDocs) {
      await ensureAccountDocs();
      return resolveDocLabel(rawId, docStore, docIndex);
    }
    return null;
  };
  const memoryUpdates: MemoryUpdatedEvent[] = [];
  const webEvents: (WebSearchEvent | WebFetchEvent)[] = [];
  // Every frame and event a call produces names the call, so the timeline
  // can show each step's sources under the step (stepSources.ts).
  let activeCallId: string | null = null;
  const write = (chunk: string) => writeFrame(activeCallId ? withCallId(chunk, activeCallId) : chunk);
  const sourceLists: unknown[][] = [
    docsRead,
    docsFound,
    docsCreated,
    docsReplicated,
    workflowsApplied,
    docsEdited,
    mediaEvents,
    courtlistenerEvents,
    caseCitationEvents,
    mcpEvents,
    memoryUpdates,
    webEvents,
  ];
  /** A web search or page read: streamed now, recorded on the message. */
  const recordWeb = (event: WebSearchEvent | WebFetchEvent) => {
    webEvents.push(event);
    write(`data: ${JSON.stringify(event)}\n\n`);
  };
  const approvalItems: AskInputItem[] = [];
  const courtState: CourtlistenerTurnState = courtlistenerState ?? {
    casesByClusterId: new Map(),
  };
  const groupedFindInCaseSearches = toolCalls
    .filter((tc) => tc.function.name === COURTLISTENER_TOOL_NAMES.findInCase)
    .map((tc) => {
      let rawArgs: Record<string, unknown> = {};
      try {
        rawArgs = JSON.parse(tc.function.arguments || "{}");
      } catch {
        /* ignore */
      }
      const parsed = parseFindInCaseArgs(rawArgs);
      return {
        cluster_id: parsed.clusterId,
        query: parsed.query,
        total_matches: 0,
      };
    });
  const shouldGroupFindInCase = groupedFindInCaseSearches.length > 1;
  let groupedFindInCaseStarted = false;
  const groupedFindInCaseEvents: Extract<
    CourtlistenerToolEvent,
    { type: "courtlistener_find_in_case" }
  >[] = [];

  const registerGeneratedDocument = (
    tc: ToolCall,
    result: Record<string, unknown>,
    previewFilename: string,
    fileType: string,
  ) => {
    let newDocLabel: string | null = null;
    if ("filename" in result && "download_url" in result) {
      const dlFilename = result.filename as string;
      const dlUrl = result.download_url as string;
      const documentId = (result as { document_id?: string }).document_id;
      const versionId = (result as { version_id?: string }).version_id;
      const versionNumber =
        (result as { version_number?: number }).version_number ?? null;
      const storagePath = (result as { storage_path?: string }).storage_path;

      if (documentId && storagePath && docIndex) {
        newDocLabel =
          resolveDocLabel(documentId, docStore, docIndex) ??
          stableDocLabel(documentId, new Set(Object.keys(docIndex)));
        docIndex[newDocLabel] = {
          ...docIndex[newDocLabel],
          document_id: documentId,
          filename: dlFilename,
          version_id: versionId ?? null,
          version_number: versionNumber,
        };
        docStore.set(newDocLabel, {
          ...docStore.get(newDocLabel),
          storage_path: storagePath,
          file_type: fileType,
          filename: dlFilename,
        });
        clearTurnReadsForDocument(turnReadState, documentId);
      }

      write(
        `data: ${JSON.stringify({
          type: "doc_created",
          filename: dlFilename,
          download_url: dlUrl,
          document_id: documentId,
          version_id: versionId,
          version_number: versionNumber,
        })}\n\n`,
      );
      docsCreated.push({
        filename: dlFilename,
        download_url: dlUrl,
        document_id: documentId,
        version_id: versionId,
        version_number: versionNumber,
      });
      scheduleCitationCheck(db, userId, documentId, options.model);
    } else {
      write(
        `data: ${JSON.stringify({ type: "doc_created", filename: previewFilename, download_url: "" })}\n\n`,
      );
    }

    const { download_url, storage_path, ...safeToolResult } = result;
    const toolResultPayload = newDocLabel
      ? {
          ...safeToolResult,
          doc_id: newDocLabel,
          next_required_action: [
            `Before writing your final response, call read_document with doc_id "${newDocLabel}".`,
            `Base your description on the generated document's actual returned text, not on memory of what you intended to generate.`,
            `Do not include download links, URLs, or markdown links to the document in your prose response; the document card is shown automatically by the UI.`,
            `Give a concise description of the generated document and, if you make factual claims about its contents, cite it with a cite tag using doc="${newDocLabel}", not any source/template document.`,
          ].join(" "),
        }
      : safeToolResult;
    toolResults.push({
      role: "tool",
      tool_call_id: tc.id,
      content: JSON.stringify(toolResultPayload),
    });
  };

  for (const tc of toolCalls) {
    activeCallId = tc.id;
    const marks = sourceMarks(sourceLists);
    try {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(tc.function.arguments || "{}");
    } catch {
      /* ignore */
    }

    if (tc.function.name === CODE_LIST_TOOL_NAME || tc.function.name === CODE_PULL_REQUEST_TOOL_NAME) {
      const target = options.workstation ?? null;
      if (!target || !options.workspaceOwned) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ ok: false, error: "Code repository tools work only in your own workstation." }),
        });
        continue;
      }
      if (tc.function.name === CODE_LIST_TOOL_NAME) {
        const listed = await listCodeRepositories(target);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: listed.ok
            ? JSON.stringify({ ok: true, repositories: listed.data.repositories })
            : JSON.stringify({
                ok: false,
                error: listed.kind === "error" ? "Your workstation could not list its repositories." : listed.detail,
              }),
        });
        continue;
      }
      if (!options.connectorApprovals) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: false,
            error: "This conversation cannot pause for the person to approve opening a pull request.",
          }),
        });
        continue;
      }
      const proposed = await proposeCodePullRequest(target, args);
      if (proposed.ok) {
        approvalItems.push(proposed.data.item);
        toolResults.push({ role: "tool", tool_call_id: tc.id, content: proposed.data.content });
      } else {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: false,
            error: proposed.kind === "error" ? "The pull request could not be prepared." : proposed.detail,
          }),
        });
      }
      continue;
    }

    if (VAULT_TOOL_NAMES.has(tc.function.name)) {
      const outcome = await runVaultTool({
        db,
        name: tc.function.name,
        args,
        userId,
        workstation: options.workstation ?? null,
        workspaceOwned: !!options.workspaceOwned,
        chatId: options.chatId ?? null,
        canAsk: !!options.connectorApprovals,
      });
      // A form or an approval pauses the turn with the other pending items.
      if (outcome.item) approvalItems.push(outcome.item);
      if (outcome.event) {
        write(`data: ${JSON.stringify({ type: "mcp_tool_start", name: tc.function.name })}\n\n`);
        mcpEvents.push(outcome.event);
        write(
          `data: ${JSON.stringify({
            type: "mcp_tool_result",
            name: tc.function.name,
            connector_name: outcome.event.connector_name,
            tool_name: outcome.event.tool_name,
            status: outcome.event.status,
            error: outcome.event.error,
          })}\n\n`,
        );
      }
      toolResults.push({ role: "tool", tool_call_id: tc.id, content: outcome.content });
      continue;
    }

    if (COMPUTER_TOOL_NAMES.has(tc.function.name)) {
      const content = await runComputerTool({
        db,
        userId,
        callId: tc.id,
        name: tc.function.name,
        args,
        signal: options.signal,
      });
      toolResults.push({ role: "tool", tool_call_id: tc.id, content });
      continue;
    }

    if (tc.function.name === PUBLISH_TOOL_NAME) {
      const label = typeof args.doc_id === "string" ? args.doc_id : "";
      const indexed = docIndex?.[(await resolveTurnDocLabel(label)) ?? label];
      const outcome = await runPublishTool({
        db,
        args,
        userId,
        userEmail: options.userEmail ?? null,
        document: indexed ?? null,
        canAsk: !!options.connectorApprovals,
      });
      if (outcome.item) approvalItems.push(outcome.item);
      toolResults.push({ role: "tool", tool_call_id: tc.id, content: outcome.content });
      continue;
    }

    if (tc.function.name === PUBLISH_TO_CORPUS_TOOL_NAME) {
      const label = typeof args.doc_id === "string" ? args.doc_id : "";
      const indexed = docIndex?.[(await resolveTurnDocLabel(label)) ?? label];
      const outcome = await runPublishToCorpusTool({
        db,
        args,
        userId,
        userEmail: options.userEmail ?? null,
        document: indexed ?? null,
        canAsk: !!options.connectorApprovals,
      });
      if (outcome.item) approvalItems.push(outcome.item);
      toolResults.push({ role: "tool", tool_call_id: tc.id, content: outcome.content });
      continue;
    }

    if (tc.function.name === DELIVER_TO_THREAD_TOOL_NAME) {
      const hasDocIdArg = typeof args.doc_id === "string" && args.doc_id.trim().length > 0;
      const label = hasDocIdArg ? (args.doc_id as string).trim() : "";
      const indexed = label ? docIndex?.[(await resolveTurnDocLabel(label)) ?? label] : undefined;
      const outcome = await runDeliverToThreadTool({
        db,
        args,
        userId,
        document: indexed ?? null,
        hasDocIdArg,
        canAsk: !!options.connectorApprovals,
        standingDisabled: !!options.deliverToThreadStandingDisabled,
      });
      if (outcome.item) approvalItems.push(outcome.item);
      toolResults.push({ role: "tool", tool_call_id: tc.id, content: outcome.content });
      continue;
    }

    const isConnectorTool =
      tc.function.name.startsWith(GOOGLE_DRIVE_TOOL_PREFIX) ||
      isGoogleWorkspaceTool(tc.function.name) ||
      tc.function.name.startsWith("mcp_");
    if (isConnectorTool) {
      const plan = await planConnectorToolCall(
        userId,
        tc.function.name,
        args,
        db,
      );
      if (plan.type === "approval" && options.connectorApprovals) {
        // Nothing runs now. The turn pauses on this item, and the user's
        // decision continues it (see connectorApprovals.ts).
        approvalItems.push({ ...plan.item, id: crypto.randomUUID() });
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: false,
            status: "awaiting_approval",
            message: "Waiting for the user's approval. Nothing has run yet.",
          }),
        });
        continue;
      }
      // Native Google tools reuse the MCP event surface so the UI renders
      // them with the existing connector treatment.
      write(
        `data: ${JSON.stringify({
          type: "mcp_tool_start",
          name: tc.function.name,
        })}\n\n`,
      );
      const { content, event } =
        plan.type === "result"
          ? plan
          : plan.type === "approval"
            ? {
                content: JSON.stringify({
                  ok: false,
                  error: APPROVAL_UNAVAILABLE_MESSAGE,
                }),
                event: {
                  type: "mcp_tool_call" as const,
                  connector_id: "",
                  connector_name: plan.item.connector_name,
                  tool_name: tc.function.name,
                  openai_tool_name: tc.function.name,
                  status: "error" as const,
                  error: APPROVAL_UNAVAILABLE_MESSAGE,
                },
              }
            : tc.function.name.startsWith("mcp_")
              ? await executeMcpToolCall(userId, tc.function.name, args, db)
              : isGoogleWorkspaceTool(tc.function.name)
                ? await executeGoogleWorkspaceToolCall(
                    userId,
                    tc.function.name,
                    args,
                    db,
                  )
                : await executeGoogleDriveToolCall(
                    userId,
                    tc.function.name,
                    args,
                    db,
                  );
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content,
      });
      mcpEvents.push(event);
      write(
        `data: ${JSON.stringify({
          type: "mcp_tool_result",
          name: tc.function.name,
          connector_name: event.connector_name,
          tool_name: event.tool_name,
          status: event.status,
          error: event.error,
        })}\n\n`,
      );
      continue;
    }

    if (tc.function.name === "ask_inputs") {
      // Only real questions reach the user. An unusable call is answered
      // with an error showing the expected shape, and the turn goes on so
      // the model can ask again correctly.
      const parsed = parseAskInputs(args);
      if (parsed.ok) {
        askInputsEvents.push({
          type: "ask_inputs",
          event_id: crypto.randomUUID(),
          items: parsed.items,
        });
      } else {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ ok: false, error: parsed.error }),
        });
      }
      continue;
    }

    if (tc.function.name === "show_media") {
      const requested = String(args.doc_id ?? "");
      const label = await resolveTurnDocLabel(requested);
      const indexed = label ? docIndex?.[label] : undefined;
      const stored = label ? docStore.get(label) : undefined;
      const fileType = stored?.file_type ?? "";
      const kind: MediaEvent["kind"] | null = isImageFileType(fileType)
        ? "image"
        : isAudioFileType(fileType)
          ? "audio"
          : isVideoFileType(fileType)
            ? "video"
            : null;
      if (!label || !stored) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error: `No document "${requested}" is available in this chat. Use the doc_id of an image, audio or video document that is available here.`,
          }),
        });
      } else if (!indexed) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error: `Document "${stored.filename}" has no saved version to show.`,
          }),
        });
      } else if (!kind) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error: `"${indexed.filename}" is a ${fileType || "non-media"} document, not an image, audio or video. Do not call show_media for it; its document card is shown automatically, so describe or cite it instead.`,
          }),
        });
      } else {
        const caption =
          typeof args.caption === "string"
            ? args.caption.trim().slice(0, 300) || undefined
            : undefined;
        const event: MediaEvent = {
          type: "media",
          document_id: indexed.document_id,
          version_id: indexed.version_id ?? null,
          version_number: indexed.version_number ?? null,
          filename: indexed.filename,
          kind,
          ...(caption ? { caption } : {}),
        };
        mediaEvents.push(event);
        write(`data: ${JSON.stringify(event)}\n\n`);
        // The model already knows the filename and label; the document id
        // and version belong to the wire event, not to its context.
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ shown: indexed.filename }),
        });
      }
      continue;
    }

    if (tc.function.name === "read_document") {
      const rawDocId = args.doc_id as string;
      const docId = (await resolveTurnDocLabel(rawDocId)) ?? rawDocId;
      const offset = typeof args.offset === "number" ? args.offset : undefined;
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      const docxRead = {
        section: typeof args.section === "string" && args.section.trim() ? args.section.trim() : undefined,
        from: typeof args.from === "string" && args.from.trim() ? args.from.trim() : undefined,
        to: typeof args.to === "string" && args.to.trim() ? args.to.trim() : undefined,
        full: args.full === true ? true : undefined,
      };
      const readIdentity = await getTurnReadIdentity({
        docLabel: docId,
        docStore,
        docIndex,
        db,
      });
      // A read that names a window continues a truncated earlier read — the
      // continuation notice tells the model to call back with `offset` — so it
      // must reach the document instead of being answered with the
      // already-returned notice. Only unbounded repeats stay deduplicated.
      const windowedRead =
        offset !== undefined ||
        limit !== undefined ||
        Object.values(docxRead).some((v) => v !== undefined);
      if (
        !windowedRead &&
        readIdentity &&
        turnReadState?.has(readIdentity.key)
      ) {
        const promptFilename = spotlightFilename(readIdentity.filename, nonce);
        const sourceNotice = sourceMaterialNotice(
          docStore.get(docId)?.source_kind,
        );
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: `Document filename: ${promptFilename}${sourceNotice ? `\n${sourceNotice}` : ""}\n\n${duplicateReadDocumentResult(turnReadState.get(readIdentity.key) ?? readIdentity)}`,
        });
        continue;
      }
      let complete: boolean | undefined;
      const content = await readDocumentContent(
        docId,
        docStore,
        write,
        docIndex,
        db,
        {
          readIdentity,
          offset,
          limit,
          docx: docxRead,
          onComplete: (c) => {
            complete = c;
          },
        },
      );
      const filename = docStore.get(docId)?.filename;
      const documentId = docIndex?.[docId]?.document_id;
      // Record the first read of this version (a later windowed read must not
      // turn a recorded full read back into a partial one).
      if (readIdentity && turnReadState && !turnReadState.get(readIdentity.key)?.complete) {
        turnReadState.set(readIdentity.key, { ...readIdentity, complete });
      }
      if (filename)
        docsRead.push({
          filename,
          document_id: readIdentity?.documentId ?? documentId,
          version_id: readIdentity?.versionId ?? null,
          version_number: readIdentity?.versionNumber ?? null,
        });
      // Wrap document content in the spotlight fence: the document body
      // is entirely user-controlled and may contain injected instructions.
      const fencedContent = nonce ? spotlight(content, nonce) : content;
      const promptFilename = spotlightFilename(filename ?? "", nonce);
      const sourceNotice = sourceMaterialNotice(
        docStore.get(docId)?.source_kind,
      );
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: filename
          ? `${citationReminder(docId, filename, promptFilename)}${sourceNotice ? `\n${sourceNotice}` : ""}\n\n${fencedContent}`
          : fencedContent,
      });
    } else if (tc.function.name === "find_in_document") {
      const rawDocId = args.doc_id as string;
      const docId = (await resolveTurnDocLabel(rawDocId)) ?? rawDocId;
      const docInfo = docStore.get(docId);
      // Request-scoped inline documents (currently the active Word document)
      // must enter model context only through read_document/fetch_documents.
      // Those paths emit the visible read lifecycle and nonce-fence the entire
      // body. find_in_document otherwise returns raw, user-controlled snippets
      // and would silently bypass both guarantees.
      if (docInfo?.inline_text !== undefined) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: false,
            error:
              "Request-scoped documents must be opened with read_document before they can be searched.",
            next_required_action: `Call read_document with doc_id "${docId}".`,
          }),
        });
        continue;
      }
      const query = (args.query as string) ?? "";
      const maxResults =
        typeof args.max_results === "number" ? args.max_results : undefined;
      const contextChars =
        typeof args.context_chars === "number" ? args.context_chars : undefined;
      const readIdentity = await getTurnReadIdentity({
        docLabel: docId,
        docStore,
        docIndex,
        db,
      });
      const content = await findInDocumentContent({
        docLabel: docId,
        query,
        maxResults,
        contextChars,
        docStore,
        write,
        docIndex,
        db,
        readIdentity,
      });
      const filename = docInfo?.filename;
      if (filename) {
        let totalMatches = 0;
        try {
          const parsed = JSON.parse(content) as {
            total_matches?: number;
          };
          totalMatches = parsed.total_matches ?? 0;
        } catch {
          /* ignore — still record the find attempt */
        }
        docsFound.push({
          filename,
          document_id:
            readIdentity?.documentId ?? docIndex?.[docId]?.document_id,
          version_id: readIdentity?.versionId ?? null,
          version_number: readIdentity?.versionNumber ?? null,
          query,
          total_matches: totalMatches,
        });
      }
      toolResults.push({ role: "tool", tool_call_id: tc.id, content });
    } else if (tc.function.name === "find_in_documents") {
      const query = typeof args.query === "string" ? args.query : "";
      if (allowAccountDocs) {
        await ensureAccountDocs();
      }
      const requested = Array.isArray(args.doc_ids)
        ? (args.doc_ids as unknown[]).filter((id): id is string => typeof id === "string")
        : [];
      const labels = (requested.length ? requested : Array.from(docStore.keys()))
        .map((id) => resolveDocLabel(id, docStore, docIndex) ?? id)
        .slice(0, MAX_FIND_DOCUMENTS);
      const perDocument =
        typeof args.max_results_per_document === "number"
          ? Math.max(1, Math.min(20, Math.floor(args.max_results_per_document)))
          : 5;
      const contextChars =
        typeof args.context_chars === "number" ? args.context_chars : undefined;
      const documents: Record<string, unknown>[] = [];
      const skipped: { doc_id: string; reason: string }[] = [];
      let totalMatches = 0;
      if (!query.trim()) {
        toolResults.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({ ok: false, error: "Empty query." }) });
        continue;
      }
      for (const docId of labels) {
        const docInfo = docStore.get(docId);
        if (!docInfo) {
          skipped.push({ doc_id: docId, reason: "not found" });
          continue;
        }
        // Same rule as find_in_document: request-scoped text is read first.
        if (docInfo.inline_text !== undefined) {
          skipped.push({ doc_id: docId, reason: "open it with read_document first" });
          continue;
        }
        const readIdentity = await getTurnReadIdentity({ docLabel: docId, docStore, docIndex, db });
        const found = JSON.parse(
          await findInDocumentContent({
            docLabel: docId,
            query,
            maxResults: perDocument,
            contextChars,
            docStore,
            write,
            docIndex,
            db,
            readIdentity,
          }),
        ) as { ok?: boolean; total_matches?: number; hits?: unknown[]; error?: string };
        if (found.ok === false) {
          skipped.push({ doc_id: docId, reason: found.error ?? "could not be searched" });
          continue;
        }
        const matches = found.total_matches ?? 0;
        docsFound.push({
          filename: docInfo.filename,
          document_id: readIdentity?.documentId ?? docIndex?.[docId]?.document_id,
          version_id: readIdentity?.versionId ?? null,
          version_number: readIdentity?.versionNumber ?? null,
          query,
          total_matches: matches,
        });
        if (!matches) continue;
        totalMatches += matches;
        documents.push({ doc_id: docId, filename: docInfo.filename, total_matches: matches, hits: found.hits ?? [] });
      }
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify({
          ok: true,
          query,
          searched: labels.length - skipped.length,
          total_matches: totalMatches,
          documents,
          ...(skipped.length ? { skipped } : {}),
          next: "Read around a hit with read_document (doc_id, from: \"<block_id>\"), or find_in_document for more hits in one document.",
        }),
      });
    } else if (tc.function.name === "list_documents") {
      if (allowAccountDocs) {
        await ensureAccountDocs();
      }
      const list = Array.from(docStore.entries()).map(([doc_id, info]) => ({
        doc_id,
        filename: info.filename,
        file_type: info.file_type,
        ...(info.workspace_path ? { path: info.workspace_path } : {}),
      }));
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(list),
      });
    } else if (tc.function.name === "fetch_documents") {
      const rawDocIds = (args.doc_ids as string[]) ?? [];
      const docIds: string[] = [];
      for (const id of rawDocIds) {
        docIds.push((await resolveTurnDocLabel(id)) ?? id);
      }
      const parts: string[] = [];
      // One budget for the whole call: five long documents must not arrive
      // as five full windows at once. Each gets a share, and its
      // continuation notice says where to read on.
      const windowChars = fetchWindowChars(docIds.length);
      for (const docId of docIds) {
        const readIdentity = await getTurnReadIdentity({
          docLabel: docId,
          docStore,
          docIndex,
          db,
        });
        if (readIdentity && turnReadState?.has(readIdentity.key)) {
          const filename = docStore.get(docId)?.filename ?? docId;
          const promptFilename = spotlightFilename(filename, nonce);
          const sourceNotice = sourceMaterialNotice(
            docStore.get(docId)?.source_kind,
          );
          parts.push(
            `--- ${docId} ---\nDocument filename: ${promptFilename}${sourceNotice ? `\n${sourceNotice}` : ""}\n\n${duplicateReadDocumentResult(
              turnReadState.get(readIdentity.key) ?? readIdentity,
            )}`,
          );
          continue;
        }
        let complete: boolean | undefined;
        const content = await readDocumentContent(
          docId,
          docStore,
          write,
          docIndex,
          db,
          {
            readIdentity,
            maxChars: windowChars,
            onComplete: (c) => {
              complete = c;
            },
          },
        );
        const filename = docStore.get(docId)?.filename ?? docId;
        if (readIdentity && turnReadState) {
          turnReadState.set(readIdentity.key, { ...readIdentity, complete });
        }
        // Document body is user-controlled; spotlight it.
        const fencedContent = nonce ? spotlight(content, nonce) : content;
        const promptFilename = spotlightFilename(filename, nonce);
        const sourceNotice = sourceMaterialNotice(
          docStore.get(docId)?.source_kind,
        );
        parts.push(
          `--- ${docId} ---\n${citationReminder(docId, filename, promptFilename)}${sourceNotice ? `\n${sourceNotice}` : ""}\n\n${fencedContent}`,
        );
        if (docStore.get(docId)) {
          const documentId = docIndex?.[docId]?.document_id;
          docsRead.push({
            filename,
            document_id: readIdentity?.documentId ?? documentId,
            version_id: readIdentity?.versionId ?? null,
            version_number: readIdentity?.versionNumber ?? null,
          });
        }
      }
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: parts.join("\n\n"),
      });
    } else if (tc.function.name === "list_workflows") {
      const list = workflowStore
        ? Array.from(workflowStore.entries())
            .filter(([, workflow]) => workflow.listed !== false)
            .map(([id, w]) => ({
              id,
              title: w.title,
              ...(w.name ? { name: w.name } : {}),
              ...(w.description ? { description: w.description } : {}),
              ...(w.files?.length ? { files: w.files.length } : {}),
            }))
        : [];
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(list),
      });
    } else if (tc.function.name === "read_workflow" && typeof args.file === "string" && args.file.trim()) {
      const wf = workflowStore?.get(String(args.workflow_id ?? ""));
      const content = wf
        ? await readSkillFile(wf, args.file).catch(() => "The file could not be read.")
        : `Workflow '${String(args.workflow_id ?? "")}' not found.`;
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        // Part of the skill, so the skill's own fence: follow, never override.
        content: nonce && wf ? spotlightWorkflow(content, nonce) : content,
      });
    } else if (tc.function.name === "edit_memory") {
      const target = options.memoryEdit ?? null;
      // Loaded on use: the memory module brings its curator (and the model
      // client) with it, which no other tool needs.
      const outcome = target
        ? await (await import("../../../memory/memory.service.js")).editMemoryFromConversation(db, target, args)
        : { ok: false as const, error: "Memory cannot be changed from this conversation." };
      if (outcome.ok && outcome.changed) {
        const event: MemoryUpdatedEvent = {
          type: "memory_updated",
          scope: outcome.scope,
          project_id: outcome.projectId,
          version_id: outcome.versionId,
          version_number: outcome.versionNumber,
          summary: outcome.summary,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        memoryUpdates.push(event);
      }
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: !outcome.ok
          ? JSON.stringify({ error: outcome.error })
          : outcome.changed
            ? `Memory updated${outcome.versionNumber ? ` (version ${outcome.versionNumber})` : ""}. The person can see the change and undo it.`
            : "Nothing changed: the memory file already says this.",
      });
    } else if (tc.function.name === "save_skill" || tc.function.name === "install_skill") {
      const installing = tc.function.name === "install_skill";
      const user = { id: userId, email: options.userEmail };
      const unread = installing ? null : unreadSkillEdit(workflowStore, args);
      if (unread) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error:
              `This would replace the user's skill '${unread.name}'. First read its current text with ` +
              `read_workflow (workflow_id "${unread.id}"), then call save_skill again with skill_id ` +
              `"${unread.id}" and the whole text, changing only what the user asked for and keeping ` +
              "everything else word for word.",
          }),
        });
        continue;
      }
      const result = installing
        ? await runInstallSkill(db, user, args)
        : await runSaveSkill(db, user, args, {
            workstation: options.workstation ?? null,
            workspaceOwned: !!options.workspaceOwned,
          });
      let workstationRefreshed: boolean | undefined;
      if (result.ok) {
        rememberSkill(workflowStore, result);
        invalidateWorkspaceTurnSync(turnEditState);
        if (options.workstation && options.workspaceOwned && user.id) {
          const synced = await syncSkills(db, user, options.workstation).catch(
            () => ({ ok: false as const, error: "" }),
          );
          workstationRefreshed = synced.ok;
        }
        const applied: WorkflowAppliedResult = {
          workflow_id: result.saved.skillId,
          title: result.saved.title,
          action: installing ? "installed" : "saved",
          version_number: result.saved.versionNumber,
        };
        write(`data: ${JSON.stringify({ type: "workflow_applied", ...applied })}\n\n`);
        workflowsApplied.push(applied);
      }
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: result.ok
          ? skillSavedMessage(result, installing, workstationRefreshed)
          : JSON.stringify({ error: result.error }),
      });
    } else if (tc.function.name === "read_workflow") {
      const wfId = args.workflow_id as string;
      const wf = workflowStore?.get(wfId);
      if (wf) {
        wf.read = true;
        write(
          `data: ${JSON.stringify({ type: "workflow_applied", workflow_id: wfId, title: wf.title })}\n\n`,
        );
        workflowsApplied.push({ workflow_id: wfId, title: wf.title });
      }
      const assetHandles: { doc_id: string; filename: string }[] = [];
      if (wf) {
        for (const [index, asset] of (wf.assets ?? []).entries()) {
          const docId = `workflow-asset-${wfId}-${index + 1}`;
          docStore.set(docId, {
            storage_path: asset.storage_path,
            file_type: asset.file_type,
            filename: asset.filename,
            source_kind: "workflow_asset",
          });
          assetHandles.push({
            doc_id: docId,
            filename: asset.filename,
          });
        }
      }
      // Workflow bodies are instructions the user installed to be FOLLOWED,
      // so they get the semi-trusted <workflow-instructions> fence (follow,
      // but never override system policy) rather than <untrusted-content>
      // (data only) — wrapping instructions in a data-only fence would either
      // break workflow execution or teach the model to ignore the fence.
      const wfContent = wf ? wf.skill_md : `Workflow '${wfId}' not found.`;
      const instructions =
        nonce && wf ? spotlightWorkflow(wfContent, nonce) : wfContent;
      const assetNotice =
        assetHandles.length > 0
          ? `\n\nAvailable immutable workflow assets (open relevant assets with read_document; if an asset will be used as a template — edited or filled in — call replicate_document with a new_filename and work from the copy; reading one for information needs no copy):\n${assetHandles
              .map(
                (reference) =>
                  `- ${reference.doc_id}: ${spotlightFilename(reference.filename, nonce)}`,
              )
              .join("\n")}`
          : "";
      const filesNotice = wf
        ? skillFilesNotice(wf, !!options.workstation && !!options.workspaceOwned)
        : "";
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: `${instructions}${assetNotice}${filesNotice}`,
      });
    } else if (tc.function.name === "read_table_cells" && tabularStore) {
      const colIndices = args.col_indices as number[] | undefined;
      const rowIndices = args.row_indices as number[] | undefined;

      const filteredCols = colIndices?.length
        ? tabularStore.columns.filter((_, i) => colIndices.includes(i))
        : tabularStore.columns;
      const filteredDocs = rowIndices?.length
        ? tabularStore.documents.filter((_, i) => rowIndices.includes(i))
        : tabularStore.documents;

      const label = `${filteredCols.length} ${filteredCols.length === 1 ? "column" : "columns"} × ${filteredDocs.length} ${filteredDocs.length === 1 ? "row" : "rows"}`;
      write(
        `data: ${JSON.stringify({ type: "doc_read_start", filename: label })}\n\n`,
      );

      const lines: string[] = [];
      for (const col of filteredCols) {
        const colPos = tabularStore.columns.findIndex(
          (c) => c.index === col.index,
        );
        for (const doc of filteredDocs) {
          const rowPos = tabularStore.documents.findIndex(
            (d) => d.id === doc.id,
          );
          const cell = tabularStore.cells.get(`${col.index}:${doc.id}`);
          lines.push(
            `[COL:${colPos} "${col.name}" | ROW:${rowPos} "${doc.filename}"]`,
          );
          if (cell?.summary) {
            lines.push(`Summary: ${cell.summary}`);
            if (cell.flag) lines.push(`Flag: ${cell.flag}`);
            if (cell.reasoning) lines.push(`Reasoning: ${cell.reasoning}`);
          } else {
            lines.push(`(not yet generated)`);
          }
          lines.push("");
        }
      }

      write(
        `data: ${JSON.stringify({ type: "doc_read", filename: label })}\n\n`,
      );
      docsRead.push({ filename: label });
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: lines.join("\n") || "No cells found.",
      });
    } else if (tc.function.name === COURTLISTENER_TOOL_NAMES.searchCaseLaw) {
      const query = typeof args.query === "string" ? args.query : "";
      write(
        `data: ${JSON.stringify({ type: "courtlistener_search_case_law_start", query })}\n\n`,
      );
      try {
        const result = await searchCourtlistenerCaseLaw({
          query: query || undefined,
          court: typeof args.court === "string" ? args.court : undefined,
          filedAfter:
            typeof args.filedAfter === "string" ? args.filedAfter : undefined,
          filedBefore:
            typeof args.filedBefore === "string" ? args.filedBefore : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
          apiToken: apiKeys?.courtlistener,
        });
        const resultCount =
          result &&
          typeof result === "object" &&
          Array.isArray((result as { results?: unknown }).results)
            ? (result as { results: unknown[] }).results.length
            : 0;
        const error =
          result &&
          typeof result === "object" &&
          typeof (result as { error?: unknown }).error === "string"
            ? (result as { error: string }).error
            : undefined;
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_search_case_law",
          query,
          result_count: resultCount,
          ...(error ? { error } : {}),
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(result),
        });
      } catch (err) {
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_search_case_law",
          query,
          result_count: 0,
          error:
            err instanceof Error ? err.message : "CourtListener search failed.",
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error:
              err instanceof Error
                ? err.message
                : "CourtListener search failed.",
          }),
        });
      }
    } else if (tc.function.name === COURTLISTENER_TOOL_NAMES.getCases) {
      const rawClusterIds = Array.isArray(args.clusterIds)
        ? args.clusterIds
        : Array.isArray(args.cluster_ids)
          ? args.cluster_ids
          : typeof args.clusterId === "number"
            ? [args.clusterId]
            : [];
      const clusterIds = Array.from(
        new Set(
          rawClusterIds
            .filter((value): value is number => typeof value === "number")
            .filter((value) => Number.isFinite(value) && value > 0)
            .map((value) => Math.floor(value)),
        ),
      );
      write(
        `data: ${JSON.stringify({ type: "courtlistener_get_cases_start", cluster_ids: clusterIds })}\n\n`,
      );
      try {
        const result = await getCourtlistenerCases({
          clusterIds,
          db,
          apiToken: apiKeys?.courtlistener,
        });
        const fetchedCases =
          result &&
          typeof result === "object" &&
          Array.isArray((result as { cases?: unknown }).cases)
            ? (result as { cases: unknown[] }).cases
            : [];
        fetchedCases.forEach((fetchedCase, index) => {
          const input = courtlistenerCaseInputFromFetchedCase(
            clusterIds[index] ?? 0,
            fetchedCase,
          );
          const clusterId = input.clusterId ?? 0;
          if (clusterId) {
            write(
              `data: ${JSON.stringify({
                type: "case_opinions",
                cluster_id: clusterId,
                document: normalizeCaseDocument({
                  clusterId,
                  caseName: input.caseName,
                  citations: input.citations,
                  url: input.url,
                  pdfUrl: input.pdfUrl,
                  dateFiled: input.dateFiled,
                  opinions: input.opinions,
                }),
              })}\n\n`,
            );
          }
        });
        const caseRecords = upsertCourtlistenerCases(
          courtState,
          fetchedCases.map((fetchedCase, index) =>
            courtlistenerCaseInputFromFetchedCase(
              clusterIds[index] ?? 0,
              fetchedCase,
            ),
          ),
        );
        const opinionCount = fetchedCases.reduce<number>(
          (sum, fetchedCase) => sum + courtlistenerOpinionCount(fetchedCase),
          0,
        );
        const caseOpinionCountByClusterId = new Map<number, number>();
        fetchedCases.forEach((fetchedCase, index) => {
          const clusterId =
            courtlistenerCaseInputFromFetchedCase(
              clusterIds[index] ?? 0,
              fetchedCase,
            ).clusterId ?? 0;
          if (clusterId) {
            caseOpinionCountByClusterId.set(
              clusterId,
              courtlistenerOpinionCount(fetchedCase),
            );
          }
        });
        const errors = fetchedCases
          .map((fetchedCase) =>
            stringField(recordFromUnknown(fetchedCase), "error"),
          )
          .filter((error): error is string => !!error);
        const resultError =
          result &&
          typeof result === "object" &&
          typeof (result as { error?: unknown }).error === "string"
            ? (result as { error: string }).error
            : undefined;
        const hasMultipleOpinionCase = caseRecords.some(
          (record) =>
            (caseOpinionCountByClusterId.get(record.clusterId) ?? 0) > 1,
        );
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_get_cases",
          cluster_ids: clusterIds,
          case_count: fetchedCases.length,
          opinion_count: opinionCount,
          cases: caseRecords.map((record) => ({
            cluster_id: record.clusterId,
            case_name: record.caseName,
            citation: record.citations[0] ?? null,
            dateFiled: record.dateFiled,
            url: record.url,
          })),
          ...(resultError || errors.length
            ? { error: resultError ?? errors.join("; ") }
            : {}),
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: !resultError && errors.length === 0,
            cluster_ids: clusterIds,
            case_count: fetchedCases.length,
            opinion_count: opinionCount,
            cases: caseRecords.map((record) =>
              courtlistenerFetchedCaseMetadata(
                record,
                caseOpinionCountByClusterId.get(record.clusterId) ?? 0,
              ),
            ),
            ...(resultError || errors.length
              ? { error: resultError ?? errors.join("; ") }
              : {}),
            next_required_action: hasMultipleOpinionCase
              ? "Opinion text is cached server-side only. Use courtlistener_find_in_case with short 1-3 word keyword probes for relevant passages. At least one fetched case has multiple opinions; if snippets are insufficient, choose the needed opinion_id(s) from the text-free opinion metadata and call courtlistener_read_case with only those IDs. Do not read all opinions unless the question requires it."
              : "Opinion text is cached server-side only. Use courtlistener_find_in_case with short 1-3 word keyword probes for relevant passages, or courtlistener_read_case if snippets are insufficient.",
          }),
        });
      } catch (err) {
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_get_cases",
          cluster_ids: clusterIds,
          case_count: 0,
          opinion_count: 0,
          error:
            err instanceof Error
              ? err.message
              : "CourtListener case fetch failed.",
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error:
              err instanceof Error
                ? err.message
                : "CourtListener case fetch failed.",
          }),
        });
      }
    } else if (tc.function.name === COURTLISTENER_TOOL_NAMES.findInCase) {
      const { clusterId, query, maxResults, contextChars } =
        parseFindInCaseArgs(args);
      if (shouldGroupFindInCase) {
        if (!groupedFindInCaseStarted) {
          write(
            `data: ${JSON.stringify({
              type: "courtlistener_find_in_case_start",
              cluster_id: null,
              query: "",
              searches: groupedFindInCaseSearches,
            })}\n\n`,
          );
          groupedFindInCaseStarted = true;
        }
      } else {
        write(
          `data: ${JSON.stringify({ type: "courtlistener_find_in_case_start", cluster_id: clusterId, query })}\n\n`,
        );
      }

      const record =
        typeof clusterId === "number"
          ? courtState.casesByClusterId.get(clusterId)
          : undefined;
      if (!record) {
        const payload = cachedCaseNotFetchedResult(clusterId);
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_find_in_case",
          cluster_id: clusterId,
          query,
          total_matches: 0,
          error: payload.error,
        };
        if (shouldGroupFindInCase) {
          groupedFindInCaseEvents.push(event);
        } else {
          write(`data: ${JSON.stringify(event)}\n\n`);
          courtlistenerEvents.push(event);
        }
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(payload),
        });
        continue;
      }

      const opinions = cachedCaseOpinionTexts(record);
      const hits: Array<
        TextMatch & {
          opinion_id: number | null;
          type: string | null;
          author: string | null;
          url: string | null;
        }
      > = [];
      let totalMatches = 0;
      for (const opinion of opinions) {
        const remaining = Math.max(0, maxResults - hits.length);
        const result = findTextMatches({
          text: opinion.text,
          query,
          maxResults: remaining,
          contextChars,
          startIndex: hits.length,
        });
        totalMatches += result.totalMatches;
        hits.push(
          ...result.hits.map((hit) => ({
            ...hit,
            opinion_id: opinion.opinion_id,
            type: opinion.type,
            author: opinion.author,
            url: opinion.url,
          })),
        );
      }

      const event: CourtlistenerToolEvent = {
        type: "courtlistener_find_in_case",
        cluster_id: record.clusterId,
        query,
        total_matches: totalMatches,
        case_name: record.caseName,
        citation: record.citations[0] ?? null,
      };
      if (shouldGroupFindInCase) {
        groupedFindInCaseEvents.push(event);
      } else {
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
      }
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify({
          ok: true,
          cluster_id: record.clusterId,
          case_name: record.caseName,
          citation: record.citations[0] ?? null,
          query,
          total_matches: totalMatches,
          returned: hits.length,
          truncated: totalMatches > hits.length,
          hits,
        }),
      });
    } else if (tc.function.name === COURTLISTENER_TOOL_NAMES.readCase) {
      const clusterId =
        typeof args.clusterId === "number" && Number.isFinite(args.clusterId)
          ? Math.floor(args.clusterId)
          : typeof args.cluster_id === "number" &&
              Number.isFinite(args.cluster_id)
            ? Math.floor(args.cluster_id)
            : null;
      write(
        `data: ${JSON.stringify({ type: "courtlistener_read_case_start", cluster_id: clusterId })}\n\n`,
      );

      const record =
        typeof clusterId === "number"
          ? courtState.casesByClusterId.get(clusterId)
          : undefined;
      if (!record) {
        const payload = cachedCaseNotFetchedResult(clusterId);
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_read_case",
          cluster_id: clusterId,
          opinion_count: 0,
          error: payload.error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(payload),
        });
        continue;
      }

      const opinions = cachedCaseOpinionTexts(record);
      const requestedOpinionIds = requestedCourtlistenerOpinionIds(args);
      const selectedOpinions =
        requestedOpinionIds.length > 0
          ? opinions.filter(
              (opinion) =>
                typeof opinion.opinion_id === "number" &&
                requestedOpinionIds.includes(opinion.opinion_id),
            )
          : opinions.length === 1
            ? opinions
            : [];
      if (!selectedOpinions.length) {
        const multipleOpinions = opinions.length > 1;
        const payload = {
          ok: false,
          cluster_id: record.clusterId,
          case_name: record.caseName,
          citations: record.citations,
          url: record.url,
          dateFiled: record.dateFiled,
          opinion_count: opinions.length,
          opinions: (record.opinions ?? [])
            .map(courtlistenerOpinionMetadata)
            .filter(
              (opinion): opinion is NonNullable<typeof opinion> => !!opinion,
            ),
          error: multipleOpinions
            ? "Multiple opinions are available. Call courtlistener_read_case again with the opinionId or opinionIds needed."
            : "No matching opinion_id was found for this fetched case.",
        };
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_read_case",
          cluster_id: record.clusterId,
          case_name: record.caseName,
          citation: record.citations[0] ?? null,
          opinion_count: 0,
          error: payload.error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(payload),
        });
        continue;
      }

      const event: CourtlistenerToolEvent = {
        type: "courtlistener_read_case",
        cluster_id: record.clusterId,
        case_name: record.caseName,
        citation: record.citations[0] ?? null,
        opinion_count: selectedOpinions.length,
      };
      write(`data: ${JSON.stringify(event)}\n\n`);
      courtlistenerEvents.push(event);
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify({
          ok: true,
          cluster_id: record.clusterId,
          case_name: record.caseName,
          citations: record.citations,
          url: record.url,
          dateFiled: record.dateFiled,
          opinion_count: opinions.length,
          returned_opinion_count: selectedOpinions.length,
          opinions: selectedOpinions,
        }),
      });
    } else if (tc.function.name === COURTLISTENER_TOOL_NAMES.verifyCitations) {
      const citations = Array.isArray(args.citations)
        ? args.citations.filter(
            (value): value is string => typeof value === "string",
          )
        : [];
      const citationCount = citations.length;
      write(
        `data: ${JSON.stringify({ type: "courtlistener_verify_citations_start", citation_count: citationCount })}\n\n`,
      );
      try {
        const result = (await verifyCourtlistenerCitations({
          citations,
          db,
          apiToken: apiKeys?.courtlistener,
        })) as {
          citationLinks?: {
            clusterId?: number | null;
            citation?: string | null;
            caseName?: string | null;
            dateFiled?: string | null;
            pdfUrl?: string | null;
            url?: string | null;
            markdown?: string;
          }[];
          results?: unknown[];
          error?: string;
          source?: string;
          [key: string]: unknown;
        };
        if (Array.isArray(result.citationLinks)) {
          const caseRecords = upsertCourtlistenerCases(
            courtState,
            result.citationLinks.map((link) => ({
              clusterId: link.clusterId,
              caseName: link.caseName,
              citation: link.citation,
              url: link.url,
              pdfUrl: link.pdfUrl,
              dateFiled: link.dateFiled,
            })),
          );
          const recordsByClusterId = new Map(
            caseRecords.map((record) => [record.clusterId, record]),
          );
          result.citationLinks = result.citationLinks.map((link) => {
            if (!link.url) return link;
            const href =
              typeof link.clusterId === "number"
                ? `us-case-${link.clusterId}`
                : link.url;
            const label = [link.caseName, link.citation]
              .filter(Boolean)
              .join(", ");
            const record =
              typeof link.clusterId === "number"
                ? recordsByClusterId.get(link.clusterId)
                : undefined;
            if (record) {
              const event = caseCitationEventFromRecord(record);
              if (event) {
                caseCitationEvents.push(event);
                write(`data: ${JSON.stringify(event)}\n\n`);
              }
            }
            return {
              ...link,
              markdown: `[${label || link.url}](${href})`,
            };
          });
        }
        const rows =
          result &&
          typeof result === "object" &&
          Array.isArray((result as { results?: unknown }).results)
            ? (result as { results: unknown[] }).results
            : [];
        const matchCount = rows.reduce<number>((count, row) => {
          if (!row || typeof row !== "object") return count;
          const clusters = (row as { clusters?: unknown }).clusters;
          return count + (Array.isArray(clusters) ? clusters.length : 0);
        }, 0);
        const error =
          result &&
          typeof result === "object" &&
          typeof (result as { error?: unknown }).error === "string"
            ? (result as { error: string }).error
            : undefined;
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_verify_citations",
          citation_count: citationCount,
          match_count: matchCount,
          ...(error ? { error } : {}),
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(result),
        });
      } catch (err) {
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_verify_citations",
          citation_count: citationCount,
          match_count: 0,
          error:
            err instanceof Error
              ? err.message
              : "CourtListener citation lookup failed.",
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error:
              err instanceof Error
                ? err.message
                : "CourtListener citation lookup failed.",
          }),
        });
      }
    } else if (tc.function.name === "check_citations" && docIndex) {
      const rawDocId = args.doc_id as string;
      const docId = (await resolveTurnDocLabel(rawDocId)) ?? rawDocId;
      const indexed = docIndex[docId];
      let content: Record<string, unknown>;
      if (!indexed) {
        content = { error: `Document '${docId}' not found in this chat's attachments.` };
      } else {
        // Loaded on use: the citations module reads quote matching from the
        // chat facade, so a static import here would be a load-order cycle.
        const citations = await import("../../../citations/citations.service.js");
        const started = await citations.startCitationCheck(db, {
          userId,
          userEmail: options.userEmail ?? null,
          documentId: indexed.document_id,
          versionId: indexed.version_id ?? null,
          model: options.model ?? null,
          enqueue: false,
        });
        if (!started.ok) {
          content = { error: "detail" in started ? started.detail : "The citation check could not be started." };
        } else {
          // A long check streams comments so the connection stays open.
          await citations.runCitationCheck(db, started.data.id, {
            onChecked: (done, total) => write(`: citation-check ${done}/${total}\n\n`),
          });
          content = await citations.summarizeCitationCheck(db, started.data.id);
        }
      }
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(content),
      });
    } else if (tc.function.name === "edit_document" && docIndex) {
      const rawDocId = args.doc_id as string;
      const parsedEdits = parseEditOps(args.edits);
      const docId = (await resolveTurnDocLabel(rawDocId)) ?? rawDocId;
      const docInfo = docStore.get(docId);
      const indexed = docIndex?.[docId];

      const emitEditError = (
        filename: string,
        documentId: string,
        error: string,
      ) => {
        // Surface the failure as a failed "Edited" block in the UI
        // (start → done-with-error) so it matches the shape the
        // success/late-failure paths already use.
        write(
          `data: ${JSON.stringify({
            type: "doc_edited_start",
            filename,
          })}\n\n`,
        );
        write(
          `data: ${JSON.stringify({
            type: "doc_edited",
            filename,
            document_id: documentId,
            version_id: "",
            download_url: "",
            annotations: [],
            error,
          })}\n\n`,
        );
      };

      if (
        docInfo?.source_kind === "library_template" ||
        docInfo?.source_kind === "workflow_asset"
      ) {
        const err =
          "Templates and workflow assets cannot be edited directly. Call replicate_document with a new_filename, then edit the returned copy.";
        emitEditError(docInfo.filename, indexed?.document_id ?? "", err);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: err }),
        });
      } else if (!docInfo || !indexed) {
        const err = `Document '${docId}' not found in this chat's attachments.`;
        emitEditError(docId, indexed?.document_id ?? "", err);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: err }),
        });
      } else if (!parsedEdits.ok) {
        // Wrong field names or ops are refused before anything is applied,
        // with the valid ops and their fields, rather than read as a
        // replace and failed with a misleading message.
        const err = parsedEdits.error;
        emitEditError(docInfo.filename, indexed.document_id, err);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: err }),
        });
      } else if (docInfo.file_type !== "docx") {
        const err = "edit_document only supports .docx files.";
        emitEditError(docInfo.filename, indexed.document_id, err);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: err }),
        });
      } else {
        write(
          `data: ${JSON.stringify({
            type: "doc_edited_start",
            filename: docInfo.filename,
          })}\n\n`,
        );
        const edits = parsedEdits.ops;
        const reuseVersion = turnEditState?.get(indexed.document_id);
        const result = await runEditDocument({
          documentId: indexed.document_id,
          userId,
          userEmail: options.userEmail ?? null,
          edits,
          db,
          reuseVersion,
        });

        if (result.ok) {
          turnEditState?.set(indexed.document_id, {
            versionId: result.version_id,
            versionNumber: result.version_number,
            storagePath: result.storage_path,
          });
          clearTurnReadsForDocument(turnReadState, indexed.document_id);
          // Keep the chat-local doc label pointed at the latest
          // edited version so any follow-up read_document call in
          // the same assistant turn reads and cites the same bytes.
          if (docIndex[docId]) {
            docIndex[docId] = {
              ...docIndex[docId],
              version_id: result.version_id,
              version_number: result.version_number,
            };
          }
          const currentDocStore = docStore.get(docId);
          if (currentDocStore) {
            docStore.set(docId, {
              ...currentDocStore,
              storage_path: result.storage_path,
            });
          }
          const payload: DocEditedResult = {
            filename: docInfo.filename,
            document_id: indexed.document_id,
            version_id: result.version_id,
            version_number: result.version_number,
            download_url: result.download_url,
            annotations: result.annotations,
          };
          docsEdited.push(payload);
          scheduleCitationCheck(db, userId, indexed.document_id, options.model);
          write(
            `data: ${JSON.stringify({
              type: "doc_edited",
              ...payload,
            })}\n\n`,
          );
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: true,
              doc_id: docId,
              document_id: indexed.document_id,
              version_id: result.version_id,
              version_number: result.version_number,
              applied: result.annotations.length,
              errors: result.errors,
              next_required_action: [
                `The edited document remains available as doc_id "${docId}".`,
                `Block ids of existing paragraphs are unchanged; inserted paragraphs are numbered after their anchor ("<id>+1", "<id>+2").`,
                `Before making factual claims about the edited document's final contents, call read_document with doc_id "${docId}" and base the response on that returned text.`,
                `Do not include download links or URLs in your prose response; the edited document card is shown automatically by the UI.`,
                `If you describe specific content from the edited document, cite it with a cite tag using doc="${docId}".`,
              ].join(" "),
            }),
          });
        } else {
          write(
            `data: ${JSON.stringify({
              type: "doc_edited",
              filename: docInfo.filename,
              document_id: indexed.document_id,
              version_id: "",
              download_url: "",
              annotations: [],
              error: result.error,
            })}\n\n`,
          );
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: false,
              error: result.error,
            }),
          });
        }
      }
    } else if (tc.function.name === "get_diff" && docIndex) {
      const rawDocId = args.doc_id as string;
      const docId = (await resolveTurnDocLabel(rawDocId)) ?? rawDocId;
      const docInfo = docStore.get(docId);
      const indexed = docIndex?.[docId];
      if (!docInfo || !indexed) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: `Document '${docId}' not found.` }),
        });
      } else {
        const result = await runGetDiff({
          documentId: indexed.document_id,
          db,
        });
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(result),
        });
      }
    } else if (tc.function.name === "web_search") {
      const query = String(args.query ?? "").trim();
      const limit = typeof args.limit === "number" ? args.limit : 5;
      const provider = args.provider as SearchProvider | undefined;
      try {
        const outcome = await webSearchWithFallback(query, { limit, provider });
        recordWeb({
          type: "web_search",
          query,
          ...(outcome.provider ? { provider: outcome.provider } : {}),
          ...(outcome.corpus ? { corpus: outcome.corpus } : {}),
          results: outcome.results.map((result) => ({
            url: result.url,
            ...(result.title ? { title: result.title } : {}),
            ...(result.source ? { source: result.source } : {}),
          })),
        });
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            results: outcome.results,
            count: outcome.results.length,
            provider: outcome.provider,
            ...(outcome.corpus ? { corpus: outcome.corpus } : {}),
          }),
        });
      } catch (err) {
        recordWeb({ type: "web_search", query, ...(provider ? { provider } : {}), results: [], error: true });
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
        });
      }
    } else if (tc.function.name === CHOIR_WRITE_TOOL_NAME) {
      const connection = options.choirConnection ?? null;
      const path = typeof args.path === "string" ? args.path.trim() : "";
      const content = typeof args.content === "string" ? args.content : "";
      if (!connection) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: "No Choir computer is linked to this account." }),
        });
      } else if (!path) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: "write_choir_file needs a Workspace-relative path." }),
        });
      } else {
        const segments = choirWorkspaceSegments(path);
        const ensured = await connection.ensureWorkspace();
        const detailOf = (failure: { kind: string; detail?: string }) =>
          failure.kind === "error" ? "Choir computer request failed" : (failure.detail ?? "Choir computer request failed");
        if (!segments.ok) {
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({ error: segments.detail }),
          });
        } else if (!ensured.ok) {
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({ error: detailOf(ensured) }),
          });
        } else {
          const wrote = await connection.writeFile(path, content);
          if (!wrote.ok) {
            toolResults.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ error: detailOf(wrote) }),
            });
          } else {
            toolResults.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({
                ok: true,
                computer_id: connection.computerId,
                file_path: segments.segments.join("/"),
                bytes: Buffer.byteLength(content, "utf8"),
                inline_url: connection.openInChoirNewsUrl(path),
              }),
            });
          }
        }
      }
    } else if (tc.function.name === "save_to_mike") {
      const target = options.workstation ?? null;
      if (!target || !options.workspaceOwned) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: "save_to_mike works only in your own workstation." }),
        });
      } else {
        const saved = await saveToMike(db, { id: userId, email: options.userEmail }, target, {
          path: String(args.path ?? ""),
          filename: typeof args.filename === "string" ? args.filename : undefined,
          replace: typeof args.replace === "string" && args.replace.trim() ? args.replace : undefined,
          projectId: args.to_library === true ? null : (projectId ?? null),
        });
        if (saved.ok) {
          registerGeneratedDocument(
            tc,
            {
              filename: saved.filename,
              download_url: buildDownloadUrl(saved.storagePath, saved.filename),
              document_id: saved.documentId,
              version_id: saved.versionId,
              version_number: saved.versionNumber,
              storage_path: saved.storagePath,
              message: saved.created
                ? `Saved as the document '${saved.filename}'.`
                : `Saved as version ${saved.versionNumber} of '${saved.filename}'.`,
            },
            saved.filename,
            saved.fileType,
          );
        } else {
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({ error: saved.error }),
          });
        }
      }
    } else if (tc.function.name === "workstation_capabilities") {
      const target = options.workstation ?? null;
      if (!target || !options.workspaceOwned) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: "workstation_capabilities needs a workstation." }),
        });
      } else {
        // Probe the guest's layer CLI: `layer list --json` when it exists,
        // otherwise every layer reports installed=unknown and the model can
        // still read purpose/entry off the manifest.
        const probed = await runInWorkstation(target, {
          command: "command -v layer >/dev/null 2>&1 && layer list --json 2>/dev/null || true",
          timeoutMs: 15000,
        });
        let installed: Record<string, boolean> | null = null;
        if (probed.ok && probed.stdout.trim()) {
          try {
            const parsed = JSON.parse(probed.stdout.trim());
            if (parsed && typeof parsed === "object") installed = parsed as Record<string, boolean>;
          } catch {
            installed = null;
          }
        }
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            save_to_mike_formats: DOCUMENT_FORMATS,
            layer_cli: installed !== null,
            layers: Object.entries(WORKSTATION_LAYERS).map(([name, l]) => ({
              name,
              purpose: l.purpose,
              entry: l.unlocks,
              installed: installed ? (installed[name] ?? false) : null,
              ...(l.note ? { note: l.note } : {}),
            })),
          }),
        });
      }
    } else if (tc.function.name === "fetch_web_page") {
      const url = String(args.url ?? "").trim();
      const offset =
        typeof args.offset === "number" && Number.isFinite(args.offset)
          ? Math.max(0, Math.floor(args.offset))
          : 0;
      const maxChars =
        typeof args.max_chars === "number" && Number.isFinite(args.max_chars)
          ? Math.max(1, Math.min(MAX_WEB_PAGE_CHARS, Math.floor(args.max_chars)))
          : DEFAULT_WEB_PAGE_CHARS;
      try {
        // A later window of a page fetched earlier reads the same snapshot,
        // so the offsets the model was given still line up.
        const cached = offset > 0 ? getWebSnapshot(url) : undefined;
        const page = cached?.source === "fetch" ? cached : await webFetchPage(url);
        const total = page.content.length;
        const start = Math.min(offset, total);
        const end = Math.min(total, start + maxChars);
        const window = page.content.slice(start, end);
        const truncated = start > 0 || end < total;
        recordWeb({
          type: "web_fetch",
          url: page.url,
          ...(page.title ? { title: page.title } : {}),
          sha256: page.contentSha256,
          offset: start,
          chars_read: window.length,
          total_chars: total,
        });
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            url: page.url,
            ...(page.title ? { title: page.title } : {}),
            // A web page is outside text: fenced like a document.
            content: nonce ? spotlight(window, nonce) : window,
            sha256: page.contentSha256,
            offset: start,
            returned_chars: window.length,
            total_chars: total,
            truncated,
            ...(end < total
              ? {
                  next_offset: end,
                  note: `[Truncated: characters ${start.toLocaleString("en-US")}–${end.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}. Call fetch_web_page again with offset: ${end} for the rest.]`,
                }
              : start > 0
                ? { note: `[Characters ${start.toLocaleString("en-US")}–${end.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}: the end of the page.]` }
                : {}),
          }),
        });
      } catch (err) {
        recordWeb({ type: "web_fetch", url, error: true });
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
        });
      }
    } else if (tc.function.name === "replicate_document" && docIndex) {
      const rawDocId = args.doc_id as string;
      const requestedFilename =
        typeof args.new_filename === "string" && args.new_filename.trim()
          ? args.new_filename.trim()
          : null;
      const requestedCount =
        typeof args.count === "number" && Number.isFinite(args.count)
          ? Math.max(1, Math.min(20, Math.floor(args.count)))
          : 1;
      const sourceLabel =
        (await resolveTurnDocLabel(rawDocId)) ?? rawDocId;
      const sourceInfo = docStore.get(sourceLabel);
      const sourceIndexed = docIndex[sourceLabel];
      const sourceFilename = sourceInfo?.filename ?? rawDocId;

      write(
        `data: ${JSON.stringify({
          type: "doc_replicate_start",
          filename: sourceFilename,
          count: requestedCount,
        })}\n\n`,
      );

      const fail = (error: string) => {
        write(
          `data: ${JSON.stringify({
            type: "doc_replicated",
            filename: sourceFilename,
            count: requestedCount,
            copies: [],
            error,
          })}\n\n`,
        );
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ ok: false, error }),
        });
      };

      const isImmutableSource =
        sourceInfo?.source_kind === "library_template" ||
        sourceInfo?.source_kind === "workflow_asset";

      if (!sourceInfo) {
        fail(`Document '${rawDocId}' is not available in this chat.`);
      } else if (
        !sourceIndexed &&
        sourceInfo.source_kind !== "workflow_asset"
      ) {
        fail(`Document '${rawDocId}' is not available in this chat.`);
      } else if (isImmutableSource && !requestedFilename) {
        fail(
          "A new_filename is required when copying a Library Template or workflow asset.",
        );
      } else {
        try {
          // Pull the active version once — every copy gets the
          // same starting bytes (with any accepted tracked
          // changes rolled in), no point re-fetching per copy.
          const active = sourceIndexed
            ? await loadActiveVersion(sourceIndexed.document_id, db)
            : null;
          const sourcePath = active?.storage_path ?? sourceInfo.storage_path;
          const sourcePdfPath = active?.pdf_storage_path ?? null;
          const raw = await downloadFile(sourcePath);
          let pdfBytes = sourcePdfPath
            ? await downloadFile(sourcePdfPath)
            : null;
          if (!raw) {
            fail("Could not read the source document's bytes from storage.");
          } else {
            // Only reached when the source has no rendition to copy — the one
            // branch of replicate that pays for LibreOffice, so it's the branch
            // the conversion queue takes over when the flag is on: copies are
            // inserted without a rendition and a per-copy job fills it in.
            let deferCopyConversion = false;
            if (!pdfBytes && sourceInfo.file_type.toLowerCase() === "pdf") {
              pdfBytes = raw;
            } else if (!pdfBytes && shouldConvertToPdf(sourceInfo.file_type)) {
              if (process.env.ASYNC_DOCUMENT_CONVERSION === "true") {
                deferCopyConversion = true;
              } else {
                try {
                  const converted = await docxToPdf(Buffer.from(raw));
                  pdfBytes = converted.buffer.slice(
                    converted.byteOffset,
                    converted.byteOffset + converted.byteLength,
                  ) as ArrayBuffer;
                } catch (conversionError) {
                  devLog(
                    `[replicate_document] Office→PDF conversion failed for ${sourceFilename}:`,
                    conversionError,
                  );
                }
              }
            }
            // Build N filenames. With count=1 keep the
            // pre-existing "(copy)" suffix; with count>1 use
            // numbered "(1)", "(2)" suffixes.
            const srcExt = sourceInfo.filename.match(/\.[^./\\]+$/)?.[0] ?? "";
            const baseStem = (() => {
              if (requestedFilename) {
                return requestedFilename.replace(/\.[^./\\]+$/, "");
              }
              return sourceInfo.filename.replace(/\.[^./\\]+$/, "");
            })();
            const filenames: string[] = [];
            for (let n = 1; n <= requestedCount; n++) {
              const suffix =
                requestedCount === 1
                  ? requestedFilename
                    ? ""
                    : " (copy)"
                  : ` (${n})`;
              filenames.push(`${baseStem}${suffix}${srcExt}`);
            }

            // Pre-generate the document ids client-side (mirrors
            // persistGeneratedFile) so every copy's bytes can be
            // uploaded BEFORE any documents row exists: a failure
            // mid-flight then leaves orphaned storage objects, never
            // a user-visible "ready" library row without content.
            const newDocs = filenames.map((fn) => ({
              id: crypto.randomUUID(),
              filename: fn,
            }));
            const contentType = contentTypeForDocumentType(
              sourceInfo.file_type,
            );

            // Parallel uploads: the doc bytes (and PDF
            // rendition if any) for every new copy.
            const uploadJobs: Promise<unknown>[] = [];
            const newKeys: string[] = [];
            const newPdfKeys: (string | null)[] = [];
            for (const d of newDocs) {
              const key = storageKey(userId, d.id, d.filename);
              newKeys.push(key);
              uploadJobs.push(uploadFile(key, raw, contentType));
              if (pdfBytes) {
                const pdfKey = convertedPdfKey(userId, d.id);
                newPdfKeys.push(pdfKey);
                uploadJobs.push(
                  uploadFile(pdfKey, pdfBytes, "application/pdf"),
                );
              } else {
                newPdfKeys.push(null);
              }
            }
            await Promise.all(uploadJobs);

            // Bytes are durable; now record the rows in one
            // round-trip per table.
            const docRows = newDocs.map((d) => ({
              id: d.id,
              project_id: projectId ?? null,
              user_id: userId,
              status: "ready",
              library_kind: "file",
              library_folder_id: null,
            }));
            const { data: insertedDocs, error: docErr } = await db
              .from("documents")
              .insert(docRows)
              .select("id");
            if (
              docErr ||
              !insertedDocs ||
              insertedDocs.length !== newDocs.length
            ) {
              console.error(
                "[replicate-document] failed to record documents",
                docErr,
              );
              fail("Failed to record replicated documents");
            } else {
              // Bulk insert N versions in one round-trip.
              const versionRows = newDocs.map((d, idx) => ({
                created_by: userId,
                document_id: d.id,
                storage_path: newKeys[idx],
                pdf_storage_path: newPdfKeys[idx],
                source: "upload",
                version_number: 1,
                filename: d.filename,
                file_type: active?.file_type ?? sourceInfo.file_type,
                // From `raw`, not `active`, so size and hash always describe
                // the same bytes. A verifier that stats a file before hashing
                // it must not see a size that disagrees with content_sha256.
                size_bytes: raw.byteLength,
                page_count: active?.page_count ?? null,
                content_sha256: contentSha256(raw),
              }));
              const { data: insertedVersions, error: verErr } = await createDocumentVersions(db, versionRows);
              if (
                verErr ||
                !insertedVersions ||
                insertedVersions.length !== newDocs.length
              ) {
                // Roll the documents rows back so no version-less
                // "ready" rows stay visible in the library
                // (best-effort; the bytes are already uploaded).
                await db
                  .from("documents")
                  .delete()
                  .in(
                    "id",
                    newDocs.map((d) => d.id),
                  );
                console.error(
                  "[replicate-document] failed to record document versions",
                  verErr,
                );
                fail("Failed to record replicated document versions");
              } else {
                const versionByDocId = new Map<string, string>();
                for (const v of insertedVersions as {
                  id: string;
                  document_id: string;
                }[]) {
                  versionByDocId.set(v.document_id, v.id);
                }

                const failedCopies: { filename: string; error: string }[] = [];
                const linkedDocIds = new Set(newDocs.map((doc) => doc.id));

                // Register every successful copy under a stable
                // doc-<id> label so the model can edit/read any of
                // them in the same turn.
                const existingLabels = new Set(Object.keys(docIndex));
                const copies: {
                  new_filename: string;
                  document_id: string;
                  version_id: string;
                }[] = [];
                const toolPayloadCopies: {
                  doc_id: string;
                  document_id: string;
                  version_id: string;
                  filename: string;
                  download_url: string;
                }[] = [];
                for (let idx = 0; idx < newDocs.length; idx++) {
                  const d = newDocs[idx];
                  const newKey = newKeys[idx];
                  const versionId = versionByDocId.get(d.id);
                  if (!versionId || !linkedDocIds.has(d.id)) continue;
                  if (deferCopyConversion) {
                    // Rendition rides the queue (deduped on convert:<versionId>,
                    // retried with backoff). finalizeDocumentStatus: false —
                    // the copy was inserted "ready" and stays usable from its
                    // raw bytes; a rendition failure must not flip it to
                    // "error". Enqueue failure degrades to today's
                    // conversion-failure behavior: a copy with no rendition.
                    try {
                      await enqueueConversion({
                        documentId: d.id,
                        versionId,
                        userId,
                        storagePath: newKey,
                        fileType: active?.file_type ?? sourceInfo.file_type,
                        pdfKey: convertedPdfKey(userId, d.id),
                        finalizeDocumentStatus: false,
                      });
                    } catch (enqueueError) {
                      devLog(
                        `[replicate_document] rendition enqueue failed for ${d.filename}:`,
                        enqueueError,
                      );
                    }
                  }
                  const slug = stableDocLabel(d.id, existingLabels);
                  existingLabels.add(slug);
                  docIndex[slug] = {
                    document_id: d.id,
                    filename: d.filename,
                    version_id: versionId,
                    version_number: 1,
                  };
                  docStore.set(slug, {
                    storage_path: newKey,
                    file_type: sourceInfo.file_type,
                    filename: d.filename,
                    source_kind: "document",
                  });
                  copies.push({
                    new_filename: d.filename,
                    document_id: d.id,
                    version_id: versionId,
                  });
                  toolPayloadCopies.push({
                    doc_id: slug,
                    document_id: d.id,
                    version_id: versionId,
                    filename: d.filename,
                    download_url: buildDownloadUrl(newKey, d.filename),
                  });
                }

                if (copies.length === 0) {
                  fail(
                    `Failed to finalize replicated copies: ${failedCopies[0]?.error ?? "unknown"}`,
                  );
                } else {
                  write(
                    `data: ${JSON.stringify({
                      type: "doc_replicated",
                      filename: sourceFilename,
                      count: copies.length,
                      copies,
                    })}\n\n`,
                  );
                  docsReplicated.push({
                    filename: sourceFilename,
                    count: copies.length,
                    copies,
                  });
                  toolResults.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify({
                      ok: true,
                      count: copies.length,
                      saved_to: projectId
                        ? "project_documents"
                        : "library_files",
                      copies: toolPayloadCopies,
                      // Copies that uploaded but could not be linked
                      // to their version are reported, not silently
                      // dropped from an ok:true result.
                      ...(failedCopies.length > 0
                        ? { failed_copies: failedCopies }
                        : {}),
                    }),
                  });
                }
              }
            }
          }
        } catch (e) {
          console.error("[replicate-document] failed", e);
          fail("replicate_document failed");
        }
      }
    } else if (tc.function.name === "generate_docx") {
      const title = args.title as string;
      const landscape = !!args.landscape;
      // `=== true` is intentional: missing, null, or malformed values must
      // not enable numbering.
      const numberSections = args.numberSections === true;
      devLog(
        `[generate_docx] title="${title}" landscape=${landscape} args.landscape=${args.landscape}`,
      );
      const previewFilename = safeGeneratedFilename(title, "docx");
      write(
        `data: ${JSON.stringify({ type: "doc_created_start", filename: previewFilename })}\n\n`,
      );
      const result = await generateDocx(
        title,
        args.sections as unknown[],
        userId,
        db,
        {
          landscape,
          numberSections,
          projectId: projectId ?? null,
          footnotes: args.footnotes as Record<string, string> | undefined,
        },
      );
      registerGeneratedDocument(
        tc,
        result as Record<string, unknown>,
        previewFilename,
        "docx",
      );
    } else if (tc.function.name === "generate_excel") {
      const title = args.title as string;
      devLog(`[generate_excel] title="${title}"`);
      const previewFilename = safeGeneratedFilename(title, "xlsx");
      write(
        `data: ${JSON.stringify({ type: "doc_created_start", filename: previewFilename })}\n\n`,
      );
      const result = await generateExcel(
        title,
        args.sheets as unknown[],
        userId,
        db,
        { projectId: projectId ?? null },
      );
      registerGeneratedDocument(
        tc,
        result as Record<string, unknown>,
        previewFilename,
        "xlsx",
      );
    } else if (tc.function.name === "generate_ppt") {
      const title = args.title as string;
      devLog(`[generate_ppt] title="${title}"`);
      const previewFilename = safeGeneratedFilename(title, "pptx");
      write(
        `data: ${JSON.stringify({ type: "doc_created_start", filename: previewFilename })}\n\n`,
      );
      const result = await generatePpt(
        title,
        args.slides as unknown[],
        userId,
        db,
        { projectId: projectId ?? null },
      );
      registerGeneratedDocument(
        tc,
        result as Record<string, unknown>,
        previewFilename,
        "pptx",
      );
    } else if (tc.function.name === "generate_html") {
      const title = args.title as string;
      devLog(`[generate_html] title="${title}"`);
      const previewFilename = safeGeneratedFilename(title, "html");
      write(
        `data: ${JSON.stringify({ type: "doc_created_start", filename: previewFilename })}\n\n`,
      );
      const result = await generateHtml(
        title,
        args.html as string,
        userId,
        db,
        { projectId: projectId ?? null },
      );
      registerGeneratedDocument(
        tc,
        result as Record<string, unknown>,
        previewFilename,
        "html",
      );
    }
    } finally {
      stampCallIds(sourceLists, marks, tc.id);
      activeCallId = null;
    }
  }

  if (shouldGroupFindInCase && groupedFindInCaseEvents.length > 0) {
    const errors = groupedFindInCaseEvents
      .map((event) => event.error)
      .filter((error): error is string => !!error);
    const groupEvent: CourtlistenerToolEvent = {
      type: "courtlistener_find_in_case",
      cluster_id: null,
      query: "",
      total_matches: groupedFindInCaseEvents.reduce(
        (sum, event) => sum + event.total_matches,
        0,
      ),
      searches: groupedFindInCaseEvents.map(findInCaseSearchSummary),
      ...(errors.length ? { error: errors.join("; ") } : {}),
    };
    write(`data: ${JSON.stringify(groupEvent)}\n\n`);
    courtlistenerEvents.push(groupEvent);
  }

  if (approvalItems.length > 0) {
    // One pause carries every pending decision: approvals join the model's own
    // questions when it asked any in the same step.
    if (askInputsEvents.length > 0) {
      askInputsEvents[0] = {
        ...askInputsEvents[0],
        items: [...askInputsEvents[0].items, ...approvalItems],
      };
    } else {
      askInputsEvents.push({
        type: "ask_inputs",
        event_id: crypto.randomUUID(),
        items: approvalItems,
      });
    }
  }

  return {
    toolResults,
    docsRead,
    docsFound,
    docsCreated,
    docsReplicated,
    workflowsApplied,
    docsEdited,
    mediaEvents,
    askInputsEvents,
    courtlistenerEvents,
    caseCitationEvents,
    mcpEvents,
    memoryUpdates,
    webEvents,
  };
}
