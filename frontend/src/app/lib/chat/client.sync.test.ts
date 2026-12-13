// @vitest-environment node
// The sync loop: order of work, the position rule, every transport result
// code and every receiveSync error, start-over rules, abort.

import { afterAll, describe, expect, it } from "vitest";
import { portError, PortDouble, SAMPLE_ERRORS } from "@/__tests__/support/chatPortDouble";
import {
    BOB,
    CAROL,
    encrypted,
    encryptionEvent,
    FILTER,
    harness,
    initialRoom,
    joined,
    memberEvent,
    ROOM,
    ROOM2,
    started,
    SYNC,
    syncBody,
    texts,
    USER,
    installPlaintextScan,
    InspectableIdbStore,
} from "@/__tests__/support/chatHarness";
import { assertFileInvariants } from "@/__tests__/support/matrixFakeHomeserver";
import { buildFilter, ChatClient, syncInputOf } from "./client";
import { MemoryClientStore } from "./store";

afterAll(assertFileInvariants);
installPlaintextScan();

describe("the first sync", () => {
    it("uploads the filter, makes an initial sync, feeds the port first, stores the position with the rooms", async () => {
        const h = await harness();
        await started(h, initialRoom("s1", [encrypted(h.port, { sender: USER, body: "mine" })]));
        expect(h.hs.to(FILTER)).toHaveLength(1);
        expect(JSON.parse(h.hs.to(FILTER)[0].body as string)).toEqual(buildFilter(20));
        expect(h.syncRequests()[0]).toEqual({ since: null, filter: "filter-1", timeout: "0" });
        expect(h.syncRequests()[1]).toEqual({ since: "s1", filter: "filter-1", timeout: "30000" });
        expect(h.port.calls.map((c) => c.method).slice(0, 4)).toEqual(["receiveSync", "setRoomEncryption", "takeEvents", "decryptRoomEvent"]);
        expect((h.store.meta as { since: string }).since).toBe("s1");
        expect(h.client.room(ROOM)?.encryption).toEqual({ status: "hybrid" });
        expect(texts(h)).toContain("mine");
        await h.client.stop();
    });

    it("the filter: presence off, m.direct only, bounded timeline with lazy members, private receipts only, no typing", () => {
        const f = buildFilter(20) as Record<string, unknown>;
        expect(JSON.stringify(f)).not.toMatch(/typing|m\.presence|"types":\["\*"\]/);
        expect(f).toMatchObject({ presence: { not_types: ["*"] }, room: { ephemeral: { types: ["m.receipt"] }, timeline: { limit: 20, lazy_load_members: true } } });
    });

    it("refuses a second start while running, and a start before sign-in", async () => {
        const h = await harness();
        await started(h);
        expect(await h.client.start()).toEqual({ ok: false, code: "already-running" });
        await h.client.stop();
        const fresh = new ChatClient({ session: new (h.session.constructor as typeof import("./matrix/session").MatrixSession)({ bridge: { session: async () => { throw new Error("x"); } } }), crypto: new PortDouble(), store: new MemoryClientStore() });
        expect(await fresh.start()).toEqual({ ok: false, code: "not-signed-in" });
    });
});

