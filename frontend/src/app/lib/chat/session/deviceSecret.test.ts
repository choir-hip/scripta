// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { CryptoPort } from "@/vendor/chat-crypto/js/index.js";
import { deviceSecretDbName, withDeviceSecret } from "./deviceSecret";
import { FakeIndexedDb } from "@/__tests__/support/fakeIndexedDb";

const STORE = "chat:%40alice%3Ahs.test:DEV1";

function fakePort(overrides: Partial<CryptoPort> = {}): CryptoPort {
    return {
        open: vi.fn(async (params) => ({
            ok: true as const,
            value: { userId: params?.userId, deviceId: params?.deviceId, identityKeys: { ed25519: "e", curve25519: "c" }, mode: "full" as const },
        })),
        close: vi.fn(async () => ({ ok: true as const, value: null })),
        destroy: vi.fn(async () => ({ ok: true as const, value: null })),
        health: vi.fn(async () => ({ ok: true as const, value: { open: true, storeName: STORE, stopped: false, discardedSignatures: 0 } as never })),
        ...overrides,
    } as unknown as CryptoPort;
}

function withDatabasesList(idb: FakeIndexedDb, list?: () => Promise<Array<{ name?: string }>>): IDBFactory {
    return {
        open: idb.open.bind(idb),
        deleteDatabase: idb.deleteDatabase.bind(idb),
        databases: list ?? (async () => [...idb.databases.keys()].map((name) => ({ name }))),
    } as unknown as IDBFactory;
}

function deterministicRng(fillByte = 0xab) {
    return vi.fn((bytes: Uint8Array) => {
        bytes.fill(fillByte);
        return bytes;
    });
}

const openParams = (overrides: Record<string, unknown> = {}) => ({
    userId: "@alice:hs.test",
    deviceId: "DEV1",
    storeName: STORE,
    passphrase: null,
    ...overrides,
});

