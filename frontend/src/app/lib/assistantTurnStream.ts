"use client";

import { getChat, streamChatTurn } from "@/app/lib/mikeApi";
import { readSseFrames } from "@/app/lib/sse";
import { isPanelDocument } from "@/app/components/shared/types";
import type { AssistantEvent, Citation } from "@/app/components/shared/types";
import type { AssistantTurnHandle } from "@/app/lib/assistantTurns";
import type {
    ConnectorApprovalItem,
    CorpusPublishRequestItem,
    DeliverToThreadRequestItem,
    PublishRequestItem,
    SecretRequestItem,
    StepSummary,
} from "@mike/contracts";
import {
  createTurnReconnectPolicy,
  waitForReconnect,
  type TurnReconnectFailure,
  type TurnReconnectOptions,
} from "@/shared/lib/turnReconnect";

/**
 * Reading an assistant turn's SSE stream into its turn record.
 *
 * This is the half of `useAssistantChat` that has nothing to do with React.
 * It exists as its own module because a turn is now server-owned: the page
 * that sent the request may be gone (a refresh, a closed tab) while the
 * server keeps generating, and the page that loads next attaches to the
 * turn by id with no hook and no request of its own. Both paths — the
 * original POST and a `GET .../turn/:id/stream` resume — feed the same
 * frame loop, and the loop writes only to the turn record; whatever a host
 * needs to do with a frame (adopt a chat id, refresh a sidebar title) goes
 * through `hooks`.
 *
 * Frames carry SSE ids (the server's sequence numbers). The cursor keeps
 * the last one seen so a dropped connection is resumed from the next frame
 * rather than started over, and so Stop can name the turn to the server.
 */

export type TurnCursor = {
  chatId?: string;
  turnId?: string;
  /** Sequence number of the last frame applied; 0 before any. */
  lastSeq: number;
  /** The server incarnation `lastSeq` was numbered by, once announced. */
  incarnation?: string;
};

export function createTurnCursor(chatId?: string): TurnCursor {
  return { chatId, lastSeq: 0 };
}

export type TurnStreamHooks = {
  onChatId?: (chatId: string, assistantMessageId?: string, userMessageId?: string) => void;
  onChatTitle?: (chatId: string, title: string) => void;
  onRejectedApiKey?: () => void;
  /** The server sent an `error` frame; the turn is over as far as the model goes. */
  onErrorFrame?: () => void;
};

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function readableStreamError(value: unknown, safeToDisplay: boolean): string {
  if (safeToDisplay && typeof value === "string" && value.trim()) {
    return value.trim();
  }
  return "Sorry, something went wrong.";
}

const hasText = (value: unknown): value is string =>
    typeof value === "string" && !!value.trim();

/** A publish card the server built (publish_document); its fields are the server's. */
function isPublishRequestItem(
    item: Record<string, unknown>,
): item is PublishRequestItem {
    return (
        item.kind === "publish" &&
        hasText(item.id) &&
        hasText(item.document_id) &&
        hasText(item.filename) &&
        (item.version_id === null || typeof item.version_id === "string") &&
        (item.audience === "public" || item.audience === "password") &&
        typeof item.require_sign_in === "boolean" &&
        (item.expires_in_days === null || typeof item.expires_in_days === "number") &&
        typeof item.purpose === "string"
    );
}

/** A Choir corpus publication consent card the server built (publish_to_corpus). */
function isCorpusPublishRequestItem(
    item: Record<string, unknown>,
): item is CorpusPublishRequestItem {
    return (
        item.kind === "corpus_publish" &&
        hasText(item.id) &&
        hasText(item.document_id) &&
        hasText(item.filename) &&
        hasText(item.title) &&
        typeof item.content_sha256 === "string" &&
        /^[0-9a-f]{64}$/.test(item.content_sha256) &&
        (item.version_id === null || typeof item.version_id === "string") &&
        typeof item.purpose === "string"
    );
}

const DELIVER_EMBED_KINDS = new Set([
    "document",
    "image",
    "video",
    "audio",
    "interactive_code",
    "external",
]);

/** A thread delivery approval card the server built (deliver_to_thread). */
function isDeliverToThreadRequestItem(
    item: Record<string, unknown>,
): item is DeliverToThreadRequestItem {
    return (
        item.kind === "deliver_to_thread" &&
        hasText(item.id) &&
        hasText(item.grant_id) &&
        hasText(item.grant_label) &&
        typeof item.embed_kind === "string" &&
        DELIVER_EMBED_KINDS.has(item.embed_kind) &&
        hasText(item.url) &&
        hasText(item.host) &&
        (item.title === null || typeof item.title === "string") &&
        typeof item.is_own_publication === "boolean" &&
        (item.version_n === null || typeof item.version_n === "number") &&
        typeof item.living === "boolean" &&
        (item.access === null || item.access === "open" || item.access === "gated") &&
        typeof item.purpose === "string"
    );
}

/** A vault credential request the server built (vault_request_secret). */
function isSecretRequestItem(
    item: Record<string, unknown>,
): item is SecretRequestItem {
    return (
        item.kind === "secret" &&
        hasText(item.id) &&
        hasText(item.name) &&
        typeof item.purpose === "string" &&
        Array.isArray(item.hosts) &&
        item.hosts.every((host) => typeof host === "string") &&
        !!item.injection &&
        typeof item.injection === "object" &&
        (item.replaces === undefined || typeof item.replaces === "string")
    );
}

function isConnectorApprovalItem(
  item: Record<string, unknown>,
): item is ConnectorApprovalItem {
  if (
    item.kind !== "approval" ||
    !["id", "connector_name", "tool_name", "title"].every(
      (key) => typeof item[key] === "string" && item[key].trim(),
    ) ||
    !item.arguments ||
    typeof item.arguments !== "object" ||
    Array.isArray(item.arguments) ||
    (item.account !== undefined && typeof item.account !== "string") ||
    !item.binding ||
    typeof item.binding !== "object" ||
    Array.isArray(item.binding)
  ) {
    return false;
  }
  const binding = item.binding as Record<string, unknown>;
  if (binding.type === "mcp") {
    return (
      typeof binding.connector_id === "string" &&
      !!binding.connector_id.trim() &&
      typeof binding.tool_id === "string" &&
      !!binding.tool_id.trim() &&
      (binding.connection_fingerprint === undefined ||
        (typeof binding.connection_fingerprint === "string" &&
          /^[a-f0-9]{64}$/.test(binding.connection_fingerprint)))
    );
  }
  return (
    binding.type === "google" &&
    (binding.provider === "gmail" || binding.provider === "google-calendar" || binding.provider === "google-drive") &&
    typeof binding.grant_id === "string" &&
    !!binding.grant_id.trim() &&
    (binding.etag === undefined || typeof binding.etag === "string")
  );
}

