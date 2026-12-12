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
// With &live=<label> as well, each readwrite transaction that commits is
// also announced on the BroadcastChannel "chat-crypto-test-writes" as
// { label, db, stores, at } (`at` on the clock every context of the origin
// shares, performance.timeOrigin + now()): how the owner-lock test sees
// what a worker wrote, and when, from another tab.
const writes = [];
const driverConnections = [];
const search = new URL(self.location.href).searchParams;
const live = search.get("live");
const announce = live ? new BroadcastChannel("chat-crypto-test-writes") : null;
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
            t.addEventListener("complete", () => announce.postMessage({ label: live, db, stores: names, at: performance.timeOrigin + performance.now() }));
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
import { serveCryptoPort } from "/dist/worker-protocol/index.js";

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

serveCryptoPort(self, (transport) => new WasmCrypto({ binding, transport }));
