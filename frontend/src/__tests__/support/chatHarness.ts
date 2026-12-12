// The chat client against the fake homeserver (C1's test support), the port
// double and, by default, the IndexedDB client store over the IndexedDB
// double, with a manual clock. No network, no real timers. `until` waits for
// a condition while work is still happening and fails by name as soon as
// nothing is left to run (no new event, request or port call after a full
// flush), or when work never stops (a bound on rounds), instead of counting
// turns or waiting for a timeout. `installPlaintextScan()` checks, after
// every test, that no message text reached a request, a store or a log.

import { afterEach, expect } from "vitest";
import { ChatClient, type ChatClientOptions } from "@/app/lib/chat/client";
import type { ChatEvent, ChatLogEntry } from "@/app/lib/chat/model";
import { MatrixSession } from "@/app/lib/chat/matrix/session";
import { clientStoreName, IndexedDbClientStore, type ClientStore } from "@/app/lib/chat/store";
import { HYBRID, PortDouble } from "./chatPortDouble";
import { FakeIndexedDb } from "./fakeIndexedDb";
import { BASE, FakeClock, FakeHomeserver, flush, LOGIN_TOKEN, USER, type Reply, type Seen } from "./matrixFakeHomeserver";

export const C = "/_matrix/client";
export const ROOM = "!room:hs.example";
export const ROOM2 = "!other:hs.example";
export const BOB = "@bob:hs.example";
export const CAROL = "@carol:hs.example";
export { USER };

export const roomPath = (roomId: string) => `${C}/v3/rooms/${encodeURIComponent(roomId)}`;
export const SYNC = `${C}/v3/sync`;
export const FILTER = `${C}/v3/user/${encodeURIComponent(USER)}/filter`;

let counter = 0;
export const nextId = () => `$e${++counter}:hs.example`;

export type SyncScript = Reply | ((seen: Seen) => Reply | Promise<Reply>);

/** A client store whose contents a test can read synchronously. */
export interface InspectableStore extends ClientStore {
    readonly meta: unknown;
    readonly rooms: ReadonlyMap<string, unknown>;
    readonly outbox: ReadonlyMap<string, unknown>;
    dump(): string;
}

