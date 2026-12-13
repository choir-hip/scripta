// One tab of the owner-lock test (run.mjs drives several at once over the
// DevTools protocol, tabs-runner.mjs says what each does). Every tab of the
// test is this page, on the same origin, so they share the real Web Locks,
// BroadcastChannel and IndexedDB of that origin. The homeserver is one, in
// the runner's own process (/hs/*), so every tab talks to the same server.
//
// The page offers `window.tab`, a set of steps the runner calls one at a
// time: open a store through openOwned (or a reader through openReader, or
// with no lock at all for the control), sync, send, read, close, destroy,
// and the observations: what happened when (on the clock every context of
// the origin shares, performance.timeOrigin + now()), and what each
// instrumented worker did (worker.mjs announces every write it makes and
// commits, its loss and its machine's open on the channel
// "chat-crypto-test-writes", labelled by worker). Every worker of an owned
// store runs withStoreLocks (worker.mjs?locks=1); the control's do not.
//
// Waits are on events: `waitEvent(prefix)` settles when this tab notes an
// event, `waitAnnounced(label, kind)` when a worker announces one.
import { CryptoWorkerClient } from "/dist/worker-protocol/index.js";
import { destroyStore, openOwned, openReader, OWNERSHIP_PROTOCOL_VERSION, storeLockName, takeOverAndDestroy } from "/dist/index.js";

