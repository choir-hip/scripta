// Measures how long the binding's calls take in the two heaviest ordinary
// cases, to set the guards (WasmCoreOptions) an order of magnitude above:
// a share to a room of MEMBERS users (default 200), and a sync carrying
// EVENTS encrypted to-device events (default 500 room keys). Not a test
// (tests must not time the code): run it by hand and record the numbers
// in the README ("Timeouts").
//
//   node test/measure/timeouts.ts
//
// Every guarded call is timed through the core's clock: the guard arms a
// timer when a call starts and clears it when the call settles.

import { performance } from "node:perf_hooks";
import { memoryStorageFactory } from "../../src/storage.ts";
import { DEFAULT_WASM_OPTIONS, type Clock } from "../../src/wasm/core.ts";
import { WasmCrypto } from "../../src/wasm/index.ts";
import { Net } from "../support/net.ts";
import { loadBinding, must, Party, settle } from "../support/parties.ts";

const MEMBERS = Number(process.env.MEMBERS ?? 200);
const EVENTS = Number(process.env.EVENTS ?? 500);
const HYBRID = { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" };

const b = await loadBinding();
const longest = new Map<string, number>();
let label = "";

/** A clock that times each guarded call: armed at the start, cleared when it settles. */
function timingClock(): Clock {
    const started = new Map<ReturnType<typeof setTimeout>, number>();
    return {
        setTimeout(fn, ms) {
            const h = setTimeout(fn, ms);
            started.set(h, performance.now());
            return h;
        },
        clearTimeout(h) {
            const at = started.get(h as ReturnType<typeof setTimeout>);
            started.delete(h as ReturnType<typeof setTimeout>);
            clearTimeout(h as ReturnType<typeof setTimeout>);
            if (at !== undefined && label) longest.set(label, Math.max(longest.get(label) ?? 0, performance.now() - at));
        },
    };
}

function party(net: Net, user: string, device: string, timed = false): Party {
    const timeouts = timed ? { ...DEFAULT_WASM_OPTIONS, clock: timingClock() } : undefined;
    return new Party(net, user, device, new WasmCrypto({ binding: b, transport: net.transport(user, device), storage: memoryStorageFactory(), timeouts }));
}

async function measure(what: string, fn: () => Promise<unknown>): Promise<void> {
    label = what;
    const t0 = performance.now();
    await fn();
    const total = performance.now() - t0;
    label = "";
    console.log(`${what}: ${total.toFixed(0)} ms in all, the longest single binding call ${(longest.get(what) ?? 0).toFixed(0)} ms`);
}

// A share to MEMBERS users (each one device, cross-signed: the hybrid build sends to trusted devices only).
{
    const net = new Net();
    const alice = party(net, "@alice:a.test", "A1", true);
    await alice.open();
    must(await alice.port.bootstrapCrossSigning());
    must(await alice.port.setRoomEncryption("!big:a.test", HYBRID));
    const members: string[] = ["@alice:a.test"];
    for (let i = 0; i < MEMBERS; i++) {
        const p = party(net, `@m${i}:m.test`, `M${i}`);
        await p.open();
        must(await p.port.bootstrapCrossSigning());
        members.push(p.user);
    }
    await settle([alice], 1);
    await measure(`a first share to ${MEMBERS} members (queries, claims of both keys of each pair, the share)`, async () =>
        must(await alice.port.encryptRoomEvent({ roomId: "!big:a.test", members, type: "m.room.message", content: { body: "hello" } })),
    );
}

// A sync carrying EVENTS room keys (Bob shares EVENTS rooms with Alice before her sync).
{
    const net = new Net();
    const alice = party(net, "@alice:a.test", "A1", true);
    const bob = party(net, "@bob:b.test", "B1");
    for (const p of [alice, bob]) {
        await p.open();
        must(await p.port.bootstrapCrossSigning());
    }
    await settle([alice, bob], 1);
    for (let i = 0; i < EVENTS; i++) {
        must(await bob.port.setRoomEncryption(`!r${i}:b.test`, HYBRID));
        must(await bob.port.prepareRoom(`!r${i}:b.test`, ["@alice:a.test", "@bob:b.test"]));
    }
    await measure(`a sync with ${EVENTS} encrypted to-device events`, async () => {
        const out = must(await alice.port.receiveSync(net.sync("@alice:a.test", "A1")));
        if (out.roomKeys.length + out.undecryptableToDevice === 0) throw new Error("the sync carried nothing");
    });
}
