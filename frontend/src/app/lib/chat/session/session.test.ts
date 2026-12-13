// @vitest-environment node
// The chat session's state machine, against scripted doubles: every
// transition of the first-run set-up, every store error (design C.5), the
// sign-out rules (with `/logout` failing), expiry, the other-account guard,
// the hand-over ends and the leftovers clean-up. The owner lock itself is
// the release's own, run in session.ownership.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { failure, ok } from "@/app/lib/chat/matrix/result";
import { chatStoreName } from "@/app/lib/chat/session/deviceRecord";
import { NOTICE_TEXT } from "@/app/lib/chat/session/notices";
import type { ChatSession } from "@/app/lib/chat/session/session";
import { ACCOUNT_USER as A, cryptoErr, FakeClient, identity, makeHarness, READY, type Harness } from "@/__tests__/support/sessionHarness";

let h: Harness;
beforeEach(() => {
    h = makeHarness();
});

const state = (s: ChatSession) => s.getSnapshot().state;
const phase = (s: ChatSession) => s.getSnapshot().state.phase;
const openFailed = (code: string, extra: Record<string, unknown> = {}) => () => ({ status: "open-failed" as const, error: { code, message: `fixed text for ${code}`, ...extra } as never });
const held = (holder: "owner" | "readers" | "this-context" | "unknown") => () => ({ status: "held" as const, holder });
/** The calls that destroy a store, of any kind. */
const destroyCalls = () => [...h.owned.map((o) => o.destroy.mock.calls.length), h.ownership.destroyStore.mock.calls.length, h.ownership.takeOverAndDestroy.mock.calls.length].reduce((a, b) => a + b, 0);

describe("first run on a device", () => {
    it("signs in, claims the record, opens under the lock with a null passphrase, sets cross-signing up without asking, and unlocks", async () => {
        h.identityAnswers.push(identity("needs-bootstrap", "none"));
        const s = h.createSession();
        const seen: string[] = [];
        s.subscribe(() => seen.push(phase(s)));
        await s.start();

        expect(state(s)).toMatchObject({ phase: "ready", newDevice: true });
        expect(seen[0]).toBe("starting");
        expect(await h.record()).toEqual({ userId: A, deviceId: "DEV1" });
        // The device exists before the lock is taken (its id names the store), and the first sign-in is the only Matrix call before it.
        expect(h.events.indexOf("matrix:start:new")).toBeLessThan(h.events.indexOf("lock:open"));
        const call = h.openCalls[0];
        // Bound to the account and the device; the page gives no passphrase (the worker makes the secret), and never opens decrypt-only.
        expect(call.params).toEqual({
            userId: A,
            deviceId: "DEV1",
            storeName: chatStoreName(A, "DEV1"),
            passphrase: null,
            refuseUsers: { localpartPattern: "^a[a-z2-7]{20}$" },
        });
        expect(call.takeOver).toBeUndefined();
        expect(h.owned[0].port.bootstrapCrossSigning).toHaveBeenCalledTimes(1);
        expect(h.clients[0].start).toHaveBeenCalledTimes(1);
    });

    it("exposes matrixSession() and identity() only while holding an active rig", async () => {
        const s = h.createSession();
        expect(s.matrixSession()).toBeNull();
        expect(s.identity()).toBeNull();

        await s.start();
        expect(s.matrixSession()).toBe(h.sessions[0]);
        expect(s.identity()).toEqual({ userId: A, deviceId: "DEV1" });

        await s.stop();
        expect(s.matrixSession()).toBeNull();
        expect(s.identity()).toBeNull();
    });

    it("sends an identity this device made but the server never took again, without asking", async () => {
        h.identityAnswers.push(identity("needs-bootstrap", "unaccepted"));
        const s = h.createSession();
        await s.start();
        expect(h.owned[0].port.bootstrapCrossSigning).toHaveBeenCalledTimes(1);
        expect(phase(s)).toBe("ready");
    });

    it("passes the lock's guard to the crypto client: the transport the port sends through is the guarded one", async () => {
        const s = h.createSession();
        await s.start();
        const guard = vi.fn((t: object) => ({ ...t, guarded: true }));
        h.openCalls[0].newClient(guard as never);
        expect(guard).toHaveBeenCalledTimes(1);
        expect(h.makeCryptoClient).toHaveBeenCalledWith(expect.objectContaining({ guarded: true }));
    });

    it("a later run signs in only after it owns the store, as the device it already has", async () => {
        await h.seed(A, "DEV7");
        const s = h.createSession();
        await s.start();
        expect(phase(s)).toBe("ready");
        expect(state(s)).toMatchObject({ newDevice: false });
        expect(h.sessions).toHaveLength(1);
        expect(h.sessions[0].deviceId).toBe("DEV7");
        expect(h.events.indexOf("lock:open")).toBeLessThan(h.events.indexOf("matrix:start:DEV7"));
    });

    it("two tabs on a first run end with one device: the loser signs its own out and takes the winner's", async () => {
        const s = h.createSession();
        const claim = h.records.claim.bind(h.records);
        // Another tab wrote its record while this one was signing in.
        h.records.claim = async (mine) => {
            await claim({ userId: A, deviceId: "WINNER" });
            return claim(mine);
        };
        await s.start();
        expect(h.sessions[0].logouts).toBe(1);
        expect(h.sessions[1].deviceId).toBe("WINNER");
        expect(await h.record()).toEqual({ userId: A, deviceId: "WINNER" });
        expect(h.openCalls[0].params.deviceId).toBe("WINNER");
        expect(state(s)).toMatchObject({ phase: "ready", newDevice: false });
    });

    it("signs a device out again when its record cannot be written, and stops", async () => {
        h.records.claim = async () => ({ ok: false });
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "storage-unavailable" });
        expect(h.sessions[0].logouts).toBe(1);
        expect(h.openCalls).toHaveLength(0);
    });

    it("an unreadable record is not 'no device': nothing is signed in on a guess", async () => {
        h.records.read = async () => ({ ok: false });
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "storage-unavailable" });
        expect(h.sessions).toHaveLength(0);
    });
});

describe("what is refused before anything starts", () => {
    it("refuses a browser without the owner lock, before any request", async () => {
        h.supported = { supported: false, missing: ["web-locks"] };
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "unsupported", notice: "no-web-locks", missing: ["web-locks"] });
        expect(h.accountCalls).toBe(0);
        expect(h.ownership.openOwned).not.toHaveBeenCalled();
        expect(h.makeCryptoClient).not.toHaveBeenCalled();
    });

    it("refuses a browser without IndexedDB, WebCrypto or workers", async () => {
        h.features = ["indexeddb", "workers"];
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "unsupported", notice: "unsupported-browser", missing: ["indexeddb", "workers"] });
        expect(h.accountCalls).toBe(0);
    });

    it("shows nothing when the bridge is off, and touches no session, record or lock", async () => {
        h.account = () => ({ enabled: false });
        const s = h.createSession();
        await s.start();
        expect(phase(s)).toBe("chat-off");
        expect(h.sessions).toHaveLength(0);
        expect(h.ownership.openOwned).not.toHaveBeenCalled();
        expect(await h.record()).toBeNull();
    });

    it("maps the bridge's failures to fixed states, never to its text", async () => {
        const s = h.createSession();
        h.account = () => ({ status: 401 });
        await s.start();
        expect(state(s)).toMatchObject({ phase: "expired", notice: "session-expired" });

        h.account = () => new Error("SECRET internal detail 10.0.0.7");
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "cannot-reach", retryable: true });
        expect(JSON.stringify(s.getSnapshot())).not.toContain("SECRET");
        expect(JSON.stringify(s.getSnapshot())).not.toContain("10.0.0.7");

        h.account = () => ({ status: 403 });
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "account-unavailable", retryable: false });

        h.account = () => ({ enabled: true, server_name: "hs.test", homeserver_base_url: "https://hs.test", user_id: null, state: "unavailable" });
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "account-unavailable", retryable: false });

        // "Try again" after an outage brings it up.
        h.account = () => new Error("down");
        await s.start();
        h.account = () => ({ enabled: true, server_name: "hs.test", homeserver_base_url: "https://hs.test", user_id: A, state: "active" });
        await s.retry();
        expect(phase(s)).toBe("ready");
    });

    it("every state's text is one of the fixed sentences", async () => {
        for (const text of Object.values(NOTICE_TEXT)) {
            expect(text).not.toMatch(/quantum/i);
            expect(text).not.toMatch(/\breset your\b/i);
            expect(text.length).toBeGreaterThan(10);
        }
    });
});

describe("the other-account guard", () => {
    it("never opens a store that belongs to another account, and offers to remove it", async () => {
        await h.seed("@bob:hs.test", "BOBDEV");
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "other-account", notice: "other-account" });
        expect(h.ownership.openOwned).not.toHaveBeenCalled();
        expect(h.sessions).toHaveLength(0);
        expect(destroyCalls()).toBe(0);
        expect(await h.record()).toEqual({ userId: "@bob:hs.test", deviceId: "BOBDEV" });
    });

    it("refuses when this account has no chat account yet (the record cannot be its)", async () => {
        await h.seed("@bob:hs.test", "BOBDEV");
        h.account = () => ({ enabled: true, server_name: "hs.test", homeserver_base_url: "https://hs.test", user_id: null, state: "none" });
        const s = h.createSession();
        await s.start();
        expect(phase(s)).toBe("other-account");
        expect(h.sessions).toHaveLength(0);
    });

    it("removing it destroys that account's store by name, its client store, remembers its device for removal, and starts this account's chat", async () => {
        await h.seed("@bob:hs.test", "BOBDEV");
        const s = h.createSession();
        await s.start();
        await s.removeOtherAccountData();
        expect(h.ownership.takeOverAndDestroy).toHaveBeenCalledWith(chatStoreName("@bob:hs.test", "BOBDEV"), expect.anything());
        expect(h.destroyClientStore).toHaveBeenCalledWith("@bob:hs.test");
        expect(await h.pending("@bob:hs.test")).toEqual(["BOBDEV"]);
        expect(state(s)).toMatchObject({ phase: "ready", newDevice: true });
        expect(await h.record()).toEqual({ userId: A, deviceId: "DEV1" });
    });

    it("keeps the record when the other account's store cannot be destroyed", async () => {
        await h.seed("@bob:hs.test", "BOBDEV");
        h.takeOverAndDestroyResult.push({ status: "held" });
        const s = h.createSession();
        await s.start();
        await s.removeOtherAccountData();
        expect(state(s)).toMatchObject({ phase: "failed", retryable: true });
        expect(await h.record()).toEqual({ userId: "@bob:hs.test", deviceId: "BOBDEV" });
        expect(h.ownership.openOwned).not.toHaveBeenCalled();
    });

    it("another app user arriving in the same tab releases the first account's chat without destroying it, then refuses its store", async () => {
        const s = h.createSession();
        s.setAppUser("app-user-a");
        await vi.waitFor(() => expect(phase(s)).toBe("ready"));
        h.account = () => ({ enabled: true, server_name: "hs.test", homeserver_base_url: "https://hs.test", user_id: "@bob:hs.test", state: "active" });
        s.setAppUser("app-user-b");
        await vi.waitFor(() => expect(phase(s)).toBe("other-account"));
        expect(h.owned[0].close).toHaveBeenCalled();
        expect(destroyCalls()).toBe(0);
        expect(await h.record()).toEqual({ userId: A, deviceId: "DEV1" });
    });
});