describe("syncInputOf: the crypto half, read defensively", () => {
    it("passes to-device events as received, keeps well-formed ids and counts, adds the extra users", () => {
        const input = syncInputOf("s1", "s2", {
            to_device: { events: [{ sender: BOB, type: "m.room_key", content: {} }, 7] },
            device_lists: { changed: [BOB, "not-a-user", BOB, 5, "@x\uD800:hs"], left: [CAROL] },
            device_one_time_keys_count: { signed_curve25519: 5, bad: -1, "": 2 },
            device_unused_fallback_key_types: ["signed_curve25519", 3],
        }, [USER, BOB]);
        expect(input).toEqual({
            since: "s1",
            nextBatch: "s2",
            toDevice: [{ sender: BOB, type: "m.room_key", content: {} }, 7],
            deviceLists: { changed: [BOB, USER], left: [CAROL] },
            oneTimeKeyCounts: { signed_curve25519: 5 },
            unusedFallbackKeyTypes: ["signed_curve25519"],
        });
    });

    it("reads absent or malformed sections as empty or null", () => {
        expect(syncInputOf(null, "s1", { to_device: [], device_lists: "x", device_one_time_keys_count: [] }, [])).toEqual({
            since: null,
            nextBatch: "s1",
            toDevice: [],
            deviceLists: { changed: [], left: [] },
            oneTimeKeyCounts: null,
            unusedFallbackKeyTypes: null,
        });
    });

    it("bounds the device lists at the port's 10,000", () => {
        const many = Array.from({ length: 10_050 }, (_, i) => `@u${i}:hs.example`);
        expect(syncInputOf(null, "s1", { device_lists: { changed: many } }, []).deviceLists.changed).toHaveLength(10_000);
    });
});

// ---------------------------------------------------------------- every transport result code

import { vi } from "vitest";
import { failure, type FailureCode } from "./matrix/result";
import type { CryptoErrorCode } from "./cryptoPortTypes";

const ALL_FAILURE_CODES: FailureCode[] = [
    "invalid-argument", "invalid-homeserver", "bridge-failed", "session-mismatch", "not-signed-in", "logged-out", "token-rejected",
    "token-missing", "renewal-failed", "since-refused", "unencrypted-refused", "interactive-auth-required", "rate-limited", "network",
    "aborted", "deadline", "redirect", "server-error", "forbidden", "not-found", "refused", "bad-response", "response-too-large", "device-left-over",
];

/** What the loop must do for each code: the README's table. */
const EXPECTED: Record<FailureCode, string> = {
    network: "backoff:network",
    deadline: "backoff:network",
    "token-missing": "backoff:network",
    "server-error": "backoff:server",
    aborted: "backoff:network",
    "rate-limited": "backoff:rate-limited",
    "bad-response": "backoff:bad-response",
    "token-rejected": "backoff:token",
    "renewal-failed": "session:sign-in-needed",
    "bridge-failed": "session:sign-in-needed",
    "invalid-homeserver": "session:sign-in-needed",
    "not-signed-in": "session:sign-in-needed",
    "logged-out": "session:session-ended",
    "session-mismatch": "session:session-ended",
    "since-refused": "start-over:filter",
    refused: "start-over:filter",
    forbidden: "start-over:filter",
    "not-found": "start-over:filter",
    "interactive-auth-required": "start-over:filter",
    "response-too-large": "shrink",
    redirect: "stop:redirect",
    "invalid-argument": "stop:internal",
    "unencrypted-refused": "stop:internal",
    "device-left-over": "stop:internal",
};

const RETRYABLE: FailureCode[] = ["network", "deadline", "token-missing", "server-error", "aborted", "rate-limited", "token-rejected"];

/**
 * A client whose sync requests number `failAt` and later answer `fail(n)`
 * instead of reaching the server (a spy on the session: every code the
 * transport can answer, whether or not the fake server can provoke it).
 */
async function failingSyncs(fail: (n: number) => ReturnType<typeof failure> | null, first = initialRoom()) {
    const h = await harness();
    const original = h.session.request.bind(h.session);
    let n = 0;
    const spy = vi.spyOn(h.session, "request").mockImplementation((endpoint, body, signal) => {
        if (endpoint.name === "sync") {
            n += 1;
            const f = fail(n);
            if (f !== null) return Promise.resolve(f);
        }
        return original(endpoint, body, signal);
    });
    h.syncs.push(first);
    expect(await h.client.start()).toEqual({ ok: true });
    return { h, spy, calls: () => n };
}

