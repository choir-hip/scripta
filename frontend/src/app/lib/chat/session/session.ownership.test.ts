// @vitest-environment node
// The chat session wired to the release's real owner lock (`openOwned`,
// `ownershipSupport`, `destroyStore`, `takeOverAndDestroy`) over a shared
// in-memory origin of Web Locks and BroadcastChannels for two tabs.
import { describe, expect, it, vi } from "vitest";
import {
    destroyStore,
    openOwned,
    ownershipSupport,
    takeOverAndDestroy,
    type ChannelLike,
    type CryptoPort,
    type LockInfoLike,
    type LockLike,
    type LockManagerLike,
    type LockRequestOptions,
    type OwnershipEnv,
    type StoppableCryptoPort,
} from "@/vendor/chat-crypto/js/index.js";
import { ok } from "@/app/lib/chat/matrix/result";
import { indexedDbDeviceRecords } from "@/app/lib/chat/session/deviceRecord";
import { ChatSession } from "@/app/lib/chat/session/session";
import type { AuthSignal, ChatSessionDeps, MatrixSessionLike, OwnershipApi } from "@/app/lib/chat/session/types";
import type { ChatClient } from "@/app/lib/chat/client";
import { FakeIndexedDb } from "@/__tests__/support/fakeIndexedDb";
import { ACCOUNT_USER, FakeClient, READY } from "@/__tests__/support/sessionHarness";

function createOrigin() {
    interface LockReq {
        readonly name: string;
        readonly mode: "exclusive" | "shared";
        readonly clientId: string;
        readonly callback: (lock: LockLike | null) => unknown;
        readonly resolve: (v: unknown) => void;
        readonly reject: (e: unknown) => void;
        active: boolean;
    }
    const held = new Map<string, LockReq[]>();
    const pending = new Map<string, LockReq[]>();
    const channels = new Map<string, Set<{ name: string; listeners: Set<(ev: { data: unknown }) => void>; closed: boolean }>>();
    let seq = 0;

    const drain = (name: string) => {
        const q = pending.get(name) ?? [];
        const h = held.get(name) ?? [];
        while (q.length > 0) {
            const next = q[0];
            const canGrant = next.mode === "exclusive" ? h.length === 0 : h.every((r) => r.mode === "shared");
            if (!canGrant) break;
            q.shift();
            h.push(next);
            held.set(name, h);
            queueMicrotask(() => {
                if (!next.active) return;
                Promise.resolve()
                    .then(() => next.callback({ name, mode: next.mode }))
                    .then(
                        (v) => {
                            if (next.active) {
                                next.active = false;
                                held.set(name, (held.get(name) ?? []).filter((r) => r !== next));
                                drain(name);
                                next.resolve(v);
                            }
                        },
                        (e) => {
                            if (next.active) {
                                next.active = false;
                                held.set(name, (held.get(name) ?? []).filter((r) => r !== next));
                                drain(name);
                                next.reject(e);
                            }
                        },
                    );
            });
        }
        if (q.length === 0) pending.delete(name);
    };

    const tabEnv = (clientId: string, withLocks = true): OwnershipEnv => {
        const locks: LockManagerLike | null = !withLocks
            ? null
            : {
                  request(name: string, options: LockRequestOptions, callback: (lock: LockLike | null) => unknown): Promise<unknown> {
                      const mode = options.mode ?? "exclusive";
                      if (options.steal) {
                          for (const prev of held.get(name) ?? []) {
                              prev.active = false;
                              queueMicrotask(() => prev.reject(Object.assign(new Error("stolen"), { name: "AbortError" })));
                          }
                          held.delete(name);
                      }
                      const curHeld = held.get(name) ?? [];
                      const curPending = pending.get(name) ?? [];
                      const free = curPending.length === 0 && (mode === "exclusive" ? curHeld.length === 0 : curHeld.every((r) => r.mode === "shared"));
                      if (options.ifAvailable && !free) {
                          return Promise.resolve().then(() => callback(null));
                      }
                      return new Promise((resolve, reject) => {
                          const req: LockReq = { name, mode, clientId, callback, resolve, reject, active: true };
                          if (options.signal) {
                              if (options.signal.aborted) {
                                  req.active = false;
                                  return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                              }
                              options.signal.addEventListener(
                                  "abort",
                                  () => {
                                      if (!req.active) return;
                                      req.active = false;
                                      pending.set(name, (pending.get(name) ?? []).filter((r) => r !== req));
                                      drain(name);
                                      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                                  },
                                  { once: true },
                              );
                          }
                          const q = pending.get(name) ?? [];
                          q.push(req);
                          pending.set(name, q);
                          drain(name);
                      });
                  },
                  async query() {
                      const heldList: LockInfoLike[] = [];
                      for (const list of held.values()) for (const r of list) heldList.push({ name: r.name, mode: r.mode, clientId: r.clientId });
                      const pendingList: LockInfoLike[] = [];
                      for (const list of pending.values()) for (const r of list) pendingList.push({ name: r.name, mode: r.mode, clientId: r.clientId });
                      return { held: heldList, pending: pendingList };
                  },
              };
        return {
            locks,
            openChannel: (name: string): ChannelLike => {
                const entry = { name, listeners: new Set<(ev: { data: unknown }) => void>(), closed: false };
                const set = channels.get(name) ?? new Set();
                set.add(entry);
                channels.set(name, set);
                return {
                    postMessage(message: unknown) {
                        if (entry.closed) return;
                        const copy = structuredClone(message);
                        for (const other of channels.get(name) ?? []) {
                            if (other !== entry && !other.closed) {
                                queueMicrotask(() => {
                                    if (!other.closed) for (const l of [...other.listeners]) l({ data: copy });
                                });
                            }
                        }
                    },
                    addEventListener(_type, l) {
                        entry.listeners.add(l);
                    },
                    removeEventListener(_type, l) {
                        entry.listeners.delete(l);
                    },
                    close() {
                        entry.closed = true;
                        channels.get(name)?.delete(entry);
                    },
                };
            },
            clock: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
            randomId: () => `id_${++seq}`,
        };
    };

    return { tabEnv };
}

