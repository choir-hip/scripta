// A channel that carries every message as JSON text, the way a native
// bridge does: what does not survive JSON (an `undefined`, a byte array, a
// Map, a function) is recorded as a violation, so a test can assert that
// the port never relies on structured cloning.

import type { CryptoPort } from "../../src/port.ts";
import type { CryptoTransport } from "../../src/transport.ts";
import { serveCryptoPort, type Endpoint, type ServeOptions, type SpawnedCryptoSide } from "../../src/worker-protocol/index.ts";

type Listener = (event: { readonly data: unknown }) => void;

/** Where a value would not survive JSON unchanged (a path for each). */
export function jsonViolations(value: unknown, path = "$"): string[] {
    if (value === null || typeof value === "string" || typeof value === "boolean") return [];
    if (typeof value === "number") return Number.isFinite(value) ? [] : [`${path}: ${value}`];
    if (Array.isArray(value)) return value.flatMap((x, i) => jsonViolations(x, `${path}[${i}]`));
    if (typeof value === "object") {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) return [`${path}: a ${(value as object).constructor?.name ?? "class instance"}`];
        return Object.entries(value as Record<string, unknown>).flatMap(([k, x]) => jsonViolations(x, `${path}.${k}`));
    }
    return [`${path}: ${typeof value}`];
}

/** Two endpoints joined by JSON text. */
export function jsonPair(violations: string[]): [Endpoint, Endpoint] {
    const sets: [Set<Listener>, Set<Listener>] = [new Set(), new Set()];
    const end = (mine: Set<Listener>, theirs: Set<Listener>): Endpoint => ({
        postMessage(message) {
            violations.push(...jsonViolations(message));
            const text = JSON.stringify(message);
            queueMicrotask(() => {
                for (const l of theirs) l({ data: JSON.parse(text) as unknown });
            });
        },
        addEventListener: (_t, l) => void mine.add(l),
        removeEventListener: (_t, l) => void mine.delete(l),
    });
    return [end(sets[0], sets[1]), end(sets[1], sets[0])];
}

/** A crypto side served over JSON text, for `CryptoWorkerClient`'s `spawn`. */
export function jsonSide(makePort: (t: CryptoTransport) => CryptoPort, violations: string[], options: ServeOptions = {}): () => SpawnedCryptoSide {
    return () => {
        const [side, client] = jsonPair(violations);
        let port: CryptoPort | null = null;
        const served = serveCryptoPort(
            side,
            (t) => (port = makePort(t)),
            options,
        );
        // A worker's realm ends with it, and with it the store it held: here, in one realm, the port is closed instead.
        return {
            endpoint: client,
            terminate: () => {
                served.close();
                void (port as CryptoPort | null)?.close();
            },
        };
    };
}
