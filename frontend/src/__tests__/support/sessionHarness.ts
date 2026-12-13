// A harness for the chat session's tests: every dependency is a scripted
// double, the device record is the real one over the IndexedDB double, and
// each double records what was done to it so a test can assert order. Not
// the owner lock itself (session.ownership.test.ts runs the release's real
// one): `openOwned` here answers what the test scripts.

import { vi } from "vitest";
import type { CrossSigningState, OpenOwnedResult, OwnershipEnd } from "@/vendor/chat-crypto/js/index.js";
import type { MatrixAccountResponse } from "@mike/contracts";
import type { ChatClient } from "@/app/lib/chat/client";
import type { ChatEvent } from "@/app/lib/chat/model";
import { ok, type Result } from "@/app/lib/chat/matrix/result";
import { indexedDbDeviceRecords, chatStoreName } from "@/app/lib/chat/session/deviceRecord";
import { ChatSession } from "@/app/lib/chat/session/session";
import type { AuthSignal, ChatSessionDeps, MatrixSessionLike, OwnershipApi } from "@/app/lib/chat/session/types";
import { FakeIndexedDb } from "./fakeIndexedDb";

export const ACCOUNT_USER = "@alice:hs.test";

export const identity = (status: CrossSigningState["status"], heldIdentity: CrossSigningState["heldIdentity"] = "accepted"): CrossSigningState => ({
    status,
    heldIdentity,
    hasMaster: status === "ready",
    hasSelfSigning: status === "ready",
    hasUserSigning: status === "ready",
    ownIdentityVerified: status === "ready",
    thisDeviceSigned: status === "ready",
    thisDeviceTrusted: status === "ready",
});
export const READY = identity("ready");

const cryptoOk = <T>(value: T) => ({ ok: true as const, value });
export const cryptoErr = (code: string, extra: Record<string, unknown> = {}) => ({ ok: false as const, error: { code, message: `fixed text for ${code}`, ...extra } });

export class FakeMatrix implements MatrixSessionLike {
    userId: string | null = null;
    deviceId: string | null;
    started = 0;
    logouts = 0;
    constructor(
        deviceId: string | null,
        private readonly h: Harness,
    ) {
        this.deviceId = deviceId;
    }
    start = vi.fn(async () => {
        this.started += 1;
        this.h.events.push(`matrix:start:${this.deviceId ?? "new"}`);
        const f = this.h.startFailure?.(this);
        if (f) return f;
        this.userId = this.h.matrixUser;
        this.deviceId ??= `DEV${++this.h.deviceCounter}`;
        return ok({ userId: this.userId, deviceId: this.deviceId });
    }) as MatrixSessionLike["start"];
    logout = vi.fn<MatrixSessionLike["logout"]>(async () => {
        this.logouts += 1;
        this.h.events.push(`matrix:logout:${this.deviceId}`);
        return this.h.logoutResult(this);
    });
    leftovers = vi.fn(async () => ok([...this.h.leftoverIds])) as MatrixSessionLike["leftovers"];
    abortAll = vi.fn();
}

export class FakeOwned {
    state = "owned" as "owned" | "handing-over" | "ended";
    readonly storeName: string;
    readonly role = "owner" as const;
    endWith!: (end: OwnershipEnd) => void;
    readonly ended = new Promise<OwnershipEnd>((resolve) => (this.endWith = resolve));
    readonly port = {
        crossSigningStatus: vi.fn(async () => cryptoOk(this.h.identityAnswers.shift() ?? READY)),
        bootstrapCrossSigning: vi.fn(async () => (this.h.bootstrapAnswers.shift() ?? (() => cryptoOk(READY)))()),
        startVerification: vi.fn(async () => cryptoOk({ flowId: "f" })),
    };
    constructor(
        storeName: string,
        private readonly h: Harness,
    ) {
        this.storeName = storeName;
    }
    status = () => this.state;
    close = vi.fn(async () => {
        this.h.events.push("owned:close");
        this.state = "ended";
        this.endWith("closed");
        return cryptoOk(null);
    });
    destroy = vi.fn(async () => {
        this.h.events.push("owned:destroy");
        const failed = this.h.destroyFailures.shift();
        if (failed) return cryptoErr(failed);
        this.state = "ended";
        this.endWith("destroyed");
        return cryptoOk(null);
    });
    recreate = vi.fn(async () => (this.h.recreateAnswers.shift() ?? (() => cryptoOk({ mode: "full" })))());
}