describe("the owner lock", () => {
    it("a tab that does not own the store signs in nowhere, makes no crypto client and no chat client; 'Use here' then takes it", async () => {
        await h.seed(A, "DEV7");
        h.openResults.push(held("owner"));
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "elsewhere", holder: "other-tab", notice: "open-elsewhere" });
        expect(h.sessions[0].start).not.toHaveBeenCalled();
        expect(h.deps.createClient).not.toHaveBeenCalled();
        expect(h.owned).toHaveLength(0);

        await s.useHere();
        expect(h.openCalls[1].takeOver).toEqual({ answerWithinMs: 5_000, releaseWithinMs: 30_000 });
        expect(phase(s)).toBe("ready");
    });

    it("says why it has no store: readers, an unknown holder, a decline, a stuck tab, this very page", async () => {
        await h.seed(A, "DEV7");
        const s = h.createSession();
        h.openResults.push(held("readers"));
        await s.start();
        expect(state(s)).toMatchObject({ phase: "elsewhere", holder: "other-tab" });
        h.openResults.push(held("unknown"));
        await s.start();
        expect(state(s)).toMatchObject({ phase: "elsewhere", holder: "unknown" });
        h.openResults.push(() => ({ status: "declined" }));
        await s.start();
        expect(state(s)).toMatchObject({ phase: "elsewhere", notice: "declined-elsewhere" });
        h.openResults.push(openFailed("store-in-use"));
        await s.start();
        expect(state(s)).toMatchObject({ phase: "elsewhere", holder: "unknown", notice: "open-elsewhere-stuck" });
        h.openResults.push(held("this-context"));
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "something-went-wrong" });
    });

    it("answers a hand-over request with yes, and a sign-out request too", async () => {
        const s = h.createSession();
        await s.start();
        expect(h.openCalls[0].handOver!({ id: "x", reason: "use-here" })).toBe(true);
        expect(h.openCalls[0].handOver!({ id: "y", reason: "sign-out" })).toBe(true);
    });

    it.each([
        ["handed-over", "other-tab", "open-elsewhere"],
        ["stolen", "unknown", "open-elsewhere"],
        ["hand-over-failed", "nobody", "closed-here"],
    ] as const)("when the hold ends %s, the loop stops, requests are aborted and the state says so", async (end, holder, notice) => {
        const s = h.createSession();
        await s.start();
        h.owned[0].endWith(end);
        await vi.waitFor(() => expect(phase(s)).toBe("elsewhere"));
        expect(state(s)).toMatchObject({ holder, notice });
        expect(h.clients[0].stop).toHaveBeenCalled();
        expect(h.sessions[0].abortAll).toHaveBeenCalled();
        expect(destroyCalls()).toBe(0);
        // The old port is never used again: "Use here" opens afresh.
        await s.useHere();
        expect(phase(s)).toBe("ready");
        expect(h.owned).toHaveLength(2);
    });

    it("a lost lock platform failure is a failure; our own close and a page that is leaving change nothing", async () => {
        const s = h.createSession();
        await s.start();
        h.owned[0].endWith("context-ending");
        await Promise.resolve();
        expect(phase(s)).toBe("ready");
        const t = h.createSession();
        await t.start();
        h.owned[1].endWith("failed");
        await vi.waitFor(() => expect(state(t)).toMatchObject({ phase: "failed", notice: "something-went-wrong" }));
    });

    it("a hand-over for a sign-out elsewhere signs this device out with its own token, forgets the client store, and leaves the store and record to the tab that deletes it", async () => {
        const s = h.createSession();
        await s.start();
        h.openCalls[0].handOver!({ id: "x", reason: "sign-out" });
        h.owned[0].endWith("handed-over");
        await vi.waitFor(() => expect(phase(s)).toBe("signed-out"));
        expect(h.sessions[0].logouts).toBe(1);
        expect(h.clients[0].destroy).toHaveBeenCalled();
        expect(h.owned[0].destroy).not.toHaveBeenCalled();
        expect(await h.record()).not.toBeNull();
    });
});

describe("the first-run set-up and the lock states", () => {
    it("an identity this device holds no keys of: locked until another device approves it, asked once, the loop running", async () => {
        h.identityAnswers.push(identity("verify-this-device"));
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "locked", reason: "approve-this-browser" });
        expect(h.owned[0].port.bootstrapCrossSigning).not.toHaveBeenCalled();
        expect(h.owned[0].port.startVerification).toHaveBeenCalledTimes(1);
        expect(h.owned[0].port.startVerification).toHaveBeenCalledWith(A, null);
        expect(h.clients[0].start).toHaveBeenCalled();
        // Approved and its keys arrive on a later sync: unlocked with no restart.
        h.clients[0].emit({ type: "crypto-events", events: [{ type: "own-cross-signing", state: identity("waiting-for-secrets") }] });
        expect(state(s)).toMatchObject({ phase: "locked", reason: "finishing-setup" });
        h.clients[0].emit({ type: "crypto-events", events: [{ type: "own-cross-signing", state: READY }] });
        expect(state(s)).toMatchObject({ phase: "ready" });
        expect(h.owned[0].port.startVerification).toHaveBeenCalledTimes(1);
    });

    it("waiting for the identity's keys is a lock state with the loop running", async () => {
        h.identityAnswers.push(identity("waiting-for-secrets"));
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "locked", reason: "finishing-setup" });
        expect(h.clients[0].start).toHaveBeenCalled();
    });

    it("a bootstrap that answers identity-exists is a device to approve, not an error", async () => {
        h.identityAnswers.push(identity("needs-bootstrap", "none"), identity("verify-this-device"));
        h.bootstrapAnswers.push(() => cryptoErr("identity-exists"));
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "locked", reason: "approve-this-browser" });
    });

    it("a bootstrap that fails keeps the account and the device, shows a lock with no client, and 'Try again' runs it once more", async () => {
        h.identityAnswers.push(identity("needs-bootstrap", "none"), identity("needs-bootstrap", "unaccepted"));
        h.bootstrapAnswers.push(() => cryptoErr("transport-failed", { retryable: true, request: "keys-upload" }));
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "locked", reason: "setup-failed", client: null });
        expect(h.deps.createClient).not.toHaveBeenCalled();
        expect(destroyCalls()).toBe(0);
        await s.retry();
        expect(h.owned[0].port.bootstrapCrossSigning).toHaveBeenCalledTimes(2);
        expect(state(s)).toMatchObject({ phase: "ready" });
        expect(JSON.stringify(s.getSnapshot())).not.toContain("fixed text");
    });

    it("a failure to read the identity's state is handled as the store error it is", async () => {
        h.scriptOwned((o) => o.port.crossSigningStatus.mockResolvedValueOnce(cryptoErr("wrong-passphrase") as never));
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "cannot-open" });
    });

    it("offers no identity reset anywhere: no state, no notice, no bridge route", async () => {
        const s = h.createSession();
        await s.start();
        for (const text of Object.values(NOTICE_TEXT)) expect(text).not.toMatch(/reset (your|the) (chat )?identity/i);
        expect(Object.keys(h.deps.bridge).sort()).toEqual(["account", "removeDevice", "session"]);
    });
});

describe("every store error (design C.5)", () => {
    it("wrong-passphrase never destroys anything, whether the open or the running chat reports it, and 'Try again' opens again", async () => {
        await h.seed(A, "DEV7");
        h.openResults.push(openFailed("wrong-passphrase"));
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "cannot-open", retryable: true });
        expect(destroyCalls()).toBe(0);
        expect(h.destroyClientStore).not.toHaveBeenCalled();
        expect(await h.record()).toEqual({ userId: A, deviceId: "DEV7" });
        expect(h.sessions[0].logouts).toBe(0);

        await s.retry();
        expect(phase(s)).toBe("ready");
        h.clients[0].emit({ type: "session", signal: { kind: "crypto-unavailable", code: "wrong-passphrase" } });
        await vi.waitFor(() => expect(phase(s)).toBe("failed"));
        expect(destroyCalls()).toBe(0);
        expect(await h.record()).toEqual({ userId: A, deviceId: "DEV7" });
    });

    it("store-incomplete destroys what is left, signs the old device out, and sets chat up again as a new device, saying so", async () => {
        await h.seed(A, "DEV7");
        h.openResults.push(openFailed("store-incomplete"));
        const s = h.createSession();
        await s.start();
        expect(h.ownership.takeOverAndDestroy).toHaveBeenCalledWith(chatStoreName(A, "DEV7"), expect.anything());
        expect(h.sessions[0].logouts).toBe(1);
        expect(h.destroyClientStore).toHaveBeenCalledWith(A);
        expect(state(s)).toMatchObject({ phase: "ready", newDevice: true });
        expect(s.getSnapshot().notice).toBe("reset-incomplete");
        const record = await h.record();
        expect(record?.deviceId).toBe("DEV1");
        expect(h.openCalls[1].params.storeName).toBe(chatStoreName(A, "DEV1"));
        expect(h.openCalls[1].params.storeName).not.toBe(h.openCalls[0].params.storeName);
    });

    it("store-deleted, found by the open or by the running chat, destroys what is left, starts a new device and tells the person", async () => {
        await h.seed(A, "DEV7");
        h.openResults.push(openFailed("store-deleted"));
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "ready", newDevice: true });
        expect(s.getSnapshot().notice).toBe("data-cleared");
        expect(NOTICE_TEXT["data-cleared"]).toMatch(/can't be shown again/);

        // The same, found later by the running chat: through the open store's own destroy.
        h.clients[0].emit({ type: "session", signal: { kind: "crypto-unavailable", code: "store-deleted" } });
        await vi.waitFor(() => expect(h.owned[1]?.status()).toBe("owned"));
        await vi.waitFor(() => expect(h.owned[0].destroy).toHaveBeenCalled());
        await vi.waitFor(() => expect(h.owned).toHaveLength(2));
        expect((await h.record())?.deviceId).toBe("DEV2");
    });

    it("a reset that comes straight back is a fault, not a loop", async () => {
        await h.seed(A, "DEV7");
        h.openResults.push(openFailed("store-deleted"), openFailed("store-deleted"));
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "data-cleared", retryable: false });
        expect(h.openCalls).toHaveLength(2);
    });

    it("a reset whose destroy fails stops with the record kept, so 'Try again' destroys again", async () => {
        await h.seed(A, "DEV7");
        h.openResults.push(openFailed("store-incomplete"));
        h.takeOverAndDestroyResult.push({ status: "failed" });
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", retryable: true });
        expect(await h.record()).toEqual({ userId: A, deviceId: "DEV7" });
        expect(h.sessions[0].logouts).toBe(0);
    });

    it("store-unavailable at the open retries without deleting anything, and tells the person after three", async () => {
        await h.seed(A, "DEV7");
        h.openResults.push(openFailed("store-unavailable"), openFailed("store-unavailable"));
        const s = h.createSession();
        await s.start();
        expect(phase(s)).toBe("ready");
        expect(h.openCalls).toHaveLength(3);
        expect(destroyCalls()).toBe(0);

        const t = h.createSession();
        h.openResults.push(openFailed("store-unavailable"), openFailed("store-unavailable"), openFailed("store-unavailable"));
        await t.start();
        expect(state(t)).toMatchObject({ phase: "failed", notice: "storage-unavailable", retryable: true });
        expect(NOTICE_TEXT["storage-unavailable"]).toBe("Chat storage isn't available right now.");
        expect(destroyCalls()).toBe(0);
        expect(await h.record()).toEqual({ userId: A, deviceId: "DEV7" });
    });

    it("store-unavailable in a running chat resets failure count after recovery, and fails after three consecutive failures", async () => {
        const s = h.createSession();
        await s.start();
        const signal = { kind: "crypto-unavailable", code: "store-unavailable" } as const;
        // Three transient recoveries spread over the session succeed without exhausting STORE_ATTEMPTS.
        for (let i = 1; i <= 3; i++) {
            h.clients[0].emit({ type: "session", signal });
            await vi.waitFor(() => expect(h.owned[0].recreate).toHaveBeenCalledTimes(i));
            await vi.waitFor(() => expect(h.clients[0].start).toHaveBeenCalledTimes(i + 1));
            expect(phase(s)).toBe("ready");
        }
        // Three consecutive store-unavailable failures during one recovery fail without destroying.
        h.recreateAnswers.push(() => cryptoErr("store-unavailable"), () => cryptoErr("store-unavailable"));
        h.clients[0].emit({ type: "session", signal });
        await vi.waitFor(() => expect(state(s)).toMatchObject({ phase: "failed", notice: "storage-unavailable" }));
        expect(destroyCalls()).toBe(0);
        expect(h.owned[0].recreate).toHaveBeenCalledTimes(5);
    });

    it("a recreate that fails is that failure's own error: a deleted store resets", async () => {
        const s = h.createSession();
        await s.start();
        h.recreateAnswers.push(() => cryptoErr("store-deleted"));
        h.clients[0].emit({ type: "session", signal: { kind: "crypto-unavailable", code: "module-stopped" } });
        await vi.waitFor(() => expect(h.owned[0].destroy).toHaveBeenCalled());
        await vi.waitFor(() => expect(s.getSnapshot().notice).toBe("data-cleared"));
    });

    it("a store opened in a mode the web never uses is closed, not run on", async () => {
        h.openResults.push((o) => {
            const owned = new (h.owned.constructor as never as { new (): never })();
            void owned;
            return { status: "opened", store: { close: vi.fn(async () => ({ ok: true })), status: () => "owned", ended: new Promise(() => undefined), port: {} } as never, info: { userId: o.params.userId, deviceId: o.params.deviceId, identityKeys: { ed25519: "e", curve25519: "c" }, mode: "decrypt-only" }, via: "free" };
        });
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "something-went-wrong" });
        expect(h.openCalls[0].params).not.toHaveProperty("mode");
    });

    it("store-in-use, not-open (with no hand-over) and the codes that are client bugs end in fixed states", async () => {
        const s = h.createSession();
        await s.start();
        h.clients[0].emit({ type: "session", signal: { kind: "crypto-unavailable", code: "already-open" } });
        await vi.waitFor(() => expect(state(s)).toMatchObject({ phase: "failed", notice: "something-went-wrong" }));
        expect(destroyCalls()).toBe(0);
    });

    it("not-open during a hand-over waits for the hold's end instead of failing", async () => {
        const s = h.createSession();
        await s.start();
        h.owned[0].state = "handing-over";
        h.clients[0].emit({ type: "session", signal: { kind: "crypto-unavailable", code: "not-open" } });
        await Promise.resolve();
        await Promise.resolve();
        expect(phase(s)).toBe("ready");
    });
});