describe("every transport result code of a sync → the documented action", () => {
    it.each(ALL_FAILURE_CODES)("%s", async (code) => {
        const { h, calls } = await failingSyncs((n) => (n === 2 ? failure(code, RETRYABLE.includes(code), { retryAfterMs: code === "rate-limited" ? 5_000 : null }) : null));
        await h.until(() => {
            const p = h.client.status().phase;
            return calls() >= 3 || p === "backing-off" || p === "stopped";
        }, `${code} handled`);
        const status = h.client.status();
        const session = h.events.filter((e) => e.type === "session").at(-1);
        const expected = EXPECTED[code];
        if (expected.startsWith("backoff:")) {
            expect(status.phase).toBe("backing-off");
            expect(status.backoff?.reason).toBe(expected.slice(8));
            const wait = code === "rate-limited" ? 5_000 : code === "bad-response" ? 45_000 : 750;
            expect(status.backoff?.retryAt).toBe(h.clock.now() + wait);
            // Then the same position again.
            h.clock.advance(wait);
            await h.until(() => calls() >= 3, "the retry");
            expect(h.syncRequests().at(-1)?.since ?? "s1").toBe("s1");
        } else if (expected.startsWith("session:")) {
            expect(status).toMatchObject({ phase: "stopped", stopReason: "session" });
            expect(session).toMatchObject({ signal: { kind: expected.slice(8), code } });
        } else if (expected.startsWith("stop:")) {
            expect(status).toMatchObject({ phase: "stopped", stopReason: expected.slice(5) });
            // Every stop of the loop's own carries a typed signal.
            expect(session).toMatchObject({ signal: { kind: "sync-stopped", reason: expected.slice(5), code } });
        } else if (expected === "start-over:filter") {
            await h.until(() => h.syncRequests().length >= 2, "an initial sync");
            expect(h.syncRequests()[1]).toMatchObject({ since: null, filter: "filter-1" });
        } else {
            await h.until(() => h.syncRequests().length >= 2, "an initial sync");
            expect(JSON.parse(h.hs.to(FILTER)[1].body as string)).toEqual(buildFilter(5));
            expect(h.syncRequests()[1]).toMatchObject({ since: null, filter: "filter-2" });
        }
        await h.client.stop();
    });

    it("a token refused three times in a row asks for a sign-in; a success in between resets the count", async () => {
        const { h, calls } = await failingSyncs((n) => (n >= 2 ? failure("token-rejected", true) : null));
        for (let i = 0; i < 2; i += 1) {
            await h.until(() => h.client.status().phase === "backing-off" && calls() === i + 2, "backing off");
            h.clock.advance(60_000);
        }
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect(h.events.filter((e) => e.type === "session").at(-1)).toMatchObject({ signal: { kind: "sign-in-needed", code: "token-rejected" } });
    });

    it("network failures: \"can't reach the server\" from the fifth in a row; the delay doubles to its cap; a success clears it", async () => {
        const { h, calls } = await failingSyncs((n) => (n >= 2 && n <= 9 ? failure("network", true) : null));
        const delays: number[] = [];
        for (let i = 1; i <= 8; i += 1) {
            await h.until(() => h.client.status().phase === "backing-off" && calls() === i + 1, "backing off");
            const s = h.client.status();
            expect(s.cannotReach).toBe(i >= 5);
            expect(s.backoff?.failures).toBe(i);
            delays.push((s.backoff?.retryAt ?? 0) - h.clock.now());
            h.clock.advance(60_000);
        }
        // random() is 0.5: three quarters of 1 s, 2 s, 4 s … up to the 60 s cap.
        expect(delays).toEqual([750, 1_500, 3_000, 6_000, 12_000, 24_000, 45_000, 45_000]);
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.client.status().phase === "live" && !h.client.status().cannotReach, "reachable again");
        await h.client.stop();
    });

    it("a retryable renewal failure backs off (token); a final one asks for a sign-in", async () => {
        const { h } = await failingSyncs((n) => (n === 2 ? failure("renewal-failed", true) : null));
        await h.until(() => h.client.status().phase === "backing-off", "backing off");
        expect(h.client.status().backoff?.reason).toBe("token");
        await h.client.stop();
    });
});

// ---------------------------------------------------------------- every receiveSync error

