// A driver's options over scripted doubles that count what they make,
// for the lifecycle tests (in process, and through the worker protocol):
// machines (closed once their `close` was called) and storage connections.
// The first wait at the armed point is held until `release()`; `reached`
// settles when it is. A test double: it does no cryptography.

import type { DriverOptions } from "../../src/driver.ts";
import { memoryStorageFactory, type DriverStorage, type DriverStorageFactory } from "../../src/storage.ts";
import type { CryptoTransport } from "../../src/transport.ts";
import { deferred, ScriptedCore } from "./scripted-core.ts";

/** Where the first call is held: each wait of an open's part in the lifecycle turn, and of a destroy and a close. */
export type Hold = "storage-open" | "storage-read" | "machine" | "restore" | "destroy" | "machine-close";

export function lifecycleRig() {
    const mem = memoryStorageFactory();
    const conns = { opened: 0, closed: 0 };
    const machines: ScriptedCore[] = [];
    /** Set: every storage reports itself deleted (another tab's destroy, the site's data cleared). */
    const deleted = { now: false };
    const gate = deferred();
    const reached = deferred();
    let hold: Hold | null = null;
    const take = async (at: Hold) => {
        if (hold !== at) return;
        hold = null;
        reached.resolve();
        await gate.promise;
    };
    const storage: DriverStorageFactory = {
        async open(name) {
            const inner = await mem.open(name);
            conns.opened += 1;
            await take("storage-open");
            let closed = false;
            const s: DriverStorage = {
                get deleted() {
                    return deleted.now;
                },
                async get(k) {
                    await take("storage-read");
                    return inner.get(k);
                },
                write: (e) => inner.write(e),
                async close() {
                    if (!closed) conns.closed += 1;
                    closed = true;
                },
            };
            return s;
        },
        async destroy(name) {
            await take("destroy");
            await mem.destroy(name);
        },
    };
    const options = (
        transport: CryptoTransport = {
            send: async () => ({ ok: true, body: "{}" }),
        },
    ): DriverOptions => ({
        core: async () => {
            const c = new ScriptedCore();
            machines.push(c);
            const status = c.crossSigningStatus.bind(c);
            c.crossSigningStatus = async () => {
                await take("restore");
                return status();
            };
            const close = c.close.bind(c);
            c.close = async () => {
                await close();
                await take("machine-close");
            };
            await take("machine");
            return c;
        },
        transport,
        storage,
        recreateAfterStop: true,
    });
    return {
        options,
        mem,
        /** Holds the next wait at `at`. */
        arm(at: Hold) {
            hold = at;
        },
        reached: reached.promise,
        release: () => gate.resolve(),
        deleteUnder: () => (deleted.now = true),
        /** Machines not closed, and storage connections not closed. */
        live: () => ({
            machines: machines.filter((c) => c.calls("close") === 0).length,
            connections: conns.opened - conns.closed,
        }),
        made: () => machines.length,
        /** The machine made last. */
        machine: () => machines[machines.length - 1],
    };
}
