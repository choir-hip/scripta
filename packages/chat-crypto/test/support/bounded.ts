// Tests that end on their own when they wait for something that never
// comes, by an event and not a clock: the event loop has nothing left to
// run but this module's own watch (no timer, immediate, socket or port of
// anyone else's, and no WebCrypto call in flight). A wait the code under
// test would end later (a timer of its own, a worker's message, a digest)
// keeps the loop busy, so is never taken for
// one that cannot end; only the per-test time limit ends that, and the
// runner reports it under the test's own name. Without this, a test left
// waiting empties the loop and the runner cancels it and every test after
// it in the file, so a failure shows up as a cascade of other tests.

import assert from "node:assert/strict";
import { test as nodeTest, type TestContext } from "node:test";

/** Generous for a loaded machine: a test that is merely slow is not failed by it. */
export const PER_TEST_TIMEOUT_MS = 600_000;

/** The process's own stdio, open throughout: never a wait of the code under test. */
const STDIO = new Set(["PipeWrap", "TTYWrap"]);

/**
 * WebCrypto calls in flight. Their work runs on libuv's thread pool, which
 * `getActiveResourcesInfo` does not list, so each is counted here from its
 * call until it settles (the driver's digests and key derivation use it).
 */
let subtleInFlight = 0;
const subtle = globalThis.crypto.subtle as unknown as Record<string, unknown>;
for (const name of ["digest", "encrypt", "decrypt", "sign", "verify", "deriveBits", "deriveKey", "importKey", "exportKey", "generateKey", "wrapKey", "unwrapKey"]) {
    const original = subtle[name];
    if (typeof original !== "function") continue;
    subtle[name] = function (this: unknown, ...args: unknown[]) {
        subtleInFlight += 1;
        const settled = () => void (subtleInFlight -= 1);
        try {
            const p = (original as (...a: unknown[]) => Promise<unknown>).apply(this, args);
            p.then(settled, settled);
            return p;
        } catch (e) {
            settled();
            throw e;
        }
    };
}

/**
 * This module's watches running now, innermost last (a test's own, then a
 * `raceIdle` inside it): one timer each. Only the innermost acts on idle,
 * since a wait it races is one its caller expects may not end.
 */
const watches = new Set<ReturnType<typeof setInterval>>();
const innermost = (w: ReturnType<typeof setInterval> | undefined) => [...watches].at(-1) === w;

/** Nothing left to run but this module's watches. */
function idleNow(): boolean {
    if (subtleInFlight > 0) return false;
    const active = process.getActiveResourcesInfo().filter((r) => !STDIO.has(r));
    return active.length === watches.size && active.every((r) => r === "Timeout");
}

/** `work`'s value, or `{ done: false }` once nothing is left to run and `work` has not settled (it never can). */
export async function raceIdle<T>(work: Promise<T>): Promise<{ done: true; value: T } | { done: false }> {
    let watch: ReturnType<typeof setInterval> | undefined;
    const idle = new Promise<{ done: false }>((resolve) => {
        watch = setInterval(() => {
            if (innermost(watch) && idleNow()) resolve({ done: false });
        }, 5);
        watches.add(watch);
    });
    try {
        return await Promise.race([work.then((value) => ({ done: true as const, value })), idle]);
    } finally {
        clearInterval(watch);
        watches.delete(watch!);
    }
}

/** `check`, failed with an assertion if it waits on a step that never comes. */
export async function bounded(check: Promise<void>): Promise<void> {
    const r = await raceIdle(check);
    if (!r.done) throw new assert.AssertionError({ message: "the check waits for a step that never came (nothing else is left to run)" });
}

/** `node:test`'s `test`, with each test bounded as above and given its own time limit. */
export function test(name: string, fn: (t: TestContext) => unknown): Promise<void> {
    return nodeTest(name, { timeout: PER_TEST_TIMEOUT_MS }, (t) => {
        // A test ended by its time limit leaves its watches running: stopped here, so the file can end.
        t.signal.addEventListener("abort", () => {
            for (const w of watches) clearInterval(w);
            watches.clear();
        });
        return bounded(Promise.resolve().then(() => fn(t)) as Promise<void>);
    });
}
