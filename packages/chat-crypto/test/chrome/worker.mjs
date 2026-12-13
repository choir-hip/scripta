// A dedicated worker running WasmCrypto over the worker protocol: what the
// web app's crypto worker does. The binding is the built package (served at
// /binding/), the port the built package (/dist/). One message outside the
// protocol, for this test only: { t: "test-trap" } makes the module trap
// (a synchronous panic in an upstream call on a throwaway machine).
//
// Loaded as worker.mjs?instrument=1, it records every IndexedDB write made
// in it (each readwrite transaction, and each put, add, delete and clear,
// with its database, object store and key) from before the binding loads,
// and answers { t: "test-writes" } with them: how the decrypt-only test
// pins what that process writes. It also keeps the driver's database
// connections, and { t: "test-drop" } closes them the way a browser does
// (WebKit, when an app is backgrounded): closed, then a close event.
//
// With &live=<label> as well, each readwrite transaction is announced on
// the BroadcastChannel "chat-crypto-test-writes" when it is made
// ({ label, kind: "tx", n, db, stores, at }) and when it commits or aborts
// ({ kind: "commit" | "abort", n, ... }), `at` on the clock every context
// of the origin shares (performance.timeOrigin + now()): how the owner-lock
// test sees what a worker wrote, and when, from another tab.
//
// With &locks=1 the port is served through withStoreLocks (the worker's
// writer and alive locks; &previous=<ms> sets previousWriterWithinMs), and
// the worker announces { kind: "machine-open" } when the store's machine is
// about to be made (both locks held), and { kind: "lost", failed } at a
// loss (`failed`: the calls in flight it answered not-open). Chrome drops
// a BroadcastChannel post made after self.close(), so from the loss on
// the worker reports to the test server instead, by synchronous XHR
// (POST /hs/observe, which nothing in the realm's closing can drop): the
// loss itself, and every readwrite transaction made, committed or aborted
// and every `ok` result posted after it. /hs/observed gives them back.
//
// With &results=1, every `ok` result the worker posts is announced
// ({ kind: "result-ok", method }): how the test shows the page refused an
// `ok` its worker did send.
const writes = [];
const driverConnections = [];
const search = new URL(self.location.href).searchParams;
const live = search.get("live");
const announce = live ? new BroadcastChannel("chat-crypto-test-writes") : null;
const say = (m) => announce?.postMessage({ label: live, at: performance.timeOrigin + performance.now(), ...m });
/** Set at the loss: from then on, what the realm does is reported by synchronous XHR. */
let lostAt = null;
const observe = (m) => {
    const x = new XMLHttpRequest();
    x.open("POST", "/hs/observe", false);
    x.send(JSON.stringify({ label: live, at: performance.timeOrigin + performance.now(), ...m }));
};
const record = (m) => {
    say(m);
    if (lostAt !== null) observe({ ...m, afterLoss: true });
};
// Which method each call is (results carry only the call's id).
const methods = new Map();
self.addEventListener("message", (e) => {
    if (e.data?.t === "call") methods.set(e.data.id, e.data.method);
});
const postResult = self.postMessage.bind(self);
self.postMessage = (m, ...rest) => {
    if (m?.t === "result" && m.result?.ok) {
        const method = methods.get(m.id) ?? null;
        if (lostAt !== null) observe({ kind: "ok-after-loss", method, afterLoss: true });
        if (search.get("results") === "1") say({ kind: "result-ok", method });
    }
    return postResult(m, ...rest);
};
let txCount = 0;
if (search.get("instrument") === "1") {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, ...rest) {
        const r = open.call(this, name, ...rest);
        if (String(name).endsWith("::chat-crypto-driver")) r.addEventListener("success", () => driverConnections.push(r.result));
        return r;
    };
    const tx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
        if (mode === "readwrite") writes.push({ op: "readwrite", db: this.name, stores: [].concat(stores).map(String) });
        const t = tx.call(this, stores, mode, ...rest);
        if (mode === "readwrite" && announce) {
            const db = this.name;
            const names = [].concat(stores).map(String);
            const n = ++txCount;
            record({ kind: "tx", n, db, stores: names });
            t.addEventListener("complete", () => record({ kind: "commit", n, db, stores: names }));
            t.addEventListener("abort", () => record({ kind: "abort", n, db, stores: names }));
        }
        return t;
    };
    const keyText = (k) => {
        if (k === undefined) return null;
        if (typeof k === "string") return k;
        if (k instanceof ArrayBuffer || ArrayBuffer.isView(k)) return `bytes:${new TextDecoder().decode(k)}`;
        if (Array.isArray(k)) return k.map(keyText).join("/");
        return String(k);
    };
    for (const op of ["put", "add", "delete", "clear"]) {
        const f = IDBObjectStore.prototype[op];
        IDBObjectStore.prototype[op] = function (...args) {
            const key = op === "put" || op === "add" ? (args[1] ?? (this.keyPath ? null : undefined)) : args[0];
            writes.push({ op, db: this.transaction.db.name, store: this.name, key: keyText(key) });
            return f.apply(this, args);
        };
    }
}
const binding = await import("/binding/index.mjs");
import { WasmCrypto } from "/dist/wasm/index.js";
import { serveCryptoPort, withStoreLocks } from "/dist/worker-protocol/index.js";

await binding.initAsync();

self.addEventListener("message", async (e) => {
    if (e.data?.t === "test-writes") {
        self.postMessage({ t: "test-writes", writes });
        return;
    }
    if (e.data?.t === "test-drop") {
        for (const db of driverConnections.splice(0)) {
            db.close();
            db.onclose?.(new Event("close"));
        }
        self.postMessage({ t: "test-dropped" });
        return;
    }
    if (e.data?.t !== "test-trap") return;
    const m = await binding.OlmMachine.initialize(new binding.UserId("@trap:test"), new binding.DeviceId("TRAP"));
    try {
        m.getUserDevices(new binding.UserId("@trap:test"), Number.NaN);
    } catch {
        // The RuntimeError: expected.
    }
    self.postMessage({ t: "test-trapped", healthy: binding.hybridModuleHealthy() });
});

if (search.get("locks") === "1") {
    const previous = search.get("previous");
    serveCryptoPort(self, (transport) => {
        const inner = new WasmCrypto({ binding, transport });
        const open = inner.open.bind(inner);
        inner.open = (p) => {
            say({ kind: "machine-open" });
            return open(p);
        };
        return withStoreLocks(inner, {
            previousWriterWithinMs: previous ? Number(previous) : undefined,
            onLost: ({ failed }) => {
                lostAt = performance.timeOrigin + performance.now();
                say({ kind: "lost", failed });
                observe({ kind: "lost", failed });
            },
        });
    });
} else if (search.get("bare") === "1") {
    // Neither the locks nor the opt-out: a stored store is refused.
    serveCryptoPort(self, (transport) => new WasmCrypto({ binding, transport }));
} else {
    // The suite's own workers: one store per test, opened by one worker at a time (or two on purpose, to test the driver alone).
    serveCryptoPort(self, (transport) => new WasmCrypto({ binding, transport }), { storesWithoutLocks: true });
}