export class FakeClient {
    listeners = new Set<(e: ChatEvent) => void>();
    start = vi.fn(async () => ({ ok: true as const }));
    stop = vi.fn(async (): Promise<void> => undefined);
    destroy = vi.fn(async () => ({ ok: true }));
    subscribe = (l: (e: ChatEvent) => void) => {
        this.listeners.add(l);
        return () => this.listeners.delete(l);
    };
    emit(e: ChatEvent) {
        for (const l of [...this.listeners]) l(e);
    }
}

export interface Harness {
    idb: FakeIndexedDb;
    records: ReturnType<typeof indexedDbDeviceRecords>;
    /** What was done, in order, across the doubles. */
    events: string[];
    account: () => MatrixAccountResponse | Error | { status: number; code?: string };
    matrixUser: string;
    deviceCounter: number;
    startFailure: ((s: FakeMatrix) => ReturnType<MatrixSessionLike["start"]> extends Promise<infer R> ? R | null : never) | null;
    logoutResult: (s: FakeMatrix) => Result<null>;
    leftoverIds: string[];
    identityAnswers: CrossSigningState[];
    bootstrapAnswers: Array<() => unknown>;
    recreateAnswers: Array<() => unknown>;
    destroyFailures: string[];
    openResults: Array<(o: Parameters<OwnershipApi["openOwned"]>[0]) => OpenOwnedResult | Promise<OpenOwnedResult>>;
    sessions: FakeMatrix[];
    owned: FakeOwned[];
    clients: FakeClient[];
    openCalls: Array<Parameters<OwnershipApi["openOwned"]>[0]>;
    supported: { supported: true } | { supported: false; missing: Array<"web-locks" | "broadcast-channel"> };
    features: Array<"indexeddb" | "web-crypto" | "workers" | "web-locks" | "broadcast-channel">;
    takeOverAndDestroyResult: Array<{ status: string }>;
    removeDevice: ReturnType<typeof vi.fn<(id: string) => Promise<void>>>;
    deps: { -readonly [K in keyof ChatSessionDeps]: ChatSessionDeps[K] };
    auth: { emit(signal: AuthSignal): void; listeners: Set<(s: AuthSignal) => void> };
    ownership: { openOwned: ReturnType<typeof vi.fn>; destroyStore: ReturnType<typeof vi.fn>; takeOverAndDestroy: ReturnType<typeof vi.fn>; support: ReturnType<typeof vi.fn> };
    makeCryptoClient: ReturnType<typeof vi.fn>;
    destroyClientStore: ReturnType<typeof vi.fn<(userId: string) => Promise<void>>>;
    accountCalls: number;
    createSession(): ChatSession;
    /** The next open answers `opened` with a store the test has set up first. */
    scriptOwned(setup: (owned: FakeOwned) => void): void;
    /** The real device record, read back. */
    record(): Promise<{ userId: string; deviceId: string } | null>;
    pending(userId?: string): Promise<readonly string[]>;
    storeNameFor(userId: string, deviceId: string): string;
    /** Puts a device record on the browser, as an earlier run would have. */
    seed(userId: string, deviceId: string): Promise<void>;
}