describe("what the sync loop reports", () => {
    it("session-ended (the server removed this device): destroys its data, remembers what was left over, says so, and 'Set up again' makes a new device", async () => {
        h.leftoverIds = ["STRAY"];
        const s = h.createSession();
        await s.start();
        h.clients[0].emit({ type: "session", signal: { kind: "session-ended", code: "logged-out" } });
        await vi.waitFor(() => expect(state(s)).toMatchObject({ phase: "ended", notice: "device-removed" }));
        expect(h.owned[0].destroy).toHaveBeenCalled();
        expect(h.destroyClientStore).toHaveBeenCalledWith(A);
        expect(await h.record()).toBeNull();
        expect(await h.pending()).toEqual(["STRAY"]);
        await s.start();
        expect(state(s)).toMatchObject({ phase: "ready", newDevice: true });
        expect((await h.record())?.deviceId).toBe("DEV2");
    });

    it("session-mismatch destroys too, and is not offered a retry", async () => {
        const s = h.createSession();
        await s.start();
        h.clients[0].emit({ type: "session", signal: { kind: "session-ended", code: "session-mismatch" } });
        await vi.waitFor(() => expect(state(s)).toMatchObject({ phase: "failed", retryable: false }));
        expect(h.owned[0].destroy).toHaveBeenCalled();
        expect(await h.record()).toBeNull();
    });

    it("sign-in-needed signs in again as the same device (a new bring-up), twice at most", async () => {
        const s = h.createSession();
        await s.start();
        for (let n = 1; n <= 2; n++) {
            h.clients.at(-1)!.emit({ type: "session", signal: { kind: "sign-in-needed", code: "renewal-failed" } });
            await vi.waitFor(() => expect(h.clients).toHaveLength(n + 1));
            await vi.waitFor(() => expect(phase(s)).toBe("ready"));
            expect(h.sessions.at(-1)!.deviceId).toBe("DEV1");
        }
        h.clients.at(-1)!.emit({ type: "session", signal: { kind: "sign-in-needed", code: "renewal-failed" } });
        await vi.waitFor(() => expect(state(s)).toMatchObject({ phase: "failed", notice: "cannot-reach" }));
        expect(destroyCalls()).toBe(0);
    });

    it("the client store closed under it is reopened and the same client started again; deleted means signed out elsewhere; the rest is a notice", async () => {
        const s = h.createSession();
        await s.start();
        h.clients[0].emit({ type: "session", signal: { kind: "client-store-unavailable", code: "closed" } });
        await vi.waitFor(() => expect(h.clients[0].start).toHaveBeenCalledTimes(2));
        expect(h.clients).toHaveLength(1);

        h.clients[0].emit({ type: "session", signal: { kind: "client-store-unavailable", code: "quota" } });
        await vi.waitFor(() => expect(state(s)).toMatchObject({ phase: "failed", notice: "storage-unavailable" }));

        const t = h.createSession();
        await t.start();
        h.clients[1].emit({ type: "session", signal: { kind: "client-store-unavailable", code: "deleted" } });
        await vi.waitFor(() => expect(phase(t)).toBe("signed-out"));
        expect(h.sessions[1].logouts).toBe(1);
    });

    it("a sync that stopped for good is reported, not retried", async () => {
        const s = h.createSession();
        await s.start();
        h.clients[0].emit({ type: "session", signal: { kind: "sync-stopped", reason: "redirect", code: null } });
        await vi.waitFor(() => expect(state(s)).toMatchObject({ phase: "failed", retryable: false }));
    });
});

describe("sign-out", () => {
    it("signs the device out of the server with its own token, then destroys the store, then forgets what the browser kept", async () => {
        const s = h.createSession();
        await s.start();
        h.events.length = 0;
        await s.signOut();
        expect(phase(s)).toBe("signed-out");
        expect(h.events).toEqual(["matrix:start:DEV1", "matrix:logout:DEV1", "owned:destroy"]);
        expect(h.clients[0].stop).toHaveBeenCalled();
        expect(h.clients[0].destroy).toHaveBeenCalled();
        expect(await h.record()).toBeNull();
        expect(h.removeDevice).not.toHaveBeenCalled();
    });

    it("destroys even when /logout fails, and writes the device down to be removed through the backend", async () => {
        h.logoutResult = () => failure("network", true) as never;
        const s = h.createSession();
        await s.start();
        await s.signOut();
        expect(phase(s)).toBe("signed-out");
        expect(h.owned[0].destroy).toHaveBeenCalled();
        expect(await h.record()).toBeNull();
        expect(await h.pending()).toEqual(["DEV1"]);
    });

    it("destroys even when /logout throws, or leaves devices behind", async () => {
        const s = h.createSession();
        await s.start();
        h.sessions[0].logout.mockRejectedValue(new Error("boom"));
        await s.signOut();
        expect(phase(s)).toBe("signed-out");
        expect(h.owned[0].destroy).toHaveBeenCalled();
        expect(await h.pending()).toEqual(["DEV1"]);

        const tHarness = makeHarness();
        const t = tHarness.createSession();
        tHarness.leftoverIds = ["STRAY"];
        await t.start();
        tHarness.sessions.at(-1)!.logout.mockResolvedValue({ ...failure("device-left-over", false), code: "device-left-over", deviceIds: ["STRAY", "DEV1"] } as never);
        await t.signOut();
        expect(await tHarness.pending()).toEqual(["STRAY", "DEV1"]);
    });

    it("keeps the record and says so when the store cannot be destroyed, so a retry knows what to delete", async () => {
        const s = h.createSession();
        await s.start();
        h.destroyFailures.push("store-unavailable");
        h.takeOverAndDestroyResult.push({ status: "held" });
        await s.signOut();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "sign-out-incomplete", retryable: true });
        expect(await h.record()).toEqual({ userId: A, deviceId: "DEV1" });
        await s.signOut();
        expect(phase(s)).toBe("signed-out");
        expect(await h.record()).toBeNull();
    });

    it("a tab that does not own the store takes it ('Use here', sign-out) and destroys it; it holds no token, so the device is written down", async () => {
        await h.seed(A, "DEV7");
        h.openResults.push(held("owner"));
        const s = h.createSession();
        await s.start();
        await s.signOut();
        expect(h.ownership.takeOverAndDestroy).toHaveBeenCalledWith(chatStoreName(A, "DEV7"), expect.objectContaining({ takeOver: { answerWithinMs: 5_000, releaseWithinMs: 30_000 } }));
        expect(h.sessions[0].start).not.toHaveBeenCalled();
        expect(await h.pending()).toEqual(["DEV7"]);
        expect(await h.record()).toBeNull();
        expect(phase(s)).toBe("signed-out");
    });

    it("signing out with no chat open at all still removes a stored device's data", async () => {
        await h.seed(A, "DEV7");
        const s = h.createSession();
        await s.signOut();
        expect(h.ownership.takeOverAndDestroy).toHaveBeenCalledWith(chatStoreName(A, "DEV7"), expect.anything());
        expect(await h.record()).toBeNull();
        expect(h.destroyClientStore).toHaveBeenCalledWith(A);
    });

    it("signing out while the chat is still coming up waits for the bring-up, then destroys what it opened", async () => {
        const s = h.createSession();
        const up = s.start();
        const out = s.signOut();
        await Promise.all([up, out]);
        expect(phase(s)).toBe("signed-out");
        expect(await h.record()).toBeNull();
        expect(h.events.filter((e) => e.startsWith("lock:open")).length).toBeLessThanOrEqual(1);
    });
});

