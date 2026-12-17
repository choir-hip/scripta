import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantEvent, Message } from "@/app/components/shared/types";
import type { ConnectorApprovalItem } from "@mike/contracts";
import { getChat, streamChatTurn } from "./mikeApi";
import { beginAssistantTurn } from "./assistantTurns";
import {
  consumeAssistantTurnStream,
  createTurnCursor,
  createTurnEventSink,
  readAssistantTurn,
  TurnInProgressError,
} from "./assistantTurnStream";

vi.mock("./mikeApi", () => ({
  getChat: vi.fn(),
  streamChatTurn: vi.fn(),
  stopChatTurn: vi.fn(),
}));
const getChatMock = vi.mocked(getChat);
const streamChatTurnMock = vi.mocked(streamChatTurn);

/** An SSE body that emits the given chunks; `fail` makes it error out after them. */
function sseResponse(chunks: string[], opts?: { fail?: boolean | Error; status?: number }) {
  const encoder = new TextEncoder();
  // `fail` errors the stream only once the consumer has drained the queued
  // chunks (pull runs when it asks for more), so the frames arrive first.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!opts?.fail) controller.close();
    },
    pull(controller) {
      if (opts?.fail) {
        controller.error(opts.fail instanceof Error ? opts.fail : new TypeError("network error"));
      }
    },
  });
  return new Response(stream, { status: opts?.status ?? 200 });
}
const frame = (seq: number, data: object) => `id: ${seq}\ndata: ${JSON.stringify(data)}\n\n`;
const text = (message: Message) =>
  (message.events ?? []).map((e) => (e.type === "content" ? e.text : "")).join("");
const begin = () =>
  beginAssistantTurn("chat-a", {
    userMessage: { role: "user", content: "hello" },
    assistant: { role: "assistant", content: "", citations: [], events: [] },
    cancel: vi.fn(),
  });

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("consumeAssistantTurnStream", () => {
  it("tracks the chat, turn and last sequence number from the frames", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const cursor = createTurnCursor("chat-a");
    const onChatId = vi.fn();
    await consumeAssistantTurnStream(
      sseResponse([
        frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1", assistantMessageId: "answer-1" }),
        frame(2, { type: "content_delta", text: "Hel" }),
        frame(3, { type: "content_delta", text: "lo" }),
        "id: 4\ndata: [DONE]\n\n",
      ]),
      { turn, sink, cursor, hooks: { onChatId } },
    );
    expect(cursor).toEqual({ chatId: "chat-a", turnId: "turn-1", lastSeq: 4 });
    expect(onChatId).toHaveBeenCalledWith("chat-a", "answer-1", undefined);
    expect(turn.turn.assistant.id).toBe("answer-1");
    expect(text(turn.turn.assistant)).toBe("Hello");
    turn.finish();
  });

  it("stamps the optimistic user message when the frame names it", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const cursor = createTurnCursor("chat-a");
    const onChatId = vi.fn();
    await consumeAssistantTurnStream(
      sseResponse([
        frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1", assistantMessageId: "answer-1", userMessageId: "user-1" }),
        "id: 2\ndata: [DONE]\n\n",
      ]),
      { turn, sink, cursor, hooks: { onChatId } },
    );
    expect(onChatId).toHaveBeenCalledWith("chat-a", "answer-1", "user-1");
    expect(turn.turn.userMessage?.id).toBe("user-1");
    turn.finish();
  });

  it("labels the answer when the server reports the turn was stopped elsewhere", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    await consumeAssistantTurnStream(
      sseResponse([
        frame(1, { type: "content_delta", text: "Partial" }),
        frame(2, { type: "cancelled" }),
        "data: [DONE]\n\n",
      ]),
      { turn, sink, cursor: createTurnCursor("chat-a") },
    );
    expect(turn.turn.assistant.events).toEqual([
      { type: "content", text: "Partial" },
      { type: "content", text: "Cancelled by user." },
    ]);
    turn.finish();
  });
});