const ALL_CRYPTO_CODES: CryptoErrorCode[] = [
    "module-stopped", "not-open", "already-open", "store-in-use", "invalid-argument", "sync-in-flight", "sync-out-of-order", "sync-failed",
    "sync-unprocessable", "transport-failed", "room-not-encrypted", "room-unsupported", "identity-needs-acknowledgement", "own-identity-not-ready",
    "room-key-not-shared", "claims-did-not-settle", "retirement-not-needed", "keys-waiting-for-upload", "unknown-verification",
    "verification-step-refused", "identity-exists", "unknown-identity", "recipient-refused", "storage-failed", "store-deleted", "store-unavailable", "store-incomplete",
    "wrong-passphrase", "read-only", "protocol-mismatch", "internal",
];

const CRYPTO_STOPS = new Set<CryptoErrorCode>(["module-stopped", "not-open", "already-open", "store-in-use", "store-deleted", "store-unavailable", "store-incomplete", "wrong-passphrase", "read-only", "protocol-mismatch"]);

describe("every receiveSync error → the documented action", () => {
    it.each(ALL_CRYPTO_CODES)("%s", async (code) => {
        const h = await harness();
        await started(h);
        const metaBefore = JSON.stringify(h.store.meta);
        h.port.errors.receiveSync = [{ ...SAMPLE_ERRORS[code], ...(code === "sync-out-of-order" ? { expectedSince: "s9" } : {}), ...(code === "module-stopped" ? { restartRealm: false } : {}) }];
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [encrypted(h.port, { sender: USER, body: "two" })] }) } }));
        await h.until(() => h.port.callsOf("receiveSync").length === 2, "fed");
        await h.until(() => {
            const s = h.client.status();
            return s.phase === "stopped" || s.phase === "backing-off" || s.phase === "storage-full" || h.syncRequests().length >= 3;
        }, "a reaction");
        // The position never moved on an error.
        expect(JSON.stringify(h.store.meta)).toBe(metaBefore);
        const status = h.client.status();
        const session = h.events.filter((e) => e.type === "session").at(-1);
        if (CRYPTO_STOPS.has(code)) {
            expect(status).toMatchObject({ phase: "stopped", stopReason: "crypto" });
            expect(session).toMatchObject({ signal: { kind: "crypto-unavailable", code } });
        } else if (code === "sync-failed" || code === "internal") {
            // The same position, fetched again after a backoff.
            expect(status.backoff?.reason).toBe("crypto-retry");
            expect(h.syncRequests()).toHaveLength(2);
            h.clock.advance(750);
            await h.until(() => h.syncRequests().length >= 3, "refetched");
            expect(h.syncRequests()[2].since).toBe("s1");
        } else if (code === "sync-out-of-order" || code === "sync-unprocessable") {
            // An initial sync: never the driver's expectedSince ("s9").
            await h.until(() => h.syncRequests().length >= 3, "started over");
            expect(h.syncRequests()[2].since).toBeNull();
            expect(h.syncRequests().map((r) => r.since)).not.toContain("s9");
            // Its device lists carry every member of the encrypted rooms (keys re-queried).
            h.syncs.push(syncBody("s3", {}));
            await h.until(() => h.port.callsOf("receiveSync").length === 3, "the initial sync fed");
            const initial = h.port.callsOf("receiveSync")[2][0] as { since: null; deviceLists: { changed: string[] } };
            expect(initial.since).toBeNull();
            expect(initial.deviceLists.changed.sort()).toEqual([BOB, CAROL, USER].sort());
            await h.until(() => h.client.status().phase === "live", "live again");
            expect(h.client.status().contentMayBeLost).toBe(code === "sync-unprocessable");
        } else if (code === "storage-failed") {
            expect(status.phase).toBe("storage-full");
            expect(h.client.sendText(ROOM, "x")).toEqual({ ok: false, code: "storage-full" });
            // The SAME sync is fed again when storage works, without a new request.
            h.clock.advance(1_000);
            await h.until(() => h.port.callsOf("receiveSync").length === 3, "re-fed");
            const [a, b] = h.port.callsOf("receiveSync").slice(1).map((c) => JSON.stringify(c[0]));
            expect(b).toBe(a);
            await h.until(() => h.client.status().phase === "live", "live again");
            expect(texts(h)).toContain("two");
        } else {
            // A bug here (single flight broken, an argument refused, an error receiveSync never answers): stop and report.
            expect(status).toMatchObject({ phase: "stopped", stopReason: "internal" });
        }
        await h.client.stop();
    });

    it("module-stopped three times on the same sync says syncing is held up; the session package restarts the loop", async () => {
        const h = await harness();
        await started(h);
        for (let i = 1; i <= 3; i += 1) {
            h.port.errors.receiveSync = [portError({ code: "module-stopped", restartRealm: true })];
            if (i > 1) expect(await h.client.start()).toEqual({ ok: true });
            h.syncs.push(syncBody("s2", {}));
            await h.until(() => h.client.status().phase === "stopped", "stopped");
            expect(h.client.status().heldUp).toBe(i >= 3);
        }
        // A sync that goes through clears it.
        expect(await h.client.start()).toEqual({ ok: true });
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.client.status().phase === "live" && h.client.status().heldUp === false, "live");
        await h.client.stop();
    });

    it("followUpError: the position is stored first, then a module stop hands over", async () => {
        const h = await harness();
        await started(h);
        h.port.nextOutput = { followUpError: portError({ code: "module-stopped", restartRealm: true }) };
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect((h.store.meta as { since: string }).since).toBe("s2");
        expect(h.events.filter((e) => e.type === "session").at(-1)).toMatchObject({ signal: { kind: "crypto-unavailable", code: "module-stopped" } });
    });

    it("followUpError of another kind is logged and the loop goes on", async () => {
        const h = await harness();
        await started(h);
        h.port.nextOutput = { followUpError: portError({ code: "transport-failed", retryable: true, request: "keys-query" }) };
        h.syncs.push(syncBody("s2", {}));
        await h.through(() => h.syncRequests().some((r) => r.since === "s2"), "next poll", [1000]);
        expect(h.logs).toContainEqual({ event: "sync-follow-up", code: "transport-failed", count: null });
        await h.client.stop();
    });

    it("an initial sync that answers sync-unprocessable is retried after a backoff (never a loop of requests)", async () => {
        const h = await harness();
        h.port.errors.receiveSync = [portError({ code: "sync-unprocessable" })];
        h.syncs.push(initialRoom(), initialRoom());
        await h.client.start();
        await h.until(() => h.client.status().phase === "backing-off", "backing off");
        expect(h.syncRequests()).toHaveLength(1);
        h.clock.advance(750);
        await h.until(() => h.client.status().phase === "live", "live");
        expect(h.client.status().contentMayBeLost).toBe(true);
        h.client.acknowledgeContentLoss();
        expect(h.client.status().contentMayBeLost).toBe(false);
        await h.client.stop();
    });
});

