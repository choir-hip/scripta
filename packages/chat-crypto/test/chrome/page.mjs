// The Chrome test's page (run.mjs drives it). Alice and Bob, each a
// CryptoWorkerClient over a dedicated worker running WasmCrypto on an
// IndexedDB store with a passphrase, against the shared in-memory
// homeserver held by the page. First load: first login, a room, a message
// both ways. After a real reload: both reopened from their stores (same
// identities, cross-signing still ready, the earlier messages still read,
// a replay recorded before the reload still caught), a new message both
// ways; a second, decrypt-only port on Bob's store (a third worker, as a
// notification extension would be) reads with the keys there, sends and
// writes only the machine's marker; then Alice's module traps, every call answers
// module-stopped, and recreate() starts a new worker that continues from
// the store; last, destroy() deletes every database of both stores.
import { CryptoWorkerClient } from "/dist/worker-protocol/index.js";
import { Homeserver, newHomeserverState } from "/test-support/homeserver.mjs";

const ALICE = { user: "@alice:a.test", device: "ALICE1", store: "chat-crypto-test-alice", passphrase: "alice's passphrase" };
const BOB = { user: "@bob:b.test", device: "BOB1", store: "chat-crypto-test-bob", passphrase: "bob's passphrase" };
const ROOM = "!room:a.test";
const HYBRID = { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" };
const KEY = "chat-crypto-test";

const saved = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
const hs = new Homeserver(saved?.hs ?? newHomeserverState());
const tokens = saved?.tokens ?? {};
const passed = [];
const workers = [];

function check(ok, what) {
    if (!ok) throw new Error(`failed: ${what}`);
    passed.push(what);
}

function must(r, what) {
    if (!r.ok) throw new Error(`${what}: ${r.error.code}: ${r.error.message}`);
    return r.value;
}

/** Identity uploads tried, and whether they are made to fail (the first-upload test). */
const identityUploads = [];
let failIdentityUploads = false;

const transport = (who) => ({
    async send(r) {
        if (r.kind === "signing-keys-upload") {
            identityUploads.push(JSON.parse(r.body));
            if (failIdentityUploads) return { ok: false, retryable: true, message: "the identity upload did not go through (test)" };
        }
        const eventType = r.kind === "to-device" || r.kind === "room-message" ? r.eventType : undefined;
        return { ok: true, body: JSON.stringify(hs.answer(r.kind, who.user, who.device, JSON.parse(r.body), eventType)) };
    },
});

function client(who) {
    return new CryptoWorkerClient({
        spawn: () => {
            const worker = new Worker("/chrome/worker.mjs", { type: "module" });
            workers.push(worker);
            return { endpoint: worker, terminate: () => worker.terminate() };
        },
        transport: transport(who),
    });
}

async function sync(port, who) {
    const key = `${who.user}|${who.device}`;
    const n = tokens[key] ?? 0;
    tokens[key] = n + 1;
    const out = must(
        await port.receiveSync({
            since: n === 0 ? null : `s${n}`,
            nextBatch: `s${n + 1}`,
            toDevice: hs.takeInbox(who.user, who.device),
            deviceLists: { changed: hs.changedSince(who.user, who.device), left: [] },
            oneTimeKeyCounts: hs.counts(who.user, who.device),
            unusedFallbackKeyTypes: hs.unusedFallbacks(who.user, who.device),
        }),
        `${who.device} sync`,
    );
    if (out.followUpError) throw new Error(`${who.device} sync follow-up: ${out.followUpError.message}`);
    return out;
}

const catchUp = async (port, who) => {
    await sync(port, who);
    await sync(port, who);
};

const event = (who, id, content) => ({ type: "m.room.encrypted", event_id: id, sender: who.user, origin_server_ts: 1, room_id: ROOM, content });

async function send(port, who, body, id) {
    const enc = must(await port.encryptRoomEvent({ roomId: ROOM, members: [ALICE.user, BOB.user], type: "m.room.message", content: { msgtype: "m.text", body } }), `${who.device} encrypt`);
    return event(who, id, enc.content);
}

async function read(port, ev) {
    return must(await port.decryptRoomEvent({ roomId: ROOM, event: ev }), "decrypt");
}

/** Every key and value of a driver database's store, read directly (its version unchanged). */
async function dumpKv(name) {
    const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open(name);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
    });
    try {
        const tx = db.transaction("kv", "readonly");
        const store = tx.objectStore("kv");
        const [keys, values] = await Promise.all(
            [store.getAllKeys(), store.getAll()].map((q) => new Promise((resolve, reject) => {
                q.onsuccess = () => resolve(q.result);
                q.onerror = () => reject(q.error);
            })),
        );
        return keys.map((k, i) => [String(k), JSON.stringify(values[i])]);
    } finally {
        db.close();
    }
}

