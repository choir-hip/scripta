// The worker protocol without the binding (FakeCrypto on the crypto side):
// every method carried, refusals of malformed or foreign messages, the
// version handshake, arguments that cannot cross, the call timeout that
// counts only the crypto side's own time, a transport deadline that keeps
// the upload gate closed, and deletion after a stop. Time is a test clock:
// nothing here waits on real time.

import assert from "node:assert/strict";
import { afterEach, describe } from "node:test";
import { test } from "./support/bounded.ts";
import { PORT_METHODS, type CryptoPort } from "../src/port.ts";
import { FakeCrypto, resetFakeStores, testTransport } from "../src/testing/index.ts";
import type { CryptoTransport, OutgoingRequest, TransportResponse } from "../src/transport.ts";
import { CryptoWorkerClient, PROTOCOL_VERSION, serveCryptoPort, type CryptoWorkerClientOptions, type Endpoint } from "../src/worker-protocol/index.ts";
import { answered, ManualClock, settled } from "./support/clock.ts";
import { jsonPair, jsonSide } from "./support/json-channel.ts";
import { lifecycleRig, type Hold } from "./support/lifecycle-rig.ts";
import { CryptoDriver } from "../src/driver.ts";

const ALICE = "@alice:a.test";
const OPEN = { userId: ALICE, deviceId: "A", storeName: null, passphrase: null };
const ok = async (): Promise<TransportResponse> => ({ ok: true, body: "{}" });
const violations: string[] = [];
afterEach(() => {
    assert.deepEqual(violations.splice(0), []);
    resetFakeStores();
});

const fakeSide = (options: Parameters<typeof jsonSide>[2] = {}, hold?: { side?: FakeCrypto }) =>
    jsonSide((t) => (hold ? (hold.side = new FakeCrypto({ transport: testTransport(t) })) : new FakeCrypto({ transport: testTransport(t) })), violations, options);

