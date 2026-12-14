// Integration tests for `NativeCrypto` (`NativeCore` + durable SQLite
// `NativeDriverStorage` over the `hybrid-crypto-host` JSON-RPC sidecar)
// against the in-memory homeserver (`packages/matrix-crypto/test-support/homeserver.mjs`).

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { HYBRID_ROOM_ALGORITHM } from "../src/driver.ts";
import { CoreError } from "../src/core.ts";
import { HostSession, NativeCore, NativeCrypto, NativeDriverStorage, resolveStoreDir } from "../src/native/index.ts";
import { Net } from "./support/net.ts";
import { must, Party, settle } from "./support/parties.ts";

const ALICE = "@p00000000000000000001:home.test";
const BOB = "@p00000000000000000002:home.test";
const AGENT = "@aaaaaaaaaaaaaaaaaaaa2:home.test";
const ROOM = "!native1:home.test";

let hostBinary = "";
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function resolveTestHostBinary(): string {
    if (process.env.HYBRID_CRYPTO_HOST_BIN && existsSync(process.env.HYBRID_CRYPTO_HOST_BIN)) {
        return process.env.HYBRID_CRYPTO_HOST_BIN;
    }
    const libSh = fileURLToPath(new URL("../../matrix-crypto/lib.sh", import.meta.url));
    const res = spawnSync("bash", ["-c", '. "$1" >/dev/null && printf %s "$build_root"', "_", libSh], {
        encoding: "utf8",
    });
    const buildRoot = res.stdout.trim();
    assert.ok(buildRoot, "failed to resolve shared cargo build root from matrix-crypto/lib.sh");
    for (const profile of ["debug", "release"]) {
        const candidate = join(buildRoot, profile, "hybrid-crypto-host");
        if (existsSync(candidate)) return candidate;
    }
    assert.fail(`hybrid-crypto-host binary missing under ${buildRoot}/{debug,release}; run native-host/build.sh`);
}

function makeNativeParty(
    net: Net,
    user: string,
    device: string,
    storeRoot: string,
    refuseUsers?: (u: string) => boolean,
): Party {
    const port = new NativeCrypto({
        transport: net.transport(user, device),
        storeRoot,
        hostBinaryPath: hostBinary,
        refuseUsers,
    });
    return new Party(net, user, device, port);
}

async function openNative(
    party: Party,
    storeName: string,
    passphrase: string,
    refuseUsers?: { readonly localpartPattern?: string | null; readonly userIds?: readonly string[] | null },
): Promise<void> {
    must(
        await party.port.open({
            userId: party.user,
            deviceId: party.device,
            storeName,
            passphrase,
            refuseUsers,
        }),
        `${party.device} open`,
    );
}

before(() => {
    hostBinary = resolveTestHostBinary();
});

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
    }
});

