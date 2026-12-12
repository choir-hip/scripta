// The port over the worker protocol with the real binding: the whole port
// across a `MessageChannel`, a slow network and a late key upload, and a
// real trap in a worker thread ending in `recreate()` starting a new
// worker. The protocol's own rules, without the binding, are in
// protocol.test.ts.

import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import type { CryptoTransport } from "../src/transport.ts";
import type { HybridBinding } from "../src/wasm/binding.ts";
import { WasmCrypto } from "../src/wasm/index.ts";
import { CryptoWorkerClient, serveCryptoPort, type Endpoint, type ServeOptions, type SpawnedCryptoSide } from "../src/worker-protocol/index.ts";
import { ManualClock } from "./support/clock.ts";
import { Net } from "./support/net.ts";
import { bindingDir, loadBinding, must, Party, settle } from "./support/parties.ts";

let b: HybridBinding;
before(async () => {
    b = await loadBinding();
});

const ALICE = "@alice:a.test";
const BOB = "@bob:b.test";
const ROOM = "!room:a.test";
const HYBRID = { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" };

/** A crypto side on an in-process MessageChannel. */
function channelSide(makePort: Parameters<typeof serveCryptoPort>[1], options: ServeOptions = {}): () => SpawnedCryptoSide {
    return () => {
        const { port1, port2 } = new MessageChannel();
        const served = serveCryptoPort(port1 as unknown as Endpoint, makePort, options);
        return {
            endpoint: port2 as unknown as Endpoint,
            terminate() {
                served.close();
                port1.close();
                port2.close();
            },
        };
    };
}

describe("the whole port over a MessageChannel", () => {
    test("first login, a room, both ways: Alice's crypto across the channel, Bob's in place", async () => {
        const net = new Net();
        const client = new CryptoWorkerClient({
            spawn: channelSide((transport) => new WasmCrypto({ binding: b, transport })),
            transport: net.transport(ALICE, "ALICE1"),
        });
        const alice = new Party(net, ALICE, "ALICE1", client);
        const bob = new Party(net, BOB, "BOB1", new WasmCrypto({ binding: b, transport: net.transport(BOB, "BOB1") }));
        for (const p of [alice, bob]) {
            await p.open();
            assert.equal(must(await p.port.bootstrapCrossSigning()).status, "ready");
            must(await p.port.setRoomEncryption(ROOM, HYBRID));
        }
        await settle([alice, bob], 1);
        // Every request Alice's machine made went through the client's transport, from the other side of the channel.
        assert.ok(net.sentBy(ALICE, "ALICE1", "signing-keys-upload").length === 1);
        const hello = await alice.send(ROOM, [ALICE, BOB], "over the channel", "$1");
        await bob.catchUp();
        assert.equal(await bob.body(ROOM, hello), "over the channel");
        const back = await bob.send(ROOM, [ALICE, BOB], "and back", "$2");
        await alice.catchUp();
        const read = await alice.read(ROOM, back);
        assert.equal(read.kind === "decrypted" && read.content.body, "and back");
        assert.equal(read.kind === "decrypted" && read.trust, "unverified");
        // Typed errors cross as they are.
        const bad = await client.prepareRoom("no room", []);
        assert.deepEqual(!bad.ok && [bad.error.code, bad.error.code === "invalid-argument" && bad.error.argument], ["invalid-argument", "roomId"]);
        must(await client.close());
        client.terminate();
    });

    // P7: a slow but healthy network, on a test clock: each request takes 250 ms of it while it is with the
    // client (transport deadline 400 ms, call timeout 600 ms, so three requests in one call add up past it).
    test("a slow network does not stop a healthy crypto side: network time does not count against a call", async () => {
        const clock = new ManualClock();
        const net = new Net();
        const bob = new Party(net, BOB, "BOB1", new WasmCrypto({ binding: b, transport: net.transport(BOB, "BOB1") }));
        await bob.open();
        must(await bob.port.bootstrapCrossSigning());
        must(await bob.port.setRoomEncryption(ROOM, HYBRID));
        let slow = false;
        let requests = 0;
        const base = net.transport(ALICE, "ALICE1");
        const transport: CryptoTransport = {
            async send(r) {
                if (slow) {
                    requests += 1;
                    await clock.advance(250);
                }
                return base.send(r);
            },
        };
        const client = new CryptoWorkerClient({
            spawn: channelSide((t) => new WasmCrypto({ binding: b, transport: t }), { transportTimeoutMs: 400, clock }),
            transport,
            callTimeoutMs: 600,
            clock,
        });
        const alice = new Party(net, ALICE, "ALICE1", client);
        await alice.open();
        must(await client.bootstrapCrossSigning());
        must(await client.setRoomEncryption(ROOM, HYBRID));
        await settle([alice, bob], 1);
        try {
            slow = true;
            const sent = await client.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: { body: "over a slow network" } });
            assert.ok(sent.ok, !sent.ok ? `${sent.error.code}: ${sent.error.message}` : "");
            assert.ok(requests >= 3, `only ${requests} slow requests: the test did not exercise the slow path`);
            assert.ok(clock.now >= 750, "the requests' time added up past the call timeout");
            assert.equal(client.spawned, 1, "the crypto side was replaced");
            slow = false;
            must(await client.close());
        } finally {
            client.terminate();
        }
    });

    // P8: a key upload that outlives the transport deadline (on a test clock); the machine must not get a second one out meanwhile.
    test("at most one key upload on the network, even past the transport deadline", async () => {
        const net = new Net();
        const clock = new ManualClock();
        let inFlight = 0;
        let most = 0;
        let uploads = 0;
        const base = net.transport(ALICE, "ALICE1");
        const transport: CryptoTransport = {
            async send(r) {
                if (r.kind !== "keys-upload") return base.send(r);
                uploads += 1;
                inFlight += 1;
                most = Math.max(most, inFlight);
                // Past the 50 ms deadline: the abort comes, the other flushes run meanwhile.
                await clock.advance(300);
                inFlight -= 1;
                return base.send(r);
            },
        };
        const client = new CryptoWorkerClient({ spawn: channelSide((t) => new WasmCrypto({ binding: b, transport: t }), { transportTimeoutMs: 50, clock }), transport, callTimeoutMs: 10_000, clock });
        try {
            must(await client.open({ userId: ALICE, deviceId: "ALICE1", storeName: null, passphrase: null }));
            await Promise.all([client.flushRequests(), client.flushRequests(), client.flushRequests()]);
            assert.ok(uploads >= 1, "no key upload was made");
            assert.equal(most, 1, `${most} key uploads were on the network at once`);
            must(await client.close());
        } finally {
            // Answers whatever is still waiting and closes the channel, so a failure ends the test here.
            client.terminate();
        }
    });
});