const open = (port, who) => port.open({ userId: who.user, deviceId: who.device, storeName: who.store, passphrase: who.passphrase });

async function firstLoad() {
    const a = client(ALICE);
    const b = client(BOB);
    const keys = {};
    for (const [port, who] of [[a, ALICE], [b, BOB]]) {
        keys[who.device] = must(await open(port, who), `${who.device} open`).identityKeys;
        check(must(await port.bootstrapCrossSigning(), "bootstrap").status === "ready", `${who.device}: first login, cross-signing ready`);
        check(must(await port.setRoomEncryption(ROOM, HYBRID), "room").status === "stored", `${who.device}: the room's settings stored`);
    }
    check((await indexedDB.databases()).some((d) => d.name?.startsWith(ALICE.store)), "the machines opened IndexedDB stores (in workers)");
    await sync(a, ALICE);
    await sync(b, BOB);
    const first = await send(a, ALICE, "before the reload", "$1");
    await catchUp(b, BOB);
    const r1 = await read(b, first);
    check(r1.kind === "decrypted" && r1.content.body === "before the reload" && r1.trust === "unverified", "Bob read Alice's message, trust stated");
    const copy = await read(b, { ...first, event_id: "$copy-before" });
    check(copy.kind === "replay", "a replay is caught");
    const back = await send(b, BOB, "Bob before the reload", "$2");
    await catchUp(a, ALICE);
    check((await read(a, back)).kind === "decrypted", "Alice read Bob's message");
    // Close cleanly (the stores stay), then reload.
    must(await a.close(), "close");
    must(await b.close(), "close");
    sessionStorage.setItem(KEY, JSON.stringify({ hs: hs.state, tokens, keys, first, back }));
    return { phase: "first load: first login, a room, both ways, on IndexedDB in workers", passed };
}

