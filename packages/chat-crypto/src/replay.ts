// Replay protection for room events. The crypto crate has none for Megolm
// at this pin: the same ciphertext under another event id decrypts again.
// So each decryption's (session id, message index) is recorded with the
// event id that first carried it, in the driver's storage, before the
// plaintext is handed out; a second event id for the same pair is a replay.
//
// Bounds (README, "The replay records"):
// - per session at most MAX_INDICES_PER_SESSION indices; a session that
//   reaches it is retired;
// - at most MAX_SESSIONS sessions with records; past that the least recently
//   used tenth are retired;
// - records are written in buckets of BUCKET indices, so one decryption
//   writes at most one bucket and the session's small meta record.
// A retired session keeps only a marker (its room and id), and its events
// are reported `replay-window-passed`, never rendered: eviction fails
// closed. Inbound Megolm sessions are never deleted, so an old ciphertext
// always decrypts again; forgetting its record without the marker would let
// a replay through. The markers grow by one short key per retired session.

import type { DriverStorage } from "./storage.ts";

export const MAX_INDICES_PER_SESSION = 10_000;
export const MAX_SESSIONS = 2_000;
export const BUCKET = 256;

export type ReplayVerdict =
    | { readonly verdict: "first" }
    /** The same event again (a re-sync, a re-render): not a replay. */
    | { readonly verdict: "same" }
    | { readonly verdict: "replay"; readonly firstEventId: string }
    | { readonly verdict: "window-passed" };

interface Meta {
    /** Indices recorded. */
    n: number;
    /** Last use (milliseconds), for eviction. */
    u: number;
    /** Buckets written. */
    b: number[];
}

const sep = "\u0001";
const metaKey = (s: string) => `replay:m:${s}`;
const bucketKey = (s: string, b: number) => `replay:b:${s}${sep}${b}`;
const retiredKey = (s: string) => `replay:r:${s}`;

export class ReplayGuard {
    private chain: Promise<unknown> = Promise.resolve();
    private sessions: number | null = null;
    private readonly storage: DriverStorage;
    private readonly now: () => number;
    private readonly limits: { readonly perSession: number; readonly sessions: number };

    constructor(
        storage: DriverStorage,
        now: () => number = () => Date.now(),
        limits = { perSession: MAX_INDICES_PER_SESSION, sessions: MAX_SESSIONS },
    ) {
        this.storage = storage;
        this.now = now;
        this.limits = limits;
    }

    /** Records (or checks) one decryption. Serialised: two checks never interleave their read and write. */
    check(roomId: string, sessionId: string, index: number, eventId: string): Promise<ReplayVerdict> {
        const run = this.chain.then(() => this.checkNow(roomId, sessionId, index, eventId));
        this.chain = run.catch(() => undefined);
        return run;
    }

    private async checkNow(roomId: string, sessionId: string, index: number, eventId: string): Promise<ReplayVerdict> {
        const s = `${roomId}${sep}${sessionId}`;
        if ((await this.storage.get(retiredKey(s))) !== undefined) return { verdict: "window-passed" };
        const b = Math.floor(index / BUCKET);
        const bucket = ((await this.storage.get(bucketKey(s, b))) as Record<string, string> | undefined) ?? {};
        const first = bucket[String(index)];
        if (first !== undefined) return first === eventId ? { verdict: "same" } : { verdict: "replay", firstEventId: first };

        const meta = ((await this.storage.get(metaKey(s))) as Meta | undefined) ?? null;
        if (meta && meta.n >= this.limits.perSession) {
            await this.retire([s]);
            return { verdict: "window-passed" };
        }
        const next: Meta = { n: (meta?.n ?? 0) + 1, u: this.now(), b: meta?.b.includes(b) ? meta.b : [...(meta?.b ?? []), b] };
        await this.storage.write([
            [bucketKey(s, b), { ...bucket, [String(index)]: eventId }],
            [metaKey(s), next],
        ]);
        if (!meta) {
            this.sessions = (this.sessions ?? (await this.storage.keys("replay:m:")).length - 1) + 1;
            if (this.sessions > this.limits.sessions) await this.evict(s);
        }
        return { verdict: "first" };
    }

    /** Retires the least recently used tenth of the sessions (never `keep`, the one just recorded). */
    private async evict(keep: string): Promise<void> {
        const keys = await this.storage.keys("replay:m:");
        const metas = await Promise.all(keys.map(async (k) => ({ s: k.slice("replay:m:".length), meta: (await this.storage.get(k)) as Meta })));
        const victims = metas
            .filter((m) => m.s !== keep)
            .sort((a, b) => a.meta.u - b.meta.u)
            .slice(0, Math.max(1, Math.floor(metas.length / 10)))
            .map((m) => m.s);
        await this.retire(victims);
    }

    private async retire(sessions: readonly string[]): Promise<void> {
        const entries: [string, unknown][] = [];
        for (const s of sessions) {
            const meta = (await this.storage.get(metaKey(s))) as Meta | undefined;
            for (const b of meta?.b ?? []) entries.push([bucketKey(s, b), undefined]);
            entries.push([metaKey(s), undefined], [retiredKey(s), 1]);
        }
        await this.storage.write(entries);
        this.sessions = (await this.storage.keys("replay:m:")).length;
    }
}
