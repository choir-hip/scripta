// FakeCrypto: the test double for the chat client. Its guards, its labelled
// non-ciphertext, and the contract it shares with the real port (it is the
// real driver over a fake core): trust states, replays, unsupported rooms,
// identity changes blocking until acknowledged, emoji verification, a
// stopped module and `recreate()`. The contract runs twice: on the port in
// place, and over a channel that carries every message as JSON text (a
// native bridge), where any value JSON would change fails the test.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import type { CryptoPort } from "../src/port.ts";
import { FAKE_ROOM_ALGORITHM, FakeCrypto, NOT_ENCRYPTED_FIELD, resetFakeStores, testTransport } from "../src/testing/index.ts";
import { HYBRID_ROOM_ALGORITHM } from "../src/driver.ts";
import { memoryStorageFactory } from "../src/storage.ts";
import { CryptoWorkerClient } from "../src/worker-protocol/index.ts";
import { jsonSide } from "./support/json-channel.ts";
import { Net } from "./support/net.ts";
import { must, Party, settle, until } from "./support/parties.ts";

const ALICE = "@alice:a.test";
const BOB = "@bob:b.test";
const ROOM = "!room:a.test";

type Via = "in place" | "over JSON";
/** Values JSON would have changed, from every channel of the current test. */
const violations: string[] = [];

/** A fake port, in place or behind a JSON channel; `fake()` reaches the FakeCrypto itself (for its controls). */
function makePort(transport: ReturnType<Net["transport"]>, via: Via): { port: CryptoPort; fake: () => FakeCrypto } {
    const t = testTransport(transport);
    if (via === "in place") {
        const port = new FakeCrypto({ transport: t });
        return { port, fake: () => port };
    }
    let side: FakeCrypto | null = null;
    const port = new CryptoWorkerClient({ spawn: jsonSide((inner) => (side = new FakeCrypto({ transport: testTransport(inner) })), violations), transport: t });
    return { port, fake: () => side as unknown as FakeCrypto };
}

function fake(net: Net, user: string, device: string, via: Via): Party {
    return new Party(net, user, device, makePort(net.transport(user, device), via).port);
}

async function two(via: Via, net = new Net()): Promise<[Party, Party, Net]> {
    const a = fake(net, ALICE, "ALICE1", via);
    const b = fake(net, BOB, "BOB1", via);
    for (const p of [a, b]) {
        await p.open();
        assert.equal(must(await p.port.bootstrapCrossSigning()).status, "ready");
        must(await p.port.setRoomEncryption(ROOM, { algorithm: FAKE_ROOM_ALGORITHM }));
    }
    await settle([a, b], 1);
    return [a, b, net];
}

describe("guards", () => {
    const entry = fileURLToPath(new URL("../src/testing/index.ts", import.meta.url));
    const main = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const construct = `new FakeCrypto({ transport: testTransport({ send: async () => ({ ok: true, body: "{}" }) }) })`;
    const run = (script: string, env: Record<string, string> = {}) =>
        spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, NODE_ENV: "test", ...env }, encoding: "utf8" });

    test("refuses to construct when NODE_ENV is production", () => {
        const r = run(`import { FakeCrypto, testTransport } from ${JSON.stringify(entry)}; try { ${construct}; console.log("constructed"); } catch (e) { console.log("refused:", e.message); }`, { NODE_ENV: "production" });
        assert.match(r.stdout, /refused: FakeCrypto is a test double/);
    });

    test("refuses to construct after forbidTestDoubles()", () => {
        const r = run(
            `import { forbidTestDoubles } from ${JSON.stringify(main)}; import { FakeCrypto, testTransport } from ${JSON.stringify(entry)}; ${construct}; console.log("before: constructed"); forbidTestDoubles(); try { ${construct}; console.log("after: constructed"); } catch (e) { console.log("after: refused"); }`,
        );
        assert.match(r.stdout, /before: constructed/);
        assert.match(r.stdout, /after: refused/);
    });

    test("refuses a transport not marked as a test transport", () => {
        assert.throws(() => new FakeCrypto({ transport: { send: async () => ({ ok: true, body: "{}" }) } }), /testTransport/);
    });

    test("refuses a transport that forges the old registry-wide mark (only testTransport() marks one)", () => {
        const forged = { send: async () => ({ ok: true as const, body: "{}" }) };
        Object.defineProperty(forged, Symbol.for("chat-crypto.test-transport"), { value: true });
        assert.throws(() => new FakeCrypto({ transport: forged }), /testTransport/);
        // Control: the same object, marked by the factory, is accepted.
        assert.ok(new FakeCrypto({ transport: testTransport(forged) }));
    });

    test("writes only its own algorithm names, never the hybrid build's", () => {
        assert.notEqual(FAKE_ROOM_ALGORITHM, HYBRID_ROOM_ALGORITHM);
        assert.match(FAKE_ROOM_ALGORITHM, /test-double\.not-encrypted/);
    });

    // A browser bundle as a production build makes it (NODE_ENV inlined), run where there is no `process` at all.
    const bundled = async (nodeEnv: string): Promise<{ result: string; text: string }> => {
        const out = await build({
            stdin: {
                contents: `import { FakeCrypto, testTransport } from ${JSON.stringify(entry)};
                    try { ${construct}; globalThis.result = "constructed"; } catch (e) { globalThis.result = "refused"; }`,
                resolveDir: fileURLToPath(new URL(".", import.meta.url)),
                loader: "ts",
            },
            bundle: true,
            platform: "browser",
            format: "iife",
            target: "es2017",
            minify: true,
            write: false,
            logLevel: "silent",
            define: { "process.env.NODE_ENV": JSON.stringify(nodeEnv) },
        });
        const text = out.outputFiles[0]?.text ?? "";
        // What a browser has, and no `process`.
        const context: Record<string, unknown> = { TextEncoder, TextDecoder, crypto, atob, btoa, setTimeout, clearTimeout, queueMicrotask };
        runInNewContext(text, context);
        return { result: String(context.result), text };
    };
    test("refuses in a production browser bundle (NODE_ENV inlined, no process at run time)", async () => {
        const production = await bundled("production");
        assert.equal(production.result, "refused");
        assert.doesNotMatch(production.text, /process\.env/, "the bundle still reads process.env at run time");
    });
    test("fails without it: a development bundle constructs (the check above is what refuses)", async () => {
        assert.equal((await bundled("development")).result, "constructed");
    });
});