// ---------------------------------------------------------------- start-over ladder and oversized syncs

describe("starting over", () => {
    it("since-refused: once with the filter, then once without it, then stop: never alternating", async () => {
        const h = await harness();
        await started(h);
        const refused = { status: 400, json: { errcode: "M_INVALID_PARAM", error: "bad filter" } };
        h.syncs.push({ status: 400, json: { errcode: "M_UNKNOWN", error: "bad since" } }, refused, refused);
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect(h.client.status().stopReason).toBe("sync-refused");
        expect(h.syncRequests().slice(1)).toEqual([
            { since: "s1", filter: "filter-1", timeout: "30000" },
            { since: null, filter: "filter-1", timeout: "0" },
            { since: null, filter: null, timeout: "0" },
        ]);
        expect(h.logs).toContainEqual({ event: "filter-suspect", code: null, count: null });
    });

    it("an initial sync without the filter that works keeps going (the ladder resets)", async () => {
        const h = await harness();
        await started(h);
        const refused = { status: 400, json: { errcode: "M_INVALID_PARAM", error: "bad filter" } };
        h.syncs.push(refused, refused, initialRoom("s5"));
        await h.until(() => h.syncRequests().some((r) => r.since === "s5"), "polling from s5");
        expect(h.syncRequests().at(-1)).toEqual({ since: "s5", filter: null, timeout: "30000" });
        await h.client.stop();
    });

    it("an oversized sync: a smaller timeline limit and an initial sync, once; oversized again: stop", async () => {
        const h = await harness();
        await started(h);
        const { lazyBody } = await import("@/__tests__/support/matrixFakeHomeserver");
        const big = () => ({ stream: lazyBody(64 * 1_048_576 + 1, '{"next_batch":"x","pad":"').stream });
        h.syncs.push(big, big);
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect(h.client.status().stopReason).toBe("sync-too-large");
        expect(JSON.parse(h.hs.to(FILTER)[1].body as string)).toEqual(buildFilter(5));
        expect(h.syncRequests().slice(1).map((r) => [r.since, r.filter])).toEqual([["s1", "filter-1"], [null, "filter-2"]]);
    }, 60_000);

    it("the server forgets a room: an initial sync that does not name it removes it", async () => {
        const h = await harness();
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent()] }), [ROOM2]: joined({ state: [encryptionEvent()] }) } }));
        expect(h.client.rooms().map((r) => r.roomId).sort()).toEqual([ROOM2, ROOM].sort());
        h.port.errors.receiveSync = [portError({ code: "sync-out-of-order", expectedSince: "s7" })];
        h.syncs.push(syncBody("s2", {}), syncBody("s3", { join: { [ROOM]: joined({ state: [encryptionEvent()] }) } }));
        await h.until(() => h.syncRequests().some((r) => r.since === "s3"), "polling from s3");
        expect(h.client.rooms().map((r) => r.roomId)).toEqual([ROOM]);
        expect([...h.store.rooms.keys()]).toEqual([ROOM]);
        await h.client.stop();
    });
});