describe("the app's auth broadcast and expiry", () => {
    it("a sign-out in the broadcast is a chat sign-out: Matrix /logout, then destroy", async () => {
        const s = h.createSession();
        s.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s)).toBe("ready"));
        h.auth.emit({ state: "signed-out", cause: "user" });
        await vi.waitFor(() => expect(phase(s)).toBe("signed-out"));
        expect(h.sessions[0].logouts).toBe(1);
        expect(h.owned[0].destroy).toHaveBeenCalled();
        expect(await h.record()).toBeNull();
    });

    it("an expiry, or a message that says nothing of why, locks the chat and destroys nothing", async () => {
        for (const cause of ["expired", "unknown"] as const) {
            const t = makeHarness();
            const s = t.createSession();
            s.setAppUser("u1");
            await vi.waitFor(() => expect(phase(s)).toBe("ready"));
            t.auth.emit({ state: "signed-out", cause });
            await vi.waitFor(() => expect(state(s)).toMatchObject({ phase: "expired", notice: "session-expired" }));
            expect(t.clients[0].stop).toHaveBeenCalled();
            expect(t.sessions[0].abortAll).toHaveBeenCalled();
            expect(t.owned[0].destroy).not.toHaveBeenCalled();
            expect(t.sessions[0].logouts).toBe(0);
            expect(await t.record()).toEqual({ userId: A, deviceId: "DEV1" });
        }
    });

    it("the app user going away is an expiry; the sign-out message that follows still signs the device out before it is destroyed", async () => {
        const s = h.createSession();
        s.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s)).toBe("ready"));
        s.setAppUser(null);
        await vi.waitFor(() => expect(phase(s)).toBe("expired"));
        h.auth.emit({ state: "signed-out", cause: "user" });
        await vi.waitFor(() => expect(phase(s)).toBe("signed-out"));
        expect(h.sessions[0].logouts).toBe(1);
        expect(h.owned[0].destroy).toHaveBeenCalled();
    });

    it("the message first, then the app user going away, changes nothing after the sign-out", async () => {
        const s = h.createSession();
        s.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s)).toBe("ready"));
        h.auth.emit({ state: "signed-out", cause: "user" });
        s.setAppUser(null);
        await vi.waitFor(() => expect(phase(s)).toBe("signed-out"));
        expect(h.sessions[0].logouts).toBe(1);
    });

    it("the same person signing in again resumes the chat from the store", async () => {
        const s = h.createSession();
        s.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s)).toBe("ready"));
        s.setAppUser(null);
        await vi.waitFor(() => expect(phase(s)).toBe("expired"));
        s.setAppUser("u1");
        await vi.waitFor(() => expect(h.owned).toHaveLength(2));
        await vi.waitFor(() => expect(phase(s)).toBe("ready"));
        expect(state(s)).toMatchObject({ newDevice: false });
        expect(h.owned[0].close).toHaveBeenCalled();
        expect(destroyCalls()).toBe(0);
        expect(h.sessions).toHaveLength(2);
    });

    it("a sign-in message (another tab signed in) does nothing by itself", async () => {
        const s = h.createSession();
        s.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s)).toBe("ready"));
        h.auth.emit({ state: "signed-in" });
        expect(phase(s)).toBe("ready");
    });

    it("stopping (a page leaving) closes the store and lets the lock go without destroying, and stops listening", async () => {
        const s = h.createSession();
        s.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s)).toBe("ready"));
        await s.stop();
        expect(h.owned[0].close).toHaveBeenCalled();
        expect(destroyCalls()).toBe(0);
        expect(phase(s)).toBe("idle");
        expect(h.auth.listeners.size).toBe(0);
        expect(await h.record()).toEqual({ userId: A, deviceId: "DEV1" });
    });
});

describe("what the sign-in of a device can fail with", () => {
    it("maps each Matrix failure to a fixed state and signs out a stray device it learned of", async () => {
        const cases = [
            [failure("network", true), "cannot-reach", true],
            [failure("bridge-failed", false, { status: 401 }), "session-expired", undefined],
            [failure("bridge-failed", false, { status: 404 }), "account-unavailable", false],
            [failure("session-mismatch", false), "something-went-wrong", false],
        ] as const;
        for (const [f, notice, retryable] of cases) {
            const t = makeHarness();
            t.leftoverIds = ["STRAY"];
            t.startFailure = () => f as never;
            const s = t.createSession();
            await s.start();
            await vi.waitFor(() => expect(JSON.stringify(s.getSnapshot().state)).toContain(notice));
            if (retryable !== undefined) expect(state(s)).toMatchObject({ retryable });
            expect(await t.pending()).toEqual(["STRAY"]);
            expect(await t.record()).toBeNull();
            expect(t.ownership.openOwned).not.toHaveBeenCalled();
        }
    });

    it("a device the server already ended, found at sign-in, is ended here too", async () => {
        await h.seed(A, "DEV7");
        h.startFailure = () => failure("logged-out", false) as never;
        const s = h.createSession();
        await s.start();
        await vi.waitFor(() => expect(state(s)).toMatchObject({ phase: "ended", notice: "device-removed" }));
        expect(await h.record()).toBeNull();
    });

    it("a sign-in that names another account than the device's is refused and destroys nothing it should not", async () => {
        await h.seed(A, "DEV7");
        h.startFailure = () => ok({ userId: "@mallory:hs.test", deviceId: "DEV7" }) as never;
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", retryable: false });
        expect(h.clients).toHaveLength(0);
    });
});

describe("leftovers", () => {
    it("removes the devices a sign-out left, through the backend, once the chat is up; never its own", async () => {
        await h.records.addPending(A, ["OLD1", "DEV1", "OLD2"]);
        const s = h.createSession();
        await s.start();
        await vi.waitFor(() => expect(h.removeDevice).toHaveBeenCalledTimes(2));
        expect(h.removeDevice.mock.calls.map((c) => c[0])).toEqual(["OLD1", "OLD2"]);
        expect(s.getSnapshot().cleanup).toBe("none");
    });

    it("stops at once and says so when a fresh sign-in is needed, and tries again at the next start", async () => {
        await h.records.addPending(A, ["OLD1", "OLD2"]);
        h.removeDevice.mockRejectedValue(Object.assign(new Error("Sign in again to continue."), { status: 403, code: "recent_sign_in_required" }));
        const s = h.createSession();
        await s.start();
        await vi.waitFor(() => expect(s.getSnapshot().cleanup).toBe("needs-fresh-sign-in"));
        expect(h.removeDevice).toHaveBeenCalledTimes(1);
        expect(await h.pending()).toEqual(["OLD1", "OLD2"]);

        h.removeDevice.mockReset().mockResolvedValue(undefined);
        await s.start();
        await s.stop();
        const t = h.createSession();
        await t.start();
        await vi.waitFor(() => expect(h.removeDevice).toHaveBeenCalledTimes(2));
        await vi.waitFor(async () => expect(await h.pending()).toEqual([]));
    });
});

describe("what a UI can read", () => {
    it("holds codes and fixed sentences only, whatever failed underneath", async () => {
        const leak = "tok_SECRET_9f3a https://hs.test/_matrix/client/v3/login @bob:hs.test";
        h.openResults.push(openFailed("internal", { message: leak }), openFailed("sync-failed", { message: leak }));
        const s = h.createSession();
        const all: string[] = [];
        s.subscribe(() => all.push(JSON.stringify(s.getSnapshot())));
        await s.start();
        h.account = () => new Error(leak);
        await s.start();
        for (const frame of all) expect(frame).not.toMatch(/SECRET|_matrix|bob/);
    });

    it("exposes the open crypto port only while the tab owns the store", async () => {
        const s = h.createSession();
        expect(s.cryptoPort()).toBeNull();
        await s.start();
        expect(s.cryptoPort()).toBe(h.owned[0].port);
        await s.stop();
        expect(s.cryptoPort()).toBeNull();
    });
});