/** The IndexedDB client store over the IndexedDB double, readable by tests. */
export class InspectableIdbStore extends IndexedDbClientStore implements InspectableStore {
    constructor(
        readonly idb: FakeIndexedDb = new FakeIndexedDb(),
        userId: string = USER,
    ) {
        super(userId, idb.asFactory());
        this.#name = clientStoreName(userId);
    }
    readonly #name: string;
    #map(store: string): Map<string, unknown> {
        return new Map(this.idb.databases.get(this.#name)?.stores.get(store) ?? []);
    }
    get meta(): unknown {
        return this.#map("meta").get("meta") ?? null;
    }
    get rooms(): ReadonlyMap<string, unknown> {
        return this.#map("rooms");
    }
    get outbox(): ReadonlyMap<string, unknown> {
        return this.#map("outbox");
    }
    dump(): string {
        return JSON.stringify({ meta: this.meta, rooms: [...this.rooms.values()], outbox: [...this.outbox.values()] });
    }
}

const ROUND_LIMIT = 5_000;

// ---------------------------------------------------------------- the plaintext scan

const live: Harness[] = [];
const typed: string[] = [];

/**
 * After each test of the file: no text of any message (decrypted bodies the
 * port double knows, texts given to `sendText`) appears in any request body,
 * any client store contents, or any log entry. Texts under 6 characters are
 * not scanned (they occur by chance in ids and JSON).
 */
export function installPlaintextScan(): void {
    afterEach(() => {
        for (const h of live.splice(0)) {
            const texts = new Set(typed);
            for (const p of h.port.plaintexts()) {
                const body = (JSON.parse(p) as { body?: unknown }).body;
                if (typeof body === "string") texts.add(body);
            }
            const haystacks = [...h.hs.seen.map((x) => x.body ?? ""), h.store.dump(), JSON.stringify(h.logs)];
            for (const t of texts) {
                if (t.length < 6) continue;
                for (const hay of haystacks) expect(hay.includes(t), `message text ${JSON.stringify(t)} leaked`).toBe(false);
            }
        }
        typed.length = 0;
    });
}

export interface Harness {
    readonly hs: FakeHomeserver;
    readonly clock: FakeClock;
    readonly session: MatrixSession;
    readonly port: PortDouble;
    readonly store: InspectableStore;
    readonly client: ChatClient;
    readonly events: ChatEvent[];
    readonly logs: ChatLogEntry[];
    /** Answers for the next sync requests, in order; with none left, a sync hangs (a long poll). */
    readonly syncs: SyncScript[];
    /** Answers for the next room-send requests; with none left, the server accepts with a new event id. */
    readonly sends: SyncScript[];
    until(condition: () => boolean, what?: string): Promise<void>;
    /** Runs everything that can run now (no clock advance), until nothing more happens. */
    idle(): Promise<void>;
    /** Every sync request, as `{ since, filter, timeout }`. */
    syncRequests(): Array<{ since: string | null; filter: string | null; timeout: string | null }>;
    sendBodies(): string[];
}

export async function harness(options: { store?: InspectableStore; port?: PortDouble; members?: () => Reply | Promise<Reply>; tuning?: ChatClientOptions["tuning"]; client?: Partial<ChatClientOptions> } = {}): Promise<Harness> {
    const hs = new FakeHomeserver();
    const clock = new FakeClock();
    const session = new MatrixSession({
        bridge: { session: async () => ({ homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN }) },
        fetch: hs.fetch,
        clock,
    });
    expect((await session.start()).ok).toBe(true);
    // A long poll: a sync request with nothing scripted waits until the test pushes the next answer.
    const waiters: Array<() => void> = [];
    const syncs = new (class extends Array<SyncScript> {
        override push(...items: SyncScript[]): number {
            const n = super.push(...items);
            for (const w of waiters.splice(0)) w();
            return n;
        }
    })();
    const sends: SyncScript[] = [];
    let filters = 0;
    let sent = 0;
    hs.on("GET", SYNC, async (s) => {
        while (syncs.length === 0) {
            await new Promise<void>((resolve) => waiters.push(resolve));
            // An aborted request never takes a scripted answer.
            if (s.init.signal?.aborted) return new Promise<Reply>(() => undefined);
        }
        const next = syncs.shift() as SyncScript;
        return typeof next === "function" ? next(s) : next;
    });
    hs.on("POST", FILTER, () => ({ json: { filter_id: `filter-${++filters}` } }));
    for (const room of [ROOM, ROOM2]) {
        hs.on("GET", `${roomPath(room)}/members`, options.members ?? (() => ({ json: { chunk: [memberEvent(USER, "join"), memberEvent(BOB, "join"), memberEvent(CAROL, "invite")] } })));
    }
    hs.onPrefix("PUT", `${C}/v3/rooms/`, (s) => {
        const next = sends.shift();
        if (next === undefined) return { json: { event_id: `$sent${++sent}:hs.example` } };
        return typeof next === "function" ? next(s) : next;
    });
    const port = options.port ?? new PortDouble();
    const store = options.store ?? new InspectableIdbStore();
    const logs: ChatLogEntry[] = [];
    const client = new ChatClient({ session, crypto: port, store, clock, random: () => 0.5, log: (e) => logs.push(e), tuning: options.tuning, ...options.client });
    const sendText = client.sendText.bind(client);
    client.sendText = (roomId, text) => {
        if (typeof text === "string") typed.push(text);
        return sendText(roomId, text);
    };
    const events: ChatEvent[] = [];
    client.subscribe((e) => events.push(e));
    const progress = () => events.length + hs.seen.length + port.calls.length + logs.length + clock.pending;
    const h: Harness = {
        hs,
        clock,
        session,
        port,
        store,
        client,
        events,
        logs,
        syncs,
        sends,
        async until(condition, what = "the condition") {
            for (let round = 0; ; round += 1) {
                if (condition()) return;
                if (round >= ROUND_LIMIT) throw new Error(`still working after ${ROUND_LIMIT} rounds (a loop that never settles), and still not ${what}`);
                const before = progress();
                await flush();
                if (!condition() && progress() === before) throw new Error(`nothing left to run, and still not ${what}`);
            }
        },
        async idle() {
            for (let round = 0; round < ROUND_LIMIT; round += 1) {
                const before = progress();
                await flush();
                if (progress() === before) return;
            }
            throw new Error(`still working after ${ROUND_LIMIT} rounds (a loop that never settles)`);
        },
        syncRequests: () =>
            hs.to(SYNC).map((s) => ({ since: s.query.get("since"), filter: s.query.get("filter"), timeout: s.query.get("timeout") })),
        sendBodies: () => hs.seen.filter((s) => s.method === "PUT").map((s) => s.body ?? ""),
    };
    live.push(h);
    return h;
}

// ---------------------------------------------------------------- events and sync bodies

export function memberEvent(userId: string, membership: string, extra: Record<string, unknown> = {}) {
    return { type: "m.room.member", state_key: userId, sender: userId, event_id: nextId(), origin_server_ts: 1, content: { membership, ...extra } };
}

export function encryptionEvent(algorithm: unknown = HYBRID) {
    return { type: "m.room.encryption", state_key: "", sender: USER, event_id: nextId(), origin_server_ts: 1, content: { algorithm } };
}

/** An encrypted message from `sender` (its key is not here until `port.deliverKey`, unless it is ours). */
export function encrypted(port: PortDouble, opts: { roomId?: string; sender?: string; body?: string; ts?: number; eventId?: string; txnId?: string; content?: Record<string, unknown>; type?: string }) {
    const roomId = opts.roomId ?? ROOM;
    const sender = opts.sender ?? BOB;
    const content = port.encryptAs(roomId, sender, opts.type ?? "m.room.message", opts.content ?? { msgtype: "m.text", body: opts.body ?? "hello" }, sender === USER);
    return {
        type: "m.room.encrypted",
        event_id: opts.eventId ?? nextId(),
        sender,
        origin_server_ts: opts.ts ?? 1_000,
        content,
        ...(opts.txnId ? { unsigned: { transaction_id: opts.txnId } } : {}),
    };
}

export function plainMessage(sender: string, body: string) {
    return { type: "m.room.message", event_id: nextId(), sender, origin_server_ts: 2_000, content: { msgtype: "m.text", body } };
}

export interface JoinedOptions {
    state?: unknown[];
    timeline?: unknown[];
    limited?: boolean;
    prevBatch?: string;
    extra?: Record<string, unknown>;
}

export function joined(o: JoinedOptions = {}) {
    return {
        state: { events: o.state ?? [] },
        timeline: { events: o.timeline ?? [], limited: o.limited ?? false, ...(o.prevBatch ? { prev_batch: o.prevBatch } : {}) },
        ...o.extra,
    };
}

export function syncBody(next: string, rooms: { join?: Record<string, unknown>; invite?: Record<string, unknown>; leave?: Record<string, unknown> } = {}, extra: Record<string, unknown> = {}): Reply {
    return { json: { next_batch: next, rooms, ...extra } };
}

/** The first sync: one encrypted room with us, Bob (joined) and Carol (invited). */
export function initialRoom(next = "s1", timeline: unknown[] = []): Reply {
    return syncBody(next, { join: { [ROOM]: joined({ state: [encryptionEvent(), memberEvent(USER, "join"), memberEvent(BOB, "join"), memberEvent(CAROL, "invite")], timeline, prevBatch: "p0" }) } });
}

/** Starts the client and waits until the first sync is stored and decrypted. */
export async function started(h: Harness, first: SyncScript = initialRoom()): Promise<void> {
    h.syncs.push(first);
    expect(await h.client.start()).toEqual({ ok: true });
    await h.until(() => h.client.status().phase === "live" && h.syncs.length === 0, "live");
    await h.until(() => h.hs.to(SYNC).length >= 2 || h.client.status().phase !== "live", "polling again");
}

export function texts(h: Harness, roomId = ROOM): Array<string | null> {
    return (h.client.timeline(roomId)?.entries ?? []).map((e) => (e.state.s === "decrypted" && e.state.content.kind === "text" ? e.state.content.body : null));
}