describe("readAssistantTurn", () => {
  it("preserves the answer when a silent connection later delivers the remaining frames", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(current) {
        controller = current;
        current.enqueue(encoder.encode(
          frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" }) +
          frame(2, { type: "content_delta", text: "Hello" }),
        ));
      },
      cancel() {
        cancelled = true;
      },
    });
    try {
      const read = readAssistantTurn({
        open: async () => new Response(stream),
        turn,
        sink: createTurnEventSink(turn, []),
        cursor: createTurnCursor("chat-a"),
      }).then(() => null, (error: unknown) => error);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      if (!cancelled) {
        controller.enqueue(encoder.encode(
          frame(3, { type: "content_delta", text: " world" }) +
          "id: 4\ndata: [DONE]\n\n",
        ));
        controller.close();
      }

      expect(await read).toBeNull();
      expect(text(turn.turn.assistant)).toBe("Hello world");
    } finally {
      turn.finish();
    }
  });

  it("ignores an incarnation frame without a string", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const cursor = createTurnCursor("chat-a");
    await readAssistantTurn({
      open: async () =>
        sseResponse(['data: {"type":"stream_incarnation","incarnation":42}\n\n', "data: [DONE]\n\n"]),
      turn,
      sink,
      cursor,
    });
    expect(cursor.incarnation).toBeUndefined();
    turn.finish();
  });

  it("resumes a stream that WebKit aborted without a Stop", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const backgrounded = new DOMException("Fetch is aborted", "AbortError");
    streamChatTurnMock
      .mockRejectedValueOnce(new DOMException("Fetch is aborted", "AbortError"))
      .mockResolvedValueOnce(sseResponse([frame(2, { type: "content_delta", text: "still going" }), "id: 3\ndata: [DONE]\n\n"]));
    const read = readAssistantTurn({
      open: async () =>
        sseResponse([frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" })], { fail: backgrounded }),
      turn,
      sink,
      cursor: createTurnCursor("chat-a"),
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await read;
    expect(streamChatTurnMock).toHaveBeenCalledTimes(2);
    expect(text(turn.turn.assistant)).toBe("still going");
    turn.finish();
  });

  it("keeps retrying when a re-attached stream drops before any new frame", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const cursor = createTurnCursor("chat-a");
    streamChatTurnMock
      .mockResolvedValueOnce(sseResponse([], { fail: true }))
      .mockResolvedValueOnce(sseResponse([frame(2, { type: "content_delta", text: "late" }), "id: 3\ndata: [DONE]\n\n"]));
    const read = readAssistantTurn({
      open: async () =>
        sseResponse([frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" })], { fail: true }),
      turn,
      sink,
      cursor,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await read;
    expect(streamChatTurnMock).toHaveBeenCalledTimes(2);
    expect(text(turn.turn.assistant)).toBe("late");
    turn.finish();
  });

  it("surfaces Stop as an abort when Stop lands during a re-attach", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const opened = () =>
      sseResponse([frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" })], { fail: true });

    const stopped = new AbortController();
    streamChatTurnMock.mockImplementationOnce(async () => {
      stopped.abort();
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    const first = readAssistantTurn({ open: async () => opened(), turn, sink, cursor: createTurnCursor("chat-a"), signal: stopped.signal });
    const firstOutcome = first.then(() => "resolved", (error: Error) => error.name);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await firstOutcome).toBe("AbortError");

    const stoppedAgain = new AbortController();
    streamChatTurnMock.mockImplementationOnce(async () => {
      stoppedAgain.abort();
      throw new TypeError("Failed to fetch");
    });
    const second = readAssistantTurn({ open: async () => opened(), turn, sink, cursor: createTurnCursor("chat-a"), signal: stoppedAgain.signal });
    const secondOutcome = second.then(() => "resolved", (error: Error) => error.name);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await secondOutcome).toBe("AbortError");
    turn.finish();
  });

  it("resumes from the frame after the last one seen when the connection drops", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const cursor = createTurnCursor("chat-a");
    streamChatTurnMock.mockResolvedValueOnce(
      sseResponse([frame(3, { type: "content_delta", text: " world" }), "id: 4\ndata: [DONE]\n\n"]),
    );
    const read = readAssistantTurn({
      open: async () =>
        sseResponse(
          [
            frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" }),
            frame(2, { type: "content_delta", text: "Hello" }),
          ],
          { fail: true },
        ),
      turn,
      sink,
      cursor,
    });
    await vi.advanceTimersByTimeAsync(1000);
    await read;
    expect(streamChatTurnMock).toHaveBeenCalledWith({
      chatId: "chat-a",
      turnId: "turn-1",
      from: 3,
      signal: undefined,
    });
    expect(text(turn.turn.assistant)).toBe("Hello world");
    expect(cursor.lastSeq).toBe(4);
    turn.finish();
  });

  it("reconnects when a named turn stream ends at EOF without [DONE]", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const cursor = createTurnCursor("chat-a");
    streamChatTurnMock.mockResolvedValueOnce(
      sseResponse([
        frame(3, { type: "content_delta", text: " world" }),
        "id: 4\ndata: [DONE]\n\n",
      ]),
    );
    const read = readAssistantTurn({
      open: async () =>
        sseResponse([
          frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1", assistantMessageId: "answer-1" }),
          frame(2, { type: "content_delta", text: "Hello" }),
        ]),
      turn,
      sink,
      cursor,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await read;
    expect(streamChatTurnMock).toHaveBeenCalledWith({
      chatId: "chat-a",
      turnId: "turn-1",
      from: 3,
      incarnation: undefined,
      signal: undefined,
    });
    expect(text(turn.turn.assistant)).toBe("Hello world");
    turn.finish();
  });

  it("resolves a 404 turn_not_found after the replay window to the saved answer", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    streamChatTurnMock
      .mockResolvedValueOnce(sseResponse([], { status: 404 }))
      .mockResolvedValueOnce(sseResponse([], { status: 404 }));
    getChatMock
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({
        chat: { id: "chat-a" } as never,
        messages: [
          { id: "u1", role: "user", content: "hello" },
          {
            id: "answer-1",
            role: "assistant",
            content: "",
            events: [{ type: "content", text: "Saved complete answer" }],
          },
        ],
        active_turn: null,
        generating: null,
      });
    const read = readAssistantTurn({
      open: async () =>
        sseResponse(
          [
            frame(1, {
              type: "chat_id",
              chatId: "chat-a",
              turnId: "turn-1",
              assistantMessageId: "answer-1",
            }),
            frame(2, { type: "content_delta", text: "Partial" }),
          ],
          { fail: true },
        ),
      turn,
      sink,
      cursor: createTurnCursor("chat-a"),
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await read;
    expect(streamChatTurnMock).toHaveBeenCalledTimes(2);
    expect(getChatMock).toHaveBeenCalledWith("chat-a", undefined);
    expect(text(turn.turn.assistant)).toBe("Saved complete answer");
    expect(turn.turn.assistant.error).toBeUndefined();
    turn.finish();
  });

  it("surfaces the original failure when the server no longer has the turn", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    streamChatTurnMock.mockImplementation(async () => sseResponse([], { status: 404 }));
    const read = readAssistantTurn({
      open: async () =>
        sseResponse([frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" })], { fail: true }),
      turn,
      sink,
      cursor: createTurnCursor("chat-a"),
    });
    const outcome = read.then(() => "resolved", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await outcome).toBe("network error");
    // A restarting server may answer 404 until it re-registers the turn, so
    // 404s are retried for 15 s (from 0.4 s to 16 s here), then given up.
    expect(streamChatTurnMock).toHaveBeenCalledTimes(6);
    turn.finish();
  });

  it("does not retry before the turn has a name, after Stop, or past the retry budget", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    // No chat_id frame yet: nothing to resume.
    await expect(
      readAssistantTurn({
        open: async () => sseResponse([frame(1, { type: "content_delta", text: "x" })], { fail: true }),
        turn,
        sink,
        cursor: createTurnCursor("chat-a"),
      }),
    ).rejects.toThrow("network error");
    expect(streamChatTurnMock).not.toHaveBeenCalled();

    // Stop aborts the read; an abort is final.
    const controller = new AbortController();
    const aborted = readAssistantTurn({
      open: async () => {
        controller.abort();
        return sseResponse([frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" })]);
      },
      turn,
      sink,
      cursor: createTurnCursor("chat-a"),
      signal: controller.signal,
    });
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    expect(streamChatTurnMock).not.toHaveBeenCalled();

    // The server stays unreachable: give up once the outage budget is spent.
    streamChatTurnMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const exhausted = readAssistantTurn({
      open: async () =>
        sseResponse([frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" })], { fail: true }),
      turn,
      sink,
      cursor: createTurnCursor("chat-a"),
      reconnect: { outageBudgetMs: 1_000 },
    });
    const outcome = exhausted.then(() => "resolved", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(5000);
    // The stream's own failure surfaces, not the last fetch's.
    expect(await outcome).toBe("network error");
    // At 400 ms and 1.2 s; the next would start past the 1 s budget.
    expect(streamChatTurnMock).toHaveBeenCalledTimes(2);
    turn.finish();
  });

  it("gives up a first response that never arrives", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const read = readAssistantTurn({
      // The request stalls: neither a refusal nor a body.
      open: () => new Promise<Response>(() => {}),
      turn,
      sink,
      cursor: createTurnCursor("chat-a"),
    });
    const outcome = read.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await outcome).toBe("The chat request did not answer in time.");
    turn.finish();
  });

  it("waits out a server restart and re-attaches to the resumed turn", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const cursor = createTurnCursor("chat-a");
    // Down (connection refused, then the gateway's 503), then up but not yet
    // re-registered (404), then the turn as the restarted server resumed it:
    // a new incarnation, replayed from its first frame.
    streamChatTurnMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(sseResponse([], { status: 503 }))
      .mockResolvedValueOnce(sseResponse([], { status: 404 }))
      .mockResolvedValueOnce(
        sseResponse([
          'data: {"type":"stream_incarnation","incarnation":"after"}\n\n',
          'data: {"type":"turn_restarted"}\n\n',
          frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" }),
          frame(2, { type: "content_delta", text: "Hello world." }),
          "id: 3\ndata: [DONE]\n\n",
        ]),
      );
    const read = readAssistantTurn({
      open: async () =>
        sseResponse(
          [
            'data: {"type":"stream_incarnation","incarnation":"before"}\n\n',
            frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" }),
            frame(2, { type: "content_delta", text: "Hello wor" }),
          ],
          { fail: true },
        ),
      turn,
      sink,
      cursor,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await read;
    expect(streamChatTurnMock).toHaveBeenCalledTimes(4);
    // Each attempt resumes after frame 2 of the incarnation it was numbered by.
    expect(streamChatTurnMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ turnId: "turn-1", from: 3, incarnation: "before" }),
    );
    // The replay replaced the partial answer instead of appending to it.
    expect(text(turn.turn.assistant)).toBe("Hello world.");
    expect(cursor).toMatchObject({ lastSeq: 3, incarnation: "after" });
    turn.finish();
  });

  it("keeps a turn that resumes within the same incarnation", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    streamChatTurnMock.mockResolvedValueOnce(
      sseResponse([
        'data: {"type":"stream_incarnation","incarnation":"same"}\n\n',
        frame(3, { type: "content_delta", text: "ld." }),
        "id: 4\ndata: [DONE]\n\n",
      ]),
    );
    const read = readAssistantTurn({
      open: async () =>
        sseResponse(
          [
            'data: {"type":"stream_incarnation","incarnation":"same"}\n\n',
            frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" }),
            frame(2, { type: "content_delta", text: "Hello wor" }),
          ],
          { fail: true },
        ),
      turn,
      sink,
      cursor: createTurnCursor("chat-a"),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await read;
    expect(text(turn.turn.assistant)).toBe("Hello world.");
    turn.finish();
  });

  it("rejects a response that is not ok before reading it", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    await expect(
      readAssistantTurn({
        open: async () => sseResponse([], { status: 409 }),
        turn,
        sink,
        cursor: createTurnCursor("chat-a"),
      }),
    ).rejects.toThrow("Chat request failed with status 409");
    turn.finish();
  });

  it("names who holds the thread when the send was refused for a running turn", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const refused = (body: unknown) => async () =>
      new Response(JSON.stringify(body), { status: 409 });
    const read = (open: () => Promise<Response>) =>
      readAssistantTurn({ open, turn, sink, cursor: createTurnCursor("chat-a") });

    const error = await read(
      refused({ code: "turn_in_progress", generating: { user_id: "partner" } }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TurnInProgressError);
    expect((error as TurnInProgressError).generatingUserId).toBe("partner");

    const anonymous = await read(refused({ code: "turn_in_progress" })).catch((e: unknown) => e);
    expect((anonymous as TurnInProgressError).generatingUserId).toBeNull();
    turn.finish();
  });
});

/* ------------------------------------------------------------------ */
/* Frame-handler coverage                                             */
/* ------------------------------------------------------------------ */

type Frame = Record<string, unknown>;

/** Feed `frames` through one turn and hand back the finished assistant message. */
const run = async (frames: Frame[], initial?: AssistantEvent[]) => {
  const turn = begin();
  const sink = createTurnEventSink(turn, initial ?? []);
  await consumeAssistantTurnStream(
    sseResponse([...frames.map((f, i) => frame(i + 1, f)), "data: [DONE]\n\n"]),
    { turn, sink, cursor: createTurnCursor("chat-a") },
  );
  const { assistant } = turn.turn;
  turn.finish();
  return assistant;
};
const eventsOf = async (frames: Frame[], initial?: AssistantEvent[]) =>
  (await run(frames, initial)).events;

const thinking = { type: "thinking", isStreaming: true };
/** An event replayed from the server's stored copy of an earlier turn. */
const storedEvent = (event: Record<string, unknown>) =>
  event as unknown as AssistantEvent;
/** The smallest object `isPanelDocument` accepts. */
const panelDocument = {
  document_id: "doc-1",
  title: "Roe v. Wade",
  type: "case",
  metadata: [],
  quotes: [],
};

describe("stream identity frames", () => {
  it("adopts the chat id without a turn id, an answer id or hooks", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const cursor = createTurnCursor();
    await consumeAssistantTurnStream(
      sseResponse([
        frame(1, { type: "chat_id", chatId: "chat-b", assistantMessageId: 7 }),
        "data: [DONE]\n\n",
      ]),
      { turn, sink, cursor },
    );
    expect(cursor).toEqual({ chatId: "chat-b", lastSeq: 1 });
    expect(turn.turn.assistant.id).toBeUndefined();
    turn.finish();
  });

  it("ignores a frame id that is not a sequence number", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const cursor = createTurnCursor("chat-a");
    await consumeAssistantTurnStream(
      sseResponse([
        `id: not-a-number\ndata: ${JSON.stringify({ type: "content_delta", text: "a" })}\n\n`,
        "data: [DONE]\n\n",
      ]),
      { turn, sink, cursor },
    );
    expect(cursor.lastSeq).toBe(0);
    turn.finish();
  });

  it("reports a renamed chat to the host only when the frame is well formed", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const onChatTitle = vi.fn();
    await consumeAssistantTurnStream(
      sseResponse([
        frame(1, { type: "chat_title", chatId: 7, title: "Kept" }),
        frame(2, { type: "chat_title", chatId: "chat-a", title: 7 }),
        frame(3, { type: "chat_title", chatId: "chat-a", title: "Renamed" }),
        "data: [DONE]\n\n",
      ]),
      { turn, sink, cursor: createTurnCursor("chat-a"), hooks: { onChatTitle } },
    );
    expect(onChatTitle).toHaveBeenCalledTimes(1);
    expect(onChatTitle).toHaveBeenCalledWith("chat-a", "Renamed");
    turn.finish();
  });

  it("tolerates a chat_title frame when the host registered no hook", async () => {
    expect(
      await eventsOf([{ type: "chat_title", chatId: "chat-a", title: "Renamed" }]),
    ).toEqual([]);
  });

  it("marks the turn as loading citations when content is done", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    await consumeAssistantTurnStream(
      sseResponse([frame(1, { type: "content_done" }), "data: [DONE]\n\n"]),
      { turn, sink, cursor: createTurnCursor("chat-a") },
    );
    expect(turn.turn.loadingCitations).toBe(true);
    turn.finish();
  });

  it("ignores a frame type it does not know", async () => {
    expect(await eventsOf([{ type: "something_new", text: "x" }])).toEqual([]);
  });
});

describe("error frames", () => {
  it("shows the server's message only when it is marked safe to display", async () => {
    const message = await run([
      { type: "error", message: "  Upstream is down  ", safe_to_display: true },
    ]);
    expect(message.error).toBe("Upstream is down");
    expect(message.events).toEqual([
      { type: "error", message: "Upstream is down", safe_to_display: true },
    ]);
  });

  it.each([
    ["an unsafe message", { message: "stack trace", safe_to_display: false }, {}],
    [
      "a blank safe message",
      { message: "   ", safe_to_display: true },
      { safe_to_display: true },
    ],
    [
      "a safe message that is not a string",
      { message: 42, safe_to_display: true },
      { safe_to_display: true },
    ],
    ["no message at all", {}, {}],
  ])("falls back to a generic message for %s", async (_label, extra, flag) => {
    const message = await run([{ type: "error", ...extra }]);
    expect(message.error).toBe("Sorry, something went wrong.");
    expect(message.events).toEqual([
      { type: "error", message: "Sorry, something went wrong.", ...flag },
    ]);
  });

  it("raises a rejected key as its own signal and stops the citation spinner", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const onRejectedApiKey = vi.fn();
    const onErrorFrame = vi.fn();
    await consumeAssistantTurnStream(
      sseResponse([
        frame(1, { type: "content_done" }),
        frame(2, { type: "reasoning_delta", text: "hmm" }),
        frame(3, { type: "tool_call_start", name: "t" }),
        frame(4, { type: "error", message: "bad key", code: "invalid_api_key" }),
        "data: [DONE]\n\n",
      ]),
      {
        turn,
        sink,
        cursor: createTurnCursor("chat-a"),
        hooks: { onRejectedApiKey, onErrorFrame },
      },
    );
    expect(onRejectedApiKey).toHaveBeenCalledTimes(1);
    expect(onErrorFrame).toHaveBeenCalledTimes(1);
    expect(turn.turn.loadingCitations).toBe(false);
    expect(turn.turn.assistant.events).toEqual([
      { type: "reasoning", text: "hmm" },
      {
        type: "error",
        message: "Sorry, something went wrong.",
        code: "invalid_api_key",
      },
    ]);
    turn.finish();
  });

  it("finalizes an in-flight content block before appending the error", async () => {
    expect(
      await eventsOf([
        { type: "content_delta", text: "Half an ans" },
        { type: "error", message: "boom" },
      ]),
    ).toEqual([
      { type: "content", text: "Half an ans" },
      { type: "error", message: "Sorry, something went wrong." },
    ]);
  });
});

describe("content and reasoning deltas", () => {
  it("starts a fresh content block after an interleaved event", async () => {
    expect(
      await eventsOf([
        { type: "content_delta", text: "before" },
        { type: "workflow_applied", workflow_id: "wf-1", title: "Intake" },
        { type: "content_delta", text: "after" },
      ]),
    ).toEqual([
      { type: "content", text: "before" },
      { type: "workflow_applied", workflow_id: "wf-1", title: "Intake" },
      { type: "content", text: "after", isStreaming: true },
    ]);
  });

  it("keeps a skill save's action and version, and drops anything else", async () => {
    expect(
      await eventsOf([
        { type: "workflow_applied", workflow_id: "w1", title: "nda", action: "saved", version_number: 3 },
        { type: "workflow_applied", workflow_id: "w2", title: "pdf", action: "installed", version_number: "x" },
        { type: "workflow_applied", workflow_id: "w3", title: "odd", action: "deleted" },
      ]),
    ).toEqual([
      { type: "workflow_applied", workflow_id: "w1", title: "nda", action: "saved", version_number: 3 },
      { type: "workflow_applied", workflow_id: "w2", title: "pdf", action: "installed", version_number: undefined },
      { type: "workflow_applied", workflow_id: "w3", title: "odd" },
    ]);
  });

  it("keeps a memory update, and drops one with no known scope", async () => {
    expect(
      await eventsOf([
        { type: "memory_updated", scope: "project", project_id: "p1", version_id: "v7", version_number: 7, summary: "Added the governing law." },
        { type: "memory_updated", scope: "app", version_number: "x" },
        { type: "memory_updated", scope: "elsewhere", summary: "No." },
      ]),
    ).toEqual([
      { type: "memory_updated", scope: "project", project_id: "p1", version_id: "v7", version_number: 7, summary: "Added the governing law." },
      { type: "memory_updated", scope: "app", project_id: null, version_id: null, version_number: null, summary: "" },
    ]);
  });

  it("merges consecutive reasoning deltas and finalizes them at the end of the stream", async () => {
    expect(
      await eventsOf([
        { type: "reasoning_delta", text: "th" },
        { type: "reasoning_delta", text: "ink" },
      ]),
    ).toEqual([{ type: "reasoning", text: "think" }]);
  });

  it("closes a content block when reasoning starts, and stacks one placeholder after the block ends", async () => {
    expect(
      await eventsOf([
        { type: "content_delta", text: "answer" },
        { type: "reasoning_delta", text: "why" },
        { type: "reasoning_block_end" },
        { type: "reasoning_block_end" },
      ]),
    ).toEqual([
      { type: "content", text: "answer" },
      { type: "reasoning", text: "why" },
      thinking,
    ]);
  });

  it("adopts a complete media frame and drops malformed ones", async () => {
    expect(
      await eventsOf([
        {
          type: "media",
          document_id: "d1",
          version_id: "v2",
          version_number: 3,
          filename: "chart.png",
          kind: "image",
          caption: "Spend",
        },
        { type: "media", document_id: "d2", filename: "note.mp3", kind: "audio" },
        // Unknown kind and no document id both drop the frame.
        { type: "media", document_id: "d3", filename: "doc.pdf", kind: "document" },
        { type: "media", filename: "noid.png", kind: "image" },
      ]),
    ).toEqual([
      {
        type: "media",
        document_id: "d1",
        version_id: "v2",
        version_number: 3,
        filename: "chart.png",
        kind: "image",
        caption: "Spend",
      },
      {
        type: "media",
        document_id: "d2",
        version_id: null,
        version_number: null,
        filename: "note.mp3",
        kind: "audio",
      },
    ]);
  });
});

describe("tool placeholders and cancellation", () => {
  it.each([
    ["the tool's name", { name: "search" }, "search"],
    ["an empty name when the server omits one", {}, ""],
  ])("shows a running placeholder with %s", async (_label, extra, name) => {
    expect(await eventsOf([{ type: "tool_call_start", ...extra }])).toEqual([
      { type: "tool_call_start", name, isStreaming: true },
    ]);
  });

  it("labels the answer once, dropping placeholders and streaming flags", async () => {
    expect(
      await eventsOf([
        { type: "doc_read_start", filename: "brief.docx" },
        { type: "doc_read", filename: "brief.docx" },
        { type: "cancelled" },
        { type: "cancelled" },
      ]),
    ).toEqual([
      {
        type: "doc_read",
        filename: "brief.docx",
        document_id: undefined,
        version_id: null,
        version_number: null,
        isStreaming: false,
      },
      { type: "content", text: "Cancelled by user." },
    ]);
  });

  it("leaves events that never carried a streaming flag untouched", async () => {
    expect(
      await eventsOf([
        { type: "content_delta", text: "partial" },
        { type: "workflow_applied", workflow_id: "wf-1", title: "Intake" },
        { type: "cancelled" },
      ]),
    ).toEqual([
      { type: "content", text: "partial" },
      { type: "workflow_applied", workflow_id: "wf-1", title: "Intake" },
      { type: "content", text: "Cancelled by user." },
    ]);
  });
});

describe("case panel frames", () => {
  it("keeps every field of a fully populated case citation", async () => {
    expect(
      await eventsOf([
        {
          type: "case_citation",
          cluster_id: 12,
          case_name: "Roe v. Wade",
          citation: "410 U.S. 113",
          url: "https://cl/12",
          pdfUrl: "https://cl/12.pdf",
          dateFiled: "1973-01-22",
          document: panelDocument,
        },
      ]),
    ).toEqual([
      {
        type: "case_citation",
        cluster_id: 12,
        case_name: "Roe v. Wade",
        citation: "410 U.S. 113",
        url: "https://cl/12",
        pdfUrl: "https://cl/12.pdf",
        dateFiled: "1973-01-22",
        document: panelDocument,
      },
    ]);
  });

  it("nulls out case-citation fields the server sent with the wrong shape", async () => {
    expect(
      await eventsOf([
        {
          type: "case_citation",
          cluster_id: "12",
          case_name: 1,
          citation: 2,
          url: "https://cl/12",
          pdfUrl: 3,
          dateFiled: 4,
          document: { document_id: "doc-1" },
        },
      ]),
    ).toEqual([
      {
        type: "case_citation",
        cluster_id: null,
        case_name: null,
        citation: null,
        url: "https://cl/12",
        pdfUrl: null,
        dateFiled: null,
        document: undefined,
      },
    ]);
  });

  it.each([
    [
      "a document panel",
      { cluster_id: 12, document: panelDocument },
      { cluster_id: 12, document: panelDocument },
    ],
    ["nothing usable", {}, { cluster_id: 0, document: undefined }],
  ])("renders case opinions with %s", async (_label, extra, expected) => {
    expect(await eventsOf([{ type: "case_opinions", ...extra }])).toEqual([
      { type: "case_opinions", ...expected },
    ]);
  });
});

describe("MCP tool frames", () => {
  it("resolves a running MCP call into its result", async () => {
    expect(
      await eventsOf([
        { type: "mcp_tool_start", name: "drive__search" },
        {
          type: "mcp_tool_result",
          name: "drive__search",
          connector_name: "Drive",
          tool_name: "search",
          status: "error",
          error: "rate limited",
        },
      ]),
    ).toEqual([
      {
        type: "mcp_tool_call",
        connector_id: "",
        connector_name: "Drive",
        tool_name: "search",
        openai_tool_name: "drive__search",
        status: "error",
        error: "rate limited",
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("keeps the approval id a result names, so the timeline can tie it to its decision", async () => {
    expect(
      await eventsOf([
        { type: "mcp_tool_start", name: "gmail__send" },
        {
          type: "mcp_tool_result",
          name: "gmail__send",
          connector_name: "Gmail",
          tool_name: "send",
          status: "ok",
          approval_id: "approve-1",
        },
      ]),
    ).toEqual([
      {
        type: "mcp_tool_call",
        connector_id: "",
        connector_name: "Gmail",
        tool_name: "send",
        openai_tool_name: "gmail__send",
        status: "ok",
        error: undefined,
        approval_id: "approve-1",
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("falls back to the wire name and an ok status when the result is bare", async () => {
    expect(
      await eventsOf([{ type: "mcp_tool_start" }, { type: "mcp_tool_result" }]),
    ).toEqual([
      {
        type: "mcp_tool_call",
        connector_id: "",
        connector_name: "",
        tool_name: "",
        openai_tool_name: "",
        status: "ok",
        error: undefined,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("only shows a placeholder when a result has no call to resolve", async () => {
    expect(
      await eventsOf([{ type: "mcp_tool_result", name: "drive__search" }]),
    ).toEqual([thinking]);
  });
});

describe("CourtListener frames", () => {
  it("resolves a case-law search into its result count", async () => {
    expect(
      await eventsOf([
        { type: "courtlistener_search_case_law_start", query: "habeas" },
        { type: "courtlistener_search_case_law", query: "habeas", result_count: 3 },
      ]),
    ).toEqual([
      {
        type: "courtlistener_search_case_law",
        query: "habeas",
        result_count: 3,
        error: undefined,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("reports a failed case-law search with a zero count", async () => {
    expect(
      await eventsOf([
        { type: "courtlistener_search_case_law_start", query: "habeas" },
        { type: "courtlistener_search_case_law", query: "habeas", error: "upstream 500" },
      ]),
    ).toEqual([
      {
        type: "courtlistener_search_case_law",
        query: "habeas",
        result_count: 0,
        error: "upstream 500",
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("starts a case-law search placeholder with an empty query", async () => {
    expect(await eventsOf([{ type: "courtlistener_search_case_law_start" }])).toEqual([
      { type: "courtlistener_search_case_law", query: "", isStreaming: true },
    ]);
  });

  it("keeps only numeric cluster ids and well formed cases when fetching cases", async () => {
    expect(
      await eventsOf([
        { type: "courtlistener_get_cases_start", cluster_ids: [1, "x", 2] },
        {
          type: "courtlistener_get_cases",
          cluster_ids: [1, 2],
          case_count: 2,
          opinion_count: 5,
          cases: [
            {
              cluster_id: 5,
              case_name: "A v. B",
              citation: "1 U.S. 1",
              dateFiled: "2020-01-01",
              url: "https://cl/5",
            },
            { cluster_id: "5", case_name: 1, citation: 2, dateFiled: 3, url: 4 },
            null,
            ["not a case"],
          ],
          error: "partial",
        },
      ]),
    ).toEqual([
      {
        type: "courtlistener_get_cases",
        cluster_ids: [1, 2],
        case_count: 2,
        opinion_count: 5,
        cases: [
          {
            cluster_id: 5,
            case_name: "A v. B",
            citation: "1 U.S. 1",
            dateFiled: "2020-01-01",
            url: "https://cl/5",
          },
        ],
        error: "partial",
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("leaves the case list undefined when the server sends no cases", async () => {
    expect(
      await eventsOf([
        { type: "courtlistener_get_cases_start" },
        { type: "courtlistener_get_cases" },
      ]),
    ).toEqual([
      {
        type: "courtlistener_get_cases",
        cluster_ids: [],
        case_count: 0,
        opinion_count: 0,
        cases: undefined,
        error: undefined,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("resolves a single-case find by cluster id and query", async () => {
    expect(
      await eventsOf([
        { type: "courtlistener_find_in_case_start", cluster_id: 7, query: "notice" },
        {
          type: "courtlistener_find_in_case",
          cluster_id: 7,
          query: "notice",
          total_matches: 4,
          case_name: "A v. B",
          citation: "1 U.S. 1",
        },
      ]),
    ).toEqual([
      {
        type: "courtlistener_find_in_case",
        cluster_id: 7,
        query: "notice",
        total_matches: 4,
        searches: undefined,
        case_name: "A v. B",
        citation: "1 U.S. 1",
        error: undefined,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("parses a batch of searches and ignores the per-call cluster id and query", async () => {
    const searches = [
      {
        cluster_id: 1,
        query: "q1",
        total_matches: 2,
        case_name: "A v. B",
        citation: "1 U.S. 1",
        error: "slow",
      },
      { cluster_id: "1", query: 1, total_matches: "2", case_name: 2, citation: 3, error: 4 },
      null,
      ["nope"],
    ];
    const parsed = [
      {
        cluster_id: 1,
        query: "q1",
        total_matches: 2,
        case_name: "A v. B",
        citation: "1 U.S. 1",
        error: "slow",
      },
      {
        cluster_id: null,
        query: "",
        total_matches: 0,
        case_name: null,
        citation: null,
        error: undefined,
      },
    ];
    expect(
      await eventsOf([
        { type: "courtlistener_find_in_case_start", cluster_id: 7, query: "x", searches },
        { type: "courtlistener_find_in_case", cluster_id: 7, query: "x", searches },
      ]),
    ).toEqual([
      {
        type: "courtlistener_find_in_case",
        cluster_id: null,
        query: "",
        total_matches: 0,
        searches: parsed,
        case_name: null,
        citation: null,
        error: undefined,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("does not resolve a batched find against a single-case placeholder", async () => {
    expect(
      await eventsOf([
        { type: "courtlistener_find_in_case_start" },
        {
          type: "courtlistener_find_in_case",
          searches: [{ cluster_id: 1, query: "q1" }],
        },
      ]),
    ).toEqual([
      {
        type: "courtlistener_find_in_case",
        cluster_id: null,
        query: "",
        searches: undefined,
        isStreaming: true,
      },
      thinking,
    ]);
  });

  it("resolves a find with no cluster id and reports its error", async () => {
    expect(
      await eventsOf([
        { type: "courtlistener_find_in_case_start", query: "" },
        { type: "courtlistener_find_in_case", query: "", error: "no such case" },
      ]),
    ).toEqual([
      {
        type: "courtlistener_find_in_case",
        cluster_id: null,
        query: "",
        total_matches: 0,
        searches: undefined,
        case_name: null,
        citation: null,
        error: "no such case",
        isStreaming: false,
      },
      thinking,
    ]);
  });

  // A resumed turn replays the server's stored events, which predate the
  // fields the current wire format always sends.
  it("resolves a stored search placeholder that carries no query", async () => {
    expect(
      await eventsOf(
        [{ type: "courtlistener_search_case_law", result_count: 2 }],
        [storedEvent({ type: "courtlistener_search_case_law", isStreaming: true })],
      ),
    ).toEqual([
      {
        type: "courtlistener_search_case_law",
        query: "",
        result_count: 2,
        error: undefined,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("resolves a stored find placeholder that carries no query", async () => {
    expect(
      await eventsOf(
        [{ type: "courtlistener_find_in_case", total_matches: 1 }],
        [
          storedEvent({
            type: "courtlistener_find_in_case",
            cluster_id: null,
            isStreaming: true,
          }),
        ],
      ),
    ).toEqual([
      {
        type: "courtlistener_find_in_case",
        cluster_id: null,
        query: "",
        total_matches: 1,
        searches: undefined,
        case_name: null,
        citation: null,
        error: undefined,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("resolves reading a case, with and without the case's details", async () => {
    expect(
      await eventsOf([
        { type: "courtlistener_read_case_start", cluster_id: 9 },
        {
          type: "courtlistener_read_case",
          cluster_id: 9,
          case_name: "A v. B",
          citation: "1 U.S. 1",
          opinion_count: 3,
          error: "truncated",
        },
        { type: "courtlistener_read_case_start" },
        { type: "courtlistener_read_case" },
      ]),
    ).toEqual([
      {
        type: "courtlistener_read_case",
        cluster_id: 9,
        case_name: "A v. B",
        citation: "1 U.S. 1",
        opinion_count: 3,
        error: "truncated",
        isStreaming: false,
      },
      {
        type: "courtlistener_read_case",
        cluster_id: null,
        case_name: null,
        citation: null,
        opinion_count: 0,
        error: undefined,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("resolves citation verification, with and without counts", async () => {
    expect(
      await eventsOf([
        { type: "courtlistener_verify_citations_start", citation_count: 4 },
        {
          type: "courtlistener_verify_citations",
          citation_count: 4,
          match_count: 3,
          error: "one unverified",
        },
      ]),
    ).toEqual([
      {
        type: "courtlistener_verify_citations",
        citation_count: 4,
        match_count: 3,
        error: "one unverified",
        isStreaming: false,
      },
      thinking,
    ]);
    expect(
      await eventsOf([
        { type: "courtlistener_verify_citations_start" },
        { type: "courtlistener_verify_citations" },
      ]),
    ).toEqual([
      {
        type: "courtlistener_verify_citations",
        citation_count: 0,
        match_count: 0,
        error: undefined,
        isStreaming: false,
      },
      thinking,
    ]);
  });
});

describe("document frames", () => {
  it("fills in the version a read resolved to", async () => {
    expect(
      await eventsOf([
        {
          type: "doc_read_start",
          filename: "brief.docx",
          document_id: "doc-1",
          version_id: "ver-1",
          version_number: 1,
        },
        {
          type: "doc_read",
          filename: "brief.docx",
          document_id: "doc-2",
          version_id: "ver-2",
          version_number: 2,
        },
      ]),
    ).toEqual([
      {
        type: "doc_read",
        filename: "brief.docx",
        document_id: "doc-2",
        version_id: "ver-2",
        version_number: 2,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("keeps the placeholder's version when the read reports none", async () => {
    expect(
      await eventsOf([
        {
          type: "doc_read_start",
          filename: "brief.docx",
          document_id: "doc-1",
          version_id: "ver-1",
          version_number: 1,
        },
        { type: "doc_read", filename: "brief.docx" },
      ]),
    ).toEqual([
      {
        type: "doc_read",
        filename: "brief.docx",
        document_id: "doc-1",
        version_id: "ver-1",
        version_number: 1,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("only shows a placeholder when a read resolves no matching file", async () => {
    expect(await eventsOf([{ type: "doc_read", filename: "other.docx" }])).toEqual([
      thinking,
    ]);
  });

  it("fills in the match count and version a find resolved to", async () => {
    expect(
      await eventsOf([
        { type: "doc_find_start", filename: "brief.docx", query: "notice" },
        {
          type: "doc_find",
          filename: "brief.docx",
          query: "notice",
          document_id: "doc-1",
          version_id: "ver-1",
          version_number: 1,
          total_matches: 3,
        },
      ]),
    ).toEqual([
      {
        type: "doc_find",
        filename: "brief.docx",
        query: "notice",
        document_id: "doc-1",
        version_id: "ver-1",
        version_number: 1,
        total_matches: 3,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("keeps the placeholder's version and count when the find reports none", async () => {
    expect(
      await eventsOf([
        {
          type: "doc_find_start",
          filename: "brief.docx",
          query: "notice",
          document_id: "doc-1",
          version_id: "ver-1",
          version_number: 1,
        },
        { type: "doc_find", filename: "brief.docx", query: "notice" },
      ]),
    ).toEqual([
      {
        type: "doc_find",
        filename: "brief.docx",
        query: "notice",
        document_id: "doc-1",
        version_id: "ver-1",
        version_number: 1,
        total_matches: 0,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("starts a find placeholder with no version and no query", async () => {
    expect(await eventsOf([{ type: "doc_find_start", filename: "brief.docx" }])).toEqual(
      [
        {
          type: "doc_find",
          filename: "brief.docx",
          document_id: undefined,
          version_id: null,
          version_number: null,
          query: "",
          total_matches: 0,
          isStreaming: true,
        },
      ],
    );
  });

  it("attaches the download link and version to a created document", async () => {
    expect(
      await eventsOf([
        { type: "doc_created_start", filename: "answer.docx" },
        {
          type: "doc_created",
          filename: "answer.docx",
          download_url: "https://dl/1",
          document_id: "doc-1",
          version_id: "ver-1",
          version_number: 1,
        },
      ]),
    ).toEqual([
      {
        type: "doc_created",
        filename: "answer.docx",
        download_url: "https://dl/1",
        document_id: "doc-1",
        version_id: "ver-1",
        version_number: 1,
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("omits version details a created document did not report", async () => {
    expect(
      await eventsOf([
        { type: "doc_created_start", filename: "answer.docx" },
        { type: "doc_created", filename: "answer.docx", download_url: "https://dl/1" },
      ]),
    ).toEqual([
      {
        type: "doc_created",
        filename: "answer.docx",
        download_url: "https://dl/1",
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("appends a standalone download link", async () => {
    expect(
      await eventsOf([
        { type: "doc_download", filename: "answer.docx", download_url: "https://dl/1" },
      ]),
    ).toEqual([
      { type: "doc_download", filename: "answer.docx", download_url: "https://dl/1" },
    ]);
  });

  const copies = [
    { new_filename: "a.docx", document_id: "doc-1", version_id: "ver-1" },
    { new_filename: "b.docx", document_id: "doc-2", version_id: "ver-2" },
  ];
  it.each<[string, Frame, Frame]>([
    [
      "the reported count",
      { count: 3 },
      { count: 3, copies: undefined, error: undefined },
    ],
    [
      "the number of copies",
      { copies },
      { count: 2, copies, error: undefined },
    ],
    [
      "one by default",
      { error: "quota" },
      { count: 1, copies: undefined, error: "quota" },
    ],
  ])("replicates a document using %s", async (_label, extra, expected) => {
    expect(
      await eventsOf([
        { type: "doc_replicate_start", filename: "answer.docx" },
        { type: "doc_replicated", filename: "answer.docx", ...extra },
      ]),
    ).toEqual([
      {
        type: "doc_replicated",
        filename: "answer.docx",
        isStreaming: false,
        ...expected,
      },
      thinking,
    ]);
  });

  it("starts a replication placeholder with the reported count", async () => {
    expect(
      await eventsOf([
        { type: "doc_replicate_start", filename: "answer.docx", count: 4 },
      ]),
    ).toEqual([
      { type: "doc_replicated", filename: "answer.docx", count: 4, isStreaming: true },
    ]);
  });

  it("attaches the new version and annotations to an edited document", async () => {
    const annotations = [{ kind: "replace", old_text: "a", new_text: "b" }];
    expect(
      await eventsOf([
        { type: "doc_edited_start", filename: "brief.docx" },
        {
          type: "doc_edited",
          filename: "brief.docx",
          document_id: "doc-1",
          version_id: "ver-2",
          version_number: 2,
          download_url: "https://dl/2",
          annotations,
          error: "one edit skipped",
        },
      ]),
    ).toEqual([
      {
        type: "doc_edited",
        filename: "brief.docx",
        document_id: "doc-1",
        version_id: "ver-2",
        version_number: 2,
        download_url: "https://dl/2",
        annotations,
        error: "one edit skipped",
        isStreaming: false,
      },
      thinking,
    ]);
  });

  it("empties out an edited document the server described with nothing", async () => {
    expect(
      await eventsOf([
        { type: "doc_edited_start", filename: "brief.docx" },
        { type: "doc_edited", filename: "brief.docx" },
      ]),
    ).toEqual([
      {
        type: "doc_edited",
        filename: "brief.docx",
        document_id: "",
        version_id: "",
        version_number: null,
        download_url: "",
        annotations: [],
        error: undefined,
        isStreaming: false,
      },
      thinking,
    ]);
  });
});

describe("ask_inputs frames", () => {
  const calendarApproval: ConnectorApprovalItem = {
    id: "approve-calendar",
    kind: "approval",
    connector_name: "Google Calendar",
    tool_name: "google_calendar_update_event",
    title: "Update event",
    arguments: {
      calendar_id: "primary",
      event_id: "event-1",
      start: { dateTime: "2026-10-01T15:00:00+08:00" },
      end: { dateTime: "2026-10-01T16:00:00+08:00" },
    },
    before: { summary: "Client meeting", etag: "original-etag" },
    account: "calendar@example.com",
    binding: {
      type: "google",
      provider: "google-calendar",
      grant_id: "grant-1",
      etag: "original-etag",
    },
  };

  it("keeps a live calendar approval when the turn pauses without an answer", async () => {
    const event = { type: "ask_inputs", event_id: "ask-calendar", items: [calendarApproval] };
    expect(await eventsOf([event])).toEqual([event]);
  });

  it.each([
    { id: "" },
    { arguments: null },
    { arguments: [] },
    { binding: null },
    { binding: { type: "google", provider: "unknown", grant_id: "g1" } },
    { binding: { type: "mcp", connector_id: "c1" } },
    { binding: { type: "mcp", connector_id: "c1", tool_id: "t1", connection_fingerprint: "invalid" } },
  ])("does not render an incomplete approval: %j", async (invalid) => {
    const items = [{ ...calendarApproval, ...invalid }, calendarApproval];
    expect(await eventsOf([{ type: "ask_inputs", event_id: "ask-calendar", items }])).toEqual([
      { type: "ask_inputs", event_id: "ask-calendar", items: [calendarApproval] },
    ]);
  });

  it("keeps a live publish card and credential request, so the pause shows them", async () => {
    const publish = {
      id: "publish-1", kind: "publish", document_id: "doc-1", version_id: "v1", filename: "Briefing.html",
      audience: "public", require_sign_in: false, expires_in_days: 30, purpose: "Share the briefing.",
    };
    const secret = {
      id: "secret-1", kind: "secret", name: "gitlab-blog", purpose: "Post to the blog.",
      hosts: ["gitlab.com"], injection: { type: "bearer" },
    };
    const event = { type: "ask_inputs", event_id: "ask-publish", items: [publish, secret] };
    expect(await eventsOf([event])).toEqual([event]);
    // An incomplete one is dropped, like any malformed item.
    expect(await eventsOf([{ type: "ask_inputs", event_id: "ask-bad", items: [{ ...publish, document_id: "" }] }])).toEqual([]);
  });

  it("keeps a live corpus_publish consent card and drops malformed ones", async () => {
    const corpus = {
      id: "corpus-1",
      kind: "corpus_publish",
      document_id: "doc-1",
      version_id: "v1",
      filename: "Retention Field Note.md",
      title: "Retention field note",
      content_sha256: "a".repeat(64),
      purpose: "Add the note to the corpus.",
    };
    const event = { type: "ask_inputs", event_id: "ask-corpus", items: [corpus] };
    expect(await eventsOf([event])).toEqual([event]);
    expect(
      await eventsOf([
        {
          type: "ask_inputs",
          event_id: "ask-bad-corpus",
          items: [
            { ...corpus, content_sha256: "not-a-hash" },
            { ...corpus, document_id: "" },
            { ...corpus, version_id: 3 },
          ],
        },
      ]),
    ).toEqual([]);
  });

  it("keeps a live deliver_to_thread approval card and drops malformed ones", async () => {
    const deliver = {
      id: "del-1",
      kind: "deliver_to_thread",
      grant_id: "grant-1",
      grant_label: "Deal Room",
      embed_kind: "document",
      url: "https://alpha.pub.example.test/",
      host: "alpha.pub.example.test",
      title: "Board Memo",
      is_own_publication: true,
      version_n: 3,
      living: true,
      access: "open",
      purpose: "Share the memo.",
    };
    const deliverExternal = {
      ...deliver,
      id: "del-2",
      embed_kind: "external",
      title: null,
      is_own_publication: false,
      version_n: null,
      living: false,
      access: null,
    };
    const deliverGated = {
      ...deliver,
      id: "del-3",
      access: "gated",
    };
    const event = {
      type: "ask_inputs",
      event_id: "ask-deliver",
      items: [deliver, deliverExternal, deliverGated],
    };
    expect(await eventsOf([event])).toEqual([event]);
    expect(
      await eventsOf([
        {
          type: "ask_inputs",
          event_id: "ask-bad-del",
          items: [
            { ...deliver, grant_label: "" },
            { ...deliver, embed_kind: "unknown" },
            { ...deliver, access: "public" },
            { ...deliver, url: "" },
          ],
        },
      ]),
    ).toEqual([]);
  });

  it("keeps live Google Drive approvals and their reviewed source", async () => {
    const approval: ConnectorApprovalItem = {
      id: "approve-drive", kind: "approval", connector_name: "Google Drive",
      tool_name: "google_drive_update_file", title: "Rename file",
      arguments: { file_id: "file-1", name: "Final" },
      before: { file: { id: "file-1", name: "Draft", version: "1" } },
      binding: { type: "google", provider: "google-drive", grant_id: "drive-grant" },
    };
    const event = { type: "ask_inputs", event_id: "ask-drive", items: [approval] };
    expect(await eventsOf([event])).toEqual([event]);
  });

  it("keeps MCP approvals alongside questions in the same live prompt", async () => {
    const approval: ConnectorApprovalItem = {
      id: "approve-slack",
      kind: "approval",
      connector_name: "Slack",
      tool_name: "mcp_slack_post",
      title: "Post message",
      arguments: { channel: "general", text: "Hello" },
      binding: { type: "mcp", connector_id: "slack-1", tool_id: "post-1", connection_fingerprint: "a".repeat(64) },
    };
    const question = { id: "q1", kind: "text", question: "Anything else?" };
    const events = await eventsOf([{ type: "ask_inputs", event_id: "ask-mixed", items: [question, approval] }]);
    expect(events).toEqual([{ type: "ask_inputs", event_id: "ask-mixed", items: [question, approval] }]);
  });

  it("normalizes choice and multi-choice questions", async () => {
    expect(
      await eventsOf([
        {
          type: "ask_inputs",
          event_id: "  ask-1  ",
          items: [
            {
              id: "  jurisdiction  ",
              kind: "choice",
              question: "Which court?",
              options: [
                { value: "federal" },
                { label: "state" },
                { value: "   " },
                {},
                "not an option",
                null,
              ],
              allow_other: false,
              other_label: "Somewhere else",
              response_prefix: "Court: ",
            },
            { id: "   ", kind: "multi_choice" },
            { kind: "choice", options: "not a list" },
          ],
        },
      ]),
    ).toEqual([
      {
        type: "ask_inputs",
        event_id: "ask-1",
        items: [
          {
            id: "jurisdiction",
            kind: "choice",
            question: "Which court?",
            options: [{ value: "federal" }, { value: "state" }],
            allow_other: false,
            other_label: "Somewhere else",
            response_prefix: "Court: ",
          },
          // Questions without words or options are dropped, never shown
          // with a placeholder question.
        ],
      },
    ]);
  });

  it("normalizes text and document questions and drops the rest", async () => {
    expect(
      await eventsOf([
        {
          type: "ask_inputs",
          event_id: "ask-2",
          items: [
            { id: "note", kind: "text", question: "Anything else?", response_prefix: "Note: " },
            { kind: "text" },
            {
              kind: "documents",
              document_types: ["  lease  ", "   ", 7, "deed"],
              response_prefix: "Files: ",
            },
            { kind: "documents" },
            { kind: "unsupported" },
            null,
            "not an item",
          ],
        },
      ]),
    ).toEqual([
      {
        type: "ask_inputs",
        event_id: "ask-2",
        items: [
          {
            id: "note",
            kind: "text",
            question: "Anything else?",
            response_prefix: "Note: ",
          },
          {
            id: "input-3",
            kind: "documents",
            document_types: ["lease", "deed"],
            response_prefix: "Files: ",
          },
          {
            id: "input-4",
            kind: "documents",
            document_types: [],
            response_prefix: undefined,
          },
        ],
      },
    ]);
  });

  it.each([
    ["the event has no id", { items: [{ kind: "text" }] }],
    ["no item is usable", { event_id: "ask-3", items: [{ kind: "unsupported" }] }],
    ["the items are not a list", { event_id: "ask-4", items: "text" }],
  ])("asks nothing when %s", async (_label, extra) => {
    expect(await eventsOf([{ type: "ask_inputs", ...extra }])).toEqual([]);
  });
});

describe("citation frames", () => {
  const citations = [{ id: "c1", document_id: "doc-1", quote: "a quote" }];

  it.each([["started"], ["partial"]])(
    "publishes %s citations without touching the streaming answer",
    async (status) => {
      const message = await run([
        { type: "content_delta", text: "answer" },
        { type: "citations", status, citations },
      ]);
      expect(message.citations).toEqual(citations);
      expect(message.citationStatus).toBe(status);
      expect(message.events).toEqual([
        { type: "content", text: "answer", isStreaming: true },
      ]);
    },
  );

  it("finalizes the answer and scrubs placeholders on the last citation frame", async () => {
    const message = await run([
      { type: "content_delta", text: "answer" },
      { type: "tool_call_start", name: "search" },
      { type: "citations", status: "final", citations },
    ]);
    expect(message.citations).toEqual(citations);
    expect(message.citationStatus).toBe("final");
    expect(message.events).toEqual([{ type: "content", text: "answer" }]);
  });

  it("treats an unknown status as final and leaves no status when there are no citations", async () => {
    const message = await run([{ type: "citations", status: "halfway" }]);
    expect(message.citations).toEqual([]);
    expect(message.citationStatus).toBeUndefined();
  });
});

describe("handler failures", () => {
  it("warns and keeps reading when applying a frame throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    vi.spyOn(turn, "update").mockImplementationOnce(() => {
      throw new Error("boom");
    });
    await consumeAssistantTurnStream(
      sseResponse([
        frame(1, { type: "content_delta", text: "a" }),
        frame(2, { type: "content_delta", text: "b" }),
        "data: [DONE]\n\n",
      ]),
      { turn, sink, cursor: createTurnCursor("chat-a") },
    );
    expect(warn).toHaveBeenCalledWith(
      "[useAssistantChat] failed to handle SSE event:",
      { type: "content_delta", text: "a" },
      expect.any(Error),
    );
    expect(turn.turn.assistant.events).toEqual([
      { type: "content", text: "ab", isStreaming: true },
    ]);
    warn.mockRestore();
    turn.finish();
  });
});

describe("readAssistantTurn connection handling", () => {
  /** A response whose body refuses to be cancelled. */
  function unreadableResponse(status: number) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("id: 1\n"));
      },
      cancel() {
        throw new Error("the connection was already gone");
      },
    });
    return new Response(stream, { status });
  }

  it("still reports the status when a rejected response's body cannot be released", async () => {
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    await expect(
      readAssistantTurn({
        open: async () => unreadableResponse(500),
        turn,
        sink,
        cursor: createTurnCursor("chat-a"),
      }),
    ).rejects.toThrow("Chat request failed with status 500");
    turn.finish();
  });

  it("still surfaces the original failure when a rejected resume cannot be released", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    streamChatTurnMock.mockImplementation(async () => unreadableResponse(404));
    const read = readAssistantTurn({
      open: async () =>
        sseResponse([frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" })], {
          fail: true,
        }),
      turn,
      sink,
      cursor: createTurnCursor("chat-a"),
    });
    const outcome = read.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await outcome).toBe("network error");
    turn.finish();
  });

  it("surfaces Stop as an abort when Stop lands during the backoff", async () => {
    vi.useFakeTimers();
    const turn = begin();
    const sink = createTurnEventSink(turn, []);
    const controller = new AbortController();
    const read = readAssistantTurn({
      open: async () =>
        sseResponse([frame(1, { type: "chat_id", chatId: "chat-a", turnId: "turn-1" })], {
          fail: true,
        }),
      turn,
      sink,
      cursor: createTurnCursor("chat-a"),
      signal: controller.signal,
    });
    const outcome = read.then(
      () => "resolved",
      (error: Error) => error.name,
    );
    // Let the first connection drop and the retry backoff start.
    await vi.advanceTimersByTimeAsync(0);
    expect(streamChatTurnMock).not.toHaveBeenCalled();
    controller.abort();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toBe("AbortError");
    expect(streamChatTurnMock).not.toHaveBeenCalled();
    turn.finish();
  });
});

describe("subagent frames", () => {
  const started = {
    type: "subagent",
    call_id: "call-1",
    child_id: "7",
    address: "turn/a1/document_review-1",
    agent_type: "document_review",
    model: "opencode-go/glm-5",
    task: "Find the governing law",
    status: "running",
  };

  it("keeps one line per child, updated when it finishes", async () => {
    expect(
      await eventsOf([
        started,
        {
          ...started,
          status: "done",
          report_preview: "Delaware",
          usage: { input: 900, output: 100, cost: 0.002 },
        },
      ]),
    ).toEqual([
      {
        ...started,
        status: "done",
        report_preview: "Delaware",
        usage: { input: 900, output: 100, cost: 0.002 },
      },
      thinking,
    ]);
  });

  it("keeps two children of one turn apart", async () => {
    const events = await eventsOf([
      started,
      { ...started, child_id: "8", address: "turn/a1/document_review-2" },
      { ...started, child_id: "7", status: "failed" },
    ]);
    expect(
      events
        ?.filter((event) => event.type === "subagent")
        .map((event) => [event.child_id, event.status]),
    ).toEqual([
      ["7", "failed"],
      ["8", "running"],
    ]);
  });

  it("drops a frame without a child id or with an unknown status, and malformed usage", async () => {
    expect(
      await eventsOf([
        { ...started, child_id: "" },
        { ...started, child_id: 7 },
        { ...started, status: "exploded" },
        { ...started, status: "done", usage: { input: "many" } },
      ]),
    ).toEqual([{ ...started, status: "done" }, thinking]);
  });
});

describe("turn usage frames", () => {
  it("keeps the turn's own spend with the answer", async () => {
    const events = await eventsOf([
      { type: "content_delta", text: "Done." },
      { type: "turn_usage", input: 900, output: 100, cost: 0.002 },
    ]);
    expect(events).toContainEqual({ type: "turn_usage", input: 900, output: 100, cost: 0.002 });
  });

  it("drops a usage frame with a missing or non-numeric field", async () => {
    const events = await eventsOf([
      { type: "turn_usage", input: 900, output: "lots", cost: 0.002 },
      { type: "turn_usage", input: 900, output: 100 },
    ]);
    expect(events?.some((event) => event.type === "turn_usage")).toBe(false);
  });
});

describe("code_cell frames", () => {
  const started = { type: "code_cell", call_id: "p1", code: "1 + 1", status: "running" };

  it("keeps one line per cell, updated when it ends, with the steps between", async () => {
    const events = await eventsOf([
      started,
      { type: "workflow_applied", workflow_id: "w1", title: "NDA review" },
      { ...started, status: "ok", output: "[result]\n2", tool_calls: 1, duration_ms: 40 },
    ]);
    expect(events?.map((event) => event.type)).toEqual(["code_cell", "workflow_applied"]);
    expect(events?.[0]).toEqual({ ...started, status: "ok", output: "[result]\n2", tool_calls: 1, duration_ms: 40 });
  });

  it("drops a frame without a call id, code or known status", async () => {
    const events = await eventsOf([
      { ...started, call_id: "" },
      { ...started, code: 5 },
      { ...started, status: "exploded" },
    ]);
    expect(events?.filter((event) => event.type === "code_cell")).toEqual([]);
  });
});

describe("code_approval frames", () => {
  const waiting = { type: "code_approval", call_id: "c1", status: "waiting", host_name: "Pat Partner", summary: "ls" };

  it("keeps one line per request, updated with the starter's answer", async () => {
    const events = await eventsOf([waiting, { ...waiting, status: "allowed" }]);
    expect(events?.filter((event) => event.type === "code_approval")).toEqual([{ ...waiting, status: "allowed" }]);
  });

  it("drops a frame without a call id or known status", async () => {
    const events = await eventsOf([{ ...waiting, call_id: "" }, { ...waiting, status: "maybe" }]);
    expect(events?.filter((event) => event.type === "code_approval")).toEqual([]);
  });
});

describe("step sources", () => {
  it("carries a cell's summary through its frames", async () => {
    const summary = { text: "Read the lease", source: "model" };
    const events = await eventsOf([{ type: "code_cell", call_id: "c1", code: "x", status: "running", summary }]);
    expect(events?.[0]).toMatchObject({ type: "code_cell", summary });
  });

  it("drops a summary without text or a known source", async () => {
    const events = await eventsOf([
      { type: "code_cell", call_id: "c1", code: "x", status: "running", summary: { text: "  ", source: "model" } },
      { type: "code_cell", call_id: "c2", code: "x", status: "running", summary: { text: "Hi", source: "guess" } },
    ]);
    expect(events?.filter((event) => event.type === "code_cell").every((event) => !("summary" in event))).toBe(true);
  });

  it("names the call on the events its frames create and complete", async () => {
    const events = await eventsOf([
      { type: "doc_read_start", filename: "lease.docx", call_id: "c1.1" },
      { type: "doc_read", filename: "lease.docx", document_id: "d1", call_id: "c1.1" },
    ]);
    expect(events?.find((event) => event.type === "doc_read")).toMatchObject({ call_id: "c1.1", document_id: "d1" });
  });

  it("records web searches and page reads, keeping only well-formed results", async () => {
    const events = await eventsOf([
      {
        type: "web_search",
        call_id: "c1.2",
        query: "break clause",
        results: [{ url: "https://a.example/", title: "A" }, { title: "no url" }, null],
      },
      { type: "web_fetch", call_id: "c1.3", url: "https://a.example/", sha256: "f00d", chars_read: 10, total_chars: 20 },
      { type: "web_fetch", url: 7 },
    ]);
    expect(events?.filter((event) => event.type === "web_search" || event.type === "web_fetch")).toEqual([
      { type: "web_search", call_id: "c1.2", query: "break clause", results: [{ url: "https://a.example/", title: "A" }] },
      { type: "web_fetch", call_id: "c1.3", url: "https://a.example/", sha256: "f00d", chars_read: 10, total_chars: 20 },
    ]);
  });
});

describe("step summaries", () => {
  const summary = { text: "Compared the notice periods.", source: "side_model", model: "m" };

  it("puts a late summary on the thinking block or cell it names", async () => {
    const events = await eventsOf([
      { type: "reasoning_delta", text: "Thinking about notice." },
      { type: "reasoning_block_end", id: "reasoning-1" },
      { type: "code_cell", call_id: "c1", code: "x", status: "ok" },
      { type: "step_summary", target: { kind: "reasoning", id: "reasoning-1" }, summary },
      { type: "step_summary", target: { kind: "code_cell", call_id: "c1" }, summary: { ...summary, text: "Ran x." } },
      // Unknown targets and malformed summaries change nothing.
      { type: "step_summary", target: { kind: "reasoning", id: "reasoning-9" }, summary },
      { type: "step_summary", target: { kind: "subagent", id: "x" }, summary },
      { type: "step_summary", target: { kind: "code_cell", call_id: "c1" }, summary: { text: "", source: "side_model" } },
      { type: "step_summary", summary },
    ]);
    expect(events?.find((event) => event.type === "reasoning")).toEqual({
      type: "reasoning",
      text: "Thinking about notice.",
      id: "reasoning-1",
      summary,
    });
    expect(events?.find((event) => event.type === "code_cell")).toMatchObject({ summary: { text: "Ran x." } });
  });

  it("keeps a well-formed run summary and drops a malformed one", async () => {
    const events = await eventsOf([
      { type: "run_summary", summary, steps: 4 },
      { type: "run_summary", summary, steps: "4" },
      { type: "run_summary", summary: { text: "x", source: "guess" }, steps: 4 },
    ]);
    expect(events?.filter((event) => event.type === "run_summary")).toEqual([
      { type: "run_summary", summary, steps: 4 },
    ]);
  });
});