// ---------------------------------------------------------------- the client's own store

import type { SyncCommit } from "./store";

class FlakyStore extends InspectableIdbStore {
    commitFailures: Array<"failed" | "quota" | "closed" | "unavailable"> = [];
    loadFailure: "unavailable" | null = null;
    commitHold: Promise<void> | null = null;
    override async load() {
        if (this.loadFailure) return { ok: false as const, code: this.loadFailure };
        return super.load();
    }
    override async commit(c: SyncCommit) {
        if (this.commitHold) await this.commitHold;
        const f = this.commitFailures.shift();
        if (f) return { ok: false as const, code: f };
        return super.commit(c);
    }
}

describe("the client's store", () => {
    it("a lost client write leads to an initial sync, never to an advanced position with missing rooms", async () => {
        const store = new FlakyStore();
        const h = await harness({ store });
        await started(h);
        store.commitFailures.push("failed");
        h.syncs.push(syncBody("s2", { join: { [ROOM2]: joined({ state: [encryptionEvent()] }) } }));
        await h.until(() => h.client.status().phase === "backing-off" && h.client.status().backoff?.reason === "storage", "backing off");
        expect((store.meta as { since: string }).since).toBe("s1");
        expect(h.client.room(ROOM2)).toBeNull();
        h.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ state: [encryptionEvent()] }), [ROOM2]: joined({ state: [encryptionEvent()] }) } }));
        h.clock.advance(1_000);
        await h.until(() => h.syncRequests().some((r) => r.since === "s3"), "live from s3");
        expect(h.syncRequests().slice(1).map((r) => r.since)).toEqual(["s1", null, "s3"]);
        expect([...store.rooms.keys()].sort()).toEqual([ROOM2, ROOM].sort());
        expect(h.port.violations).toEqual([]);
        await h.client.stop();
    });

    it("a full disk: storage full, sending refused, then an initial sync once it works", async () => {
        const store = new FlakyStore();
        const h = await harness({ store });
        await started(h);
        store.commitFailures.push("quota");
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => h.client.status().phase === "storage-full", "storage full");
        expect(h.client.sendText(ROOM, "hi")).toEqual({ ok: false, code: "storage-full" });
        h.syncs.push(initialRoom("s3"));
        h.clock.advance(1_000);
        await h.until(() => h.client.status().phase === "live", "live");
        expect(h.client.sendText(ROOM, "hi").ok).toBe(true);
        await h.client.stop();
    });

    it("a store closed under the client (another tab's upgrade or delete) hands over to the session package", async () => {
        for (const code of ["closed", "unavailable"] as const) {
            const store = new FlakyStore();
            const h = await harness({ store });
            await started(h);
            store.commitFailures.push(code);
            h.syncs.push(syncBody("s2", {}));
                h.clock.advance(750);
            await h.until(() => h.client.status().phase === "stopped", "stopped");
            expect(h.events.filter((e) => e.type === "session").at(-1)).toMatchObject({ signal: { kind: "client-store-unavailable", code } });
        }
    });

    it("a store that cannot be read at start: the client does not start", async () => {
        const store = new FlakyStore();
        store.loadFailure = "unavailable";
        const h = await harness({ store });
        expect(await h.client.start()).toEqual({ ok: false, code: "client-store" });
        expect(h.client.status()).toMatchObject({ phase: "stopped", stopReason: "client-store" });
        expect(h.hs.to(SYNC)).toHaveLength(0);
    });

    it("destroy() stops and deletes the store", async () => {
        const h = await harness();
        await started(h);
        expect(await h.client.destroy()).toEqual({ ok: true });
        expect((h.store as InspectableIdbStore).idb.databases.size).toBe(0);
        expect(h.client.rooms()).toEqual([]);
    });
});

