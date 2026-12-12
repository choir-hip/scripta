// A clock the test moves by hand: timers fire only when `advance` passes
// their deadline, so no test waits on real time.

export class ManualClock {
    now = 0;
    private next = 0;
    private readonly timers = new Map<number, { at: number; fn: () => void }>();

    setTimeout = (fn: () => void, ms: number): unknown => {
        const id = this.next++;
        this.timers.set(id, { at: this.now + ms, fn });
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