describe("a real trap in a worker thread", () => {
    function workerSide(): SpawnedCryptoSide & { worker: Worker } {
        const worker = new Worker(new URL("./support/node-worker.ts", import.meta.url), { workerData: { pkg: bindingDir() } });
        type L = (e: { readonly data: unknown }) => void;
        const wrapped = new Map<L, (d: unknown) => void>();
        return {
            worker,
            endpoint: {
                postMessage: (m) => worker.postMessage(m),
                addEventListener: (_t, l) => {
                    const f = (data: unknown) => l({ data });
                    wrapped.set(l, f);
                    worker.on("message", f);
                },
                removeEventListener: (_t, l) => {
                    const f = wrapped.get(l);
                    if (f) worker.off("message", f);
                },
            },
            terminate: () => void worker.terminate(),
        };
    }

    test("the module stops: every call answers module-stopped; recreate() starts a new worker and opens the store there", async () => {
        const net = new Net();
        const sides: (SpawnedCryptoSide & { worker: Worker })[] = [];
        // Each worker's exit, listened for from its start: recreate() terminates the first one mid-test.
        const exits: Promise<unknown>[] = [];
        const client = new CryptoWorkerClient({
            spawn: () => {
                const s = workerSide();
                sides.push(s);
                exits.push(once(s.worker, "exit"));
                return s;
            },
            transport: net.transport(ALICE, "ALICE1"),
        });
        const alice = new Party(net, ALICE, "ALICE1", client);
        await alice.open();
        must(await client.bootstrapCrossSigning());
        must(await client.setRoomEncryption(ROOM, HYBRID));

        const first = sides[0] as SpawnedCryptoSide & { worker: Worker };
        const trapped = new Promise<{ healthy: boolean }>((resolve) => first.worker.on("message", (m: { t?: string; healthy: boolean }) => m.t === "test-trapped" && resolve(m)));
        first.worker.postMessage({ t: "test-trap" });
        assert.equal((await trapped).healthy, false, "the module reports itself stopped");

        for (const r of [await client.flushRequests(), await client.prekeyHealth(), await client.encryptRoomEvent({ roomId: ROOM, members: [ALICE], type: "m.room.message", content: { body: "x" } })]) {
            assert.equal(!r.ok && r.error.code, "module-stopped");
        }
        const health = must(await client.health());
        assert.ok(health.moduleStopped && health.restartRealm);

        const reopened = must(await client.recreate());
        assert.equal(client.spawned, 2, "a new worker");
        assert.equal(reopened.userId, ALICE);
        // In Node the store is in memory, so the new worker starts afresh: it works, but continuing from the
        // store (IndexedDB, with a passphrase) is run in Chrome (test/chrome/).
        must(await client.flushRequests());
        must(await client.close());
        client.terminate();
        await Promise.all(exits);
    });
});