const CODE_APPROVAL_STATUSES = new Set(["waiting", "allowed", "denied", "expired"]);

/** A `code_approval` frame, or null when its call id or status is missing. */
function codeApprovalEventFrom(
  data: Record<string, unknown>,
): Extract<AssistantEvent, { type: "code_approval" }> | null {
  const callId = typeof data.call_id === "string" ? data.call_id : "";
  const status = typeof data.status === "string" ? data.status : "";
  if (!callId || !CODE_APPROVAL_STATUSES.has(status)) return null;
  return {
    type: "code_approval",
    call_id: callId,
    status: status as Extract<AssistantEvent, { type: "code_approval" }>["status"],
    host_name: typeof data.host_name === "string" ? data.host_name : null,
    summary: typeof data.summary === "string" ? data.summary : "",
  };
}

const CODE_CELL_STATUSES = new Set(["running", "ok", "failed"]);

/** A `code_cell` frame, or null when its call id, code or status is missing. */
/** Events whose own `call_id` means something else, or that no call makes. */
const CALL_ID_EXEMPT: ReadonlySet<string> = new Set([
  "code_cell",
  "code_approval",
  "subagent",
  "content",
  "reasoning",
  "thinking",
  "error",
  "turn_usage",
  "run_summary",
]);

function codeCellEventFrom(
  data: Record<string, unknown>,
): Extract<AssistantEvent, { type: "code_cell" }> | null {
  const callId = typeof data.call_id === "string" ? data.call_id : "";
  const status = typeof data.status === "string" ? data.status : "";
  if (!callId || typeof data.code !== "string" || !CODE_CELL_STATUSES.has(status)) {
    return null;
  }
  return {
    type: "code_cell",
    call_id: callId,
    code: data.code,
    status: status as Extract<AssistantEvent, { type: "code_cell" }>["status"],
    ...(typeof data.output === "string" ? { output: data.output } : {}),
    ...(typeof data.tool_calls === "number" ? { tool_calls: data.tool_calls } : {}),
    ...(typeof data.duration_ms === "number" ? { duration_ms: data.duration_ms } : {}),
    ...(stepSummaryFrom(data.summary) ? { summary: stepSummaryFrom(data.summary) } : {}),
  };
}

const STEP_SUMMARY_SOURCES = new Set(["model", "extractive", "side_model"]);

function stepSummaryFrom(value: unknown): StepSummary | undefined {
  if (!value || typeof value !== "object") return undefined;
  const summary = value as Record<string, unknown>;
  if (typeof summary.text !== "string" || !summary.text.trim()) return undefined;
  if (typeof summary.source !== "string" || !STEP_SUMMARY_SOURCES.has(summary.source)) return undefined;
  return {
    text: summary.text,
    source: summary.source as StepSummary["source"],
    ...(typeof summary.model === "string" ? { model: summary.model } : {}),
    ...(typeof summary.generated_at === "string" ? { generated_at: summary.generated_at } : {}),
  };
}

/** A web search or page read a step made (a step source). */
function webEventFrom(
  data: Record<string, unknown>,
): Extract<AssistantEvent, { type: "web_search" | "web_fetch" }> | null {
  const callId = typeof data.call_id === "string" ? { call_id: data.call_id } : {};
  const error = data.error === true ? { error: true } : {};
  if (data.type === "web_search" && typeof data.query === "string") {
    const results = Array.isArray(data.results)
      ? data.results.flatMap((result) => {
          const row = result as Record<string, unknown> | null;
          if (!row || typeof row.url !== "string") return [];
          return [{ url: row.url, ...(typeof row.title === "string" && row.title ? { title: row.title } : {}) }];
        })
      : [];
    return {
      type: "web_search",
      ...callId,
      query: data.query,
      ...(typeof data.provider === "string" ? { provider: data.provider } : {}),
      results,
      ...error,
    };
  }
  if (data.type === "web_fetch" && typeof data.url === "string") {
    const number = (key: string) => (typeof data[key] === "number" ? { [key]: data[key] as number } : {});
    return {
      type: "web_fetch",
      ...callId,
      url: data.url,
      ...(typeof data.title === "string" && data.title ? { title: data.title } : {}),
      ...(typeof data.sha256 === "string" ? { sha256: data.sha256 } : {}),
      ...number("offset"),
      ...number("chars_read"),
      ...number("total_chars"),
      ...error,
    };
  }
  return null;
}

const SUBAGENT_STATUSES = new Set([
  "running",
  "done",
  "failed",
  "timed_out",
  "stopped",
]);

/** A `subagent` frame, or null when one of its identifying fields is missing. */
function subagentEventFrom(
  data: Record<string, unknown>,
): Extract<AssistantEvent, { type: "subagent" }> | null {
  const text = (key: string) =>
    typeof data[key] === "string" ? (data[key] as string) : "";
  if (!text("child_id") || !SUBAGENT_STATUSES.has(text("status"))) return null;
  const usage = data.usage as Record<string, unknown> | undefined;
  return {
    type: "subagent",
    call_id: text("call_id"),
    child_id: text("child_id"),
    address: text("address"),
    agent_type: text("agent_type"),
    model: text("model"),
    task: text("task"),
    status: text("status") as Extract<
      AssistantEvent,
      { type: "subagent" }
    >["status"],
    ...(typeof data.report_preview === "string"
      ? { report_preview: data.report_preview }
      : {}),
    ...(usage &&
    typeof usage.input === "number" &&
    typeof usage.output === "number" &&
    typeof usage.cost === "number"
      ? {
          usage: {
            input: usage.input,
            output: usage.output,
            cost: usage.cost,
          },
        }
      : {}),
  };
}

function parseCourtlistenerEventCases(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  return value
    .map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return null;
      }
      const row = item as Record<string, unknown>;
      return {
        cluster_id: typeof row.cluster_id === "number" ? row.cluster_id : 0,
        case_name: typeof row.case_name === "string" ? row.case_name : null,
        citation: typeof row.citation === "string" ? row.citation : null,
        dateFiled: typeof row.dateFiled === "string" ? row.dateFiled : null,
        url: typeof row.url === "string" ? row.url : null,
      };
    })
    .filter(
      (item): item is NonNullable<typeof item> => !!item && item.cluster_id > 0,
    );
}