describe("the protocol", () => {
    test("the protocol version is the documented one (README, \"The worker protocol\": 7)", () => {
        assert.equal(PROTOCOL_VERSION, 7);
    });

    test("recreate() after store-deleted passes the answer on and starts no new worker", async () => {
        const deleted = async () => ({ ok: false as const, error: { code: "store-deleted" as const, message: "deleted (test)" } });
        const client = new CryptoWorkerClient({
            spawn: jsonSide(
                (t) =>
                    new Proxy(new FakeCrypto({ transport: testTransport(t) }), {
                        get(target, name, receiver) {
                            if (name === "recreate" || name === "health") return deleted;
                            const value = Reflect.get(target, name, receiver) as unknown;
                            return typeof value === "function" ? value.bind(target) : value;
                        },
                    }) as CryptoPort,
                violations,
            ),
            transport: { send: ok },
        });
        assert.ok((await client.open(OPEN)).ok);
        for (let i = 0; i < 2; i++) {
            const r = await client.recreate();
            assert.equal(!r.ok && r.error.code, "store-deleted");
        }
        assert.equal(client.spawned, 1, "no new worker for a deleted store");
        client.terminate();
    });

    test("every method of the port is carried", async () => {
        const calls: string[] = [];
        const client = new CryptoWorkerClient({
            spawn: jsonSide((transport) => {
                const port = new FakeCrypto({ transport: testTransport(transport) });
                return new Proxy(port, {
                    get(target, name, receiver) {
                        const value = Reflect.get(target, name, receiver) as unknown;
                        if (typeof name === "string" && typeof value === "function" && (PORT_METHODS as readonly string[]).includes(name)) calls.push(name);
                        return typeof value === "function" ? value.bind(target) : value;
                    },
                }) as CryptoPort;
            }, violations),
            transport: { send: ok },
        });
        for (const method of PORT_METHODS) {
            const fn = client[method] as (...args: unknown[]) => Promise<unknown>;
            // A missing argument crosses as null: JSON has no undefined.
            const r = (await fn.call(client, ...(method === "open" ? [OPEN] : [null]))) as { ok: boolean };
            assert.equal(typeof r.ok, "boolean", `${method} answered a Result`);
        }
        assert.deepEqual([...new Set(calls)].sort(), [...PORT_METHODS].sort());
        client.terminate();
    });

    test("malformed messages and other versions are answered with typed errors, never thrown", async () => {
        const [side, client] = jsonPair(violations);
        serveCryptoPort(side, (transport) => new FakeCrypto({ transport: testTransport(transport) }));
        const answers: { t: string; id?: number; result?: { ok: boolean; error?: { code: string } } }[] = [];
        client.addEventListener("message", (e) => answers.push(e.data as (typeof answers)[number]));
        const v = PROTOCOL_VERSION;
        client.postMessage({ v, t: "call", id: 1, method: "constructor", args: [] });
        client.postMessage({ v, t: "call", id: 2, method: "health", args: "no" });
        client.postMessage({ v: v - 1, t: "call", id: 3, method: "health", args: [] });
        client.postMessage({ v, t: "call", id: 4, method: "health", args: [] });
        client.postMessage({ v, t: "call", id: -1, method: "health", args: [] });
        client.postMessage({ v, t: "transport-result", id: 99, response: { ok: true } });
        client.postMessage("not an object");
        await settled();
        const results = answers.filter((a) => a.t === "result");
        assert.deepEqual(
            results.map((r) => [r.id, r.result?.ok, r.result?.error?.code]),
            [
                [1, false, "invalid-argument"],
                [2, false, "invalid-argument"],
                [3, false, "protocol-mismatch"],
                [4, true, undefined],
            ],
        );
        assert.deepEqual(answers[0], { v, t: "ready", protocol: v });
    });

    test("a crypto side of another version: every call answers protocol-mismatch", async () => {
        const client = new CryptoWorkerClient({
            spawn: () => {
                const [side, end] = jsonPair(violations);
                // An older side: it announces version 1.
                queueMicrotask(() => side.postMessage({ v: 1, t: "ready" }));
                return { endpoint: end, terminate: () => undefined };
            },
            transport: { send: ok },
            clock: new ManualClock(),
        });
        try {
            // Answered at once, from the "ready" alone: the side never answers a call.
            const r = await answered(client.health(), "a call to a side of another version");
            assert.deepEqual(!r.ok && r.error.code === "protocol-mismatch" && [r.error.expected, r.error.received], [PROTOCOL_VERSION, 1]);
        } finally {
            client.terminate();
        }
    });

    test("an argument that cannot be sent is invalid-argument (a MessageChannel cannot clone a function)", async () => {
        const client = new CryptoWorkerClient({
            spawn: () => {
                const { port1, port2 } = new MessageChannel();
                const served = serveCryptoPort(port1 as unknown as Endpoint, (t) => new FakeCrypto({ transport: testTransport(t) }));
                return { endpoint: port2 as unknown as Endpoint, terminate: () => (served.close(), port1.close(), port2.close()) };
            },
            transport: { send: ok },
            clock: new ManualClock(),
        });
        try {
            const r = await answered(client.decryptRoomEvent({ roomId: "!r:a.test", event: { f: () => 1 } as unknown as Record<string, unknown> }), "an argument that cannot be sent");
            assert.deepEqual(!r.ok && [r.error.code, r.error.code === "invalid-argument" && r.error.argument], ["invalid-argument", "args"]);
            must(await client.health());
        } finally {
            client.terminate();
        }
    });

    test("serializable refuseUsers on open and setRefusedUsers cross the worker boundary and survive recreate() after a stop", async () => {
        const hold: { side?: FakeCrypto } = {};
        const sent: unknown[] = [];
        const client = new CryptoWorkerClient({
            spawn: fakeSide({}, hold),
            transport: testTransport({
                send: async (r) => {
                    sent.push(r);
                    return { ok: true, body: "{}" };
                },
            }),
        });
        try {
            const AGENT = "@a22222222222222222222:a.test";
            const EXTRA = "@extra:a.test";
            must(await client.open({ ...OPEN, refuseUsers: { localpartPattern: "^a[a-z2-7]{20}$" } }));
            must(await client.bootstrapCrossSigning());
            must(await client.setRoomEncryption("!r:a.test", { algorithm: "x.test-double.not-encrypted.megolm" }));
            const requestsBefore = sent.length;

            const r1 = await client.prepareRoom("!r:a.test", [ALICE, AGENT]);
            assert.equal(!r1.ok && r1.error.code, "recipient-refused");
            if (!r1.ok) assert.ok(!r1.error.message.includes(AGENT), "error message must not contain user ids");
            assert.equal(sent.length, requestsBefore, "zero transport requests for refused recipient");

            must(await client.setRefusedUsers([EXTRA]));
            const r2 = await client.encryptRoomEvent({ roomId: "!r:a.test", members: [ALICE, EXTRA], type: "m.room.message", content: { body: "hi" } });
            assert.equal(!r2.ok && r2.error.code, "recipient-refused");
            assert.equal(sent.length, requestsBefore);

            // Simulate worker stop -> recreate() in place preserves both open's refuseUsers and setRefusedUsers.
            hold.side?.controls.stop("trap (test)");
            const stopped = await client.flushRequests();
            assert.equal(!stopped.ok && stopped.error.code, "module-stopped");
            must(await client.recreate());
            const afterBefore = sent.length;
            const r3 = await client.prepareRoom("!r:a.test", [ALICE, AGENT]);
            assert.equal(!r3.ok && r3.error.code, "recipient-refused");
            const r4 = await client.prepareRoom("!r:a.test", [ALICE, EXTRA]);
            assert.equal(!r4.ok && r4.error.code, "recipient-refused");
            assert.equal(sent.length, afterBefore);
        } finally {
            client.terminate();
        }
    });

    test("unknown error codes from either side are rejected by isResult as malformed", async () => {
        const [side, end] = jsonPair(violations);
        const client = new CryptoWorkerClient({
            spawn: () => ({ endpoint: end, terminate: () => undefined }),
            transport: { send: ok },
            clock: new ManualClock(),
        });
        try {
            side.addEventListener("message", (e) => {
                const m = e.data as { t?: string; id?: number };
                if (m.t === "call" && typeof m.id === "number") {
                    side.postMessage({ v: PROTOCOL_VERSION, t: "result", id: m.id, result: { ok: false, error: { code: "unknown-code", message: "bad" } } });
                }
            });
            side.postMessage({ v: PROTOCOL_VERSION, t: "ready", protocol: PROTOCOL_VERSION });
            const r = await client.health();
            assert.equal(!r.ok && r.error.code, "internal");
        } finally {
            client.terminate();
        }
    });
});

