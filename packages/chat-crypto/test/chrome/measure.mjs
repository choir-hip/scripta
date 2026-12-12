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

/** Time spent inside the machine's sync call, in ms, summed (for the quiet-sync measurement). */
const machine = { ms: 0 };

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
                            const t0 = performance.now();
                            try {
                                return await t.receiveSyncChanges(input);
                            } finally {
                                machine.ms += performance.now() - t0;
                            }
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

/**
 * Quiet syncs (no to-device event, no changed device list, the same key
 * counts each time), in sequence: the whole call and the machine's part of
 * it (its account write), per sync.
 */
async function quiet(label, asServer) {
    const user = "@measure:m.test";
    const device = `M${stores}`;
    const d = await driver(0);
    const times = [];
    const inMachine = [];
    const n = 40;
    for (let i = 0; i <= n; i++) {
        const input = { since: i === 0 ? null : `q${i}`, nextBatch: `q${i + 1}`, toDevice: [], deviceLists: { changed: [], left: [] }, oneTimeKeyCounts: asServer ? hs.counts(user, device) : null, unusedFallbackKeyTypes: asServer ? hs.unusedFallbacks(user, device) : null };
        const m0 = machine.ms;
        const t0 = performance.now();
        const r = await d.receiveSync(input);
        const ms = performance.now() - t0;
        if (!r.ok) throw new Error(`${label}: ${r.error.code}`);
        // The first sync after open is not quiet for the machine (its first report): left out.
        if (i > 0) {
            times.push(ms);
            inMachine.push(machine.ms - m0);
        }
    }
    const at = (xs, q) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))];
    passed.push(
        `${label}: ${n} quiet syncs, per sync median ${at(times, 0.5).toFixed(1)} ms (machine ${at(inMachine, 0.5).toFixed(1)} ms), p90 ${at(times, 0.9).toFixed(1)} ms (machine ${at(inMachine, 0.9).toFixed(1)} ms), max ${Math.max(...times).toFixed(1)} ms`,
    );
}

try {
    if (new URLSearchParams(location.search).has("quiet")) {
        await quiet("quiet, no key counts", false);
        await quiet("quiet, the key counts the server holds (the same each time once uploaded)", true);
        window.done = { phase: "quiet syncs on IndexedDB in headless Chrome (not a test)", passed };
        throw null;
    }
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
    // Every slice refused, always: each call after the third feeds one refused step alone and ends on the next.
    const every = await driver(Infinity);
    const all = sync(events(12_000));
    let worstCall = 0;
    let total = 0;
    let calls = 0;
    for (;;) {
        const t0 = performance.now();
        const r = await every.receiveSync(all);
        const s = (performance.now() - t0) / 1000;
        worstCall = Math.max(worstCall, s);
        total += s;
        calls += 1;
        if (r.ok) break;
        if (r.error.code !== "sync-failed" || calls > 100) throw new Error(`every slice refused: ${r.error.code} after ${calls} calls`);
    }
    passed.push(`12,000 events, every slice refused: ${calls} calls, the worst ${worstCall.toFixed(1)} s, ${total.toFixed(1)} s in all`);
    window.done = { phase: "timings on IndexedDB in headless Chrome (not a test)", passed };
} catch (e) {
    if (e !== null) window.done = { error: String(e?.stack ?? e) };
}
