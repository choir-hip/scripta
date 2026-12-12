// To-device events handed to the client once. The crate may release a kept
// event a second time (after a restart between its handling and its
// forget, or from a second process on the store: README of matrix-crypto,
// "Handlers may see a kept event twice"). Each event the client gets has a
// stable id; the last WINDOW ids are kept in the driver's storage, so a
// repeat within the window, across restarts too, is not delivered again.

import type { DriverStorage } from "./storage.ts";
import { canonicalJson, digest } from "./validate.ts";

export const WINDOW = 2_048;
const KEY = "dedupe:window";

/** The stable id of a to-device event: verification steps by their flow, anything else by its whole content. */
export async function toDeviceId(sender: string, type: string, content: Readonly<Record<string, unknown>>): Promise<string> {
    const flow = typeof content.transaction_id === "string" ? content.transaction_id : null;
    const basis = type.startsWith("m.key.verification.") && flow ? ["v", sender, type, flow] : ["c", sender, type, canonicalJson(content)];
    return digest(canonicalJson(basis));
}

export class ToDeviceDedupe {
    private window: string[] | null = null;
    private readonly storage: DriverStorage;
    private readonly size: number;

    constructor(storage: DriverStorage, size = WINDOW) {
        this.storage = storage;
        this.size = size;
    }

    /** The ids not seen before, recorded (durably, before the caller hands them out). */
    async fresh(ids: readonly string[]): Promise<Set<string>> {
        if (ids.length === 0) return new Set();
        this.window ??= ((await this.storage.get(KEY)) as string[] | undefined) ?? [];
        const seen = new Set(this.window);
        const fresh = new Set<string>();
        for (const id of ids) if (!seen.has(id) && !fresh.has(id)) fresh.add(id);
        if (fresh.size > 0) {
            const next = [...this.window, ...fresh].slice(-this.size);
            await this.storage.write([[KEY, next]]);
            this.window = next;
        }
        return fresh;
    }
}