function parseCourtlistenerCaseSearches(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  return value
    .map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return null;
      }
      const row = item as Record<string, unknown>;
      return {
        cluster_id: typeof row.cluster_id === "number" ? row.cluster_id : null,
        query: typeof row.query === "string" ? row.query : "",
        total_matches:
          typeof row.total_matches === "number" ? row.total_matches : 0,
        case_name: typeof row.case_name === "string" ? row.case_name : null,
        citation: typeof row.citation === "string" ? row.citation : null,
        error: typeof row.error === "string" ? row.error : undefined,
      };
    })
    .filter((item): item is NonNullable<typeof item> => !!item);
}

/**
 * Builds one turn's assistant message from its stream.
 *
 * Everything here writes to the turn record, never to a hook's state. The
 * hook that sent the request may have moved to another thread or unmounted
 * by the time a frame arrives, and a hook that has come back to the thread
 * renders the same record — so the record is the one place the answer lives
 * while it streams.
 */
export function createTurnEventSink(
  turn: AssistantTurnHandle,
  initialEvents: AssistantEvent[],
) {
  const eventsRef = { current: initialEvents };
  // The server restarted and is replaying the turn from its first frame:
  // drop everything this stream applied so nothing is shown twice.
  const restart = () => {
    eventsRef.current = initialEvents;
    turn.update((message) => ({
      ...message,
      events: [...initialEvents],
      citations: undefined,
      citationStatus: undefined,
    }));
  };
  const publish = () => {
    const snapshot = [...eventsRef.current];
    turn.update((message) => ({ ...message, events: snapshot }));
  };

  /**
   * Finalize any in-flight streaming content event so the next
   * content_delta starts a fresh block. Called
   * before any non-content event is appended, so interleaved content /
   * reasoning / tool events stay in chronological order — without the
   * later content block inheriting the earlier block's accumulated text.
   */
  const finalizeStreamingContent = () => {
    const events = eventsRef.current;
    const last = events[events.length - 1];
    if (last?.type === "content" && last.isStreaming) {
      eventsRef.current = [
        ...events.slice(0, -1),
        { type: "content", text: last.text },
      ];
      publish();
    }
  };

  // If the model transitions from reasoning into content/tool without a
  // reasoning_block_end (or the events arrive out of order), the prior
  // reasoning event would otherwise stay flagged isStreaming forever.
  const finalizeStreamingReasoning = () => {
    const events = eventsRef.current;
    const last = events[events.length - 1];
    if (last?.type !== "reasoning" || !last.isStreaming) return;
    eventsRef.current = [
      ...events.slice(0, -1),
      { type: "reasoning", text: last.text },
    ];
    publish();
  };

  // Transient placeholder events (tool_call_start, thinking) fill the
  // latency gap between real SSE events so the wrapper doesn't look stuck.
  // Anytime a real event arrives, drop any streaming placeholder first.
  const isStreamingPlaceholder = (e: AssistantEvent) =>
    (e.type === "tool_call_start" || e.type === "thinking") && !!e.isStreaming;

  const cancelStreamingEvents = (events: AssistantEvent[]) =>
    events
      .filter((event) => !isStreamingPlaceholder(event))
      .map((event) => {
        if (!("isStreaming" in event) || !event.isStreaming) return event;
        const rest = { ...event };
        delete (rest as { isStreaming?: boolean }).isStreaming;
        return rest as AssistantEvent;
      });

  // Stop may reach the record twice: from the control itself and from the
  // aborted request unwinding. The label goes on once.
  let cancelled = false;
  const appendCancellation = () => {
    if (cancelled) return;
    cancelled = true;
    eventsRef.current = [
      ...cancelStreamingEvents(eventsRef.current),
      { type: "content" as const, text: "Cancelled by user." },
    ];
    publish();
  };

  // A turn that failed outside an error frame (the request was refused, or
  // the connection broke for good): nothing is still running, so no
  // "Thinking…" line or in-progress step may keep spinning beside the error.
  const endStreamingAfterFailure = () => {
    eventsRef.current = cancelStreamingEvents(eventsRef.current);
    publish();
  };

  const clearStreamingPlaceholders = () => {
    const before = eventsRef.current;
    const after = before.filter((e) => !isStreamingPlaceholder(e));
    if (after.length === before.length) return;
    eventsRef.current = after;
    publish();
  };

  const pushThinkingPlaceholder = () => {
    const events = eventsRef.current;
    const last = events[events.length - 1];
    // Don't stack placeholders back-to-back; one "Thinking…" line is plenty.
    if (last && isStreamingPlaceholder(last)) return;
    eventsRef.current = [
      ...events,
      { type: "thinking" as const, isStreaming: true },
    ];
    publish();
  };

  const pushEvent = (event: AssistantEvent) => {
    finalizeStreamingContent();
    finalizeStreamingReasoning();
    // A real event, or a more specific placeholder such as
    // tool_call_start, should replace any generic "Thinking..." line.
    const next = eventsRef.current.filter((e) => !isStreamingPlaceholder(e));
    eventsRef.current = [...next, event];
    publish();
  };

  const updateMatchingEvent = (
    predicate: (e: AssistantEvent) => boolean,
    updater: (e: AssistantEvent) => AssistantEvent,
  ) => {
    const events = eventsRef.current;
    const idx = [...events]
      .map((_, i) => i)
      .reverse()
      .find((i) => predicate(events[i]));
    if (idx === undefined) return false;
    const newEvents = [...events];
    newEvents[idx] = updater(events[idx]);
    eventsRef.current = newEvents;
    publish();
    return true;
  };

  return {
    eventsRef,
    finalizeStreamingContent,
    finalizeStreamingReasoning,
    clearStreamingPlaceholders,
    endStreamingAfterFailure,
    pushThinkingPlaceholder,
    pushEvent,
    updateMatchingEvent,
    appendCancellation,
    restart,
  };
}

export type TurnEventSink = ReturnType<typeof createTurnEventSink>;