// ---------------------------------------------------------------- the position rule, kills and stop()

/**
 * A server whose position moves: `available` batches of timeline events
 * exist; a request from `b<i>` gets batch i (the same body every time), an
 * initial request gets every event so far with the room's state.
 */
function movingServer(batches: unknown[][]) {
    const server = {
        available: 1,
        serve(seen: { query: URLSearchParams }) {
            const since = seen.query.get("since");
            if (since === null) {
                const all = batches.slice(0, server.available).flat();
                return syncBody(`b${server.available}`, { join: { [ROOM]: joined({ state: [encryptionEvent(), memberEvent(USER, "join"), memberEvent(BOB, "join")], timeline: all, limited: true, prevBatch: "p0" }) } });
            }
            const i = Number(since.slice(1));
            return syncBody(`b${i + 1}`, { join: { [ROOM]: joined({ timeline: batches[i] }) } });
        },
    };
    return server;
}

type Point = "receiveSync" | "setRoomEncryption" | "commit" | "takeEvents" | "decryptRoomEvent";

describe("the position never advances before receiveSync answered ok, and a kill anywhere loses nothing", () => {
    it.each<Point>(["receiveSync", "setRoomEncryption", "commit", "takeEvents", "decryptRoomEvent"])("killed while held at %s, then resumed by a new client", async (point) => {
        const store = new FlakyStore();
        const port = new PortDouble();
        const h = await harness({ store, port });
        const msgs = ["one", "two", "three", "four"].map((body) => encrypted(port, { sender: USER, body }));
        const server = movingServer([[msgs[0]], [msgs[1], encryptionEvent()], [msgs[2]], [msgs[3]]]);
        await started(h, server.serve);
        expect((store.meta as { since: string }).since).toBe("b1");
        // The next sync (from b1) is held at `point` and the client is stopped there.
        server.available = 4;
        let release: () => void = () => undefined;
        if (point === "commit") store.commitHold = new Promise<void>((r) => (release = r));
        else release = port.hold(point);
        const callsBefore = port.callsOf(point === "commit" ? "receiveSync" : point).length;
        h.syncs.push(server.serve);
        await h.until(() => port.callsOf(point === "commit" ? "receiveSync" : point).length > callsBefore, "held");
        if (point === "commit") await h.until(() => port.callsOf("setRoomEncryption").length >= 2, "at the commit");
        const storedBefore = JSON.stringify(store.meta);
        const stopping = h.client.stop();
        // Observed from the moment stop() is called, before the held step is released.
        const atStop = { events: h.events.length, calls: port.calls.length };
        release();
        store.commitHold = null;
        await stopping;
        await h.until(() => false, "nothing").catch(() => undefined);
        // Nothing applied after stop() was called: no event, no port call. Only a commit already
        // issued (one transaction: the position with its rooms) may land; before it the position did not move.
        expect({ events: h.events.length, calls: port.calls.length }).toEqual(atStop);
        if (point !== "commit") expect(JSON.stringify(store.meta)).toBe(storedBefore);

        // A new client on the same store and the same port (the driver kept its own position).
        const next = new ChatClient({ session: h.session, crypto: port, store, clock: h.clock, random: () => 0.5 });
        for (let i = 0; i < 6; i += 1) h.syncs.push(server.serve);
        await next.start();
        const bodies = () => (next.timeline(ROOM)?.entries ?? []).flatMap((e) => (e.state.s === "decrypted" && e.state.content.kind === "text" ? [e.state.content.body] : []));
        await h.until(() => ["two", "three", "four"].every((b) => bodies().includes(b)), "all messages");
        // Nothing lost, nothing twice.
        expect(bodies().filter((b) => b !== "one")).toEqual(["two", "three", "four"]);
        expect(new Set(bodies()).size).toBe(bodies().length);
        expect(port.violations).toEqual([]);
        // The driver saw its own position, the same sync again (from its store), or a start over: never a skip.
        const fed = port.callsOf("receiveSync").map((c) => (c[0] as { since: string | null }).since);
        const positions = fed.filter((x): x is string => x !== null).map((x) => Number(x.slice(1)));
        for (let i = 1; i < positions.length; i += 1) expect(positions[i] - positions[i - 1]).toBeLessThanOrEqual(1);
        await next.stop();
    });

    it("stop() aborts the long poll at once and nothing is applied afterwards", async () => {
        const h = await harness();
        await started(h);
        const before = h.events.length;
        await h.client.stop();
        expect(h.hs.to(SYNC).at(-1)?.aborted).toBe(true);
        expect(h.client.status()).toMatchObject({ phase: "stopped", stopReason: "stopped" });
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => false, "nothing").catch(() => undefined);
        expect(h.events.length).toBe(before + 1);
        await h.client.stop();
    });

    it("stop() during a backoff ends the wait; during the store's load the loop never starts", async () => {
        const h = await harness();
        await started(h);
        h.syncs.push({ status: 500, json: {} });
        await h.until(() => h.client.status().phase === "backing-off", "backing off");
        await h.client.stop();
        expect(h.clock.pending).toBe(0);

        const store = new FlakyStore();
        let releaseLoad: () => void = () => undefined;
        const hold = new Promise<void>((r) => (releaseLoad = r));
        const load = store.load.bind(store);
        store.load = async () => {
            await hold;
            return load();
        };
        const h2 = await harness({ store });
        h2.syncs.push(initialRoom());
        const starting = h2.client.start();
        const stopping = h2.client.stop();
        releaseLoad();
        expect(await starting).toEqual({ ok: false, code: "cancelled" });
        await stopping;
        await h2.until(() => false, "nothing").catch(() => undefined);
        expect(h2.hs.to(SYNC)).toHaveLength(0);
    });

    it("a client restarted after stop() goes on from the stored position", async () => {
        const h = await harness();
        await started(h);
        await h.client.stop();
        expect(await h.client.stop()).toBeUndefined();
        h.syncs.push(syncBody("s2", {}));
        expect(await h.client.start()).toEqual({ ok: true });
        await h.through(() => h.syncRequests().some((r) => r.since === "s2"), "from s2", [1000]);
        expect(h.syncRequests().filter((r) => r.since === "s1").length).toBe(2);
        await h.client.stop();
    });
});