describe("deviceSecret", () => {
    it("names its database after the store with no product name", () => {
        expect(deviceSecretDbName(STORE)).toBe(`${STORE}::device-secret`);
        expect(deviceSecretDbName(STORE)).not.toMatch(/mike|scripta/i);
    });

    it("generates a 32-byte base64url secret on first open, persists it, and reuses it without generating a second", async () => {
        const idb = new FakeIndexedDb();
        const factory = withDatabasesList(idb);
        const rng = deterministicRng(0x5a);
        const inner = fakePort();
        const port = withDeviceSecret(inner, { indexedDB: factory, getRandomValues: rng });

        const first = await port.open(openParams());
        expect(first.ok).toBe(true);
        expect(rng).toHaveBeenCalledTimes(1);
        const secret = (inner.open as ReturnType<typeof vi.fn>).mock.calls[0][0].passphrase as string;
        expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(idb.records(deviceSecretDbName(STORE), "secret")).toEqual([{ v: 1, secret }]);

        // Second open reads the existing secret and never generates another.
        const second = await port.open(openParams());
        expect(second.ok).toBe(true);
        expect(rng).toHaveBeenCalledTimes(1);
        expect((inner.open as ReturnType<typeof vi.fn>).mock.calls[1][0].passphrase).toBe(secret);
    });

    it("passes memory stores, empty, and non-string store names through without touching IndexedDB", async () => {
        const idb = new FakeIndexedDb();
        const rng = deterministicRng();
        const inner = fakePort();
        const port = withDeviceSecret(inner, { indexedDB: withDatabasesList(idb), getRandomValues: rng });

        await port.open(openParams({ storeName: null, passphrase: "ignored" }));
        await port.open(openParams({ storeName: "" }));
        await port.open(openParams({ storeName: undefined }));
        await port.open(openParams({ storeName: 123 }));
        await port.open(undefined as never);
        expect(inner.open).toHaveBeenCalledTimes(5);
        expect(rng).not.toHaveBeenCalled();
        expect(idb.databases.size).toBe(0);
    });

    it("refuses a passphrase chosen by the page", async () => {
        const idb = new FakeIndexedDb();
        const rng = deterministicRng();
        const inner = fakePort();
        const port = withDeviceSecret(inner, { indexedDB: withDatabasesList(idb), getRandomValues: rng });

        const r = await port.open(openParams({ passphrase: "user-supplied" }));
        expect(r).toEqual({
            ok: false,
            error: { code: "invalid-argument", message: expect.any(String), argument: "passphrase" },
        });
        expect(inner.open).not.toHaveBeenCalled();
        expect(rng).not.toHaveBeenCalled();
    });

    it("NEVER generates a second secret when a store already exists without its secret (store-deleted)", async () => {
        const idb = new FakeIndexedDb();
        idb.databases.set(`${STORE}::matrix-sdk-crypto`, { version: 1, stores: new Map(), queue: [] });
        const rng = deterministicRng();
        const inner = fakePort();
        const port = withDeviceSecret(inner, { indexedDB: withDatabasesList(idb), getRandomValues: rng });

        const r = await port.open(openParams());
        expect(r).toMatchObject({ ok: false, error: { code: "store-deleted" } });
        expect(rng).not.toHaveBeenCalled();
        expect(inner.open).not.toHaveBeenCalled();

        // Also refuses when the secret database exists with a corrupt/missing entry alongside the crypto store.
        idb.databases.set(deviceSecretDbName(STORE), { version: 1, stores: new Map([["secret", new Map([["secret", { v: 1, secret: "bad" }]])]]), queue: [] });
        const corrupt = await port.open(openParams());
        expect(corrupt).toMatchObject({ ok: false, error: { code: "store-deleted" } });
        expect(rng).not.toHaveBeenCalled();
    });

    it("does not confuse another store sharing a prefix with an existing store", async () => {
        const idb = new FakeIndexedDb();
        idb.databases.set(`${STORE}0::matrix-sdk-crypto`, { version: 1, stores: new Map(), queue: [] });
        const rng = deterministicRng();
        const inner = fakePort();
        const port = withDeviceSecret(inner, { indexedDB: withDatabasesList(idb), getRandomValues: rng });

        const r = await port.open(openParams());
        expect(r.ok).toBe(true);
        expect(rng).toHaveBeenCalledTimes(1);
    });

    it("fails closed with store-unavailable when databases() is missing, throws, or ignores nameless entries", async () => {
        const idb = new FakeIndexedDb();
        const noList = idb.asFactory();
        const inner = fakePort();
        const rng = deterministicRng();
        expect(await withDeviceSecret(inner, { indexedDB: noList, getRandomValues: rng }).open(openParams())).toMatchObject({
            ok: false,
            error: { code: "store-unavailable" },
        });

        const throwing = withDatabasesList(idb, async () => {
            throw new Error("blocked");
        });
        expect(await withDeviceSecret(inner, { indexedDB: throwing, getRandomValues: rng }).open(openParams())).toMatchObject({
            ok: false,
            error: { code: "store-unavailable" },
        });

        // A nameless entry in databases() does not break opening.
        const nameless = withDatabasesList(idb, async () => [{}]);
        expect((await withDeviceSecret(inner, { indexedDB: nameless, getRandomValues: rng }).open(openParams())).ok).toBe(true);
    });

    it("handles read/write/read-back failures and CAS races safely", async () => {
        const idb = new FakeIndexedDb();
        const factory = withDatabasesList(idb);
        const rng = deterministicRng(0x11);
        const inner = fakePort();
        const port = withDeviceSecret(inner, { indexedDB: factory, getRandomValues: rng });

        // Existing secret database whose transaction throws fails as store-unavailable without overwriting.
        idb.databases.set(deviceSecretDbName(STORE), { version: 1, stores: new Map([["secret", new Map()]]), queue: [] });
        idb.throwOnTransaction = "InvalidStateError";
        expect(await port.open(openParams())).toMatchObject({ ok: false, error: { code: "store-unavailable" } });
        idb.throwOnTransaction = null;

        // If the secret DB exists with no valid secret and no other :: DB, CAS writes one; if read fails -> store-unavailable.
        idb.failNextCommit = "failed";
        expect(await port.open(openParams())).toMatchObject({ ok: false, error: { code: "store-unavailable" } });

        // If no secret DB exists yet and the CAS write transaction aborts, fail closed as store-unavailable.
        const writeFailDb = new FakeIndexedDb();
        writeFailDb.failNextCommit = "failed";
        expect(await withDeviceSecret(fakePort(), { indexedDB: withDatabasesList(writeFailDb), getRandomValues: rng }).open(openParams())).toMatchObject({
            ok: false,
            error: { code: "store-unavailable" },
        });

        // CAS keeps an already-standing secret if one arrived before the write transaction ran.
        const standingSecret = "A".repeat(43);
        const raceDb = new FakeIndexedDb();
        const origOpen = raceDb.open.bind(raceDb);
        let opens = 0;
        const raceFactory = withDatabasesList(raceDb);
        (raceFactory as unknown as { open: typeof raceDb.open }).open = (name, version) => {
            opens += 1;
            // On the readwrite CAS open (1st open since databases() was empty), seed a standing secret first.
            if (opens === 1) {
                raceDb.databases.set(name, {
                    version: 1,
                    stores: new Map([["secret", new Map([["secret", { v: 1, secret: standingSecret }]])]]),
                    queue: [],
                });
            }
            return origOpen(name, version);
        };
        const raceInner = fakePort();
        expect((await withDeviceSecret(raceInner, { indexedDB: raceFactory, getRandomValues: rng }).open(openParams())).ok).toBe(true);
        expect((raceInner.open as ReturnType<typeof vi.fn>).mock.calls[0][0].passphrase).toBe(standingSecret);

        // Read-back failure after write fails closed.
        const readBackFail = new FakeIndexedDb();
        const readBackFactory = withDatabasesList(readBackFail);
        const origRbOpen = readBackFail.open.bind(readBackFail);
        let rbOpens = 0;
        (readBackFactory as unknown as { open: typeof readBackFail.open }).open = (name, version) => {
            rbOpens += 1;
            if (rbOpens === 2) readBackFail.throwOnTransaction = "InvalidStateError";
            return origRbOpen(name, version);
        };
        expect(await withDeviceSecret(fakePort(), { indexedDB: readBackFactory, getRandomValues: rng }).open(openParams())).toMatchObject({
            ok: false,
            error: { code: "store-unavailable" },
        });
    });

    it("deletes the secret only after inner.destroy succeeds, and reports delete failure as store-unavailable", async () => {
        const idb = new FakeIndexedDb();
        const factory = withDatabasesList(idb);
        const inner = fakePort();
        const port = withDeviceSecret(inner, { indexedDB: factory, getRandomValues: deterministicRng() });
        await port.open(openParams());
        expect(idb.databases.has(deviceSecretDbName(STORE))).toBe(true);

        // Failed inner.destroy preserves the secret.
        (inner.destroy as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, error: { code: "store-unavailable", message: "busy" } });
        expect(await port.destroy(STORE)).toMatchObject({ ok: false, error: { code: "store-unavailable" } });
        expect(idb.databases.has(deviceSecretDbName(STORE))).toBe(true);

        // Failed deleteDatabase reports store-unavailable after inner.destroy succeeded.
        idb.deleteOutcome = "error";
        expect(await port.destroy(STORE)).toMatchObject({ ok: false, error: { code: "store-unavailable" } });
        idb.deleteOutcome = "ok";

        // Successful destroy removes the secret database.
        expect(await port.destroy(STORE)).toEqual({ ok: true, value: null });
        expect(idb.databases.has(deviceSecretDbName(STORE))).toBe(false);
    });

    it("forwards other methods and properties through the proxy bound to inner", async () => {
        const idb = new FakeIndexedDb();
        const inner = fakePort();
        (inner as unknown as { tag: string }).tag = "inner-tag";
        const port = withDeviceSecret(inner, { indexedDB: withDatabasesList(idb), getRandomValues: deterministicRng() });
        expect((port as unknown as { tag: string }).tag).toBe("inner-tag");
        expect(await port.close()).toEqual({ ok: true, value: null });
        expect(inner.close).toHaveBeenCalledTimes(1);
    });
});
