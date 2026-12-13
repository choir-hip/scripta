import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CryptoTransport } from "./matrix/cryptoTransportTypes";

const {
    calls,
    capturedPlatforms,
    capturedCryptoClientOptions,
    workerInstances,
    forbidTestDoubles,
    ownershipSupport,
    openOwned,
    destroyStore,
    takeOverAndDestroy,
} = vi.hoisted(() => ({
    calls: [] as string[],
    capturedPlatforms: [] as Array<{
        ownership: Record<string, unknown>;
        makeCryptoClient: (transport: CryptoTransport) => unknown;
    }>,
    capturedCryptoClientOptions: [] as Array<{
        spawn: () => { endpoint: unknown; terminate: () => void };
        transport: CryptoTransport;
    }>,
    workerInstances: [] as Array<{
        url: URL | string;
        options: WorkerOptions | undefined;
        listeners: Map<string, Set<(event: { data: unknown }) => void>>;
        postMessage: ReturnType<typeof vi.fn>;
        terminate: ReturnType<typeof vi.fn>;
        addEventListener: ReturnType<typeof vi.fn>;
        removeEventListener: ReturnType<typeof vi.fn>;
        emitMessage: (data: unknown) => void;
    }>,
    forbidTestDoubles: vi.fn(() => {
        calls.push("forbidTestDoubles");
    }),
    ownershipSupport: vi.fn(() => ({ supported: true, missing: [] })),
    openOwned: vi.fn(async () => {
        calls.push("openOwned");
        return { status: "held", holder: "owner" } as const;
    }),
    destroyStore: vi.fn(async () => ({ status: "destroyed" }) as const),
    takeOverAndDestroy: vi.fn(async () => ({ status: "destroyed" }) as const),
}));

vi.mock("@/vendor/chat-crypto/js/index.js", () => ({
    forbidTestDoubles,
    ownershipSupport,
    openOwned,
    destroyStore,
    takeOverAndDestroy,
}));

vi.mock("@/vendor/chat-crypto/js/worker-protocol/index.js", async () => {
    const actual = await vi.importActual<
        typeof import("@/vendor/chat-crypto/js/worker-protocol/index.js")
    >("@/vendor/chat-crypto/js/worker-protocol/index.js");

    return {
        ...actual,
        CryptoWorkerClient: vi.fn(function CryptoWorkerClientSpy(options: {
            spawn: () => { endpoint: unknown; terminate: () => void };
            transport: CryptoTransport;
        }) {
            calls.push("CryptoWorkerClient");
            capturedCryptoClientOptions.push(options);
            return new actual.CryptoWorkerClient(options as never);
        }),
    };
});

vi.mock("./session/browserDeps", async () => {
    const actual = await vi.importActual<typeof import("./session/browserDeps")>(
        "./session/browserDeps",
    );
    return {
        ...actual,
        browserSessionDeps: vi.fn((platform) => {
            calls.push("browserSessionDeps");
            capturedPlatforms.push(platform);
            return actual.browserSessionDeps(platform);
        }),
    };
});

vi.mock("./session/session", async () => {
    const actual = await vi.importActual<typeof import("./session/session")>(
        "./session/session",
    );
    return {
        ...actual,
        ChatSession: vi.fn(function ChatSessionSpy(deps) {
            calls.push("ChatSession");
            return new actual.ChatSession(deps);
        }),
    };
});

import { createBrowserChatSession } from "./browserPlatform";
import { ChatSession } from "./session/session";
import { PROTOCOL_VERSION } from "@/vendor/chat-crypto/js/worker-protocol/index.js";

describe("createBrowserChatSession", () => {
    beforeEach(() => {
        calls.length = 0;
        capturedPlatforms.length = 0;
        capturedCryptoClientOptions.length = 0;
        workerInstances.length = 0;
        vi.clearAllMocks();

        class FakeWorker {
            readonly url: URL | string;
            readonly options: WorkerOptions | undefined;
            readonly listeners = new Map<string, Set<(event: { data: unknown }) => void>>();
            readonly postMessage = vi.fn();
            readonly terminate = vi.fn();
            readonly addEventListener = vi.fn(
                (type: string, listener: (event: { data: unknown }) => void) => {
                    const set = this.listeners.get(type) ?? new Set();
                    set.add(listener);
                    this.listeners.set(type, set);
                },
            );
            readonly removeEventListener = vi.fn(
                (type: string, listener: (event: { data: unknown }) => void) => {
                    this.listeners.get(type)?.delete(listener);
                },
            );

            constructor(url: URL | string, options?: WorkerOptions) {
                this.url = url;
                this.options = options;
                workerInstances.push(this);
            }

            emitMessage(data: unknown) {
                for (const listener of this.listeners.get("message") ?? []) {
                    listener({ data });
                }
            }
        }

        vi.stubGlobal("Worker", FakeWorker);
        vi.stubGlobal("indexedDB", {});
    });

    it("forbids test doubles before ChatSession, openOwned, and CryptoWorkerClient construction and wires ownership and worker client", async () => {
        const session = createBrowserChatSession();

        expect(ChatSession).toHaveBeenCalledTimes(1);
        expect(session.getSnapshot()).toEqual({ state: { phase: "idle" }, notice: null, cleanup: "none" });
        expect(forbidTestDoubles).toHaveBeenCalledTimes(1);
        expect(calls).toEqual(["forbidTestDoubles", "browserSessionDeps", "ChatSession"]);

        expect(capturedPlatforms).toHaveLength(1);
        const platform = capturedPlatforms[0];
        expect(platform.ownership).toEqual({
            support: ownershipSupport,
            openOwned,
            destroyStore,
            takeOverAndDestroy,
        });

        await (platform.ownership.openOwned as () => Promise<unknown>)();
        expect(calls.indexOf("forbidTestDoubles")).toBeLessThan(
            calls.indexOf("openOwned"),
        );

        const transport: CryptoTransport = {
            send: vi.fn(async () => ({ ok: true as const, body: "{}" })),
        };
        const cryptoClient = platform.makeCryptoClient(transport) as {
            call: (method: string, args: unknown[]) => Promise<unknown>;
            markStopped: (reason: string) => void;
        };

        expect(calls.indexOf("forbidTestDoubles")).toBeLessThan(
            calls.indexOf("CryptoWorkerClient"),
        );
        expect(capturedCryptoClientOptions).toHaveLength(1);
        expect(capturedCryptoClientOptions[0].transport).toBe(transport);

        expect(workerInstances).toHaveLength(1);
        const worker = workerInstances[0];
        expect(worker.url).toBeInstanceOf(URL);
        expect((worker.url as URL).pathname).toMatch(/\/crypto\.worker\.ts$/);
        expect(worker.options).toEqual({ type: "module" });
        expect(worker.addEventListener).toHaveBeenCalledWith(
            "message",
            expect.any(Function),
        );

        worker.emitMessage({
            v: PROTOCOL_VERSION,
            t: "ready",
            protocol: PROTOCOL_VERSION,
        });
        const pendingCall = cryptoClient.call("crossSigningStatus", []);
        await vi.waitFor(() =>
            expect(worker.postMessage).toHaveBeenCalledWith({
                v: PROTOCOL_VERSION,
                t: "call",
                id: 0,
                method: "crossSigningStatus",
                args: [],
            }),
        );

        worker.emitMessage({
            v: PROTOCOL_VERSION,
            t: "result",
            id: 0,
            result: { ok: true, value: { status: "ready" } },
        });
        await expect(pendingCall).resolves.toEqual({
            ok: true,
            value: { status: "ready" },
        });

        cryptoClient.markStopped("test-teardown");
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });
});