describe("NativeCrypto over real hybrid-crypto-host and SQLite", () => {
    test("full CryptoDriver lifecycle, session rotation via discardRoomKey, and refuseUsers fail-closed", async () => {
        const net = new Net();
        const rootA = makeTempDir("chat-crypto-native-a-");
        const rootB = makeTempDir("chat-crypto-native-b-");

        const alice = makeNativeParty(net, ALICE, "ALICE1", rootA, (u) => /^@a[a-z2-7]{20}:/.test(u));
        const bob = makeNativeParty(net, BOB, "BOB1", rootB);

        try {
            await openNative(alice, "alice-store", "alice-pass-12345");
            await openNative(bob, "bob-store", "bob-pass-12345");

            const bootA = must(await alice.port.bootstrapCrossSigning(), "alice bootstrap");
            assert.equal(bootA.status, "ready");
            assert.equal(bootA.heldIdentity, "accepted");

            const bootB = must(await bob.port.bootstrapCrossSigning(), "bob bootstrap");
            assert.equal(bootB.status, "ready");
            assert.equal(bootB.heldIdentity, "accepted");

            await settle([alice, bob], 1);

            must(await alice.port.setRoomEncryption(ROOM, { algorithm: HYBRID_ROOM_ALGORITHM }));
            must(await bob.port.setRoomEncryption(ROOM, { algorithm: HYBRID_ROOM_ALGORITHM }));

            // Exchange hybrid encrypted messages both ways
            const ev1 = await alice.send(ROOM, [ALICE, BOB], "hello from native sqlite", "$n1");
            await bob.catchUp();
            const dec1 = await bob.read(ROOM, ev1);
            assert.equal(dec1.kind, "decrypted");
            if (dec1.kind === "decrypted") {
                assert.equal(dec1.content.body, "hello from native sqlite");
                assert.equal(dec1.trust, "unverified");
                assert.equal(dec1.messageIndex, 0);
            }

            const ev2 = await bob.send(ROOM, [ALICE, BOB], "reply from native bob", "$n2");
            await alice.catchUp();
            assert.equal(await alice.body(ROOM, ev2), "reply from native bob");

            // discardRoomKey rotates outbound session on next encrypt
            must(await alice.port.discardRoomKey(ROOM));
            const ev3 = await alice.send(ROOM, [ALICE, BOB], "rotated session message", "$n3");
            await bob.catchUp();
            const dec3 = await bob.read(ROOM, ev3);
            assert.equal(dec3.kind, "decrypted");
            if (dec3.kind === "decrypted" && dec1.kind === "decrypted") {
                assert.notEqual(dec3.sessionId, dec1.sessionId);
                assert.equal(dec3.messageIndex, 0);
                assert.equal(dec3.content.body, "rotated session message");
            }

            // refuseUsers fails closed BEFORE any key claim or share request is sent
            const beforeSent = net.sentBy(ALICE, "ALICE1").length;
            const prepRefused = await alice.port.prepareRoom(ROOM, [ALICE, AGENT]);
            assert.equal(prepRefused.ok, false);
            if (!prepRefused.ok) assert.equal(prepRefused.error.code, "recipient-refused");

            const encRefused = await alice.port.encryptRoomEvent({
                roomId: ROOM,
                members: [ALICE, AGENT],
                type: "m.room.message",
                content: { msgtype: "m.text", body: "never sent" },
            });
            assert.equal(encRefused.ok, false);
            if (!encRefused.ok) assert.equal(encRefused.error.code, "recipient-refused");
            assert.equal(
                net.sentBy(ALICE, "ALICE1").length,
                beforeSent,
                "zero transport requests emitted on refused recipients",
            );
        } finally {
            await alice.port.close();
            await bob.port.close();
        }
    });

    test("crash and restart preserves outbound messageIndex (no replay) and durable DriverStorage state", async () => {
        const net = new Net();
        const rootA = makeTempDir("chat-crypto-crash-a-");
        const rootB = makeTempDir("chat-crypto-crash-b-");
        const storeNameA = "agent-principal-1";
        const passA = "agent-secret-passphrase-1";

        const agent1 = makeNativeParty(net, AGENT, "AG1", rootA);
        const bob = makeNativeParty(net, BOB, "BOB1", rootB);

        try {
            await openNative(agent1, storeNameA, passA);
            await openNative(bob, "bob-store", "bob-pass-1");

            must(await agent1.port.bootstrapCrossSigning());
            must(await bob.port.bootstrapCrossSigning());
            await settle([agent1, bob], 1);

            must(await agent1.port.setRoomEncryption(ROOM, { algorithm: HYBRID_ROOM_ALGORITHM }));
            must(await bob.port.setRoomEncryption(ROOM, { algorithm: HYBRID_ROOM_ALGORITHM }));

            // Deliver message index 0
            const enc0 = must(
                await agent1.port.encryptRoomEvent({
                    roomId: ROOM,
                    members: [BOB],
                    type: "x.artifact.embed",
                    content: { v: 1, n: 0 },
                }),
            );
            const ev0 = {
                room_id: ROOM,
                event_id: "$msg0",
                sender: AGENT,
                origin_server_ts: 1_700_000_000_000,
                type: "m.room.encrypted",
                content: enc0.content,
            };

            // Sync agent1 once more so Bob's identity & sync:position are persisted in DriverStorage
            await agent1.sync();
            const expectedIdentityBefore = must(await agent1.port.identityState(BOB));
            assert.equal(expectedIdentityBefore.kind, "pinned");

            // Simulate abrupt sidecar crash (kill underlying child process) and verify close cleans up
            const storageInternal = (agent1.port as unknown as { storage: { raw: { session: HostSession } } }).storage;
            const hostSession = storageInternal?.raw?.session;
            assert.ok(hostSession, "expected HostSession behind NativeDriverStorage");
            const childProc = (hostSession as unknown as { child: { kill(sig: string): void } }).child;
            childProc.kill("SIGKILL");

            // Calling into crashed process fails with module-stopped
            const crashedCall = await agent1.port.crossSigningStatus();
            assert.equal(crashedCall.ok, false);
            if (!crashedCall.ok) assert.equal(crashedCall.error.code, "module-stopped");
            await agent1.port.close();

            // Spawn a brand-new NativeCrypto instance on the SAME SQLite store directory
            const agent2 = makeNativeParty(net, AGENT, "AG1", rootA);
            try {
                await openNative(agent2, storeNameA, passA);

                // Verify DriverStorage state survived restart:
                // 1) identity:own survived (crossSigningStatus is ready + heldIdentity accepted)
                const csAfter = must(await agent2.port.crossSigningStatus());
                assert.equal(csAfter.status, "ready");
                assert.equal(csAfter.heldIdentity, "accepted");

                // 2) identity:accepted:* survived
                const identityAfter = must(await agent2.port.identityState(BOB));
                assert.deepEqual(identityAfter, expectedIdentityBefore);

                // 3) sync:position survived (stale sync token is rejected with sync-out-of-order)
                const staleSync = await agent2.port.receiveSync({
                    since: "stale-batch-token",
                    nextBatch: "next-batch-token",
                    toDevice: [],
                    deviceLists: { changed: [], left: [] },
                    oneTimeKeyCounts: null,
                    unusedFallbackKeyTypes: null,
                });
                assert.equal(staleSync.ok, false);
                if (!staleSync.ok) assert.equal(staleSync.error.code, "sync-out-of-order");

                // 4) Outbound Megolm index advances to 1 (NO replay of index 0)
                const enc1 = must(
                    await agent2.port.encryptRoomEvent({
                        roomId: ROOM,
                        members: [BOB],
                        type: "x.artifact.embed",
                        content: { v: 1, n: 1 },
                    }),
                );
                const ev1 = {
                    room_id: ROOM,
                    event_id: "$msg1",
                    sender: AGENT,
                    origin_server_ts: 1_700_000_001_000,
                    type: "m.room.encrypted",
                    content: enc1.content,
                };

                await bob.catchUp();
                const dec0 = await bob.read(ROOM, ev0);
                const dec1 = await bob.read(ROOM, ev1);
                assert.equal(dec0.kind, "decrypted");
                assert.equal(dec1.kind, "decrypted");
                if (dec0.kind === "decrypted" && dec1.kind === "decrypted") {
                    assert.equal(dec0.sessionId, dec1.sessionId);
                    assert.equal(dec0.messageIndex, 0);
                    assert.equal(dec1.messageIndex, 1);
                    assert.equal(dec0.content.n, 0);
                    assert.equal(dec1.content.n, 1);
                }
            } finally {
                await agent2.port.close();
            }
        } finally {
            await bob.port.close();
        }
    });

    test("wrong passphrase refusal and single-writer lock contention", async () => {
        const net = new Net();
        const root = makeTempDir("chat-crypto-lock-root-");
        const aliasRoot = makeTempDir("chat-crypto-lock-alias-");
        const storeName = "principal-lock-test";
        const realStoreDirName = `store-${Buffer.from(storeName, "utf8").toString("base64url")}`;
        symlinkSync(join(root, realStoreDirName), join(aliasRoot, realStoreDirName));

        const p1 = new NativeCrypto({
            transport: net.transport(ALICE, "ALICE1"),
            storeRoot: root,
            hostBinaryPath: hostBinary,
        });

        try {
            must(
                await p1.open({
                    userId: ALICE,
                    deviceId: "ALICE1",
                    storeName,
                    passphrase: "correct-passphrase-1",
                }),
            );
            must(await p1.bootstrapCrossSigning());

            // Same-process second opener with the same storeName fails with store-in-use
            const pSameProcess = new NativeCrypto({
                transport: net.transport(ALICE, "ALICE1"),
                storeRoot: root,
                hostBinaryPath: hostBinary,
            });
            const sameProcRes = await pSameProcess.open({
                userId: ALICE,
                deviceId: "ALICE1",
                storeName,
                passphrase: "correct-passphrase-1",
            });
            assert.equal(sameProcRes.ok, false);
            if (!sameProcRes.ok) {
                assert.equal(sameProcRes.error.code, "store-in-use");
            }

            // Cross-process second opener targeting the same directory (via a symlinked storeRoot
            // in a separate Node process) hits the native SQLite writer lock -> store-unavailable
            const nativeEntryUrl = new URL("../src/native/index.ts", import.meta.url).href;
            const crossProcRes = await new Promise<{ ok: boolean; error?: { code?: string } }>((resolve, reject) => {
                const script = `
                    import { NativeCrypto } from ${JSON.stringify(nativeEntryUrl)};
                    const c = new NativeCrypto({
                        transport: { send: async () => ({ ok: true, body: "{}" }) },
                        storeRoot: ${JSON.stringify(aliasRoot)},
                        hostBinaryPath: ${JSON.stringify(hostBinary)},
                    });
                    const res = await c.open({
                        userId: ${JSON.stringify(ALICE)},
                        deviceId: "ALICE1",
                        storeName: ${JSON.stringify(storeName)},
                        passphrase: "correct-passphrase-1",
                    });
                    console.log(JSON.stringify(res));
                    await c.close();
                `;
                execFile(
                    process.execPath,
                    ["--experimental-strip-types", "--input-type=module", "-e", script],
                    { encoding: "utf8" },
                    (err, stdout, stderr) => {
                        if (err) {
                            reject(new Error(`child failed: ${err.message}\n${stderr}`));
                            return;
                        }
                        resolve(JSON.parse(stdout.trim()) as { ok: boolean; error?: { code?: string } });
                    },
                );
            });
            assert.equal(crossProcRes.ok, false);
            assert.equal(crossProcRes.error?.code, "store-unavailable");

            // Close first opener, then attempt wrong passphrase
            must(await p1.close());

            const pWrong = new NativeCrypto({
                transport: net.transport(ALICE, "ALICE1"),
                storeRoot: root,
                hostBinaryPath: hostBinary,
            });
            const wrong = await pWrong.open({
                userId: ALICE,
                deviceId: "ALICE1",
                storeName,
                passphrase: "wrong-passphrase-2",
            });
            assert.equal(wrong.ok, false);
            if (!wrong.ok) {
                assert.equal(wrong.error.code, "wrong-passphrase");
            }

            // Reopening with the right passphrase still succeeds after wrong-passphrase refusal
            const right = await pWrong.open({
                userId: ALICE,
                deviceId: "ALICE1",
                storeName,
                passphrase: "correct-passphrase-1",
            });
            assert.equal(right.ok, true);
            const cs = must(await pWrong.crossSigningStatus());
            assert.equal(cs.status, "ready");
            must(await pWrong.close());

            // Also verify direct NativeCore wrong-passphrase refusal bypassing DriverStorage
            await assert.rejects(
                () =>
                    NativeCore.open(
                        {
                            userId: ALICE,
                            deviceId: "ALICE1",
                            storeName,
                            passphrase: "wrong-direct-passphrase",
                        },
                        { storeRoot: root, hostBinaryPath: hostBinary },
                    ),
                (err: unknown) =>
                    typeof err === "object" &&
                    err !== null &&
                    (err as { code?: unknown }).code === "wrong-passphrase",
            );

            // Destroy removes both databases cleanly
            must(await pWrong.destroy(storeName));
            assert.equal(existsSync(join(root, realStoreDirName)), false);
        } finally {
            await p1.close();
        }
    });

    test("kv_open(readOnly: true) followed by open cannot bypass StoreLock", async () => {
        const net = new Net();
        const root = makeTempDir("chat-crypto-ro-bypass-");
        const storeName = "ro-bypass-principal";
        const storeDir = resolveStoreDir(root, storeName);

        const p1 = new NativeCrypto({
            transport: net.transport(ALICE, "ALICE1"),
            storeRoot: root,
            hostBinaryPath: hostBinary,
        });
        const rogue = HostSession.spawn(hostBinary);

        try {
            must(
                await p1.open({
                    userId: ALICE,
                    deviceId: "ALICE1",
                    storeName,
                    passphrase: "correct-passphrase-1",
                }),
            );

            // Second host opens KV read-only (no StoreLock acquired)
            await rogue.call("kv_open", { storeDir, readOnly: true }, 10_000);

            // Attempting to upgrade/open a read-write machine on the same host MUST NOT bypass StoreLock
            await assert.rejects(
                () =>
                    rogue.call(
                        "open",
                        {
                            storeDir,
                            userId: ALICE,
                            deviceId: "ALICE1",
                            passphrase: "correct-passphrase-1",
                        },
                        10_000,
                    ),
                (err: unknown) => err instanceof CoreError && err.code === "store-unavailable",
            );
        } finally {
            await rogue.shutdown().catch(() => undefined);
            await p1.close();
        }
    });

    test("cross-process destroy fails with store-unavailable while store is open and leaves files intact", async () => {
        const net = new Net();
        const root = makeTempDir("chat-crypto-destroy-lock-");
        const storeName = "destroy-locked-principal";
        const storeDir = resolveStoreDir(root, storeName);

        const p1 = new NativeCrypto({
            transport: net.transport(ALICE, "ALICE1"),
            storeRoot: root,
            hostBinaryPath: hostBinary,
        });

        try {
            must(
                await p1.open({
                    userId: ALICE,
                    deviceId: "ALICE1",
                    storeName,
                    passphrase: "correct-passphrase-1",
                }),
            );
            must(await p1.bootstrapCrossSigning());

            assert.equal(existsSync(join(storeDir, ".writer.lock")), true);
            assert.equal(existsSync(join(storeDir, "driver-kv.sqlite3")), true);
            assert.equal(existsSync(join(storeDir, "matrix-sdk-crypto.sqlite3")), true);

            const nativeEntryUrl = new URL("../src/native/index.ts", import.meta.url).href;
            const childDestroy = await new Promise<{ ok: boolean; error?: { code?: string } }>((resolve, reject) => {
                const script = `
                    import { NativeCrypto } from ${JSON.stringify(nativeEntryUrl)};
                    const c = new NativeCrypto({
                        transport: { send: async () => ({ ok: true, body: "{}" }) },
                        storeRoot: ${JSON.stringify(root)},
                        hostBinaryPath: ${JSON.stringify(hostBinary)},
                    });
                    const res = await c.destroy(${JSON.stringify(storeName)});
                    console.log(JSON.stringify(res));
                    await c.close();
                `;
                execFile(
                    process.execPath,
                    ["--experimental-strip-types", "--input-type=module", "-e", script],
                    { encoding: "utf8" },
                    (err, stdout, stderr) => {
                        if (err) {
                            reject(new Error(`child failed: ${err.message}\n${stderr}`));
                            return;
                        }
                        resolve(JSON.parse(stdout.trim()) as { ok: boolean; error?: { code?: string } });
                    },
                );
            });

            assert.equal(childDestroy.ok, false);
            assert.equal(childDestroy.error?.code, "store-unavailable");

            // Process A's files and lock must remain intact and functional
            assert.equal(existsSync(join(storeDir, ".writer.lock")), true);
            assert.equal(existsSync(join(storeDir, "driver-kv.sqlite3")), true);
            assert.equal(existsSync(join(storeDir, "matrix-sdk-crypto.sqlite3")), true);
            const cs = must(await p1.crossSigningStatus());
            assert.equal(cs.status, "ready");
        } finally {
            await p1.close();
        }
    });

    test("NativeDriverStorage propagates CoreError(module-stopped) directly on get and write", async () => {
        const root = makeTempDir("chat-crypto-kv-stopped-");
        const storeDir = resolveStoreDir(root, "kv-stopped-test");
        const session = HostSession.spawn(hostBinary);
        const storage = await NativeDriverStorage.open(storeDir, session);
        try {
            const childProc = (session as unknown as { child: { kill(sig: string): void } }).child;
            childProc.kill("SIGKILL");

            await assert.rejects(
                () => storage.get("k"),
                (err: unknown) => err instanceof CoreError && err.code === "module-stopped",
            );
            await assert.rejects(
                () => storage.write([["k", "v"]]),
                (err: unknown) => err instanceof CoreError && err.code === "module-stopped",
            );
        } finally {
            await storage.close().catch(() => undefined);
        }
    });
});