/** Apply one stream's frames to the turn record until [DONE] or the signal aborts. */
export async function consumeAssistantTurnStream(
  response: Response,
  args: {
    turn: AssistantTurnHandle;
    sink: TurnEventSink;
    cursor: TurnCursor;
    signal?: AbortSignal;
    hooks?: TurnStreamHooks;
  },
): Promise<boolean> {
  const { turn, sink, cursor, signal } = args;
  const hooks = args.hooks ?? {};
  const {
    eventsRef,
    finalizeStreamingContent,
    finalizeStreamingReasoning,
    clearStreamingPlaceholders,
    pushThinkingPlaceholder,
    appendCancellation,
  } = sink;
  const updateLatestAssistantMessage = turn.update;
  // The server names the tool call behind each source frame (`call_id`).
  // Carry it onto the event the frame creates or completes, so the timeline
  // can show a step's sources under the step.
  let frameCallId: string | undefined;
  const withFrameCallId = (event: AssistantEvent): AssistantEvent =>
    frameCallId && !CALL_ID_EXEMPT.has(event.type) && !("call_id" in event && event.call_id)
      ? ({ ...event, call_id: frameCallId } as AssistantEvent)
      : event;
  const pushEvent = (event: AssistantEvent) => sink.pushEvent(withFrameCallId(event));
  const updateMatchingEvent: TurnEventSink["updateMatchingEvent"] = (predicate, updater) =>
    sink.updateMatchingEvent(predicate, (event) => withFrameCallId(updater(event)));

  let completed = false;
  for await (const frame of readSseFrames(response, {
    signal,
    onDone: () => {
      completed = true;
    },
    onEventId: (id) => {
      const seq = Number.parseInt(id, 10);
      if (Number.isFinite(seq)) cursor.lastSeq = seq;
    },
  })) {
    const data = frame as Record<string, unknown>;
    frameCallId = typeof data.call_id === "string" ? data.call_id : undefined;

    try {
        if (data.type === "stream_incarnation") {
          if (typeof data.incarnation === "string") cursor.incarnation = data.incarnation;
          continue;
        }

        if (data.type === "turn_restarted") {
          cursor.lastSeq = 0;
          sink.restart();
          continue;
        }

        if (data.type === "chat_id") {
          const streamed = data.chatId as string;
          const assistantMessageId =
            typeof data.assistantMessageId === "string"
              ? data.assistantMessageId
              : undefined;
          const userMessageId =
            typeof data.userMessageId === "string" ? data.userMessageId : undefined;
          cursor.chatId = streamed;
          if (typeof data.turnId === "string") cursor.turnId = data.turnId;
          turn.identify(streamed, assistantMessageId, userMessageId);
          hooks.onChatId?.(streamed, assistantMessageId, userMessageId);
          continue;
        }

        if (data.type === "cancelled") {
          // Stop was pressed, here or in another tab. The server stores
          // the partial answer with the same label.
          appendCancellation();
          continue;
        }

        if (
          data.type === "chat_title" &&
          typeof data.chatId === "string" &&
          typeof data.title === "string"
        ) {
          hooks.onChatTitle?.(data.chatId, data.title);
          continue;
        }

        if (data.type === "content_done") {
          turn.setLoadingCitations(true);
          continue;
        }

        if (data.type === "error") {
          const safeToDisplay = data.safe_to_display === true;
          const message = readableStreamError(
            data.message,
            safeToDisplay,
          );
          // A rejected key cannot be fixed by retrying, so raise it as a
          // signal the surface can turn into "go fix your key" rather than
          // leaving it as one more line of failed-response text.
          if (data.code === "invalid_api_key") hooks.onRejectedApiKey?.();
          clearStreamingPlaceholders();
          finalizeStreamingContent();
          finalizeStreamingReasoning();
          eventsRef.current = [
            ...eventsRef.current,
            {
              type: "error",
              message,
              ...(safeToDisplay ? { safe_to_display: true } : {}),
              ...(data.code === "invalid_api_key"
                ? { code: "invalid_api_key" as const }
                : {}),
            },
          ];
          const snapshot = [...eventsRef.current];
          updateLatestAssistantMessage((assistantMessage) => ({
            ...assistantMessage,
            events: snapshot,
            error: message,
          }));
          turn.setLoadingCitations(false);
          hooks.onErrorFrame?.();
          continue;
        }

        if (data.type === "content_delta") {
          const text = data.text as string;

          // Real content is streaming — retire any
          // "Thinking…" / "Running…" placeholders, and
          // finalize any in-flight reasoning block so it
          // doesn't get stuck rendering as streaming.
          clearStreamingPlaceholders();
          finalizeStreamingReasoning();

          // Ensure a streaming content event exists. If
          // the last event isn't already a streaming
          // content block, start a fresh one so interleaved
          // tool/reasoning events split content naturally.
          const events = eventsRef.current;
          const lastEvent = events[events.length - 1];
          if (lastEvent?.type !== "content" || !lastEvent.isStreaming) {
            eventsRef.current = [
              ...events,
              {
                type: "content" as const,
                text,
                isStreaming: true,
              },
            ];
            const snapshot = [...eventsRef.current];
            updateLatestAssistantMessage((message) => ({
              ...message,
              events: snapshot,
            }));
          } else {
            const nextEvents = [...events];
            nextEvents[nextEvents.length - 1] = {
              type: "content" as const,
              text: `${lastEvent.text}${text}`,
              isStreaming: true,
            };
            eventsRef.current = nextEvents;
            const snapshot = [...nextEvents];
            updateLatestAssistantMessage((message) => ({
              ...message,
              events: snapshot,
            }));
          }
          continue;
        }

        if (data.type === "reasoning_delta") {
          const text = data.text as string;
          let events = eventsRef.current;
          const last = events[events.length - 1];
          if (last?.type === "reasoning" && last.isStreaming) {
            eventsRef.current = [
              ...events.slice(0, -1),
              {
                type: "reasoning" as const,
                text: last.text + text,
                isStreaming: true,
              },
            ];
          } else {
            // New reasoning block — finalize any in-flight
            // content event first so the next content_delta
            // starts a fresh block at the correct position.
            finalizeStreamingContent();
            clearStreamingPlaceholders();
            events = eventsRef.current;
            eventsRef.current = [
              ...events,
              {
                type: "reasoning" as const,
                text,
                isStreaming: true,
              },
            ];
          }
          const snapshot = [...eventsRef.current];
          updateLatestAssistantMessage((message) => ({
            ...message,
            events: snapshot,
          }));
          continue;
        }

        if (data.type === "reasoning_block_end") {
          const events = eventsRef.current;
          const last = events[events.length - 1];
          if (last?.type === "reasoning" && last.isStreaming) {
            eventsRef.current = [
              ...events.slice(0, -1),
              {
                type: "reasoning" as const,
                text: last.text,
                // Names the block for a summary written after it.
                ...(typeof data.id === "string" ? { id: data.id } : {}),
              },
            ];
          }
          const snapshot = [...eventsRef.current];
          updateLatestAssistantMessage((message) => ({
            ...message,
            events: snapshot,
          }));
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "tool_call_start") {
          // Transient placeholder so the client immediately
          // shows activity after Claude ends a turn with
          // tool_use. Replaced by the real tool event
          // (doc_edited_start, doc_read_start, …) if one
          // arrives; otherwise it lingers as a "Working…"
          // indicator until the next iteration streams.
          pushEvent({
            type: "tool_call_start",
            name: (data.name as string) ?? "",
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "memory_updated") {
          if (data.scope !== "app" && data.scope !== "project") continue;
          pushEvent({
            type: "memory_updated",
            scope: data.scope,
            project_id:
              typeof data.project_id === "string" ? data.project_id : null,
            version_id:
              typeof data.version_id === "string" ? data.version_id : null,
            version_number:
              typeof data.version_number === "number"
                ? data.version_number
                : null,
            summary: typeof data.summary === "string" ? data.summary : "",
          });
          continue;
        }

        if (data.type === "workflow_applied") {
          pushEvent({
            type: "workflow_applied",
            workflow_id: data.workflow_id as string,
            title: data.title as string,
            ...(data.action === "saved" || data.action === "installed"
              ? {
                  action: data.action,
                  version_number:
                    typeof data.version_number === "number"
                      ? data.version_number
                      : undefined,
                }
              : {}),
          });
          continue;
        }

        if (data.type === "case_citation") {
          pushEvent({
            type: "case_citation",
            cluster_id:
              typeof data.cluster_id === "number"
                ? (data.cluster_id as number)
                : null,
            case_name:
              typeof data.case_name === "string"
                ? (data.case_name as string)
                : null,
            citation:
              typeof data.citation === "string"
                ? (data.citation as string)
                : null,
            url: data.url as string,
            pdfUrl:
              typeof data.pdfUrl === "string"
                ? (data.pdfUrl as string)
                : null,
            dateFiled:
              typeof data.dateFiled === "string"
                ? (data.dateFiled as string)
                : null,
            document: isPanelDocument(data.document)
                ? data.document
                : undefined,
          });
          continue;
        }

        if (data.type === "case_opinions") {
          pushEvent({
            type: "case_opinions",
            cluster_id:
              typeof data.cluster_id === "number"
                ? (data.cluster_id as number)
                : 0,
            document: isPanelDocument(data.document)
                ? data.document
                : undefined,
          });
          continue;
        }

        if (data.type === "mcp_tool_start") {
          pushEvent({
            type: "mcp_tool_call",
            connector_id: "",
            connector_name: "",
            tool_name: (data.name as string) ?? "",
            openai_tool_name: (data.name as string) ?? "",
            status: "ok",
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "mcp_tool_result") {
          const openaiToolName = (data.name as string) ?? "";
          updateMatchingEvent(
            (e) =>
              e.type === "mcp_tool_call" &&
              e.openai_tool_name === openaiToolName &&
              !!e.isStreaming,
            () => ({
              type: "mcp_tool_call",
              connector_id: "",
              connector_name:
                typeof data.connector_name === "string"
                  ? (data.connector_name as string)
                  : "",
              tool_name:
                typeof data.tool_name === "string"
                  ? (data.tool_name as string)
                  : openaiToolName,
              openai_tool_name: openaiToolName,
              status: data.status === "error" ? "error" : "ok",
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              approval_id:
                typeof data.approval_id === "string"
                  ? (data.approval_id as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (
          data.type === "turn_usage" &&
          typeof data.input === "number" &&
          typeof data.output === "number" &&
          typeof data.cost === "number"
        ) {
          // Sent once the answer's text is done. Kept with the answer and
          // never drawn as a timeline line (see AssistantMessage).
          pushEvent({
            type: "turn_usage",
            input: data.input,
            output: data.output,
            cost: data.cost,
          });
          continue;
        }

        if (data.type === "step_summary") {
          // A summary written after its step streamed: it goes on the step.
          const summary = stepSummaryFrom(data.summary);
          const target = data.target as Record<string, unknown> | undefined;
          if (!summary || !target) continue;
          if (target.kind === "reasoning" && typeof target.id === "string") {
            updateMatchingEvent(
              (e) => e.type === "reasoning" && e.id === target.id,
              (e) => ({ ...e, summary }) as AssistantEvent,
            );
          } else if (target.kind === "code_cell" && typeof target.call_id === "string") {
            updateMatchingEvent(
              (e) => e.type === "code_cell" && e.call_id === target.call_id,
              (e) => ({ ...e, summary }) as AssistantEvent,
            );
          }
          continue;
        }

        if (data.type === "run_summary") {
          const summary = stepSummaryFrom(data.summary);
          if (summary && typeof data.steps === "number") {
            pushEvent({ type: "run_summary", summary, steps: data.steps });
          }
          continue;
        }

        if (data.type === "web_search" || data.type === "web_fetch") {
          const event = webEventFrom(data);
          if (event) pushEvent(event);
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "code_cell") {
          const event = codeCellEventFrom(data);
          if (!event) continue;
          // Sent when the cell starts and again when it ends: one line.
          const updated = updateMatchingEvent(
            (e) => e.type === "code_cell" && e.call_id === event.call_id,
            () => event,
          );
          if (!updated) pushEvent(event);
          continue;
        }

        if (data.type === "code_approval") {
          const event = codeApprovalEventFrom(data);
          if (!event) continue;
          // Sent while it waits and again with the answer: one line.
          const updated = updateMatchingEvent(
            (e) => e.type === "code_approval" && e.call_id === event.call_id,
            () => event,
          );
          if (!updated) pushEvent(event);
          continue;
        }

        if (data.type === "subagent") {
          const event = subagentEventFrom(data);
          if (!event) continue;
          // Sent when the child starts and again when it ends: one line.
          const updated = updateMatchingEvent(
            (e) => e.type === "subagent" && e.child_id === event.child_id,
            () => event,
          );
          if (!updated) pushEvent(event);
          if (event.status !== "running") pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "courtlistener_search_case_law_start") {
          pushEvent({
            type: "courtlistener_search_case_law",
            query: (data.query as string) ?? "",
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "courtlistener_search_case_law") {
          updateMatchingEvent(
            (e) =>
              e.type === "courtlistener_search_case_law" &&
              e.query === (data.query as string) &&
              !!e.isStreaming,
            () => ({
              type: "courtlistener_search_case_law",
              query: (data.query as string) ?? "",
              result_count:
                typeof data.result_count === "number"
                  ? (data.result_count as number)
                  : 0,
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "courtlistener_get_cases_start") {
          pushEvent({
            type: "courtlistener_get_cases",
            cluster_ids: Array.isArray(data.cluster_ids)
              ? (data.cluster_ids as unknown[]).filter(
                  (value: unknown): value is number =>
                    typeof value === "number",
                )
              : [],
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "courtlistener_get_cases") {
          updateMatchingEvent(
            (e) => e.type === "courtlistener_get_cases" && !!e.isStreaming,
            () => ({
              type: "courtlistener_get_cases",
              cluster_ids: Array.isArray(data.cluster_ids)
                ? (data.cluster_ids as unknown[]).filter(
                    (value: unknown): value is number =>
                      typeof value === "number",
                  )
                : [],
              case_count:
                typeof data.case_count === "number"
                  ? (data.case_count as number)
                  : 0,
              opinion_count:
                typeof data.opinion_count === "number"
                  ? (data.opinion_count as number)
                  : 0,
              cases: parseCourtlistenerEventCases(data.cases),
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "courtlistener_find_in_case_start") {
          const searches = parseCourtlistenerCaseSearches(data.searches);
          pushEvent({
            type: "courtlistener_find_in_case",
            cluster_id: searches?.length
              ? null
              : typeof data.cluster_id === "number"
                ? (data.cluster_id as number)
                : null,
            query: searches?.length ? "" : ((data.query as string) ?? ""),
            searches,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "courtlistener_find_in_case") {
          const searches = parseCourtlistenerCaseSearches(data.searches);
          updateMatchingEvent(
            (e) =>
              e.type === "courtlistener_find_in_case" &&
              (searches?.length
                ? Array.isArray(e.searches)
                : e.cluster_id ===
                    (typeof data.cluster_id === "number"
                      ? (data.cluster_id as number)
                      : null) && e.query === (data.query as string)) &&
              !!e.isStreaming,
            () => ({
              type: "courtlistener_find_in_case",
              cluster_id: searches?.length
                ? null
                : typeof data.cluster_id === "number"
                  ? (data.cluster_id as number)
                  : null,
              query: searches?.length ? "" : ((data.query as string) ?? ""),
              total_matches:
                typeof data.total_matches === "number"
                  ? (data.total_matches as number)
                  : 0,
              searches,
              case_name:
                typeof data.case_name === "string"
                  ? (data.case_name as string)
                  : null,
              citation:
                typeof data.citation === "string"
                  ? (data.citation as string)
                  : null,
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "courtlistener_read_case_start") {
          pushEvent({
            type: "courtlistener_read_case",
            cluster_id:
              typeof data.cluster_id === "number"
                ? (data.cluster_id as number)
                : null,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "courtlistener_read_case") {
          updateMatchingEvent(
            (e) =>
              e.type === "courtlistener_read_case" &&
              e.cluster_id ===
                (typeof data.cluster_id === "number"
                  ? (data.cluster_id as number)
                  : null) &&
              !!e.isStreaming,
            () => ({
              type: "courtlistener_read_case",
              cluster_id:
                typeof data.cluster_id === "number"
                  ? (data.cluster_id as number)
                  : null,
              case_name:
                typeof data.case_name === "string"
                  ? (data.case_name as string)
                  : null,
              citation:
                typeof data.citation === "string"
                  ? (data.citation as string)
                  : null,
              opinion_count:
                typeof data.opinion_count === "number"
                  ? (data.opinion_count as number)
                  : 0,
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "courtlistener_verify_citations_start") {
          pushEvent({
            type: "courtlistener_verify_citations",
            citation_count:
              typeof data.citation_count === "number"
                ? (data.citation_count as number)
                : 0,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "courtlistener_verify_citations") {
          updateMatchingEvent(
            (e) =>
              e.type === "courtlistener_verify_citations" &&
              !!e.isStreaming,
            () => ({
              type: "courtlistener_verify_citations",
              citation_count:
                typeof data.citation_count === "number"
                  ? (data.citation_count as number)
                  : 0,
              match_count:
                typeof data.match_count === "number"
                  ? (data.match_count as number)
                  : 0,
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "doc_read_start") {
          pushEvent({
            type: "doc_read",
            filename: data.filename as string,
            document_id:
              typeof data.document_id === "string"
                ? (data.document_id as string)
                : undefined,
            version_id:
              typeof data.version_id === "string"
                ? (data.version_id as string)
                : null,
            version_number:
              typeof data.version_number === "number"
                ? (data.version_number as number)
                : null,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "ask_inputs") {
          const eventId =
            typeof data.event_id === "string" ? data.event_id.trim() : "";
          const rawItems = Array.isArray(data.items)
            ? (data.items as unknown[])
            : [];
          const items = rawItems.reduce<
            Extract<AssistantEvent, { type: "ask_inputs" }>["items"]
          >((acc, item, index) => {
            if (!item || typeof item !== "object") return acc;
            const row = item as Record<string, unknown>;
            if (row.kind === "approval") {
              // The dispatcher creates approvals independently of the model's
              // questions. Keep their exact IDs and reviewed action data so a
              // live pause renders the same prompt as restored chat history.
              if (isConnectorApprovalItem(row)) acc.push(row);
              return acc;
            }
            // Publish cards, thread delivery cards, and credential requests are built
            // by the server too: keep them whole, or the live pause shows no card at all.
            if (
                row.kind === "publish" ||
                row.kind === "corpus_publish" ||
                row.kind === "secret" ||
                row.kind === "deliver_to_thread"
            ) {
              if (
                  isPublishRequestItem(row) ||
                  isCorpusPublishRequestItem(row) ||
                  isSecretRequestItem(row) ||
                  isDeliverToThreadRequestItem(row)
              ) {
                  acc.push(row);
              }
              return acc;
            }
            const id =
              typeof row.id === "string" && row.id.trim()
                ? row.id.trim()
                : `input-${index + 1}`;
            if (
              row.kind === "choice" ||
              row.kind === "multi_choice"
            ) {
              const options = Array.isArray(row.options)
                ? (row.options as unknown[]).flatMap((option) => {
                    if (!option || typeof option !== "object") return [];
                    const optionRow = option as Record<string, unknown>;
                    const value =
                      typeof optionRow.value === "string"
                        ? optionRow.value
                        : typeof optionRow.label === "string"
                          ? optionRow.label
                          : "";
                    if (!value.trim()) return [];
                    return [
                      {
                        value,
                      },
                    ];
                  })
                : [];
              // The server refuses a question without words or options, so
              // one arriving here is malformed: drop it rather than show the
              // user a placeholder question.
              const question =
                typeof row.question === "string" ? row.question.trim() : "";
              if (!question || options.length === 0) return acc;
              acc.push({
                id,
                kind: row.kind,
                question,
                options,
                allow_other: row.allow_other !== false,
                other_label:
                  typeof row.other_label === "string"
                    ? row.other_label
                    : "Other",
                response_prefix:
                  typeof row.response_prefix === "string"
                    ? row.response_prefix
                    : undefined,
              });
              return acc;
            }
            if (row.kind === "text") {
              const question =
                typeof row.question === "string" ? row.question.trim() : "";
              if (!question) return acc;
              acc.push({
                id,
                kind: "text" as const,
                question,
                response_prefix:
                  typeof row.response_prefix === "string"
                    ? row.response_prefix
                    : undefined,
              });
              return acc;
            }
            if (row.kind === "documents") {
              const documentTypes = Array.isArray(row.document_types)
                ? (row.document_types as unknown[])
                    .filter(
                      (type): type is string => typeof type === "string",
                    )
                    .map((type) => type.trim())
                    .filter(Boolean)
                : [];
              acc.push({
                id,
                kind: "documents" as const,
                document_types: documentTypes,
                response_prefix:
                  typeof row.response_prefix === "string"
                    ? row.response_prefix
                    : undefined,
              });
              return acc;
            }
            return acc;
          }, []);
          if (eventId && items.length > 0) {
            pushEvent({ type: "ask_inputs", event_id: eventId, items });
          }
          continue;
        }

        if (data.type === "doc_read") {
          updateMatchingEvent(
            (e) =>
              e.type === "doc_read" &&
              e.filename === data.filename &&
              !!e.isStreaming,
            (e) => {
              const event = e as Extract<
                AssistantEvent,
                { type: "doc_read" }
              >;
              return {
                ...event,
                document_id:
                  typeof data.document_id === "string"
                    ? (data.document_id as string)
                    : event.document_id,
                version_id:
                  typeof data.version_id === "string"
                    ? (data.version_id as string)
                    : event.version_id,
                version_number:
                  typeof data.version_number === "number"
                    ? (data.version_number as number)
                    : event.version_number,
                isStreaming: false,
              };
            },
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "doc_find_start") {
          pushEvent({
            type: "doc_find",
            filename: data.filename as string,
            document_id:
              typeof data.document_id === "string"
                ? (data.document_id as string)
                : undefined,
            version_id:
              typeof data.version_id === "string"
                ? (data.version_id as string)
                : null,
            version_number:
              typeof data.version_number === "number"
                ? (data.version_number as number)
                : null,
            query: (data.query as string) ?? "",
            total_matches: 0,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "doc_find") {
          updateMatchingEvent(
            (e) =>
              e.type === "doc_find" &&
              e.filename === data.filename &&
              e.query === (data.query as string) &&
              !!e.isStreaming,
            (e) => {
              const event = e as Extract<
                AssistantEvent,
                { type: "doc_find" }
              >;
              return {
                ...event,
                document_id:
                  typeof data.document_id === "string"
                    ? (data.document_id as string)
                    : event.document_id,
                version_id:
                  typeof data.version_id === "string"
                    ? (data.version_id as string)
                    : event.version_id,
                version_number:
                  typeof data.version_number === "number"
                    ? (data.version_number as number)
                    : event.version_number,
                isStreaming: false,
                total_matches:
                  typeof data.total_matches === "number"
                    ? (data.total_matches as number)
                    : event.total_matches,
              };
            },
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "doc_created_start") {
          pushEvent({
            type: "doc_created",
            filename: data.filename as string,
            download_url: "",
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "doc_download") {
          pushEvent({
            type: "doc_download",
            filename: data.filename as string,
            download_url: data.download_url as string,
          });
          continue;
        }

        if (data.type === "doc_created") {
          updateMatchingEvent(
            (e) =>
              e.type === "doc_created" &&
              e.filename === data.filename &&
              !!e.isStreaming,
            (e) => {
              const next: Extract<AssistantEvent, { type: "doc_created" }> =
                {
                  type: "doc_created",
                  filename: (e as { filename: string }).filename,
                  download_url: data.download_url as string,
                  isStreaming: false,
                };
              if (typeof data.document_id === "string") {
                next.document_id = data.document_id as string;
              }
              if (typeof data.version_id === "string") {
                next.version_id = data.version_id as string;
              }
              if (typeof data.version_number === "number") {
                next.version_number = data.version_number as number;
              }
              return next;
            },
          );
          pushThinkingPlaceholder();
          continue;
        }

        // show_media's frame: the event is complete when it arrives, unlike
        // the doc_* pairs that wait for a second frame to fill in ids.
        if (data.type === "media") {
          if (
            typeof data.document_id === "string" &&
            typeof data.filename === "string" &&
            (data.kind === "image" || data.kind === "audio" || data.kind === "video")
          ) {
            pushEvent({
              type: "media",
              document_id: data.document_id as string,
              version_id:
                typeof data.version_id === "string"
                  ? (data.version_id as string)
                  : null,
              version_number:
                typeof data.version_number === "number"
                  ? (data.version_number as number)
                  : null,
              filename: data.filename as string,
              kind: data.kind,
              ...(typeof data.caption === "string" && data.caption
                ? { caption: data.caption as string }
                : {}),
            });
          }
          continue;
        }

        if (data.type === "doc_replicate_start") {
          pushEvent({
            type: "doc_replicated",
            filename: data.filename as string,
            count:
              typeof data.count === "number" ? (data.count as number) : 1,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "doc_replicated") {
          updateMatchingEvent(
            (e) =>
              e.type === "doc_replicated" &&
              e.filename === data.filename &&
              !!e.isStreaming,
            () => ({
              type: "doc_replicated",
              filename: data.filename as string,
              count:
                typeof data.count === "number"
                  ? (data.count as number)
                  : Array.isArray(data.copies)
                    ? (data.copies as unknown[]).length
                    : 1,
              copies: Array.isArray(data.copies)
                ? (data.copies as {
                    new_filename: string;
                    document_id: string;
                    version_id: string;
                  }[])
                : undefined,
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "doc_edited_start") {
          pushEvent({
            type: "doc_edited",
            filename: data.filename as string,
            document_id: "",
            version_id: "",
            download_url: "",
            annotations: [],
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "doc_edited") {
          updateMatchingEvent(
            (e) =>
              e.type === "doc_edited" &&
              e.filename === data.filename &&
              !!e.isStreaming,
            () => ({
              type: "doc_edited",
              filename: data.filename as string,
              document_id: (data.document_id as string) ?? "",
              version_id: (data.version_id as string) ?? "",
              version_number:
                typeof data.version_number === "number"
                  ? (data.version_number as number)
                  : null,
              download_url: (data.download_url as string) ?? "",
              annotations: Array.isArray(data.annotations)
                ? (data.annotations as import("@/app/components/shared/types").EditAnnotation[])
                : [],
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "citations") {
          const status =
            data.status === "started" ||
            data.status === "partial" ||
            data.status === "final"
              ? data.status
              : "final";
          const incoming = (data.citations ?? []) as Citation[];
          if (status === "started" || status === "partial") {
            updateLatestAssistantMessage((message) => ({
              ...message,
              citations: incoming,
              citationStatus: status,
            }));
            continue;
          }
          // End-of-stream signal — scrub any lingering
          // placeholders so they don't persist into the
          // finalised message. First finalize content so adding
          // citations cannot re-render the markdown/citation view
          // against a streaming block.
          finalizeStreamingContent();
          clearStreamingPlaceholders();
          updateLatestAssistantMessage((message) => ({
            ...message,
            citations: incoming,
            citationStatus: incoming.length ? "final" : undefined,
          }));
          continue;
        }
    } catch (e) {
      console.warn("[useAssistantChat] failed to handle SSE event:", data, e);
    }
  }

  finalizeStreamingReasoning();
  return completed;
}

/** What the sender reads when their send was refused for that reason. */
export const TURN_IN_PROGRESS_MESSAGE =
  "Someone else is generating a response in this chat. Nothing was sent; send again once it finishes.";

/**
 * The server refused the send because another turn is generating into the
 * thread, usually a colleague's (a shared chat). Nothing was stored.
 */
export class TurnRefusedError extends Error {
  constructor(readonly status: number, message?: string) {
    super(message ?? `Chat request failed with status ${status}`);
    this.name = "TurnRefusedError";
  }
}

export class TurnInProgressError extends TurnRefusedError {
  constructor(readonly generatingUserId: string | null) {
    super(409, "A response is already being generated for this chat.");
    this.name = "TurnInProgressError";
  }
}

function abortReason(fallback?: unknown): Error {
  return isAbortError(fallback)
    ? (fallback as Error)
    : new DOMException("The operation was aborted.", "AbortError");
}

async function reconcileTurnFromHistory(
  cursor: TurnCursor,
  turn: AssistantTurnHandle,
  sink: TurnEventSink,
  signal?: AbortSignal,
): Promise<boolean> {
  const chatId = cursor.chatId;
  const assistantId = turn.turn.assistant.id;
  if (!chatId || !assistantId) return false;
  const detail = await (async () => getChat(chatId, signal))().catch(
    () => null,
  );
  const saved = detail?.messages?.find(
    (m) => m.role === "assistant" && m.id === assistantId,
  );
  if (!saved || detail?.active_turn?.id === cursor.turnId) return false;
  sink.clearStreamingPlaceholders();
  sink.eventsRef.current = saved.events ?? [];
  turn.setLoadingCitations(false);
  turn.update(() => saved);
  return true;
}

/**
 * Read a turn to its end, reconnecting to the server's copy of it when the
 * connection drops. `open` produces the first response (the POST that starts
 * the turn, or a resume GET); after that, every retry is a resume from the
 * frame after the last one seen, under the reconnect policy in
 * shared/lib/turnReconnect.ts: a blip is retried at once and a restarting
 * server is waited out, and a server that resumed the turn after restarting
 * replays it from the start (`turn_restarted`). An abort — Stop — is never
 * retried, and neither is a turn the server no longer knows once the
 * policy's 404 grace has passed: the original failure surfaces.
 */
export async function readAssistantTurn(args: {
  open: () => Promise<Response>;
  turn: AssistantTurnHandle;
  sink: TurnEventSink;
  cursor: TurnCursor;
  signal?: AbortSignal;
  hooks?: TurnStreamHooks;
  reconnect?: TurnReconnectOptions;
}): Promise<void> {
  const { turn, sink, cursor, signal, hooks } = args;
  const policy = createTurnReconnectPolicy(args.reconnect);
  // The turn's first response is bounded: the request may already have
  // started a server-side turn, so it cannot be retried — but a network that
  // stalls instead of refusing would otherwise hold the composer forever.
  const { promise: openDeadline, reject: openTimedOut } =
    Promise.withResolvers<never>();
  const openTimer = setTimeout(
    () => openTimedOut(new Error("The chat request did not answer in time.")),
    45_000,
  );
  let response: Response;
  try {
    response = await Promise.race([args.open(), openDeadline]);
  } finally {
    clearTimeout(openTimer);
  }
  if (!response.ok) {
    if (response.status === 409) {
      const body = (await response.json().catch(() => null)) as {
        code?: string;
        generating?: { user_id?: string | null } | null;
      } | null;
      if (body?.code === "turn_in_progress") {
        throw new TurnInProgressError(body.generating?.user_id ?? null);
      }
    } else {
      await response.body?.cancel().catch(() => {});
    }
    if (response.status >= 400 && response.status < 500) {
      throw new TurnRefusedError(response.status);
    }
    throw new Error(`Chat request failed with status ${response.status}`);
  }
  for (;;) {
    let error: unknown;
    const seenBefore = cursor.lastSeq;
    try {
      const completed = await consumeAssistantTurnStream(response, {
        turn,
        sink,
        cursor,
        signal,
        hooks,
      });
      if (completed || !cursor.turnId) return;
      error = new Error("SSE stream ended before [DONE]");
    } catch (caught) {
      error = caught;
    }
    // Only our own signal is a Stop. WebKit can fail a read with an
    // AbortError on its own, for one when an app in the background loses
    // its connection; that is a dropped stream to resume, not the person.
    if (signal?.aborted || !cursor.chatId || !cursor.turnId) {
      throw signal?.aborted ? abortReason(error) : error;
    }
    if (cursor.lastSeq !== seenBefore) policy.recovered();
    let failure: TurnReconnectFailure = { kind: "stream" };
    for (;;) {
      const delay = policy.next(failure);
      if (delay === null) throw error;
      await waitForReconnect(delay, signal);
      let resumed: Response;
      try {
        resumed = await streamChatTurn({
          chatId: cursor.chatId,
          turnId: cursor.turnId,
          from: cursor.lastSeq + 1,
          incarnation: cursor.incarnation,
          signal,
        });
      } catch (fetchError) {
        if (signal?.aborted) {
          throw abortReason(fetchError);
        }
        failure = { kind: "unreachable" };
        continue;
      }
      if (!resumed.ok) {
        await resumed.body?.cancel().catch(() => {});
        if (
          resumed.status === 404 &&
          (await reconcileTurnFromHistory(cursor, turn, sink, signal))
        ) {
          return;
        }
        failure = { kind: "status", status: resumed.status };
        continue;
      }
      response = resumed;
      break;
    }
  }
}