function makeFakeCryptoPort(stores: Set<string>): StoppableCryptoPort {
    let openStore: string | null = null;
    let terminated = false;
    return {
        open: vi.fn(async (params) => {
            if (terminated) return { ok: false as const, error: { code: "module-stopped" as const, message: "stopped", restartRealm: true } };
            openStore = params.storeName;
            if (openStore) stores.add(openStore);
            return { ok: true as const, value: { userId: params.userId, deviceId: params.deviceId, identityKeys: { ed25519: "e", curve25519: "c" }, mode: "full" as const } };
        }),
        close: vi.fn(async () => {
            openStore = null;
            return { ok: true as const, value: null };
        }),
        destroy: vi.fn(async (name: string) => {
            openStore = null;
            stores.delete(name);
            return { ok: true as const, value: null };
        }),
        recreate: vi.fn(async () => ({ ok: true as const, value: { userId: ACCOUNT_USER, deviceId: "DEV1", identityKeys: { ed25519: "e", curve25519: "c" }, mode: "full" as const } })),
        health: vi.fn(async () => ({ ok: true as const, value: { open: openStore !== null, storeName: openStore, stopped: terminated, discardedSignatures: 0 } })),
        crossSigningStatus: vi.fn(async () => ({ ok: true as const, value: READY })),
        bootstrapCrossSigning: vi.fn(async () => ({ ok: true as const, value: READY })),
        terminate: vi.fn(() => {
            terminated = true;
        }),
    } as unknown as StoppableCryptoPort & CryptoPort;
}

