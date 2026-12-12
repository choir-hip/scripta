// A clock the test moves by hand: timers fire only when `advance` passes
// their deadline, so no test waits on real time.

import { AssertionError } from "node:assert";

export class ManualClock {
    now = 0;
    private next = 0;
    private readonly timers = new Map<number, { at: number; fn: () => void }>();

    setTimeout = (fn: () => void, ms: number): unknown => {
        const id = this.next++;
        this.timers.set(id, { at: this.now + ms, fn });
        // A timer of 0 ms (or less) fires on the next turn, as a browser's does: no `advance` needed.
        if (!(ms > 0))
            setImmediate(() => {
                if (this.timers.delete(id)) fn();
            });
        return id;
    };

    clearTimeout = (handle: unknown): void => {
        this.timers.delete(handle as number);
    };

    /** Timers waiting. */
    get pending(): number {
        return this.timers.size;
    }

    /** Moves time on, firing every timer due (in order), and lets the promises they settle run. */
    async advance(ms: number): Promise<void> {
        const until = this.now + ms;
        for (;;) {
            const due = [...this.timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due) break;
            this.timers.delete(due[0]);
            this.now = due[1].at;
            due[1].fn();
            await settled();
        }
        this.now = until;
        await settled();
    }
}

/** Lets every queued promise callback run (a few macrotask turns: no time passes). */
export async function settled(turns = 5): Promise<void> {
    for (let i = 0; i < turns; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * The value of a promise that must already be settling: after `turns` turns
 * it has settled, or the test fails now (an assertion, not a wait on any
 * timer). For checks that would otherwise hang until a real timeout.
 */
export async function answered<T>(promise: Promise<T>, what: string, turns = 20): Promise<T> {
    let done = false;
    let value: T | undefined;
    void promise.then((v) => {
        done = true;
        value = v;
    });
    await settled(turns);
    if (!done) throw new AssertionError({ message: `no answer: ${what}` });
    return value as T;
}
