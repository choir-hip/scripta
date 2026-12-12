// Timings, not a test (run.mjs --measure): the sync feed's worst case on
// IndexedDB in headless Chrome, against the worker protocol's 360 s call
// timeout. The real binding and machine, the driver's sealed IndexedDB
// storage, plaintext to-device events (the machine's cheapest; the feed's
// own cost, one storage write per step, is what grows one event at a time).
// The machine's refusals are made by a switch in front of it: each refusal
// ends its call, so one call feeds at most one refused step (500 events)
// one event at a time, and the rest in slices.
import * as binding from "/binding/index.mjs";
import { CoreError } from "/dist/core.js";
import { CryptoDriver } from "/dist/driver.js";
import { indexedDbStorageFactory } from "/dist/idb-storage.js";
import { memoryStorageFactory } from "/dist/storage.js";
import { WasmCore } from "/dist/wasm/core.js";
import { Homeserver, newHomeserverState } from "/test-support/homeserver.mjs";

await binding.initAsync();
const hs = new Homeserver(newHomeserverState());
const passed = [];
let stores = 0;

async function driver(refusals) {
    const user = "@measure:m.test";
    const device = `M${stores}`;
    const left = { n: refusals };
    const d = new CryptoDriver({
        core: async (p) => {
            const real = await WasmCore.open(binding, p);
            return new Proxy(real, {
                get(t, name, r) {
                    if (name === "receiveSyncChanges") {
                        return async (input) => {
                            if (left.n > 0 && input.toDevice.length > 1) {
                                left.n -= 1;
                                throw new CoreError("failed", "refused (measure)");
                            }
                            return t.receiveSyncChanges(input);
                        };
                    }
                    const v = Reflect.get(t, name, r);
                    return typeof v === "function" ? v.bind(t) : v;
                },
            });
        },
        transport: { send: async (q) => ({ ok: true, body: JSON.stringify(hs.answer(q.kind, user, device, JSON.parse(q.body), q.eventType)) }) },
        storage: indexedDbStorageFactory(memoryStorageFactory()),
        recreateAfterStop: true,
    });
    const opened = await d.open({ userId: user, deviceId: device, storeName: `measure-${stores++}`, passphrase: "measure" });
    if (!opened.ok) throw new Error(`open: ${opened.error.code}`);
    return d;
}

const events = (n) => Array.from({ length: n }, (_, i) => ({ sender: "@flood:f.test", type: "org.example.flood", content: { n: i } }));
const sync = (toDevice) => ({ since: null, nextBatch: "s1", toDevice, deviceLists: { changed: [], left: [] }, oneTimeKeyCounts: null, unusedFallbackKeyTypes: null });

async function timed(label, d, input) {
    const t0 = performance.now();
    const r = await d.receiveSync(input);
    const s = (performance.now() - t0) / 1000;
    if (!r.ok) throw new Error(`${label}: ${r.error.code}`);
    passed.push(`${label}: ${s.toFixed(1)} s (${r.value.toDevice.length} handed out)`);
}

try {
    await timed("12,000 events in slices of 500", await driver(0), sync(events(12_000)));
    // The worst case of one call: its first slice refused three times, then fed one event at a time, the other 23 in slices.
    const worst = await driver(3);
    const input = sync(events(12_000));
    for (let i = 0; i < 3; i++) {
        const r = await worst.receiveSync(input);
        if (r.ok || r.error.code !== "sync-failed") throw new Error("expected a refusal");
    }
    await timed("12,000 events, the refused slice's 500 one at a time and the rest in slices (one call's worst case)", worst, input);
    const alone = await driver(3);
    const five = sync(events(500));
    for (let i = 0; i < 3; i++) await alone.receiveSync(five);
    await timed("500 events one at a time", alone, five);
    window.done = { phase: "timings on IndexedDB in headless Chrome (not a test)", passed };
} catch (e) {
    window.done = { error: String(e?.stack ?? e) };
}