for (const via of ["in place", "over JSON"] as const) describe(`the contract (${via})`, () => {
    afterEach(() => {
        assert.deepEqual(violations.splice(0), [], "values JSON would have changed crossed the channel");
    });

    test("its ciphertext is labelled as not encrypted, and the room event round-trips with trust", async () => {
        const [alice, bob] = await two(via);
        const event = await alice.send(ROOM, [ALICE, BOB], "hi", "$1");
        const content = event.content as Record<string, unknown>;
        assert.equal(content.algorithm, FAKE_ROOM_ALGORITHM);
        assert.ok(NOT_ENCRYPTED_FIELD in content, "the plaintext sits in a field that says it is not encrypted");
        await bob.catchUp();
        const read = await bob.read(ROOM, event);
        assert.equal(read.kind === "decrypted" && read.content.body, "hi");
        assert.equal(read.kind === "decrypted" && read.trust, "unverified");
    });

    test("health carries the count of signatures not sent (a number, through the channel)", async () => {
        const [alice] = await two(via);
        const h = must(await alice.port.health());
        assert.equal(h.discardedSignatures, 0);
    });

    test("replays, spoofed senders and unsupported rooms are refused as by the real port", async () => {
        const [alice, bob] = await two(via);
        const event = await alice.send(ROOM, [ALICE, BOB], "once", "$o");
        await bob.catchUp();
        await bob.body(ROOM, event);
        assert.equal((await bob.read(ROOM, { ...event, event_id: "$copy" })).kind, "replay");
        const spoof = await bob.read(ROOM, { ...event, event_id: "$s", sender: "@mallory:m.test" });
        assert.equal(spoof.kind === "undecryptable" && spoof.reason, "sender-mismatch");
        assert.equal(must(await alice.port.setRoomEncryption("!old:a.test", { algorithm: "m.megolm.v1.aes-sha2" })).status, "unsupported");
        const r = await alice.port.encryptRoomEvent({ roomId: "!old:a.test", members: [ALICE], type: "m.room.message", content: {} });
        assert.equal(!r.ok && r.error.code, "room-unsupported");
    });

    test("verification by emoji, then a changed identity blocks sending until acknowledged", async () => {
        const net = new Net();
        const [alice, bob] = await two(via, net);
        const hello = await bob.send(ROOM, [ALICE, BOB], "hello", "$h");
        await alice.catchUp();
        await alice.body(ROOM, hello);
        must(await alice.port.prepareRoom(ROOM, [ALICE, BOB]));
        await bob.catchUp();
        const flow = must(await alice.port.startVerification(BOB, "BOB1")).flowId;
        await until([bob], "incoming", () => bob.verificationEvents().some((s) => s.flowId === flow));
        must(await bob.port.acceptVerification(flow));
        await until([alice], "ready", async () => must(await alice.port.verification(flow)).phase === "ready");
        must(await alice.port.startSas(flow));
        await until([bob], "sas", async () => must(await bob.port.verification(flow)).phase === "sas-incoming");
        must(await bob.port.acceptSas(flow));
        await until([alice], "emoji", async () => must(await alice.port.verification(flow)).phase === "emoji");
        assert.deepEqual(must(await alice.port.verification(flow)).emoji, must(await bob.port.verification(flow)).emoji);
        must(await alice.port.confirmSas(flow));
        must(await bob.port.confirmSas(flow));
        await until([alice, bob], "done", async () => must(await alice.port.verification(flow)).phase === "done");
        assert.equal(must(await alice.port.identityState(BOB)).kind, "verified");

        // Bob's identity replaced on the server (an identity reset elsewhere): the homeserver asks for
        // interactive auth, the app's backend approves it, and the upload is sent again with the session.
        const replacement = {
            master_key: { user_id: BOB, usage: ["master"], keys: { "ed25519:NEW": "NEW" } },
            self_signing_key: { user_id: BOB, usage: ["self_signing"], keys: { "ed25519:NEWSSK": "NEWSSK" } },
            user_signing_key: { user_id: BOB, usage: ["user_signing"], keys: { "ed25519:NEWUSK": "NEWUSK" } },
        };
        const challenge = (() => {
            try {
                net.hs.answer("signing-keys-upload", BOB, "BOB2", replacement);
            } catch (e) {
                return e as { status?: number; body?: { session?: string } };
            }
            return null;
        })();
        assert.equal(challenge?.status, 401, "replacing an identity needs interactive auth");
        const session = challenge?.body?.session as string;
        assert.ok(net.hs.approveReset(BOB, session));
        net.hs.answer("signing-keys-upload", BOB, "BOB2", { ...replacement, auth: { session } });
        await settle([alice], 2);
        const state = must(await alice.port.identityState(BOB));
        assert.deepEqual([state.kind, state.kind === "changed" && state.was], ["changed", "verified"]);
        const blocked = await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: {} });
        assert.equal(!blocked.ok && blocked.error.code, "identity-needs-acknowledgement");
        assert.equal(must(await alice.port.acknowledgeIdentityChange(BOB)).action, "withdrawn");
        must(await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB], type: "m.room.message", content: {} }));
    });

    test("a failed sync is fed again; a stopped module is dead until recreate(), which continues from the store", async () => {
        const net = new Net();
        const { port, fake: inner } = makePort(net.transport(ALICE, "ALICE1"), via);
        must(await port.open({ userId: ALICE, deviceId: "ALICE1", storeName: "fake-alice", passphrase: "p" }));
        must(await port.bootstrapCrossSigning());
        inner().controls.failSyncs = 1;
        const input = net.sync(ALICE, "ALICE1");
        const failed = await port.receiveSync(input);
        assert.equal(!failed.ok && failed.error.code, "sync-failed");
        must(await port.receiveSync(input));

        inner().controls.stop("a trap (test)");
        const stopped = await port.flushRequests();
        assert.deepEqual(!stopped.ok && [stopped.error.code, stopped.error.code === "module-stopped" && stopped.error.restartRealm], ["module-stopped", false]);
        must(await port.recreate());
        // The fake store kept the identity: still ready.
        assert.equal(must(await port.crossSigningStatus()).status, "ready");
        must(await port.close());
        resetFakeStores();
    });

    test("refuseUsers refuses prepareRoom and encryptRoomEvent before any request, allows userDevices and identityState, and discardRoomKey rotates the outbound session", async () => {
        const net = new Net();
        const AGENT = "@a22222222222222222222:a.test";
        const isAgent = (u: string) => /^@a[a-z2-7]{20}:/.test(u);
        const alicePort = via === "in place"
            ? new FakeCrypto({ transport: testTransport(net.transport(ALICE, "ALICE1")), refuseUsers: isAgent })
            : new CryptoWorkerClient({
                  spawn: jsonSide((inner) => new FakeCrypto({ transport: testTransport(inner), refuseUsers: isAgent }), violations),
                  transport: testTransport(net.transport(ALICE, "ALICE1")),
              });
        const alice = new Party(net, ALICE, "ALICE1", alicePort);
        const bob = fake(net, BOB, "BOB1", via);
        const carol = fake(net, "@carol:c.test", "CAROL1", via);
        for (const p of [alice, bob, carol]) {
            await p.open();
            assert.equal(must(await p.port.bootstrapCrossSigning()).status, "ready");
            must(await p.port.setRoomEncryption(ROOM, { algorithm: FAKE_ROOM_ALGORITHM }));
        }
        await settle([alice, bob, carol], 1);

        const sentBefore = net.sentBy(ALICE, "ALICE1").length;
        const prep = await alice.port.prepareRoom(ROOM, [ALICE, BOB, AGENT]);
        assert.equal(!prep.ok && prep.error.code, "recipient-refused");
        if (!prep.ok) assert.ok(!prep.error.message.includes(AGENT));
        const enc = await alice.port.encryptRoomEvent({ roomId: ROOM, members: [ALICE, BOB, AGENT], type: "m.room.message", content: { body: "x" } });
        assert.equal(!enc.ok && enc.error.code, "recipient-refused");
        if (!enc.ok) assert.ok(!enc.error.message.includes(AGENT));
        assert.equal(net.sentBy(ALICE, "ALICE1").length, sentBefore, "zero requests sent on refused call");

        // Inspection remains allowed for refused users.
        assert.equal((await alice.port.userDevices(AGENT)).ok, true);
        assert.equal((await alice.port.identityState(AGENT)).ok, true);

        // discardRoomKey forces a new outbound session and excludes removed members.
        const first = await alice.send(ROOM, [ALICE, BOB, carol.user], "first", "$f1");
        await settle([bob, carol], 2);
        assert.equal(await bob.body(ROOM, first), "first");
        assert.equal(await carol.body(ROOM, first), "first");

        must(await alice.port.discardRoomKey(ROOM));
        const second = await alice.send(ROOM, [ALICE, BOB], "second", "$f2");
        assert.notEqual((second.content as { session_id?: string }).session_id, (first.content as { session_id?: string }).session_id);
        await settle([bob, carol], 2);
        assert.equal(await bob.body(ROOM, second), "second");
        const carolRead = await carol.read(ROOM, second);
        assert.equal(carolRead.kind === "undecryptable" && carolRead.reason, "missing-key");
    });
});