async function afterReload() {
    const a = client(ALICE);
    const b = client(BOB);
    for (const [port, who] of [[a, ALICE], [b, BOB]]) {
        const info = must(await open(port, who), `${who.device} reopen`);
        check(JSON.stringify(info.identityKeys) === JSON.stringify(saved.keys[who.device]), `${who.device}: the same identity from the store`);
        check(must(await port.crossSigningStatus(), "cs").status === "ready", `${who.device}: cross-signing still ready`);
        check(must(await port.roomSupport(ROOM), "room").status === "hybrid", `${who.device}: the room's settings kept`);
    }
    const again = await read(b, saved.first);
    check(again.kind === "decrypted" && again.content.body === "before the reload", "Bob still reads the message from before the reload");
    const copy = await read(b, { ...saved.first, event_id: "$copy-after" });
    check(copy.kind === "replay" && again.kind === "decrypted" && copy.sessionId === again.sessionId && copy.messageIndex === again.messageIndex, "the replay record from before the reload still catches a replay");
    check(again.replayCheck === "same", "the same event again reads as itself, from the sealed records");
    const second = await send(a, ALICE, "after the reload", "$3");
    await catchUp(b, BOB);
    check((await read(b, second)).kind === "decrypted", "a new message after the reload, Alice to Bob");
    const back = await send(b, BOB, "Bob after the reload", "$4");
    await catchUp(a, ALICE);
    check((await read(a, back)).kind === "decrypted", "and Bob to Alice");

    // A second process on Bob's store: decrypt-only, in its own worker.
    const fresh = await send(a, ALICE, "first read by the decrypt-only port", "$6");
    await catchUp(b, BOB);
    const sent = [];
    let readerWorker = null;
    const reader = new CryptoWorkerClient({
        spawn: () => {
            const worker = new Worker("/chrome/worker.mjs?instrument=1", { type: "module" });
            readerWorker = worker;
            return { endpoint: worker, terminate: () => worker.terminate() };
        },
        transport: { send: async (r) => (sent.push(r), { ok: false, retryable: false, message: "a decrypt-only port must not send" }) },
    });
    check(must(await reader.open({ userId: BOB.user, deviceId: BOB.device, storeName: BOB.store, passphrase: BOB.passphrase, mode: "decrypt-only" }), "reader open").mode === "decrypt-only", "a decrypt-only port opened on Bob's store");
    const seen = await read(reader, second);
    check(seen.kind === "decrypted" && seen.replayCheck === "same", "it reads a message the main port read, as the same event");
    const unseen = await read(reader, fresh);
    check(unseen.kind === "decrypted" && unseen.content.body === "first read by the decrypt-only port" && unseen.replayCheck === "not-recorded", "it reads one the main port has not, without recording it");
    const refused = await reader.receiveSync({ since: null, nextBatch: "x1", toDevice: [], deviceLists: { changed: [], left: [] }, oneTimeKeyCounts: null, unusedFallbackKeyTypes: null });
    check(!refused.ok && refused.error.code === "read-only", "it refuses a sync");
    check(sent.length === 0, "it sent nothing");
    // What it wrote, from the worker's own IndexedDB calls: the machine's construction rewrites one marker
    // (README, "Two processes on one store"), and nothing else is written, in the crypto store or the driver's.
    const writeLog = new Promise((resolve) => readerWorker.addEventListener("message", (e) => e.data?.t === "test-writes" && resolve(e.data.writes)));
    readerWorker.postMessage({ t: "test-writes" });
    const writes = await writeLog;
    window.readerWrites = writes;
    const cryptoDb = `${BOB.store}::matrix-sdk-crypto`;
    const ops = writes.filter((w) => w.op !== "readwrite");
    const txs = writes.filter((w) => w.op === "readwrite");
    check(
        ops.length === 1 && ops[0].op === "put" && ops[0].db === cryptoDb && ops[0].store === "core" && ops[0].key === "x-hybrid-olm.prekeys" && txs.length === 1 && txs[0].db === cryptoDb,
        `a decrypt-only open writes exactly one value, the machine's marker in the crypto store's "core" (wrote: ${JSON.stringify(writes)})`,
    );
    must(await reader.close(), "reader close");
    reader.terminate();
    const recorded = await read(b, fresh);
    check(recorded.kind === "decrypted" && recorded.replayCheck === "recorded", "the main port records it when it reads it");

    // A trap in Alice's worker.
    const worker = workers[0];
    const trapped = new Promise((resolve) => worker.addEventListener("message", (e) => e.data?.t === "test-trapped" && resolve(e.data)));
    worker.postMessage({ t: "test-trap" });
    check((await trapped).healthy === false, "the module trapped and reports itself stopped");
    for (const r of [await a.flushRequests(), await a.prekeyHealth(), await a.decryptRoomEvent({ roomId: ROOM, event: back })]) {
        check(!r.ok && r.error.code === "module-stopped", `a call after the trap answers module-stopped`);
    }
    const health = must(await a.health(), "health");
    check(health.moduleStopped && health.restartRealm, "health: stopped, a new realm needed");
    const info = must(await a.recreate(), "recreate");
    check(a.spawned === 2, "recreate() started a new worker");
    check(JSON.stringify(info.identityKeys) === JSON.stringify(saved.keys[ALICE.device]), "the new worker opened the same store");
    check((await read(a, back)).kind === "decrypted", "it reads what Alice could read before the trap");
    const third = await send(a, ALICE, "after the trap", "$5");
    await catchUp(b, BOB);
    check((await read(b, third)).kind === "decrypted", "and sends again");
    must(await a.close(), "close");
    a.terminate();

    // A first identity whose upload fails, then a reload: not accepted, nothing sent with it; the bootstrap
    // then uploads the same keys from the store.
    const FRANK = { user: "@frank:f.test", device: "FRANK1", store: "chat-crypto-test-frank", passphrase: "frank's passphrase" };
    const f1 = client(FRANK);
    must(await open(f1, FRANK), "open Frank's store");
    failIdentityUploads = true;
    const first = await f1.bootstrapCrossSigning();
    check(!first.ok && first.error.code === "transport-failed", "a first identity whose upload fails answers transport-failed");
    const unaccepted = must(await f1.crossSigningStatus(), "cs");
    check(unaccepted.status === "needs-bootstrap" && unaccepted.heldIdentity === "unaccepted" && !unaccepted.ownIdentityVerified, "and reads needs-bootstrap, its identity not accepted, not verified");
    must(await f1.setRoomEncryption(ROOM, HYBRID), "room");
    const refusedSend = await f1.encryptRoomEvent({ roomId: ROOM, members: [FRANK.user], type: "m.room.message", content: { msgtype: "m.text", body: "no" } });
    check(!refusedSend.ok && refusedSend.error.code === "own-identity-not-ready" && refusedSend.error.reason === "identity-not-accepted", "sending is refused: identity-not-accepted");
    const attempted = JSON.stringify(identityUploads.at(-1).master_key);
    must(await f1.close(), "close");
    f1.terminate();
    const f2 = client(FRANK);
    must(await open(f2, FRANK), "reopen Frank's store");
    check(must(await f2.crossSigningStatus(), "cs").heldIdentity === "unaccepted", "after a reload (a new worker on the store) the identity is still not accepted");
    failIdentityUploads = false;
    check(must(await f2.bootstrapCrossSigning(), "bootstrap again").status === "ready", "the bootstrap again: cross-signing ready");
    check(JSON.stringify(identityUploads.at(-1).master_key) === attempted && JSON.stringify(hs.state.master[FRANK.user]) === attempted, "with the same identity the failed upload carried, from the store");
    check(must(await f2.crossSigningStatus(), "cs").heldIdentity === "accepted", "and the identity is accepted");
    must(await f2.close(), "close Frank's store");
    must(await f2.destroy(FRANK.store), "destroy Frank's store");
    f2.terminate();

    // Alice's store, open in an instrumented worker: a connection closed under it is not a deletion.
    let xWorker = null;
    const x = new CryptoWorkerClient({
        spawn: () => {
            const worker = new Worker("/chrome/worker.mjs?instrument=1", { type: "module" });
            xWorker = worker;
            return { endpoint: worker, terminate: () => worker.terminate() };
        },
        transport: transport(ALICE),
    });
    must(await open(x, ALICE), "open Alice's store in an instrumented worker");
    must(await x.crossSigningStatus(), "a read before");
    const driverDb = `${ALICE.store}::chat-crypto-driver`;
    // A call that reads the driver's storage (a sync from Alice's position; it fails before anything is fed).
    const touch = () => {
        const n = tokens[`${ALICE.user}|${ALICE.device}`] ?? 0;
        return x.receiveSync({ since: n === 0 ? null : `s${n}`, nextBatch: `s${n + 1}`, toDevice: [], deviceLists: { changed: [], left: [] }, oneTimeKeyCounts: null, unusedFallbackKeyTypes: null });
    };
    // Another tab upgrades the driver's database: the open connection gives way; the data is intact.
    const version = (await indexedDB.databases()).find((d) => d.name === driverDb)?.version ?? 1;
    await new Promise((resolve, reject) => {
        const r = indexedDB.open(driverDb, version + 1);
        r.onupgradeneeded = () => undefined;
        r.onsuccess = () => (r.result.close(), resolve());
        r.onerror = () => reject(r.error);
    });
    const upgraded = await touch();
    check(!upgraded.ok && upgraded.error.code === "store-unavailable", `another tab's upgrade answers store-unavailable, not store-deleted (${upgraded.ok ? "ok" : upgraded.error.code})`);
    must(await x.recreate(), "recreate after the upgrade");
    check(must(await x.crossSigningStatus(), "cs").status === "ready", "recreate() reopens it: the data intact");
    // The browser closes the connection (as WebKit does when an app is backgrounded).
    const droppedNow = new Promise((resolve) => xWorker.addEventListener("message", (e) => e.data?.t === "test-dropped" && resolve()));
    xWorker.postMessage({ t: "test-drop" });
    await droppedNow;
    const dropped = await touch();
    check(!dropped.ok && dropped.error.code === "store-unavailable", `a connection the browser closed answers store-unavailable, not store-deleted (${dropped.ok ? "ok" : dropped.error.code})`);
    must(await x.recreate(), "recreate after the dropped connection");
    check(must(await x.crossSigningStatus(), "cs").status === "ready", "recreate() reopens it");
    check(x.spawned === 1, "both in the same worker: nothing told the caller to start over");
    must(await x.close(), "close");
    x.terminate();

    // A destroy() that deleted the driver's database and stopped before the crypto store's: a full open refuses it.
    const CAROL = { user: "@carol:c.test", device: "CAROL1", store: "chat-crypto-test-carol", passphrase: "carol's passphrase" };
    const c = client(CAROL);
    must(await open(c, CAROL), "open Carol's store");
    must(await c.close(), "close Carol's store");
    await new Promise((resolve, reject) => {
        const r = indexedDB.deleteDatabase(`${CAROL.store}::chat-crypto-driver`);
        r.onsuccess = () => resolve();
        r.onerror = () => reject(r.error);
    });
    const half = await open(c, CAROL);
    check(!half.ok && half.error.code === "store-incomplete", `a crypto store without its driver storage is refused: store-incomplete (${half.ok ? "ok" : half.error.code})`);
    must(await c.destroy(CAROL.store), "destroy() again finishes it");
    const carolLeft = (await indexedDB.databases()).filter((d) => d.name?.startsWith(CAROL.store));
    check(carolLeft.length === 0, "and nothing of that store is left");
    c.terminate();

    // A wrong passphrase is told apart from a half-destroyed store: wrong-passphrase, and nothing is changed.
    const DAVE = { user: "@dave:d.test", device: "DAVE1", store: "chat-crypto-test-dave", passphrase: "dave's passphrase" };
    const dv = client(DAVE);
    must(await open(dv, DAVE), "open Dave's store");
    must(await dv.close(), "close Dave's store");
    const daveBefore = await dumpKv(`${DAVE.store}::chat-crypto-driver`);
    const wrong = await open(dv, { ...DAVE, passphrase: "not Dave's passphrase" });
    check(!wrong.ok && wrong.error.code === "wrong-passphrase", `a wrong passphrase answers wrong-passphrase, not store-incomplete (${wrong.ok ? "ok" : wrong.error.code})`);
    const daveAfter = await dumpKv(`${DAVE.store}::chat-crypto-driver`);
    check(daveBefore.length > 0 && JSON.stringify(daveAfter) === JSON.stringify(daveBefore), `and wrote nothing to the driver's database (${daveBefore.length} entries, the same before and after)`);
    must(await open(dv, DAVE), "the right passphrase still opens Dave's store");
    must(await dv.close(), "close Dave's store");
    must(await dv.destroy(DAVE.store), "destroy Dave's store");
    dv.terminate();

    // A first open stopped part way (its worker ended as soon as the driver's database appeared) is retried.
    const ERIN = { user: "@erin:e.test", device: "ERIN1", store: "chat-crypto-test-erin", passphrase: "erin's passphrase" };
    const e1 = client(ERIN);
    const interrupted = open(e1, ERIN).catch(() => null);
    for (let i = 0; i < 500; i++) {
        if ((await indexedDB.databases()).some((d) => d.name === `${ERIN.store}::chat-crypto-driver`)) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    e1.terminate();
    await Promise.race([interrupted, new Promise((resolve) => setTimeout(resolve, 5000))]);
    const e2 = client(ERIN);
    const retried = await open(e2, ERIN);
    check(retried.ok, `a first open stopped part way opens on the next try, never store-incomplete (${retried.ok ? "ok" : retried.error.code})`);
    must(await e2.close(), "close Erin's store");
    must(await e2.destroy(ERIN.store), "destroy Erin's store");
    e2.terminate();
    const smallLeft = (await indexedDB.databases()).filter((d) => d.name?.startsWith(DAVE.store) || d.name?.startsWith(ERIN.store));
    check(smallLeft.length === 0, "nothing of Dave's or Erin's store is left");

    // Bob's store deleted from another tab (here another worker, never opened) while Bob's port holds it open.
    const other = client(BOB);
    const deletedAt = performance.now();
    must(await other.destroy(BOB.store), "destroy Bob's store from elsewhere");
    const destroyMs = Math.round(performance.now() - deletedAt);
    check(destroyMs < 5000, `the other tab's destroy() is not held up by the open port (${destroyMs} ms)`);
    other.terminate();
    for (let round = 0; round < 2; round++) {
        for (const r of [await b.decryptRoomEvent({ roomId: ROOM, event: back }), await b.flushRequests(), await b.health(), await b.crossSigningStatus()]) {
            check(!r.ok && r.error.code === "store-deleted", `the open port answers store-deleted, every call, every time (round ${round + 1})`);
        }
    }
    const recreated = await b.recreate();
    check(!recreated.ok && recreated.error.code === "store-deleted", "recreate() answers store-deleted too");
    check(b.spawned === 1, "and no new worker was started for it (no retry loop, recreate() included)");
    must(await b.close(), "close after store-deleted");

    // Lifecycle calls overlapping on one port (the worker runs calls as they arrive; the driver orders them).
    // open + destroy of the same store: the destroy waits for the open's part, ends it and deletes the store.
    const GINA = { user: "@gina:g.test", device: "GINA1", store: "chat-crypto-test-gina", passphrase: "gina's passphrase" };
    const g = client(GINA);
    const ginaFirst = must(await open(g, GINA), "Gina's first open").identityKeys;
    must(await g.close(), "close Gina");
    const [ginaOpen, ginaDestroy] = await Promise.all([open(g, GINA), g.destroy(GINA.store)]);
    check(!ginaOpen.ok && ginaOpen.error.code === "not-open" && ginaDestroy.ok, `open + destroy of its store: the open answers not-open, the destroy ok (${ginaOpen.ok ? "ok" : ginaOpen.error.code}, ${ginaDestroy.ok ? "ok" : ginaDestroy.error.code})`);
    const ginaLeft = (await indexedDB.databases()).filter((d) => d.name?.startsWith(GINA.store));
    check(ginaLeft.length === 0, `and no database of the store is left (left: ${ginaLeft.map((d) => d.name).join(", ") || "none"})`);
    const ginaAgain = must(await open(g, GINA), "Gina's open after the destroy").identityKeys;
    check(ginaAgain.ed25519 !== ginaFirst.ed25519, "a later open makes a new device identity");
    must(await g.close(), "close Gina again");
    must(await g.destroy(GINA.store), "destroy Gina");
    g.terminate();

    // open + recreate: the recreate waits for the open's part, ends it and opens again; the store works.
    const HAL = { user: "@hal:h.test", device: "HAL1", store: "chat-crypto-test-hal", passphrase: "hal's passphrase" };
    const hc = client(HAL);
    const [halOpen, halRecreate] = await Promise.all([open(hc, HAL), hc.recreate()]);
    check(!halOpen.ok && halOpen.error.code === "not-open" && halRecreate.ok, `open + recreate: the open answers not-open, the recreate opens (${halOpen.ok ? "ok" : halOpen.error.code}, ${halRecreate.ok ? "ok" : halRecreate.error.code})`);
    await sync(hc, HAL);
    must(await hc.flushRequests(), "Hal's store works after the recreate");
    must(await hc.close(), "close Hal");
    // Every connection of the store closed: a delete from the page is not blocked by one left open in the worker.
    const halDbs = (await indexedDB.databases()).map((d) => d.name ?? "").filter((n) => n.startsWith(HAL.store));
    check(halDbs.length > 0, "Hal's store has its databases");
    const blocked = [];
    for (const name of halDbs) {
        await new Promise((resolve, reject) => {
            const r = indexedDB.deleteDatabase(name);
            r.onblocked = () => blocked.push(name);
            r.onsuccess = resolve;
            r.onerror = () => reject(r.error);
        });
    }
    check(blocked.length === 0, `no connection to Hal's store was left open (blocked deletes: ${blocked.join(", ") || "none"})`);
    hc.terminate();

    // Sign-out: every database of both stores deleted.
    const signOut = client(ALICE);
    must(await signOut.destroy(ALICE.store), "destroy Alice");
    signOut.terminate();
    must(await b.destroy(BOB.store), "destroy Bob");
    must(await b.destroy(BOB.store), "destroy Bob again");
    const left = (await indexedDB.databases()).map((d) => d.name ?? "").filter((n) => n.startsWith(ALICE.store) || n.startsWith(BOB.store));
    check(left.length === 0, `destroy() deleted every database of both stores (left: ${left.join(", ") || "none"})`);
    sessionStorage.removeItem(KEY);
    return { phase: "after a reload: reopened from the stores; a decrypt-only port; a trap, module-stopped, and a new worker from the store; then destroy()", passed };
}

(saved ? afterReload() : firstLoad()).then(
    (r) => (window.done = r),
    (e) => (window.done = { error: String(e?.stack ?? e) }),
);
