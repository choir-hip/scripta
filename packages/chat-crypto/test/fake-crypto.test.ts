// FakeCrypto: the test double for the chat client. Its guards, its labelled
// non-ciphertext, and the contract it shares with the real port (it is the
// real driver over a fake core): trust states, replays, unsupported rooms,
// identity changes blocking until acknowledged, emoji verification, a
// stopped module and `recreate()`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeCrypto, NOT_ENCRYPTED_FIELD, resetFakeStores } from "../src/testing/index.ts";
import { HYBRID_ROOM_ALGORITHM } from "../src/driver.ts";
import { Net } from "./support/net.ts";
import { must, Party, settle, until } from "./support/parties.ts";

const ALICE = "@alice:a.test";
const BOB = "@bob:b.test";
const ROOM = "!room:a.test";

function fake(net: Net, user: string, device: string): Party {
    return new Party(net, user, device, new FakeCrypto({ transport: net.transport(user, device) }));
}

async function two(net = new Net()): Promise<[Party, Party, Net]> {
    const a = fake(net, ALICE, "ALICE1");
    const b = fake(net, BOB, "BOB1");
    for (const p of [a, b]) {
        await p.open();
        assert.equal(must(await p.port.bootstrapCrossSigning()).status, "ready");
        must(await p.port.setRoomEncryption(ROOM, { algorithm: HYBRID_ROOM_ALGORITHM }));
    }
    await settle([a, b], 1);
    return [a, b, net];
}

describe("guards", () => {
    const entry = fileURLToPath(new URL("../src/testing/index.ts", import.meta.url));
    const main = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const construct = `new FakeCrypto({ transport: { send: async () => ({ ok: true, body: "{}" }) } })`;
    const run = (script: string, env: Record<string, string> = {}) =>
        spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, NODE_ENV: "test", ...env }, encoding: "utf8" });

    test("refuses to construct when NODE_ENV is production", () => {
        const r = run(`import { FakeCrypto } from ${JSON.stringify(entry)}; try { ${construct}; console.log("constructed"); } catch (e) { console.log("refused:", e.message); }`, { NODE_ENV: "production" });
        assert.match(r.stdout, /refused: FakeCrypto is a test double/);
    });

    test("refuses to construct after forbidTestDoubles()", () => {
        const r = run(
            `import { forbidTestDoubles } from ${JSON.stringify(main)}; import { FakeCrypto } from ${JSON.stringify(entry)}; ${construct}; console.log("before: constructed"); forbidTestDoubles(); try { ${construct}; console.log("after: constructed"); } catch (e) { console.log("after: refused"); }`,
        );
        assert.match(r.stdout, /before: constructed/);
        assert.match(r.stdout, /after: refused/);
    });
});

describe("the contract", () => {
    test("its ciphertext is labelled as not encrypted, and the room event round-trips with trust", async () => {
        const [alice, bob] = await two();
        const event = await alice.send(ROOM, [ALICE, BOB], "hi", "$1");
        const content = event.content as Record<string, unknown>;
        assert.equal(content.algorithm, HYBRID_ROOM_ALGORITHM);
        assert.ok(NOT_ENCRYPTED_FIELD in content, "the plaintext sits in a field that says it is not encrypted");
        await bob.catchUp();
        const read = await bob.read(ROOM, event);
        assert.equal(read.kind === "decrypted" && read.content.body, "hi");
        assert.equal(read.kind === "decrypted" && read.trust, "unverified");
    });

    test("replays, spoofed senders and unsupported rooms are refused as by the real port", async () => {
        const [alice, bob] = await two();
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
        const [alice, bob] = await two(net);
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

        // Bob's identity replaced on the server (an identity reset elsewhere).
        net.hs.answer("signing-keys-upload", BOB, "BOB2", {
            master_key: { user_id: BOB, usage: ["master"], keys: { "ed25519:NEW": "NEW" } },
            self_signing_key: { user_id: BOB, usage: ["self_signing"], keys: { "ed25519:NEWSSK": "NEWSSK" } },
            user_signing_key: { user_id: BOB, usage: ["user_signing"], keys: { "ed25519:NEWUSK": "NEWUSK" } },
        });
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
        const port = new FakeCrypto({ transport: net.transport(ALICE, "ALICE1") });
        must(await port.open({ userId: ALICE, deviceId: "ALICE1", storeName: "fake-alice", passphrase: "p" }));
        must(await port.bootstrapCrossSigning());
        port.controls.failSyncs = 1;
        const input = net.sync(ALICE, "ALICE1");
        const failed = await port.receiveSync(input);
        assert.equal(!failed.ok && failed.error.code, "sync-failed");
        must(await port.receiveSync(input));

        port.controls.stop("a trap (test)");
        const stopped = await port.flushRequests();
        assert.deepEqual(!stopped.ok && [stopped.error.code, stopped.error.code === "module-stopped" && stopped.error.restartRealm], ["module-stopped", false]);
        must(await port.recreate());
        // The fake store kept the identity: still ready.
        assert.equal(must(await port.crossSigningStatus()).status, "ready");
        must(await port.close());
        resetFakeStores();
    });
});