describe("session with the real owner lock (ownership.ts)", () => {
    it("allows one owner tab, puts a second tab in elsewhere, hands over on Use here, and destroys on sign-out from another tab", async () => {
        const origin = createOrigin();
        const idb = new FakeIndexedDb();
        const records = indexedDbDeviceRecords(idb.asFactory());
        await records.claim({ userId: ACCOUNT_USER, deviceId: "DEV1" });
        const cryptoStores = new Set<string>();

        const makeTab = (clientId: string) => {
            const env = origin.tabEnv(clientId, true);
            const ownership: OwnershipApi = {
                support: () => ownershipSupport(env),
                openOwned: (o) => openOwned({ ...o, env }),
                destroyStore: (name, nc) => destroyStore(name, nc, env),
                takeOverAndDestroy: (name, o) => takeOverAndDestroy(name, { ...o, env }),
            };
            const clients: FakeClient[] = [];
            const sessions: MatrixSessionLike[] = [];
            const transports: Array<ReturnType<ChatSessionDeps["transportFor"]>> = [];
            const deps: ChatSessionDeps = {
                bridge: {
                    account: async () => ({ enabled: true, server_name: "hs.test", homeserver_base_url: "https://hs.test", user_id: ACCOUNT_USER, state: "active" }),
                    session: vi.fn(),
                    removeDevice: vi.fn(async () => undefined),
                },
                records,
                ownership,
                authSignals: { subscribe: () => () => undefined as unknown as AuthSignal },
                features: () => [],
                createMatrixSession: ({ deviceId }) => {
                    const s: MatrixSessionLike = {
                        userId: ACCOUNT_USER,
                        deviceId,
                        start: vi.fn(async () => ok({ userId: ACCOUNT_USER, deviceId: deviceId ?? "DEV1" })),
                        logout: vi.fn(async () => ok(null)),
                        leftovers: vi.fn(async () => ok([])),
                        abortAll: vi.fn(),
                    };
                    sessions.push(s);
                    return s;
                },
                transportFor: () => {
                    const t = { send: vi.fn(async () => ({ ok: true as const, body: "{}" })) };
                    transports.push(t);
                    return t;
                },
                makeCryptoClient: () => makeFakeCryptoPort(cryptoStores),
                createClient: () => {
                    const c = new FakeClient();
                    clients.push(c);
                    return { client: c as unknown as ChatClient, reopenStore: async () => true };
                },
                destroyClientStore: vi.fn(async () => undefined),
            };
            return { session: new ChatSession(deps), clients, sessions, transports };
        };

        const tabA = makeTab("tab-a");
        const tabB = makeTab("tab-b");

        await tabA.session.start();
        expect(tabA.session.getSnapshot().state.phase).toBe("ready");
        expect(cryptoStores.size).toBe(1);

        // Second tab waits on the same owner lock -> open-elsewhere, no sync, no crypto.
        await tabB.session.start();
        expect(tabB.session.getSnapshot().state).toMatchObject({ phase: "elsewhere", holder: "other-tab", notice: "open-elsewhere" });
        expect(tabB.clients).toHaveLength(0);

        // "Use here" in Tab B hands over cleanly: Tab A stops syncing and becomes elsewhere; Tab B becomes ready.
        await tabB.session.useHere();
        expect(tabB.session.getSnapshot().state.phase).toBe("ready");
        await vi.waitFor(() => expect(tabA.session.getSnapshot().state).toMatchObject({ phase: "elsewhere", holder: "other-tab" }));
        expect(tabA.clients[0].stop).toHaveBeenCalled();

        // Tab A signs out while Tab B owns the store -> Tab B sees sign-out hand-over, logs out, destroys client store; Tab A destroys store.
        await tabA.session.signOut();
        expect(tabA.session.getSnapshot().state.phase).toBe("signed-out");
        await vi.waitFor(() => expect(tabB.session.getSnapshot().state.phase).toBe("signed-out"));
        expect(tabB.sessions.at(-1)!.logout).toHaveBeenCalledTimes(1);
        expect(cryptoStores.size).toBe(0);
    });

    it("refuses chat when the real ownershipSupport sees no Web Locks", async () => {
        const origin = createOrigin();
        const env = origin.tabEnv("no-locks", false);
        const idb = new FakeIndexedDb();
        const s = new ChatSession({
            bridge: { account: vi.fn(), session: vi.fn(), removeDevice: vi.fn() },
            records: indexedDbDeviceRecords(idb.asFactory()),
            ownership: {
                support: () => ownershipSupport(env),
                openOwned: (o) => openOwned({ ...o, env }),
                destroyStore: (name, nc) => destroyStore(name, nc, env),
                takeOverAndDestroy: (name, o) => takeOverAndDestroy(name, { ...o, env }),
            },
            authSignals: { subscribe: () => () => undefined },
            features: () => [],
            createMatrixSession: vi.fn(),
            transportFor: vi.fn(),
            makeCryptoClient: vi.fn(),
            createClient: vi.fn(),
            destroyClientStore: vi.fn(),
        });
        await s.start();
        expect(s.getSnapshot().state).toMatchObject({ phase: "unsupported", missing: ["web-locks"], notice: "no-web-locks" });
    });
});