describe("two processes on one store", () => {
    test("a decrypt-only port reads what the main port's keys allow, sends nothing, writes nothing to the driver's storage", async () => {
        const net = new Net();
        const storage = memoryStorageFactory();
        const params = { userId: BOB, deviceId: "BOB1", storeName: "fake-bob-shared", passphrase: "p" };
        const alice = new Party(net, ALICE, "ALICE1", new FakeCrypto({ transport: testTransport(net.transport(ALICE, "ALICE1")) }));
        const main = new FakeCrypto({ transport: testTransport(net.transport(BOB, "BOB1")), storage });
        const bob = new Party(net, BOB, "BOB1", main);
        await alice.open();
        must(await main.open(params));
        for (const p of [alice, bob]) {
            must(await p.port.bootstrapCrossSigning());
            must(await p.port.setRoomEncryption(ROOM, { algorithm: FAKE_ROOM_ALGORITHM }));
        }
        await settle([alice, bob], 1);
        const seen = await alice.send(ROOM, [ALICE, BOB], "read by the main process", "$seen");
        await bob.catchUp();
        assert.equal(await bob.body(ROOM, seen), "read by the main process");
        const unseen = await alice.send(ROOM, [ALICE, BOB], "first read by the extension", "$unseen");
        await bob.catchUp();

        // The second process: a notification extension on the same store.
        const sent: unknown[] = [];
        const reader = new FakeCrypto({ transport: testTransport({ send: async (r) => (sent.push(r), { ok: true, body: "{}" }) }), storage });
        assert.equal(must(await reader.open({ ...params, mode: "decrypt-only" })).mode, "decrypt-only");
        const store = storage.stores.get("fake-bob-shared");
        const before = JSON.stringify([...(store?.data ?? [])]);
        const a = must(await reader.decryptRoomEvent({ roomId: ROOM, event: seen }));
        assert.deepEqual([a.kind, a.kind === "decrypted" && a.replayCheck], ["decrypted", "same"]);
        const b = must(await reader.decryptRoomEvent({ roomId: ROOM, event: unseen }));
        assert.deepEqual([b.kind, b.kind === "decrypted" && b.replayCheck, b.kind === "decrypted" && b.content.body], ["decrypted", "not-recorded", "first read by the extension"]);
        for (const r of [await reader.receiveSync(net.sync(BOB, "BOB1")), await reader.flushRequests(), await reader.prepareRoom(ROOM, [ALICE]), await reader.startVerification(ALICE, "ALICE1")]) {
            assert.equal(!r.ok && r.error.code, "read-only");
        }
        assert.deepEqual(sent, []);
        assert.equal(JSON.stringify([...(store?.data ?? [])]), before, "the decrypt-only port wrote");
        // The main process records it when it reads it.
        const recorded = await bob.read(ROOM, unseen);
        assert.equal(recorded.kind === "decrypted" && recorded.replayCheck, "recorded");
        must(await reader.close());
        must(await main.close());
        resetFakeStores();
    });
});
