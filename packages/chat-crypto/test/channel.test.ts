// The port over the worker protocol: the whole port across a
// `MessageChannel`, the protocol's refusals, and a real trap in a worker
// thread ending in `recreate()` starting a new worker.

import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { Worker } from "node:worker_threads";
import { PORT_METHODS, type CryptoPort } from "../src/port.ts";
import { FakeCrypto } from "../src/testing/index.ts";
import type { HybridBinding } from "../src/wasm/binding.ts";
import { WasmCrypto } from "../src/wasm/index.ts";
import { CryptoWorkerClient, serveCryptoPort, type Endpoint, type SpawnedCryptoSide } from "../src/worker-protocol/index.ts";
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
function channelSide(makePort: Parameters<typeof serveCryptoPort>[1]): () => SpawnedCryptoSide {
    return () => {
        const { port1, port2 } = new MessageChannel();
        const served = serveCryptoPort(port1 as unknown as Endpoint, makePort);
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

    test("every method of the port is carried (FakeCrypto on the other side)", async () => {
        const calls: string[] = [];
        const client = new CryptoWorkerClient({
            spawn: channelSide((transport) => {
                const port = new FakeCrypto({ transport });
                return new Proxy(port, {
                    get(target, name, receiver) {
                        const value = Reflect.get(target, name, receiver) as unknown;
                        if (typeof name === "string" && typeof value === "function" && (PORT_METHODS as readonly string[]).includes(name)) calls.push(name);
                        return typeof value === "function" ? value.bind(target) : value;
                    },
                }) as CryptoPort;
            }),
            transport: { send: async () => ({ ok: true, body: "{}" }) },
        });
        for (const method of PORT_METHODS) {
            const fn = client[method] as (...args: unknown[]) => Promise<unknown>;
            const r = (await fn.call(client, ...(method === "open" ? [{ userId: ALICE, deviceId: "A", storeName: null, passphrase: null }] : []))) as { ok: boolean };
            assert.equal(typeof r.ok, "boolean", `${method} answered a Result`);
        }
        assert.deepEqual(calls, [...PORT_METHODS]);
        client.terminate();
    });

    test("malformed messages are refused, not thrown", async () => {
        const { port1, port2 } = new MessageChannel();
        serveCryptoPort(port1 as unknown as Endpoint, (transport) => new FakeCrypto({ transport }));
        const answers: unknown[] = [];
        port2.onmessage = (e) => answers.push(e.data);
        port2.postMessage({ v: 1, t: "call", id: 1, method: "constructor", args: [] });
        port2.postMessage({ v: 1, t: "call", id: 2, method: "health", args: "no" });
        port2.postMessage({ v: 2, t: "call", id: 3, method: "health", args: [] });
        port2.postMessage({ v: 1, t: "call", id: 4, method: "health", args: [] });
        await new Promise((r) => setTimeout(r, 50));
        const results = answers.filter((a): a is { t: string; id: number; result: { ok: boolean; error?: { code: string } } } => (a as { t: string }).t === "result");
        assert.deepEqual(
            results.map((r) => [r.id, r.result.ok, r.result.error?.code]),
            [
                [1, false, "invalid-argument"],
                [2, false, "invalid-argument"],
                [4, true, undefined],
            ],
        );
        port1.close();
        port2.close();
    });

    test("a call with no answer counts as a stopped crypto side; recreate() starts a new one and opens it again", async () => {
        let spawned = 0;
        let mute = false;
        const side = (): SpawnedCryptoSide => {
            spawned += 1;
            const { port1, port2 } = new MessageChannel();
            const first = spawned === 1;
            // The first side goes silent when told (a worker hung in a call); the second answers.
            const end: Endpoint = {
                postMessage: (m) => (first && mute ? undefined : port1.postMessage(m)),
                addEventListener: (t, l) => port1.addEventListener(t, l as (e: MessageEvent) => void),
                removeEventListener: (t, l) => port1.removeEventListener(t, l as (e: MessageEvent) => void),
                start: () => port1.start(),
            };
            serveCryptoPort(end, (transport) => new FakeCrypto({ transport }));
            return { endpoint: port2 as unknown as Endpoint, terminate: () => (port1.close(), port2.close()) };
        };
        const client = new CryptoWorkerClient({ spawn: side, transport: { send: async () => ({ ok: true, body: "{}" }) }, callTimeoutMs: 100 });
        must(await client.open({ userId: ALICE, deviceId: "A", storeName: null, passphrase: null }));
        mute = true;
        const r = await client.flushRequests();
        assert.deepEqual(!r.ok && [r.error.code, r.error.code === "module-stopped" && r.error.restartRealm], ["module-stopped", true]);
        const later = await client.health();
        assert.equal(!later.ok && later.error.code, "module-stopped", "nothing is sent to a side that stopped answering");
        const reopened = must(await client.recreate());
        assert.equal(reopened.userId, ALICE);
        assert.equal(spawned, 2);
        must(await client.flushRequests());
        must(await client.close());
        client.terminate();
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
        const client = new CryptoWorkerClient({
            spawn: () => {
                const s = workerSide();
                sides.push(s);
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
        await new Promise((r) => setTimeout(r, 20));
    });
});