export function makeHarness(): Harness {
    const idb = new FakeIndexedDb();
    // IndexedDB's own database list, which the real worker reads and these tests do not.
    const records = indexedDbDeviceRecords(idb.asFactory());
    const h = {} as Harness;
    Object.assign(h, {
        idb,
        records,
        events: [],
        account: () => ({ enabled: true, server_name: "hs.test", homeserver_base_url: "https://hs.test", user_id: ACCOUNT_USER, state: "active" }),
        matrixUser: ACCOUNT_USER,
        deviceCounter: 0,
        startFailure: null,
        logoutResult: () => ok(null),
        leftoverIds: [],
        identityAnswers: [],
        bootstrapAnswers: [],
        recreateAnswers: [],
        destroyFailures: [],
        openResults: [],
        sessions: [],
        owned: [],
        clients: [],
        openCalls: [],
        supported: { supported: true },
        features: [],
        takeOverAndDestroyResult: [],
        accountCalls: 0,
    });
    const auth = { listeners: new Set<(s: AuthSignal) => void>(), emit: (s: AuthSignal) => auth.listeners.forEach((l) => l(s)) };
    h.auth = auth;
    h.removeDevice = vi.fn(async () => undefined);
    h.destroyClientStore = vi.fn(async () => {
        h.events.push("client-store:destroy");
    });
    h.makeCryptoClient = vi.fn(() => ({ terminate: vi.fn() }));

    h.ownership = {
        support: vi.fn(() => h.supported),
        openOwned: vi.fn(async (o: Parameters<OwnershipApi["openOwned"]>[0]) => {
            h.openCalls.push(o);
            h.events.push(`lock:open${o.takeOver ? ":take-over" : ""}`);
            const scripted = h.openResults.shift();
            if (scripted) return scripted(o);
            const owned = new FakeOwned(o.params.storeName!, h);
            h.owned.push(owned);
            return { status: "opened", store: owned as never, info: { userId: o.params.userId, deviceId: o.params.deviceId, identityKeys: { ed25519: "e", curve25519: "c" }, mode: "full" }, via: "free" } as OpenOwnedResult;
        }),
        destroyStore: vi.fn(async () => ({ status: "destroyed" })),
        takeOverAndDestroy: vi.fn(async (name: string) => {
            h.events.push(`lock:take-over-and-destroy:${name}`);
            return h.takeOverAndDestroyResult.shift() ?? { status: "destroyed" };
        }),
    };

    h.deps = {
        bridge: {
            account: async () => {
                h.accountCalls += 1;
                const a = h.account();
                if (a instanceof Error || ("status" in a && !("enabled" in a))) throw a;
                return a as MatrixAccountResponse;
            },
            session: vi.fn(),
            removeDevice: (id: string) => h.removeDevice(id),
        },
        records,
        ownership: h.ownership as unknown as OwnershipApi,
        authSignals: {
            subscribe: (l) => {
                auth.listeners.add(l);
                return () => auth.listeners.delete(l);
            },
        },
        features: () => h.features,
        createMatrixSession: vi.fn(({ deviceId }) => {
            const s = new FakeMatrix(deviceId, h);
            h.sessions.push(s);
            return s;
        }),
        transportFor: () => ({ send: async () => ({ ok: false, retryable: false, message: "test" }) }),
        makeCryptoClient: h.makeCryptoClient as unknown as ChatSessionDeps["makeCryptoClient"],
        createClient: vi.fn(() => {
            const client = new FakeClient();
            h.clients.push(client);
            return { client: client as unknown as ChatClient, reopenStore: vi.fn(async () => true) };
        }),
        destroyClientStore: (u: string) => h.destroyClientStore(u),
    };
    h.createSession = () => new ChatSession(h.deps);
    h.scriptOwned = (setup) => {
        h.openResults.push((o) => {
            const owned = new FakeOwned(o.params.storeName!, h);
            h.owned.push(owned);
            setup(owned);
            return { status: "opened", store: owned as never, info: { userId: o.params.userId, deviceId: o.params.deviceId, identityKeys: { ed25519: "e", curve25519: "c" }, mode: "full" }, via: "free" } as OpenOwnedResult;
        });
    };
    h.record = async () => {
        const r = await records.read();
        return r.ok ? r.value : null;
    };
    h.pending = async (userId = ACCOUNT_USER) => {
        const r = await records.pending(userId);
        return r.ok ? r.value : [];
    };
    h.storeNameFor = chatStoreName;
    h.seed = async (userId, deviceId) => {
        await records.claim({ userId, deviceId });
    };
    return h;
}