const id = new URL(location.href).searchParams.get("id") ?? "?";
const now = () => performance.timeOrigin + performance.now();
const HYBRID = { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" };

/** What happened in this tab, in order: { what, at }. */
const events = [];
const watchers = new Set();
const note = (what) => {
    events.push({ what, at: now() });
    for (const w of [...watchers]) w();
};
/** Settles with the first event whose name starts with `prefix` (noted from `since` on). */
const eventOf = (prefix, since = 0) =>
    new Promise((resolve) => {
        const look = () => {
            const e = events.slice(since).find((x) => x.what.startsWith(prefix));
            if (!e) return false;
            watchers.delete(look);
            resolve(e);
            return true;
        };
        if (!look()) watchers.add(look);
    });
/**
 * Every navigator.locks.query() this page made ({ start, end }): the owned
 * port's confirm is one. A confirm whose query began before the page
 * blocked answers from the lock manager's state before the block; one that
 * began after the block sees the steal.
 */
const queries = [];
{
    const query = navigator.locks.query.bind(navigator.locks);
    navigator.locks.query = () => {
        const q = { start: now(), end: null };
        queries.push(q);
        return query().then((r) => ((q.end = now()), r));
    };
}

/** Everything any instrumented worker of the origin announced. */
const writes = [];
new BroadcastChannel("chat-crypto-test-writes").onmessage = (e) => {
    writes.push(e.data);
    for (const w of [...watchers]) w();
};
const announced = (label, kind) =>
    new Promise((resolve) => {
        const look = () => {
            const x = writes.find((m) => m.label === label && m.kind === kind);
            if (!x) return false;
            watchers.delete(look);
            resolve(x);
            return true;
        };
        if (!look()) watchers.add(look);
    });

const hs = async (path, body) => {
    const r = await fetch(`/hs/${path}`, { method: "POST", body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`/hs/${path}: ${r.status} ${await r.text()}`);
    return r.json();
};

/** Requests of these kinds wait until `releaseHeld()`: how a sync is held in flight. */
let holdKinds = new Set();
let heldRelease = () => {};
let held = new Promise((resolve) => (heldRelease = resolve));

function transport(who, label) {
    return {
        async send(r) {
            if (holdKinds.has(r.kind)) {
                note(`${label}:request-held:${r.kind}`);
                await held;
            }
            const eventType = r.kind === "to-device" || r.kind === "room-message" ? r.eventType : undefined;
            const answer = await hs("answer", { kind: r.kind, user: who.user, device: who.device, body: JSON.parse(r.body), eventType });
            return { ok: true, body: JSON.stringify(answer) };
        },
    };
}

/**
 * A worker client on an instrumented worker labelled `label` (with the
 * worker's locks unless `locks` is false; `bare`: neither the locks nor the
 * opt-out; `results`: the worker announces each `ok` it posts); its open and
 * terminate noted.
 */
function client(who, label, guard = (t) => t, { locks = true, previous, bare = false, results = false } = {}) {
    const c = new CryptoWorkerClient({
        spawn: () => {
            const q = `instrument=1&live=${encodeURIComponent(label)}${locks ? "&locks=1" : bare ? "&bare=1" : ""}${previous ? `&previous=${previous}` : ""}${results ? "&results=1" : ""}`;
            const worker = new Worker(`/chrome/worker.mjs?${q}`, { type: "module" });
            // When each encrypt or decrypt `ok` arrived from the worker (before the owned port's confirm): rawOk(label).
            const methods = new Map();
            const post = worker.postMessage.bind(worker);
            worker.postMessage = (m, ...rest) => {
                if (m?.t === "call") methods.set(m.id, m.method);
                return post(m, ...rest);
            };
            const arrivals = rawOks.get(label) ?? [];
            rawOks.set(label, arrivals);
            worker.addEventListener("message", (e) => {
                const method = e.data?.t === "result" && e.data.result?.ok ? methods.get(e.data.id) : null;
                if (method === "encryptRoomEvent" || method === "decryptRoomEvent") arrivals.push(now());
            });
            return {
                endpoint: worker,
                terminate: () => {
                    note(`${label}:terminate`);
                    worker.terminate();
                },
            };
        },
        transport: guard(transport(who, label)),
    });
    const open = c.open.bind(c);
    c.open = (p) => {
        note(`${label}:open-start`);
        return open(p).then((r) => (note(`${label}:open-${r.ok ? "ok" : r.error.code}`), r));
    };
    const close = c.close.bind(c);
    c.close = () => {
        note(`${label}:close-start`);
        return close().then((r) => (note(`${label}:close-${r.ok ? "ok" : r.error.code}`), r));
    };
    return c;
}

/** By client label: when each encrypt or decrypt `ok` arrived from its worker. */
const rawOks = new Map();
/** Every hand-over request this tab's owners were asked: { label, reason, at }. */
const prompts = [];
/** Every hand-over message seen on a watched channel: { data, at }. */
const channelLog = [];

/** Stores this tab has, by label: { store, port, who, ended }. */
const stores = new Map();
const params = (who, mode) => ({ userId: who.user, deviceId: who.device, storeName: who.store, passphrase: who.passphrase, ...(mode ? { mode } : {}) });
const summary = (r) => (r.status === "opened" ? { status: r.status, via: r.via, identityKeys: r.info.identityKeys, mode: r.info.mode } : r);

function keep(label, who, r) {
    if (r.status !== "opened") return;
    const entry = { store: r.store, port: r.store.port, who, ended: null };
    stores.set(label, entry);
    r.store.ended.then((e) => {
        entry.ended = e;
        note(`${label}:ended:${e}`);
        // Also on the test channel: a tab that navigates away cannot be asked afterwards.
        new BroadcastChannel("chat-crypto-test-writes").postMessage({ label: `page-${id}`, kind: `ended:${label}:${e}`, at: now() });
    });
}

function must(r, what) {
    if (!r.ok) throw new Error(`${what}: ${r.error.code}: ${r.error.message}`);
    return r.value;
}

const port = (label) => {
    const s = stores.get(label);
    if (!s) throw new Error(`no store ${label} in tab ${id}`);
    return s;
};

window.tab = {
    id,
    events: () => events,
    writes: () => writes,
    now,

    /**
     * `handOver`: "never" (a prompt that never answers), "no", or
     * { answer: true | false | null, afterMs } (answers after afterMs; null:
     * never). Every request the owner's handOver sees is kept (`prompts`).
     * `workerLocks: false` serves the worker without withStoreLocks (the
     * opt-out): only the page side then refuses what the old page must not
     * act on.
     */
    async openOwned(label, who, options = {}) {
        const h = options.handOver;
        const decide = h === "never" ? () => new Promise(() => {}) : h === "no" ? () => false : typeof h === "object" && h ? () => new Promise((resolve) => (h.answer === null ? undefined : setTimeout(() => resolve(h.answer), h.afterMs ?? 0))) : undefined;
        const handOver = decide
            ? (request) => {
                  prompts.push({ label, reason: request.reason, at: now() });
                  return decide(request);
              }
            : (request) => {
                  prompts.push({ label, reason: request.reason, at: now() });
                  return true;
              };
        note(`${label}:openOwned-start`);
        const r = await openOwned({
            params: params(who),
            newClient: (guard) => client(who, label, guard, { previous: options.previous, locks: options.workerLocks !== false, results: options.workerLocks === false }),
            takeOver: options.takeOver,
            handOver,
            closeWithinMs: options.closeWithinMs,
            decideWithinMs: options.decideWithinMs,
        });
        note(`${label}:openOwned:${r.status}${r.status === "open-failed" ? `:${r.error.code}` : ""}`);
        keep(label, who, r);
        return summary(r);
    },

    async openReader(label, who) {
        const r = await openReader({ params: params(who, "decrypt-only"), newClient: (guard) => client(who, label, guard) });
        note(`${label}:openReader:${r.status}`);
        keep(label, who, r);
        return summary(r);
    },

    /** The control: the store opened with no lock (what two tabs do without this package's lock). */
    async openUnlocked(label, who) {
        const c = client(who, label, undefined, { locks: false });
        const r = await c.open(params(who));
        if (r.ok) stores.set(label, { store: null, port: c, who, ended: null });
        return r.ok ? { status: "opened", identityKeys: r.value.identityKeys } : { status: "error", code: r.error.code };
    },

    prompts: () => prompts,
    queries: () => queries,
    rawOks: (label) => rawOks.get(label) ?? [],

    /** A worker with neither withStoreLocks nor the opt-out: a stored store is refused, a memory one opens. */
    async openBare(label, who) {
        const c = client(who, label, undefined, { locks: false, bare: true });
        const stored = await c.open(params(who));
        const memory = await c.open({ userId: who.user, deviceId: who.device, storeName: null, passphrase: null });
        c.terminate();
        return { stored: stored.ok ? "ok" : stored.error.code, memory: memory.ok ? "ok" : memory.error.code };
    },

    /** Records every message on the store's hand-over channel. */
    watchChannel(who) {
        new BroadcastChannel(`chat-crypto-store-handover:${who.store}`).onmessage = (e) => {
            channelLog.push({ data: e.data, at: now() });
            for (const w of [...watchers]) w();
        };
        return null;
    },

    channelLog: () => channelLog,

    /** Settles when a watched channel has carried a message of type `t` (with id `id`, if given), from entry `since` on. */
    waitChannel(t, id, since = 0) {
        return new Promise((resolve) => {
            const look = () => {
                const m = channelLog.slice(since).find((x) => x.data?.t === t && (id === undefined || id === null || x.data.id === id));
                if (!m) return false;
                watchers.delete(look);
                resolve(m);
                return true;
            };
            if (!look()) watchers.add(look);
        });
    },

    /** Posts `message` on the store's hand-over channel, as a forger would. */
    forge(who, message) {
        const ch = new BroadcastChannel(`chat-crypto-store-handover:${who.store}`);
        ch.postMessage(message);
        ch.close();
        return null;
    },

    /** Asks who owns the store (as a forger would) and answers the owner's tenure. */
    async tenureOf(who) {
        const ch = new BroadcastChannel(`chat-crypto-store-handover:${who.store}`);
        const askId = `probe${Math.floor(Math.random() * 1e9)}`;
        const tenure = new Promise((resolve) => {
            ch.onmessage = (e) => {
                if (e.data?.t === "here" && e.data.id === askId && e.data.role === "owner") resolve(e.data.tenure);
            };
        });
        ch.postMessage({ v: OWNERSHIP_PROTOCOL_VERSION, t: "who", id: askId });
        const t = await tenure;
        ch.close();
        return t;
    },

    /** Holds a request lock for `requestId` (never let go), as a forger that does not wait in the queue would. */
    async holdRequestLock(who, requestId) {
        await new Promise((granted) => {
            navigator.locks.request(`chat-crypto-store-request:${who.store}:${requestId}`, { mode: "exclusive" }, () => {
                granted();
                return new Promise(() => {});
            });
        });
        return null;
    },

    /** What the worker `label` reported to the test server by synchronous XHR (from its loss on). */
    async observed(label) {
        const r = await fetch("/hs/observed", { method: "POST", body: JSON.stringify({ label }) });
        return r.json();
    },

    async setUp(label) {
        const { port: p } = port(label);
        const cs = must(await p.bootstrapCrossSigning(), "bootstrap").status;
        const room = must(await p.setRoomEncryption("!room:a.test", HYBRID), "room").status;
        return { cs, room };
    },

    async status(label) {
        const { port: p } = port(label);
        return { crossSigning: must(await p.crossSigningStatus(), "cs").status, room: must(await p.roomSupport("!room:a.test"), "room").status };
    },

    /** One sync from the homeserver's view of this device; the position moves on only after a success. */
    async sync(label, { lowCounts = false } = {}) {
        const { port: p, who } = port(label);
        const input = await hs("sync-input", { user: who.user, device: who.device, lowCounts });
        note(`${label}:sync-start`);
        const r = await p.receiveSync(input);
        note(`${label}:sync-${r.ok ? "ok" : r.error.code}`);
        if (r.ok) await hs("sync-done", { user: who.user, device: who.device });
        return r.ok ? { ok: true, roomKeys: r.value.roomKeys?.length ?? null, possiblyProcessed: r.value.possiblyProcessedToDevice ?? null } : { ok: false, code: r.error.code };
    },

    /** Starts a sync and answers at once (its result: `pending(label)`). */
    startSync(label, options) {
        const entry = port(label);
        entry.pending = this.sync(label, options).catch((e) => ({ ok: false, code: `threw: ${e}` }));
        return null;
    },

    pending: (label) => port(label).pending,

    /** Syncs in a loop until a sync fails (the hold lost): a writer busy when the steal comes. */
    startSyncLoop(label) {
        const entry = port(label);
        entry.loop = (async () => {
            for (let n = 1; ; n++) {
                const r = await this.sync(label, { lowCounts: n % 2 === 0 }).catch((e) => ({ ok: false, code: `threw: ${e}` }));
                if (!r.ok) return { syncs: n - 1, ended: r.code };
            }
        })();
        return null;
    },

    loop: (label) => port(label).loop,

    hold(kinds) {
        holdKinds = new Set(kinds);
        held = new Promise((resolve) => (heldRelease = resolve));
        return null;
    },

    releaseHeld() {
        holdKinds = new Set();
        heldRelease();
        return null;
    },

    async send(label, body, eventId, members) {
        const { port: p, who } = port(label);
        const enc = must(await p.encryptRoomEvent({ roomId: "!room:a.test", members, type: "m.room.message", content: { msgtype: "m.text", body } }), "encrypt");
        return { type: "m.room.encrypted", event_id: eventId, sender: who.user, origin_server_ts: 1, room_id: "!room:a.test", content: enc.content };
    },

    /** `n` messages, encrypted (the room's events a reader would get). */
    async sendMany(label, n, tag, members) {
        const out = [];
        for (let i = 0; i < n; i++) out.push(await this.send(label, `${tag} ${i}`, `$${tag}-${i}`, members));
        return out;
    },

    async read(label, event) {
        const r = await port(label).port.decryptRoomEvent({ roomId: "!room:a.test", event });
        if (!r.ok) return { ok: false, code: r.error.code };
        return { ok: true, kind: r.value.kind, body: r.value.content?.body ?? null, replayCheck: r.value.replayCheck ?? null };
    },

    async call(label, method) {
        const r = await port(label).port[method]();
        return r.ok ? { ok: true } : { ok: false, code: r.error.code };
    },

    /** The owned store's recreate() (the port refuses lifecycle calls). */
    async recreate(label) {
        const r = await port(label).store.recreate();
        return r.ok ? { ok: true } : { ok: false, code: r.error.code };
    },

    /** How the store's hold ended (waits for the end). */
    ended: (label) => port(label).store.ended,

    async close(label) {
        const s = port(label);
        const r = s.store ? await s.store.close() : await s.port.close();
        return r.ok ? { ok: true } : { ok: false, code: r.error.code };
    },

    async destroyOwned(label) {
        const r = await port(label).store.destroy();
        return r.ok ? { ok: true } : { ok: false, code: r.error.code };
    },

    /** destroyStore from a tab that does not have the store. */
    async destroyStore(label, who) {
        return destroyStore(who.store, (guard) => client(who, label, guard));
    },

    /** Sign-out from a tab that does not own the store. */
    async takeOverAndDestroy(label, who, takeOver) {
        return takeOverAndDestroy(who.store, { newClient: (guard) => client(who, label, guard), takeOver });
    },

    /** Settles when this tab notes an event starting with `prefix`. */
    waitEvent: (prefix, since) => eventOf(prefix, since),
    /** Settles when worker `label` announces `kind`. */
    waitAnnounced: (label, kind) => announced(label, kind),
    status_: (label) => port(label).store.status(),

    /**
     * Floods the store: `encrypt` encryptRoomEvent calls and `decrypt`
     * decryptRoomEvent(event) calls, interleaved and all sent at once, so
     * the worker has a queue of them to work through whatever the page
     * does next. Every answer is kept with when it reached the caller.
     */
    startFlood(label, { encrypt = 1000, decrypt = 1000, event, events, members }) {
        const entry = port(label);
        const results = [];
        const keep = (kind) => (r) => {
            results.push({ kind, ok: r.ok, code: r.ok ? null : r.error.code, at: now() });
            for (const w of [...watchers]) w();
        };
        const calls = [];
        for (let n = 0; n < Math.max(encrypt, decrypt); n++) {
            if (n < encrypt) calls.push(entry.port.encryptRoomEvent({ roomId: "!room:a.test", members, type: "m.room.message", content: { msgtype: "m.text", body: `flood ${n}` } }).then(keep("encrypt")));
            // Distinct events, in turn (each one's first decrypt writes its replay record), else the same one again.
            if (n < decrypt) calls.push(entry.port.decryptRoomEvent({ roomId: "!room:a.test", event: events ? events[n % events.length] : event }).then(keep("decrypt")));
        }
        entry.flood = { results, done: Promise.all(calls) };
        return null;
    },

    /** Settles once the flood has `n` answers. */
    floodCount(label, n) {
        const { results } = port(label).flood;
        return new Promise((resolve) => {
            const look = () => {
                if (results.length < n) return false;
                watchers.delete(look);
                resolve(results.length);
                return true;
            };
            if (!look()) watchers.add(look);
        });
    },

    async flood(label) {
        const { results, done } = port(label).flood;
        await done;
        return results;
    },

    /** Blocks this page's main thread for `ms` (a busy loop), starting on the next task; announces the start on the test channel. */
    blockMain(ms, tag) {
        setTimeout(() => {
            const start = now();
            note(`block-start:${tag}`);
            new BroadcastChannel("chat-crypto-test-writes").postMessage({ label: `page-${id}`, kind: `block-start:${tag}`, at: start });
            while (now() < start + ms) {
                // busy
            }
            note(`block-end:${tag}`);
        }, 0);
        return null;
    },

    /** Waits (in the lock's own queue, no timer) until nobody holds the store, then lets it go. */
    async waitFree(who) {
        await navigator.locks.request(storeLockName(who.store), { mode: "exclusive" }, () => null);
        return now();
    },

    async locks(who) {
        const q = await navigator.locks.query();
        const name = storeLockName(who.store);
        return { held: q.held.filter((h) => h.name === name).map((h) => h.mode), pending: q.pending.filter((h) => h.name === name).map((h) => h.mode) };
    },

    async databases(who) {
        return (await indexedDB.databases()).map((d) => d.name ?? "").filter((n) => n.startsWith(who.store));
    },
};

window.ready = true;