describe("edge cases, races, and error branches", () => {
    it("treats start() while already starting, ready, locked, or signing-out as a no-op returning the current run", async () => {
        const s = h.createSession();
        const first = s.start();
        const second = s.start();
        await Promise.all([first, second]);
        expect(phase(s)).toBe("ready");
        await s.start();
        expect(h.openCalls).toHaveLength(1);
    });

    it("guards rapid user switching when the tab logs out before the previous halt finishes", async () => {
        const s = h.createSession();
        s.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s)).toBe("ready"));
        s.setAppUser("u2");
        s.setAppUser(null);
        await vi.waitFor(() => expect(phase(s)).toBe("expired"));
        expect(h.openCalls).toHaveLength(1);
    });

    it("turns an unexpected exception in bring-up or sign-out into something-went-wrong", async () => {
        h.ownership.openOwned.mockRejectedValueOnce(new Error("boom"));
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "something-went-wrong" });

        h.ownership.openOwned.mockRejectedValueOnce("non-error");
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "something-went-wrong" });

        h.records.read = async () => {
            throw new Error("read crashed");
        };
        await s.signOut();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "something-went-wrong" });
    });

    it("closes a store that opened after a stop/cancel raced ahead of it", async () => {
        let resolveOpen!: (v: unknown) => void;
        const lateStore = {
            close: vi.fn(async () => ({ ok: true })),
            status: () => "owned",
            ended: new Promise(() => undefined),
            port: {},
        };
        h.openResults.push(() => new Promise((r) => (resolveOpen = r)) as never);
        const s = h.createSession();
        const up = s.start();
        await vi.waitFor(() => expect(resolveOpen).toBeDefined());
        const stopping = s.stop();
        resolveOpen({
            status: "opened",
            store: lateStore,
            info: { userId: A, deviceId: "DEV1", identityKeys: { ed25519: "e", curve25519: "c" }, mode: "full" },
            via: "free",
        });
        await Promise.all([up, stopping]);
        expect(lateStore.close).toHaveBeenCalledTimes(1);
        expect(phase(s)).toBe("idle");
    });

    it("refuses if openOwned itself reports unsupported", async () => {
        h.openResults.push(() => ({ status: "unsupported", missing: ["broadcast-channel"] }));
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "unsupported", missing: ["broadcast-channel"], notice: "unsupported-browser" });

        h.openResults.push(() => ({ status: "unsupported", missing: ["web-locks"] }));
        await s.start();
        expect(state(s)).toMatchObject({ phase: "unsupported", missing: ["web-locks"], notice: "no-web-locks" });
    });

    it("signs out a new device and fails closed when first-run sign-in returns another user than the bridge account", async () => {
        h.matrixUser = "@mallory:hs.test";
        const s = h.createSession();
        await s.start();
        expect(h.sessions[0].logouts).toBe(1);
        expect(state(s)).toMatchObject({ phase: "failed", notice: "something-went-wrong" });
        expect(await h.record()).toBeNull();
    });

    it("handles first-run logged-out from Matrix without a rig", async () => {
        h.startFailure = () => failure("logged-out", false) as never;
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "ended", notice: "device-removed" });
    });

    it("maps bridge 400 refusal to something-went-wrong", async () => {
        h.account = () => ({ status: 400 });
        const s = h.createSession();
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "something-went-wrong" });
    });

    it("handles client.start() failing with client-store, unexpected error, or cancelled", async () => {
        const s = h.createSession();
        const startMock = vi
            .fn()
            .mockResolvedValueOnce({ ok: false, code: "client-store" })
            .mockResolvedValueOnce({ ok: false, code: "not-signed-in" })
            .mockResolvedValueOnce({ ok: false, code: "cancelled" });
        h.deps.createClient = (() => {
            const c = {
                subscribe: () => () => undefined,
                start: startMock,
                stop: vi.fn(async () => undefined),
                destroy: vi.fn(async () => ({ ok: true })),
            };
            return { client: c as never, reopenStore: async () => true };
        }) as never;

        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "storage-unavailable" });
        await s.start();
        expect(state(s)).toMatchObject({ phase: "failed", notice: "something-went-wrong" });
        await s.start();
        expect(phase(s)).toBe("starting");
        await s.stop();
    });

    it("recovers via recreate() when store-unavailable occurs during identity setup (before client exists)", async () => {
        h.scriptOwned((o) => {
            o.port.crossSigningStatus
                .mockResolvedValueOnce(cryptoErr("store-unavailable") as never)
                .mockResolvedValueOnce({ ok: true, value: READY });
        });
        const s = h.createSession();
        await s.start();
        expect(h.owned[0].recreate).toHaveBeenCalledTimes(1);
        expect(phase(s)).toBe("ready");
    });

    it("fails when not-open arrives while the store still claims to be owned, and handles bootstrap store errors", async () => {
        const s = h.createSession();
        await s.start();
        h.clients[0].emit({ type: "session", signal: { kind: "crypto-unavailable", code: "not-open" } });
        await vi.waitFor(() => expect(state(s)).toMatchObject({ phase: "failed", notice: "something-went-wrong" }));

        const t = makeHarness();
        t.identityAnswers.push(identity("needs-bootstrap", "none"));
        t.bootstrapAnswers.push(() => cryptoErr("wrong-passphrase"));
        const s2 = t.createSession();
        await s2.start();
        expect(state(s2)).toMatchObject({ phase: "failed", notice: "cannot-open" });
    });

    it("ignores non-status-changing client events and logs verification start failure", async () => {
        const logs: Array<{ event: string; code: string | null }> = [];
        h.deps = { ...h.deps, log: (e) => logs.push(e) };
        h.identityAnswers.push(identity("verify-this-device"));
        h.scriptOwned((o) => {
            o.port.startVerification.mockResolvedValueOnce(cryptoErr("unknown-identity") as never);
        });
        const s = h.createSession();
        await s.start();
        h.clients[0].emit({ type: "rooms" });
        h.clients[0].emit({ type: "crypto-events", events: [{ type: "events-dropped", count: 1 }] });
        await vi.waitFor(() => expect(logs.some((l) => l.event === "verification-not-started")).toBe(true));
        expect(state(s)).toMatchObject({ phase: "locked", reason: "approve-this-browser" });
    });

    it("marks the device pending when session.start() fails during sign-out, and exercises the inert transport", async () => {
        await h.seed(A, "DEV7");
        const s = h.createSession();
        await s.start();
        h.sessions[0].start = vi.fn(async () => failure("network", false) as never);
        await s.signOut();
        expect(phase(s)).toBe("signed-out");
        expect(await h.pending()).toEqual(["DEV7"]);

        // Also when takeOverAndDestroy rejects or inspects the inert transport.
        await h.seed(A, "DEV8");
        let inertAnswer: unknown;
        h.ownership.takeOverAndDestroy.mockImplementationOnce(async (_name, opts) => {
            let captured!: { send: (req: unknown, o: { signal: AbortSignal }) => Promise<unknown> };
            opts.newClient((t: typeof captured) => (captured = t));
            inertAnswer = await captured.send({}, { signal: new AbortController().signal });
            throw new Error("rejected");
        });
        const s2 = h.createSession();
        await s2.signOut();
        expect(inertAnswer).toMatchObject({ ok: false, retryable: false });
        expect(state(s2)).toMatchObject({ phase: "failed", notice: "sign-out-incomplete" });
    });

    it("handles signOut() called twice while signing out, and sign-out when no record exists", async () => {
        const s = h.createSession();
        await Promise.all([s.signOut(), s.signOut()]);
        expect(phase(s)).toBe("signed-out");

        // When records.read fails on signOut, stays failed with sign-out-incomplete.
        h.records.read = async () => ({ ok: false });
        const t = h.createSession();
        await t.signOut();
        expect(state(t)).toMatchObject({ phase: "failed", notice: "sign-out-incomplete" });
    });

    it("handles hand-over end when app session already expired and remote sign-out failure", async () => {
        const s = h.createSession();
        s.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s)).toBe("ready"));
        s.setAppUser(null);
        await vi.waitFor(() => expect(phase(s)).toBe("expired"));
        // Normal hand-over while already expired leaves phase as expired.
        h.owned[0].endWith("handed-over");
        await Promise.resolve();
        expect(phase(s)).toBe("expired");

        // Remote sign-out crash when addPending throws hits crash handler cleanly.
        const tH = makeHarness();
        const t = tH.createSession();
        await t.start();
        tH.sessions[0].logout.mockResolvedValueOnce(failure("network", false) as never);
        tH.records.addPending = async () => {
            throw new Error("idb broken");
        };
        tH.openCalls[0].handOver!({ id: "z", reason: "sign-out" });
        tH.owned[0].endWith("handed-over");
        await vi.waitFor(() => expect(phase(t)).toBe("failed"));
    });

    it("handles client store reopen failure and other-account removal with no record", async () => {
        const s = h.createSession();
        await s.start();
        const client2 = new FakeClient();
        h.clients.push(client2);
        (h.deps.createClient as ReturnType<typeof vi.fn>).mockReturnValueOnce({ client: client2, reopenStore: async () => false });
        const s2 = h.createSession();
        await s2.start();
        client2.emit({ type: "session", signal: { kind: "client-store-unavailable", code: "closed" } });
        await vi.waitFor(() => expect(state(s2)).toMatchObject({ phase: "failed", notice: "storage-unavailable" }));

        const fresh = makeHarness();
        const s3 = fresh.createSession();
        await s3.removeOtherAccountData();
        expect(phase(s3)).toBe("ready");
    });

    it("covers unsubscribe, same-user no-op, notice clearing, module-stopped limit, double incomplete reset, and remote sign-out before client", async () => {
        const s = h.createSession();
        const listener = vi.fn();
        const unsub = s.subscribe(listener);
        unsub();
        const countBefore = listener.mock.calls.length;

        s.setAppUser("u1");
        s.setAppUser("u1"); // same user no-op
        await vi.waitFor(() => expect(phase(s)).toBe("ready"));
        expect(listener.mock.calls.length).toBe(countBefore);

        // Swallow handles client.stop() rejecting during teardown.
        h.clients[0].stop.mockRejectedValueOnce(new Error("stop failed"));
        await s.stop();

        // Notice from store-deleted is cleared on next start.
        const tH = makeHarness();
        await tH.seed(A, "DEV7");
        tH.openResults.push(openFailed("store-deleted"));
        const t = tH.createSession();
        await t.start();
        expect(t.getSnapshot().notice).toBe("data-cleared");
        await t.stop();
        await t.start();
        expect(t.getSnapshot().notice).toBeNull();

        // Three module-stopped failures fail with stopped; a double store-incomplete fails with something-went-wrong.
        const mH = makeHarness();
        mH.openResults.push(openFailed("module-stopped"), openFailed("module-stopped"), openFailed("module-stopped"));
        const ms = mH.createSession();
        await ms.start();
        expect(state(ms)).toMatchObject({ phase: "failed", notice: "stopped" });

        const incH = makeHarness();
        await incH.seed(A, "DEV7");
        incH.openResults.push(openFailed("store-incomplete"), openFailed("store-incomplete"));
        const incs = incH.createSession();
        await incs.start();
        expect(state(incs)).toMatchObject({ phase: "failed", notice: "something-went-wrong", retryable: false });

        // Remote sign-out while locked with setup-failed (rig.client === null) destroys client store via destroyClientStore.
        const rH = makeHarness();
        rH.identityAnswers.push(identity("needs-bootstrap", "none"));
        rH.bootstrapAnswers.push(() => cryptoErr("transport-failed", { retryable: true, request: "keys-upload" }));
        const rs = rH.createSession();
        await rs.start();
        expect(state(rs)).toMatchObject({ phase: "locked", reason: "setup-failed", client: null });
        rH.openCalls[0].handOver!({ id: "ro", reason: "sign-out" });
        rH.owned[0].endWith("handed-over");
        await vi.waitFor(() => expect(phase(rs)).toBe("signed-out"));
        expect(rH.destroyClientStore).toHaveBeenCalledWith(A);

        // retry() while setup-failed catches unexpected throws into #crash.
        const cH = makeHarness();
        cH.identityAnswers.push(identity("needs-bootstrap", "none"));
        cH.bootstrapAnswers.push(() => cryptoErr("transport-failed", { retryable: true, request: "keys-upload" }));
        const cs = cH.createSession();
        await cs.start();
        cH.owned[0].port.crossSigningStatus.mockRejectedValueOnce(new Error("boom"));
        await cs.retry();
        expect(state(cs)).toMatchObject({ phase: "failed", notice: "something-went-wrong" });
    });

    it("stands down cleanly when stop() interrupts any async step", async () => {
        // 1) stop() during bridge.account() resolution and rejection
        let resolveAccount!: (v: unknown) => void;
        let rejectAccount!: (e: unknown) => void;
        const h1 = makeHarness();
        h1.deps = { ...h1.deps, bridge: { ...h1.deps.bridge, account: () => new Promise((r) => (resolveAccount = r)) as never } };
        const s1 = h1.createSession();
        const p1 = s1.start();
        await vi.waitFor(() => expect(resolveAccount).toBeDefined());
        const st1 = s1.stop();
        resolveAccount({ enabled: true, server_name: "hs.test", homeserver_base_url: "https://hs.test", user_id: A, state: "active" });
        await Promise.all([p1, st1]);
        expect(phase(s1)).toBe("idle");

        const h1b = makeHarness();
        h1b.deps = { ...h1b.deps, bridge: { ...h1b.deps.bridge, account: () => new Promise((_r, rej) => (rejectAccount = rej)) as never } };
        const s1b = h1b.createSession();
        const p1b = s1b.start();
        await vi.waitFor(() => expect(rejectAccount).toBeDefined());
        const st1b = s1b.stop();
        rejectAccount(new Error("late"));
        await Promise.all([p1b, st1b]);
        expect(phase(s1b)).toBe("idle");

        // 2) stop() during records.read()
        const h2 = makeHarness();
        let resolveRead!: (v: unknown) => void;
        h2.records.read = () => new Promise((r) => (resolveRead = r)) as never;
        const s2 = h2.createSession();
        const p2 = s2.start();
        await vi.waitFor(() => expect(resolveRead).toBeDefined());
        const st2 = s2.stop();
        resolveRead({ ok: true, value: null });
        await Promise.all([p2, st2]);
        expect(phase(s2)).toBe("idle");

        // 3) stop() during first-run Matrix start and claim race
        const h3 = makeHarness();
        let resolveStart!: (v: unknown) => void;
        h3.deps = {
            ...h3.deps,
            createMatrixSession: () => ({
                userId: null,
                deviceId: null,
                start: () => new Promise((r) => (resolveStart = r)) as never,
                logout: vi.fn(async () => ok(null)),
                leftovers: vi.fn(async () => ok([])),
                abortAll: vi.fn(),
            }),
        };
        const s3 = h3.createSession();
        const p3 = s3.start();
        await vi.waitFor(() => expect(resolveStart).toBeDefined());
        const st3 = s3.stop();
        resolveStart(failure("network", true));
        await Promise.all([p3, st3]);
        expect(phase(s3)).toBe("idle");

        // 4) stop() during second-run session.start() and crossSigningStatus / bootstrapCrossSigning / client.start / recreate
        const h4 = makeHarness();
        await h4.seed(A, "DEV7");
        let resolveLateStart!: (v: unknown) => void;
        h4.deps = {
            ...h4.deps,
            createMatrixSession: ({ deviceId }) => ({
                userId: A,
                deviceId,
                start: () => new Promise((r) => (resolveLateStart = r)) as never,
                logout: vi.fn(async () => ok(null)),
                leftovers: vi.fn(async () => ok([])),
                abortAll: vi.fn(),
            }),
        };
        const s4 = h4.createSession();
        const p4 = s4.start();
        await vi.waitFor(() => expect(resolveLateStart).toBeDefined());
        const st4 = s4.stop();
        resolveLateStart(ok({ userId: A, deviceId: "DEV7" }));
        await Promise.all([p4, st4]);
        expect(phase(s4)).toBe("idle");

        // 5) stop() during bootstrapCrossSigning and after identity-exists status
        const h5 = makeHarness();
        let resolveBoot!: (v: unknown) => void;
        h5.identityAnswers.push(identity("needs-bootstrap", "none"));
        h5.bootstrapAnswers.push(() => new Promise((r) => (resolveBoot = r)));
        const s5 = h5.createSession();
        const p5 = s5.start();
        await vi.waitFor(() => expect(resolveBoot).toBeDefined());
        const st5 = s5.stop();
        resolveBoot(cryptoErr("identity-exists"));
        await Promise.all([p5, st5]);
        expect(phase(s5)).toBe("idle");

        // 6) identity-exists followed by failing crossSigningStatus
        const h6 = makeHarness();
        h6.identityAnswers.push(identity("needs-bootstrap", "none"));
        h6.bootstrapAnswers.push(() => cryptoErr("identity-exists"));
        h6.scriptOwned((o) => {
            o.port.crossSigningStatus
                .mockResolvedValueOnce({ ok: true, value: identity("needs-bootstrap", "none") })
                .mockResolvedValueOnce(cryptoErr("wrong-passphrase") as never);
        });
        const s6 = h6.createSession();
        await s6.start();
        expect(state(s6)).toMatchObject({ phase: "failed", notice: "cannot-open" });

        // 7) #applyIdentity receiving needs-bootstrap via crypto-events
        const h7 = makeHarness();
        const s7 = h7.createSession();
        await s7.start();
        h7.clients[0].emit({ type: "crypto-events", events: [{ type: "own-cross-signing", state: identity("needs-bootstrap", "none") }] });
        expect(state(s7)).toMatchObject({ phase: "locked", reason: "setup-failed" });

        // 8) #destroyStore when owned.destroy fails and owned is already ended
        const h8 = makeHarness();
        const s8 = h8.createSession();
        await s8.start();
        h8.owned[0].destroy.mockImplementationOnce(async () => {
            h8.owned[0].state = "ended";
            return cryptoErr("store-unavailable");
        });
        await s8.signOut();
        expect(phase(s8)).toBe("signed-out");
    });

    it("covers every remaining cancellation, claim-mismatch, destroy-failure, and leftover-after-logout branch", async () => {
        // #set when gen !== this.#gen (expired interrupted by stop) + remote sign-out interrupted by stop
        const h1 = makeHarness();
        let resolveStop!: () => void;
        const s1 = h1.createSession();
        s1.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s1)).toBe("ready"));
        h1.clients[0].stop.mockImplementationOnce(() => new Promise<void>((r) => (resolveStop = r)));
        s1.setAppUser(null);
        await vi.waitFor(() => expect(resolveStop).toBeDefined());
        const st1 = s1.stop();
        resolveStop();
        await st1;
        expect(phase(s1)).toBe("idle");

        // #crash when gen !== this.#gen (openOwned rejects after stop)
        const h2 = makeHarness();
        let rejectOpen!: (e: unknown) => void;
        h2.openResults.push(() => new Promise((_r, rej) => (rejectOpen = rej)) as never);
        const s2 = h2.createSession();
        const p2 = s2.start();
        await vi.waitFor(() => expect(rejectOpen).toBeDefined());
        const st2 = s2.stop();
        rejectOpen(new Error("late crash"));
        await Promise.all([p2, st2]);
        expect(phase(s2)).toBe("idle");

        // #open returns held after stop()
        const h3 = makeHarness();
        let resolveHeld!: (v: unknown) => void;
        h3.openResults.push(() => new Promise((r) => (resolveHeld = r)) as never);
        const s3 = h3.createSession();
        const p3 = s3.start();
        await vi.waitFor(() => expect(resolveHeld).toBeDefined());
        const st3 = s3.stop();
        resolveHeld({ status: "held", holder: "owner" });
        await Promise.all([p3, st3]);
        expect(phase(s3)).toBe("idle");

        // #firstRun: claim race wins with another account, or stop() during claim / after claim
        const h4 = makeHarness();
        const origClaim = h4.records.claim.bind(h4.records);
        h4.records.claim = async () => origClaim({ userId: "@bob:hs.test", deviceId: "BOB1" });
        const s4 = h4.createSession();
        await s4.start();
        expect(state(s4)).toMatchObject({ phase: "other-account", notice: "other-account" });

        const h5 = makeHarness();
        let resolveClaim!: (v: unknown) => void;
        h5.records.claim = () => new Promise((r) => (resolveClaim = r)) as never;
        const s5 = h5.createSession();
        const p5 = s5.start();
        await vi.waitFor(() => expect(resolveClaim).toBeDefined());
        const st5 = s5.stop();
        resolveClaim({ ok: true, value: { userId: A, deviceId: "DEV1" } });
        await Promise.all([p5, st5]);
        expect(phase(s5)).toBe("idle");

        const h6 = makeHarness();
        const claim6 = h6.records.claim.bind(h6.records);
        let resolveEnd!: (v: unknown) => void;
        h6.logoutResult = () => new Promise((r) => (resolveEnd = r)) as never;
        h6.records.claim = async (m) => {
            await claim6({ userId: A, deviceId: "WIN" });
            return claim6(m);
        };
        const s6 = h6.createSession();
        const p6 = s6.start();
        await vi.waitFor(() => expect(resolveEnd).toBeDefined());
        const st6 = s6.stop();
        resolveEnd(ok(null));
        await Promise.all([p6, st6]);
        expect(phase(s6)).toBe("idle");

        // #identity: retry() interrupted by stop() before #identity runs, stop() during crossSigningStatus(), stop() during second crossSigningStatus()
        const h7 = makeHarness();
        h7.identityAnswers.push(identity("needs-bootstrap", "none"));
        h7.bootstrapAnswers.push(() => cryptoErr("transport-failed", { retryable: true, request: "keys-upload" }));
        const s7 = h7.createSession();
        await s7.start();
        const r7 = s7.retry();
        const st7 = s7.stop();
        await Promise.all([r7, st7]);
        expect(phase(s7)).toBe("idle");

        const h8 = makeHarness();
        let resolveCss!: (v: unknown) => void;
        h8.scriptOwned((o) => {
            o.port.crossSigningStatus.mockImplementationOnce(() => new Promise((r) => (resolveCss = r)) as never);
        });
        const s8 = h8.createSession();
        const p8 = s8.start();
        await vi.waitFor(() => expect(resolveCss).toBeDefined());
        const st8 = s8.stop();
        resolveCss({ ok: true, value: READY });
        await Promise.all([p8, st8]);

        const h9 = makeHarness();
        let resolveCss2!: (v: unknown) => void;
        h9.bootstrapAnswers.push(() => cryptoErr("identity-exists"));
        h9.scriptOwned((o) => {
            o.port.crossSigningStatus
                .mockResolvedValueOnce({ ok: true, value: identity("needs-bootstrap", "none") })
                .mockImplementationOnce(() => new Promise((r) => (resolveCss2 = r)) as never);
        });
        const s9 = h9.createSession();
        const p9 = s9.start();
        await vi.waitFor(() => expect(resolveCss2).toBeDefined());
        const st9 = s9.stop();
        resolveCss2({ ok: true, value: READY });
        await Promise.all([p9, st9]);

        // #startClient interrupted by stop(), #onClientEvent after stop, #onSignal reopen interrupted, recreate interrupted
        const h10 = makeHarness();
        let resolveClientStart!: (v: unknown) => void;
        let capturedClient!: FakeClient;
        h10.deps.createClient = () => {
            capturedClient = new FakeClient();
            capturedClient.start.mockImplementationOnce(() => new Promise((r) => (resolveClientStart = r)) as never);
            return { client: capturedClient as never, reopenStore: async () => true };
        };
        const s10 = h10.createSession();
        const p10 = s10.start();
        await vi.waitFor(() => expect(resolveClientStart).toBeDefined());
        const listenersSnapshot = [...capturedClient.listeners];
        const st10 = s10.stop();
        for (const l of listenersSnapshot) l({ type: "rooms" });
        resolveClientStart({ ok: true });
        await Promise.all([p10, st10]);

        const h11 = makeHarness();
        let resolveReopen!: (v: boolean) => void;
        h11.deps.createClient = () => {
            const c = new FakeClient();
            h11.clients.push(c);
            return { client: c as never, reopenStore: () => new Promise<boolean>((r) => (resolveReopen = r)) };
        };
        const s11 = h11.createSession();
        await s11.start();
        h11.clients[0].emit({ type: "session", signal: { kind: "client-store-unavailable", code: "closed" } });
        await vi.waitFor(() => expect(resolveReopen).toBeDefined());
        const st11 = s11.stop();
        resolveReopen(true);
        await st11;

        const h12 = makeHarness();
        let resolveRec!: (v: unknown) => void;
        h12.recreateAnswers.push(() => new Promise((r) => (resolveRec = r)));
        const s12 = h12.createSession();
        await s12.start();
        h12.clients[0].emit({ type: "session", signal: { kind: "crypto-unavailable", code: "store-unavailable" } });
        await vi.waitFor(() => expect(resolveRec).toBeDefined());
        const st12 = s12.stop();
        resolveRec({ ok: true, value: {} });
        await st12;

        // #reset interrupted during destroyStore and during endDevice
        const h13 = makeHarness();
        let resolveDestroy!: (v: unknown) => void;
        const s13 = h13.createSession();
        await s13.start();
        h13.owned[0].destroy.mockImplementationOnce(() => new Promise((r) => (resolveDestroy = r)) as never);
        h13.clients[0].emit({ type: "session", signal: { kind: "crypto-unavailable", code: "store-deleted" } });
        await vi.waitFor(() => expect(resolveDestroy).toBeDefined());
        const st13 = s13.stop();
        resolveDestroy({ ok: true, value: null });
        await st13;

        const h14 = makeHarness();
        let resolveEndReset!: (v: unknown) => void;
        const s14 = h14.createSession();
        await s14.start();
        h14.sessions[0].logout.mockImplementationOnce(() => new Promise((r) => (resolveEndReset = r)) as never);
        h14.clients[0].emit({ type: "session", signal: { kind: "crypto-unavailable", code: "store-deleted" } });
        await vi.waitFor(() => expect(resolveEndReset).toBeDefined());
        const st14 = s14.stop();
        resolveEndReset(ok(null));
        await st14;

        // #deviceEnded when destroyStore fails and when stop() interrupts destroyStore
        const h15 = makeHarness();
        h15.destroyFailures.push("store-unavailable");
        h15.takeOverAndDestroyResult.push({ status: "held" });
        const s15 = h15.createSession();
        await s15.start();
        h15.clients[0].emit({ type: "session", signal: { kind: "session-ended", code: "logged-out" } });
        await vi.waitFor(() => expect(state(s15)).toMatchObject({ phase: "failed", notice: "something-went-wrong" }));

        const h16 = makeHarness();
        let resolveEndedDestroy!: (v: unknown) => void;
        const s16 = h16.createSession();
        await s16.start();
        h16.owned[0].destroy.mockImplementationOnce(() => new Promise((r) => (resolveEndedDestroy = r)) as never);
        h16.clients[0].emit({ type: "session", signal: { kind: "session-ended", code: "logged-out" } });
        await vi.waitFor(() => expect(resolveEndedDestroy).toBeDefined());
        const st16 = s16.stop();
        resolveEndedDestroy({ ok: true, value: null });
        await st16;

        // Remote sign-out interrupted by stop() before completion, and signOut interrupted by stop()
        const h17 = makeHarness();
        let resolveRemoteEnd!: (v: unknown) => void;
        const s17 = h17.createSession();
        await s17.start();
        h17.sessions[0].logout.mockImplementationOnce(() => new Promise((r) => (resolveRemoteEnd = r)) as never);
        h17.openCalls[0].handOver!({ id: "r17", reason: "sign-out" });
        h17.owned[0].endWith("handed-over");
        await vi.waitFor(() => expect(resolveRemoteEnd).toBeDefined());
        const st17 = s17.stop();
        resolveRemoteEnd(ok(null));
        await st17;

        const h18 = makeHarness();
        let resolveSignOut!: (v: unknown) => void;
        const s18 = h18.createSession();
        await s18.start();
        h18.sessions[0].logout.mockImplementationOnce(() => new Promise((r) => (resolveSignOut = r)) as never);
        const so18 = s18.signOut();
        await vi.waitFor(() => expect(resolveSignOut).toBeDefined());
        const st18 = s18.stop();
        resolveSignOut(ok(null));
        await Promise.all([so18, st18]);

        // #endDevice adds leftovers returned by session.leftovers() even when logout itself succeeded; #cleanup stops quietly on stop()
        const h19 = makeHarness();
        await h19.records.addPending(A, ["OLD_PENDING"]);
        h19.leftoverIds = ["LATE1"];
        let resolveRemove!: () => void;
        h19.removeDevice.mockImplementationOnce(() => new Promise<void>((r) => (resolveRemove = r)));
        const s19 = h19.createSession();
        await s19.start();
        await vi.waitFor(() => expect(resolveRemove).toBeDefined());
        // Stop while cleanup is running so `this.#rig === rig` is false when cleanup finishes.
        const st19 = s19.stop();
        resolveRemove();
        await st19;
        await s19.start();
        // Now logout succeeds, and LATE1 from session.leftovers() is recorded as pending.
        h19.removeDevice.mockRejectedValue(Object.assign(new Error("fresh"), { status: 403, code: "recent_sign_in_required" }));
        await s19.signOut();
        expect(await h19.pending()).toEqual(["LATE1"]);
    });

    it("synchronous stop(); start(); and setAppUser(null); setAppUser(u1); restart instead of returning pending halt/expire", async () => {
        // 1) Synchronous stop(); start(); while starting
        const s1 = h.createSession();
        void s1.start();
        void s1.stop();
        await s1.start();
        expect(phase(s1)).toBe("ready");

        // 2) Synchronous stop(); start(); while ready (with slow client.stop)
        let resolveClientStop!: () => void;
        h.clients[0].stop.mockImplementationOnce(() => new Promise<void>((r) => (resolveClientStop = r)));
        const stopping = s1.stop();
        const restarting = s1.start();
        await vi.waitFor(() => expect(resolveClientStop).toBeDefined());
        resolveClientStop();
        await Promise.all([stopping, restarting]);
        expect(phase(s1)).toBe("ready");

        // 3) Synchronous setAppUser(null); setAppUser("u1"); while ready
        const h2 = makeHarness();
        const s2 = h2.createSession();
        s2.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s2)).toBe("ready"));
        let resolveExpireStop!: () => void;
        h2.clients[0].stop.mockImplementationOnce(() => new Promise<void>((r) => (resolveExpireStop = r)));
        s2.setAppUser(null);
        s2.setAppUser("u1");
        await vi.waitFor(() => expect(resolveExpireStop).toBeDefined());
        resolveExpireStop();
        await vi.waitFor(() => expect(phase(s2)).toBe("ready"));
        expect(h2.openCalls).toHaveLength(2);
    });

    it("preserves elsewhere when #ended fires during rig.session.start() or reopenStore(), and lets stop() beat remoteSignOut", async () => {
        // 1) #ended during #afterOpen (rig.session.start()) is not overwritten by failed
        const h1 = makeHarness();
        await h1.seed(A, "DEV7");
        let resolveMatrixStart!: (v: unknown) => void;
        h1.deps = {
            ...h1.deps,
            createMatrixSession: ({ deviceId }) => ({
                userId: A,
                deviceId,
                start: () => new Promise((r) => (resolveMatrixStart = r)) as never,
                logout: vi.fn(async () => ok(null)),
                leftovers: vi.fn(async () => ok([])),
                abortAll: vi.fn(),
            }),
        };
        const s1 = h1.createSession();
        const up1 = s1.start();
        await vi.waitFor(() => expect(resolveMatrixStart).toBeDefined());
        h1.owned[0].endWith("handed-over");
        await vi.waitFor(() => expect(phase(s1)).toBe("elsewhere"));
        resolveMatrixStart(failure("network", false));
        await up1;
        expect(state(s1)).toMatchObject({ phase: "elsewhere", holder: "other-tab", notice: "open-elsewhere" });

        // 2) #ended during reopenStore() is not overwritten by failed
        const h2 = makeHarness();
        let resolveReopen!: (v: boolean) => void;
        h2.deps.createClient = () => {
            const c = new FakeClient();
            h2.clients.push(c);
            return { client: c as never, reopenStore: () => new Promise<boolean>((r) => (resolveReopen = r)) };
        };
        const s2 = h2.createSession();
        await s2.start();
        h2.clients[0].emit({ type: "session", signal: { kind: "client-store-unavailable", code: "closed" } });
        await vi.waitFor(() => expect(resolveReopen).toBeDefined());
        h2.owned[0].endWith("handed-over");
        await vi.waitFor(() => expect(phase(s2)).toBe("elsewhere"));
        resolveReopen(false);
        await Promise.resolve();
        await Promise.resolve();
        expect(state(s2)).toMatchObject({ phase: "elsewhere", holder: "other-tab" });

        // 3) stop() racing remoteSignOut inside #ended during client.stop() ends in idle (not signed-out)
        const h3 = makeHarness();
        const s3 = h3.createSession();
        await s3.start();
        let resolveRemoteStop!: () => void;
        h3.clients[0].stop.mockImplementationOnce(() => new Promise<void>((r) => (resolveRemoteStop = r)));
        h3.openCalls[0].handOver!({ id: "r", reason: "sign-out" });
        h3.owned[0].endWith("handed-over");
        await vi.waitFor(() => expect(resolveRemoteStop).toBeDefined());
        const st3 = s3.stop();
        resolveRemoteStop();
        await st3;
        expect(phase(s3)).toBe("idle");
        expect(h3.sessions[0].logouts).toBe(0);
        expect(h3.clients[0].destroy).not.toHaveBeenCalled();
    });

    it("routes #onSignal errors through #crash without unhandled rejections, and handles synchronous signals during client.start() without deadlocking", async () => {
        // 1) reopenStore() throwing routes to #crash
        const h1 = makeHarness();
        h1.deps.createClient = () => {
            const c = new FakeClient();
            h1.clients.push(c);
            return { client: c as never, reopenStore: async () => { throw new Error("reopen exploded"); } };
        };
        const s1 = h1.createSession();
        await s1.start();
        h1.clients[0].emit({ type: "session", signal: { kind: "client-store-unavailable", code: "closed" } });
        await vi.waitFor(() => expect(state(s1)).toMatchObject({ phase: "failed", notice: "something-went-wrong" }));

        // 2) records.clear() throwing inside #reset and #deviceEnded routes to #crash
        const h2 = makeHarness();
        const s2 = h2.createSession();
        await s2.start();
        h2.records.clear = async () => {
            throw new Error("clear crashed");
        };
        h2.clients[0].emit({ type: "session", signal: { kind: "crypto-unavailable", code: "store-deleted" } });
        await vi.waitFor(() => expect(state(s2)).toMatchObject({ phase: "failed", notice: "something-went-wrong" }));

        const h3 = makeHarness();
        const s3 = h3.createSession();
        await s3.start();
        h3.records.clear = async () => {
            throw new Error("clear crashed");
        };
        h3.clients[0].emit({ type: "session", signal: { kind: "session-ended", code: "logged-out" } });
        await vi.waitFor(() => expect(state(s3)).toMatchObject({ phase: "failed", notice: "something-went-wrong" }));

        // 3) records.addPending() throwing inside client-store-unavailable:deleted routes to #crash
        const h4 = makeHarness();
        await h4.seed(A, "DEV7");
        const s4 = h4.createSession();
        await s4.start();
        h4.sessions[0].logout.mockResolvedValueOnce(failure("network", false) as never);
        h4.records.addPending = async () => {
            throw new Error("pending crashed");
        };
        h4.clients[0].emit({ type: "session", signal: { kind: "client-store-unavailable", code: "deleted" } });
        await vi.waitFor(() => expect(state(s4)).toMatchObject({ phase: "failed", notice: "something-went-wrong" }));

        // 4) Synchronous client-store-unavailable emitted during client.start() does not deadlock #running
        const h5 = makeHarness();
        const c5 = new FakeClient();
        c5.start.mockImplementationOnce(async () => {
            c5.emit({ type: "session", signal: { kind: "client-store-unavailable", code: "deleted" } });
            return { ok: false as const, code: "client-store" as const } as never;
        });
        h5.deps.createClient = () => ({ client: c5 as never, reopenStore: async () => true });
        const s5 = h5.createSession();
        await s5.start();
        await vi.waitFor(() => expect(phase(s5)).toBe("signed-out"));

        const h6 = makeHarness();
        const c6 = new FakeClient();
        c6.start.mockImplementationOnce(async () => {
            c6.emit({ type: "session", signal: { kind: "client-store-unavailable", code: "closed" } });
            return { ok: false as const, code: "client-store" as const } as never;
        });
        h6.deps.createClient = () => ({ client: c6 as never, reopenStore: async () => true });
        const s6 = h6.createSession();
        await s6.start();
        await vi.waitFor(() => expect(state(s6)).toMatchObject({ phase: "failed", notice: "storage-unavailable" }));
        await s6.stop();
    });

    it("serializes concurrent signOut()/start()/stop() during store-deleted and session-ended without racing destroyStore or records.clear", async () => {
        // 1) signOut() during store-deleted destroy waits for destroy before running signOutRun and prevents #reset from clearing/restarting
        const h1 = makeHarness();
        const s1 = h1.createSession();
        await s1.start();
        let resolveDestroy1!: (v: unknown) => void;
        const order1: string[] = [];
        const origClear1 = h1.records.clear.bind(h1.records);
        h1.records.clear = async () => {
            order1.push("records:clear");
            return origClear1();
        };
        h1.owned[0].destroy.mockImplementationOnce(
            () =>
                new Promise((r) => {
                    order1.push("destroy:start");
                    resolveDestroy1 = (v) => {
                        order1.push("destroy:end");
                        r(v);
                    };
                }) as never,
        );
        h1.clients[0].emit({ type: "session", signal: { kind: "crypto-unavailable", code: "store-deleted" } });
        await vi.waitFor(() => expect(resolveDestroy1).toBeDefined());
        const so1 = s1.signOut();
        expect(order1).toEqual(["destroy:start"]);
        resolveDestroy1({ ok: true, value: null });
        await so1;
        expect(phase(s1)).toBe("signed-out");
        expect(order1).toEqual(["destroy:start", "destroy:end", "records:clear"]);
        expect(h1.openCalls).toHaveLength(1);

        // 2) start() and stop() during session-ended serialize cleanly without concurrent destroyStore/records.clear
        const h2 = makeHarness();
        const s2 = h2.createSession();
        await s2.start();
        let resolveDestroy2!: (v: unknown) => void;
        const order2: string[] = [];
        const origClear2 = h2.records.clear.bind(h2.records);
        h2.records.clear = async () => {
            order2.push("records:clear");
            return origClear2();
        };
        h2.owned[0].destroy.mockImplementationOnce(
            () =>
                new Promise((r) => {
                    order2.push("destroy:start");
                    resolveDestroy2 = (v) => {
                        order2.push("destroy:end");
                        r(v);
                    };
                }) as never,
        );
        h2.clients[0].emit({ type: "session", signal: { kind: "session-ended", code: "logged-out" } });
        await vi.waitFor(() => expect(resolveDestroy2).toBeDefined());
        const restart2 = s2.start();
        expect(h2.openCalls).toHaveLength(1);
        resolveDestroy2({ ok: true, value: null });
        await restart2;
        expect(phase(s2)).toBe("ready");
        expect(order2).toEqual(["destroy:start", "destroy:end"]);
        expect(h2.openCalls).toHaveLength(2);
    });

    it("serializes removeOtherAccountData() against stop()/setAppUser(null), routes errors to #crash, and clears stale #remoteSignOut", async () => {
        // 1) stop() during takeOverAndDestroy prevents re-starting afterwards
        const h1 = makeHarness();
        await h1.seed("@bob:hs.test", "BOBDEV");
        let resolveDestroy1!: (v: unknown) => void;
        h1.ownership.takeOverAndDestroy.mockImplementationOnce(() => new Promise((r) => (resolveDestroy1 = r)));
        const s1 = h1.createSession();
        await s1.start();
        const rm1 = s1.removeOtherAccountData();
        await vi.waitFor(() => expect(resolveDestroy1).toBeDefined());
        const st1 = s1.stop();
        resolveDestroy1({ status: "destroyed" });
        await Promise.all([rm1, st1]);
        expect(phase(s1)).toBe("idle");
        expect(h1.openCalls).toHaveLength(0);

        // 2) setAppUser(null) during takeOverAndDestroy prevents re-starting afterwards
        const h2 = makeHarness();
        await h2.seed("@bob:hs.test", "BOBDEV");
        let resolveDestroy2!: (v: unknown) => void;
        h2.ownership.takeOverAndDestroy.mockImplementationOnce(() => new Promise((r) => (resolveDestroy2 = r)));
        const s2 = h2.createSession();
        s2.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s2)).toBe("other-account"));
        const rm2 = s2.removeOtherAccountData();
        await vi.waitFor(() => expect(resolveDestroy2).toBeDefined());
        s2.setAppUser(null);
        resolveDestroy2({ status: "destroyed" });
        await rm2;
        await vi.waitFor(() => expect(phase(s2)).toBe("expired"));
        expect(h2.openCalls).toHaveLength(0);

        // 3) Error inside removeOtherAccountData() routes through #crash with no unhandled rejection
        const h3 = makeHarness();
        await h3.seed("@bob:hs.test", "BOBDEV");
        const s3 = h3.createSession();
        await s3.start();
        h3.records.clear = async () => {
            throw new Error("clear failed");
        };
        await expect(s3.removeOtherAccountData()).resolves.toBeUndefined();
        expect(state(s3)).toMatchObject({ phase: "failed", notice: "something-went-wrong" });

        // 4) Non-sign-out #decide clears #remoteSignOut, and stale handOver on a prior rig is ignored
        const h4 = makeHarness();
        const s4 = h4.createSession();
        await s4.start();
        h4.openCalls[0].handOver!({ id: "dead-so", reason: "sign-out" });
        h4.openCalls[0].handOver!({ id: "take-over", reason: "use-here" });
        h4.owned[0].endWith("handed-over");
        await vi.waitFor(() => expect(phase(s4)).toBe("elsewhere"));
        expect(h4.sessions[0].logouts).toBe(0);

        await s4.useHere();
        expect(phase(s4)).toBe("ready");
        // Stale handOver from rig 0 does not arm remoteSignOut on rig 1.
        h4.openCalls[0].handOver!({ id: "stale", reason: "sign-out" });
        h4.owned[1].endWith("handed-over");
        await vi.waitFor(() => expect(phase(s4)).toBe("elsewhere"));
        expect(h4.sessions[1].logouts).toBe(0);

        // 5) stop() interrupting sign-in-needed, store-deleted, and session-ended during client.stop()
        for (const signal of [
            { kind: "sign-in-needed", code: "renewal-failed" },
            { kind: "crypto-unavailable", code: "store-deleted" },
            { kind: "session-ended", code: "logged-out" },
        ] as const) {
            const h5 = makeHarness();
            const s5 = h5.createSession();
            await s5.start();
            let resolveStop5!: () => void;
            h5.clients[0].stop.mockImplementationOnce(() => new Promise<void>((r) => (resolveStop5 = r)));
            h5.clients[0].emit({ type: "session", signal });
            await vi.waitFor(() => expect(resolveStop5).toBeDefined());
            const st5 = s5.stop();
            resolveStop5();
            await st5;
            expect(phase(s5)).toBe("idle");
        }

        // 6) removeOtherAccountData() while signing-out, or interrupted during prior/read/clear
        const h6 = makeHarness();
        let resolveSo6!: (v: unknown) => void;
        await h6.seed("@bob:hs.test", "BOBDEV");
        const s6 = h6.createSession();
        h6.ownership.takeOverAndDestroy.mockImplementationOnce(() => new Promise((r) => (resolveSo6 = r)));
        const so6 = s6.signOut();
        await vi.waitFor(() => expect(resolveSo6).toBeDefined());
        const rmDuringSo = s6.removeOtherAccountData();
        resolveSo6({ status: "destroyed" });
        await Promise.all([so6, rmDuringSo]);
        expect(phase(s6)).toBe("signed-out");

        // Interrupted before prior finishes, during records.read(), and during records.clear()
        const h7 = makeHarness();
        let resolvePrior7!: (v: unknown) => void;
        h7.openResults.push(() => new Promise((r) => (resolvePrior7 = r)) as never);
        const s7 = h7.createSession();
        const up7 = s7.start();
        await vi.waitFor(() => expect(resolvePrior7).toBeDefined());
        const rm7 = s7.removeOtherAccountData();
        const st7 = s7.stop();
        resolvePrior7({ status: "held", holder: "owner" });
        await Promise.all([up7, rm7, st7]);
        expect(phase(s7)).toBe("idle");

        const h8 = makeHarness();
        let resolveRead8!: (v: unknown) => void;
        const s8 = h8.createSession();
        h8.records.read = () => new Promise((r) => (resolveRead8 = r)) as never;
        const rm8 = s8.removeOtherAccountData();
        await vi.waitFor(() => expect(resolveRead8).toBeDefined());
        const st8 = s8.stop();
        resolveRead8({ ok: true, value: null });
        await Promise.all([rm8, st8]);
        expect(phase(s8)).toBe("idle");

        const h9 = makeHarness();
        await h9.seed("@bob:hs.test", "BOBDEV");
        let resolveClear9!: (v: { ok: true; value: null }) => void;
        const s9 = h9.createSession();
        h9.records.clear = () => new Promise((r) => (resolveClear9 = r));
        const rm9 = s9.removeOtherAccountData();
        await vi.waitFor(() => expect(resolveClear9).toBeDefined());
        const st9 = s9.stop();
        resolveClear9({ ok: true, value: null });
        await Promise.all([rm9, st9]);
        expect(phase(s9)).toBe("idle");
    });

    it("queued signOut() and stop() are not overwritten when owned.ended fires before prior settles", async () => {
        // 1) signOut() queued while rig.session.start() is pending; owned.ended fires ("lost") before it settles
        const h1 = makeHarness();
        await h1.seed(A, "DEV1");
        let resolveStart1!: (v: unknown) => void;
        h1.deps = {
            ...h1.deps,
            createMatrixSession: ({ deviceId }) => ({
                userId: A,
                deviceId,
                start: vi.fn().mockImplementationOnce(() => new Promise((r) => (resolveStart1 = r))).mockResolvedValue(ok({ userId: A, deviceId })) as never,
                logout: vi.fn(async () => ok(null)),
                leftovers: vi.fn(async () => ok([])),
                abortAll: vi.fn(),
            }),
        };
        const s1 = h1.createSession();
        const up1 = s1.start();
        await vi.waitFor(() => expect(resolveStart1).toBeDefined());
        const so1 = s1.signOut();
        h1.owned[0].state = "ended";
        h1.owned[0].endWith("stolen");
        await Promise.resolve();
        resolveStart1(failure("aborted", true));
        await Promise.all([up1, so1]);
        expect(phase(s1)).toBe("signed-out");
        expect(await h1.records.read()).toEqual({ ok: true, value: null });
        expect(h1.ownership.takeOverAndDestroy).toHaveBeenCalledTimes(1);

        // 2) stop() queued while rig.session.start() is pending; remoteSignOut + owned.ended fires before it settles
        const h2 = makeHarness();
        await h2.seed(A, "DEV1");
        let resolveStart2!: (v: unknown) => void;
        h2.deps = {
            ...h2.deps,
            createMatrixSession: ({ deviceId }) => ({
                userId: A,
                deviceId,
                start: vi.fn().mockImplementationOnce(() => new Promise((r) => (resolveStart2 = r))).mockResolvedValue(ok({ userId: A, deviceId })) as never,
                logout: vi.fn(async () => ok(null)),
                leftovers: vi.fn(async () => ok([])),
                abortAll: vi.fn(),
            }),
        };
        const s2 = h2.createSession();
        const up2 = s2.start();
        await vi.waitFor(() => expect(resolveStart2).toBeDefined());
        const st2 = s2.stop();
        h2.openCalls[0].handOver!({ id: "r", reason: "sign-out" });
        h2.owned[0].endWith("handed-over");
        await Promise.resolve();
        resolveStart2(failure("aborted", true));
        await Promise.all([up2, st2]);
        expect(phase(s2)).toBe("idle");

        // 3) #halt and #expire route unexpected teardown throws to #crash instead of rejecting
        const h3 = makeHarness();
        const s3 = h3.createSession();
        await s3.start();
        h3.sessions[0].abortAll.mockImplementationOnce(() => {
            throw new Error("halt boom");
        });
        await s3.stop();
        expect(state(s3)).toMatchObject({ phase: "failed", notice: "something-went-wrong" });

        const h4 = makeHarness();
        const s4 = h4.createSession();
        s4.setAppUser("u1");
        await vi.waitFor(() => expect(phase(s4)).toBe("ready"));
        h4.sessions[0].abortAll.mockImplementationOnce(() => {
            throw new Error("expire boom");
        });
        s4.setAppUser(null);
        await vi.waitFor(() => expect(state(s4)).toMatchObject({ phase: "failed", notice: "something-went-wrong" }));

        // 4) queued #expire() preempted by #ended (without remoteSignOut) + subsequent start() does NOT stop/abort the new rig when prior settles
        const h5 = makeHarness();
        await h5.seed(A, "DEV1");
        let resolveStart5!: (v: unknown) => void;
        let first5 = true;
        const origCreate5 = h5.deps.createMatrixSession;
        h5.deps = {
            ...h5.deps,
            createMatrixSession: (opts) => {
                if (first5) {
                    first5 = false;
                    return {
                        userId: A,
                        deviceId: opts.deviceId,
                        start: () => new Promise((r) => (resolveStart5 = r)) as never,
                        logout: vi.fn(async () => ok(null)),
                        leftovers: vi.fn(async () => ok([])),
                        abortAll: vi.fn(),
                    };
                }
                return origCreate5(opts);
            },
        };
        const s5 = h5.createSession();
        s5.setAppUser("u1");
        await vi.waitFor(() => expect(resolveStart5).toBeDefined());
        s5.setAppUser(null); // queues #expire() behind prior
        h5.owned[0].state = "ended";
        h5.owned[0].endWith("stolen"); // preempts #expire() -> phase: "expired"
        await vi.waitFor(() => expect(phase(s5)).toBe("expired"));
        s5.setAppUser("u1"); // starts fresh rig2 while prior (rig1.session.start) is still pending
        await vi.waitFor(() => expect(phase(s5)).toBe("ready"));
        const rig2Client = h5.clients[0];
        const rig2Session = h5.sessions[0];
        resolveStart5(failure("aborted", true));
        await new Promise((r) => setTimeout(r, 0));
        expect(phase(s5)).toBe("ready");
        expect(rig2Client.stop).not.toHaveBeenCalled();
        expect(rig2Session.abortAll).not.toHaveBeenCalled();

        // 5) queued #expire() preempted by #ended WITH remoteSignOut signs out cleanly
        const h6 = makeHarness();
        await h6.seed(A, "DEV1");
        let resolveStart6!: (v: unknown) => void;
        h6.deps = {
            ...h6.deps,
            createMatrixSession: ({ deviceId }) => ({
                userId: A,
                deviceId,
                start: vi.fn().mockImplementationOnce(() => new Promise((r) => (resolveStart6 = r))).mockResolvedValue(ok({ userId: A, deviceId })) as never,
                logout: vi.fn(async () => ok(null)),
                leftovers: vi.fn(async () => ok([])),
                abortAll: vi.fn(),
            }),
        };
        const s6 = h6.createSession();
        s6.setAppUser("u1");
        await vi.waitFor(() => expect(resolveStart6).toBeDefined());
        s6.setAppUser(null); // queues #expire()
        h6.openCalls[0].handOver!({ id: "r", reason: "sign-out" });
        h6.owned[0].state = "ended";
        h6.owned[0].endWith("handed-over");
        await vi.waitFor(() => expect(phase(s6)).toBe("signed-out"));
        resolveStart6(failure("aborted", true));
        await new Promise((r) => setTimeout(r, 0));
        expect(phase(s6)).toBe("signed-out");
    });
});