function must<T>(r: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T {
    if (!r.ok) assert.fail(`${r.error.code}: ${r.error.message}`);
    return r.value;
}

describe("time", () => {
    /** Opens a fake across the channel while its key upload sits with a slow network for ten call timeouts. */
    const slowNetwork = async (make: (o: CryptoWorkerClientOptions) => CryptoWorkerClient) => {
        const clock = new ManualClock();
        let release: () => void = () => undefined;
        const held = new Promise<void>((r) => (release = r));
        let arrived: () => void = () => undefined;
        const reached = new Promise<void>((r) => (arrived = r));
        let waiting = 0;
        const transport: CryptoTransport = {
            async send(r: OutgoingRequest) {
                if (r.kind === "keys-upload") {
                    waiting += 1;
                    arrived();
                    await held;
                }
                return { ok: true, body: JSON.stringify({ one_time_key_counts: {} }) };
            },
        };
        const client = make({ spawn: fakeSide(), transport, callTimeoutMs: 1_000, clock });
        let outcome = "pending";
        const opening = client.open(OPEN).then((r) => (outcome = r.ok ? "opened" : r.error.code));
        await reached;
        assert.equal(waiting, 1, "the upload reached the network");
        await clock.advance(10_000);
        assert.equal(outcome, "pending", "the call was given up while the network was slow");
        release();
        await opening;
        assert.equal(outcome, "opened");
        // The crypto side's own time still counts: a side that stops answering is stopped.
        client.terminate();
    };
    test("network time does not count against a call's timeout", () => slowNetwork((o) => new CryptoWorkerClient(o)));
    test("fails without it: a client whose call timers run on through transport requests", async () => {
        class Impatient extends CryptoWorkerClient {
            protected override pauseTimers(): void {}
        }
        await assert.rejects(
            slowNetwork((o) => new Impatient(o)),
            assert.AssertionError,
        );
    });

    test("a call with no answer counts as a stopped crypto side; recreate() starts a new one and opens it again", async () => {
        const clock = new ManualClock();
        let spawned = 0;
        let mute = false;
        const client = new CryptoWorkerClient({
            spawn: () => {
                spawned += 1;
                const first = spawned === 1;
                const [side, end] = jsonPair(violations);
                // The first side goes silent when told (a worker hung in a call); the second answers.
                const quiet: Endpoint = { ...side, postMessage: (m) => (first && mute ? undefined : side.postMessage(m)) };
                serveCryptoPort(quiet, (t) => new FakeCrypto({ transport: testTransport(t) }));
                return { endpoint: end, terminate: () => undefined };
            },
            transport: { send: ok },
            callTimeoutMs: 1_000,
            clock,
        });
        must(await client.open(OPEN));
        mute = true;
        let outcome: unknown = null;
        void client.flushRequests().then((r) => (outcome = r));
        await clock.advance(999);
        assert.equal(outcome, null);
        await clock.advance(1);
        const r = outcome as unknown as Awaited<ReturnType<CryptoPort["flushRequests"]>>;
        assert.deepEqual(!r.ok && [r.error.code, r.error.code === "module-stopped" && r.error.restartRealm], ["module-stopped", true]);
        const later = await client.health();
        assert.equal(!later.ok && later.error.code, "module-stopped", "nothing is sent to a side that stopped answering");
        assert.equal(must(await client.recreate()).userId, ALICE);
        assert.equal(spawned, 2);
        must(await client.flushRequests());
        client.terminate();
    });

    test("past the transport deadline the client is asked to abort, and the upload gate stays closed until the answer", async () => {
        const clock = new ManualClock();
        let inFlight = 0;
        let most = 0;
        let uploads = 0;
        let aborted = false;
        let release: () => void = () => undefined;
        const held = new Promise<void>((r) => (release = r));
        let arrived: () => void = () => undefined;
        const reached = new Promise<void>((r) => (arrived = r));
        const transport: CryptoTransport = {
            async send(r, options) {
                if (r.kind !== "keys-upload") return { ok: true, body: "{}" };
                arrived();
                uploads += 1;
                inFlight += 1;
                most = Math.max(most, inFlight);
                options?.signal?.addEventListener("abort", () => (aborted = true));
                // A transport that ignores the abort and answers late: the worst case.
                await held;
                inFlight -= 1;
                return { ok: true, body: JSON.stringify({ one_time_key_counts: {} }) };
            },
        };
        // The client's timers on the test clock too: a failure here ends the test at once, with nothing left waiting.
        const client = new CryptoWorkerClient({ spawn: fakeSide({ transportTimeoutMs: 100, clock }), transport, clock: new ManualClock() });
        try {
            const opening = client.open(OPEN);
            await reached;
            assert.equal(uploads, 1);
            await clock.advance(1_000);
            assert.equal(aborted, true, "the client was asked to abort the request");
            const flushes = [client.flushRequests(), client.flushRequests()];
            await settled();
            assert.equal(most, 1, "a second key upload went out while the first was still on the network");
            release();
            // Plain waits: the open does real work (key derivation), so no count of turns bounds it.
            must(await opening);
            for (const f of flushes) must(await f);
            assert.equal(most, 1);
        } finally {
            release();
            client.terminate();
        }
    });

    test("destroy() after the module stopped replaces the crypto side first, then deletes", async () => {
        const hold: { side?: FakeCrypto } = {};
        const client = new CryptoWorkerClient({ spawn: fakeSide({}, hold), transport: testTransport({ send: ok }) });
        must(await client.open({ ...OPEN, storeName: "to-delete", passphrase: "p" }));
        hold.side?.controls.stop("trap (test)");
        const stopped = await client.flushRequests();
        assert.equal(!stopped.ok && stopped.error.code, "module-stopped");
        must(await client.destroy("to-delete"));
        assert.equal(client.spawned, 2, "a fresh crypto side did the deletion");
        must(await client.destroy("to-delete"));
        client.terminate();
    });
});

describe("lifecycle calls through the worker client keep their order: each pair answers as in process (the README's table)", () => {
    let stores = 0;
    const at = (name: string) => ({ userId: ALICE, deviceId: "A", storeName: name, passphrase: "p" });
    const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? "ok" : (r.error as { code: string }).code);

    /** A client over a real driver on scripted doubles, by a MessageChannel ("direct") or the JSON channel. */
    function workerRig(channel: "direct" | "json") {
        const r = lifecycleRig();
        const client = new CryptoWorkerClient({
            spawn: () => {
                if (channel === "json") {
                    const [side, end] = jsonPair(violations);
                    const served = serveCryptoPort(side, (t) => new CryptoDriver(r.options(t)));
                    return { endpoint: end, terminate: () => served.close() };
                }
                const { port1, port2 } = new MessageChannel();
                const served = serveCryptoPort(port1 as unknown as Endpoint, (t) => new CryptoDriver(r.options(t)));
                return { endpoint: port2 as unknown as Endpoint, terminate: () => (served.close(), port1.close(), port2.close()) };
            },
            transport: { send: ok },
        });
        return { ...r, client };
    }

    type Row = { first: string; second: string; hold: Hold; answers: [string, string]; setup?: "open" };
    const ROWS: Row[] = [
        { first: "open", second: "open-other", hold: "storage-open", answers: ["ok", "already-open"] },
        { first: "open", second: "close", hold: "storage-open", answers: ["not-open", "ok"] },
        { first: "open", second: "destroy", hold: "storage-open", answers: ["not-open", "ok"] },
        { first: "open", second: "recreate", hold: "storage-open", answers: ["not-open", "ok"] },
        { first: "destroy", second: "open", hold: "destroy", answers: ["ok", "ok"], setup: "open" },
        { first: "recreate", second: "open", hold: "machine", answers: ["ok", "already-open"], setup: "open" },
        { first: "recreate", second: "recreate", hold: "machine", answers: ["not-open", "ok"], setup: "open" },
        { first: "close", second: "close", hold: "machine-close", answers: ["ok", "not-open"], setup: "open" },
    ];

    for (const channel of ["direct", "json"] as const) {
        for (const row of ROWS) {
            test(`${channel}: ${row.first} + ${row.second.replace("-other", " (another store)")} answers ${row.answers.join(", ")}`, async () => {
                const w = workerRig(channel);
                const a = `wa-${stores++}`;
                const call = (what: string) => {
                    if (what === "open") return w.client.open(at(a));
                    if (what === "open-other") return w.client.open(at(`wb-${stores++}`));
                    if (what === "close") return w.client.close();
                    if (what === "destroy") return w.client.destroy(a);
                    return w.client.recreate();
                };
                try {
                    if (row.setup) must(await w.client.open(at(a)));
                    w.arm(row.hold);
                    // Both made at once, the second before the first has an answer (nor, for a destroy, its own health check).
                    const first = call(row.first);
                    const second = call(row.second);
                    await w.reached;
                    w.release();
                    assert.deepEqual([code(await first), code(await second)], row.answers);
                    if (row.first === "destroy") assert.equal(w.mem.stores.has(a), true, "the open after the destroy made a new store");
                    if (row.second === "destroy") assert.equal(w.mem.stores.has(a), false, "the store is gone");
                } finally {
                    w.client.terminate();
                }
            });
        }
    }

    for (const channel of ["direct", "json"] as const) {
        test(`${channel}: health carries the refused room events, and a drain reports them apart from failures`, async () => {
            const w = workerRig(channel);
            try {
                must(await w.client.open(at(`wa-${stores++}`)));
                w.machine().queue = [{ kind: "room-message", id: "r1", roomId: "!r:test", eventType: "m.room.message", txnId: "r1", body: "{}" }];
                const drain = must(await w.client.flushRequests());
                assert.deepEqual([drain.refusedRoomEvents, drain.failed], [1, 0]);
                must(await w.client.flushRequests());
                assert.equal(must(await w.client.health()).refusedRoomEvents, 1, "one request, though handed out twice");
            } finally {
                w.client.terminate();
            }
        });
    }

    test("control: a destroy that posts its health check outside the order lets an open made after it arrive first", async () => {
        const w = workerRig("json");
        const a = `wa-${stores++}`;
        must(await w.client.open(at(a)));
        const unordered = w.client as unknown as { ordered: <T>(fn: (sent: () => void) => Promise<T>) => Promise<T> };
        unordered.ordered = (fn) => fn(() => undefined);
        try {
            w.arm("destroy");
            const destroying = w.client.destroy(a);
            const opening = w.client.open(at(a));
            await w.reached;
            w.release();
            assert.deepEqual([code(await destroying), code(await opening)], ["ok", "already-open"], "control: the open overtook the destroy");
        } finally {
            w.client.terminate();
        }
    });
});
