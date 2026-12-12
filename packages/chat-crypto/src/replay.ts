// Replay protection for room events. The crypto crate has none for Megolm
// at this pin: the same ciphertext under another event id decrypts again.
// So each decryption's (room, session id, message index) is recorded with a
// keyed digest of the event id that first carried it and that event's
// origin_server_ts, before the plaintext is handed out.
//
// The design (README, "The replay records"):
// - Bounded per session by construction, with no global bound: an honest
//   sender rotates its session after at most 10,000 messages (upstream
//   clamps the rotation to 10,000; the driver clamps its own shares too),
//   so indices 0..MAX_INDEX-1 are recorded and nothing else. Nothing one
//   sender does can evict another sender's records, and nothing is pruned
//   except by `destroy()`.
// - "The same event again" is checked first and always holds: an event
//   accepted under (session, index) reads as itself for as long as the
//   records exist.
// - An index at or past MAX_INDEX (only a sender who ignores the rotation
//   limit gets there) is not recorded: its events decrypt with the verdict
//   `unverifiable`, which the client shows with a caution. It never hides
//   a message, and only that sender's own messages can get it.
// - Records are written in buckets of BUCKET indices: one decryption
//   writes one bucket. An entry is `<index base36>:<digest>:<origin seconds
//   base36>`, about 20 bytes per message received.
// - The digest is an HMAC of the event id under a key derived from the store
//   passphrase (sealed-storage.ts), 48 bits: a server cannot grind an event
//   id to collide with a recorded one without the key.

import { keyedDigest } from "./sealed-storage.ts";
import type { DriverStorage } from "./storage.ts";

/** Indices recorded per session: 0 to MAX_INDEX - 1. */
export const MAX_INDEX = 10_000;
export const BUCKET = 256;
const DIGEST_CHARS = 8;

export type ReplayVerdict =
    | { readonly verdict: "first" }
    /** The same event again (a re-sync, a re-render, a reload): not a replay. */
    | { readonly verdict: "same" }
    /**
     * Another event already carried this (session, index). `firstSeenOriginServerTs`
     * is that event's origin_server_ts; `earlier` says this copy claims an earlier one.
     */
    | { readonly verdict: "replay"; readonly firstSeenOriginServerTs: number | null; readonly earlier: boolean }
    /** Beyond the per-session bound: decrypts, but its replay status cannot be checked. */
    | { readonly verdict: "unverifiable" }
    /** A read-only process (decrypt-only) saw an index nobody recorded yet. */
    | { readonly verdict: "not-recorded" };

const sep = "\u0001";
const bucketKey = (room: string, session: string, b: number) => `replay:${room}${sep}${session}${sep}${b}`;

interface Entry {
    readonly digest: string;
    readonly seconds: number | null;
}

function parse(text: unknown): Map<number, Entry> {
    const out = new Map<number, Entry>();
    if (typeof text !== "string" || text === "") return out;
    for (const part of text.split(";")) {
        const [i, d, t] = part.split(":");
        if (i === undefined || d === undefined) continue;
        out.set(parseInt(i, 36), { digest: d, seconds: t ? parseInt(t, 36) : null });
    }
    return out;
}

function format(entries: Map<number, Entry>): string {
    return [...entries].map(([i, e]) => `${i.toString(36)}:${e.digest}:${e.seconds === null ? "" : e.seconds.toString(36)}`).join(";");
}

export class ReplayGuard {
    private chain: Promise<unknown> = Promise.resolve();
    private readonly storage: DriverStorage;
    private readonly digestKey: CryptoKey;
    private readonly readOnly: boolean;

    constructor(storage: DriverStorage, digestKey: CryptoKey, options: { readonly readOnly?: boolean } = {}) {
        this.storage = storage;
        this.digestKey = digestKey;
        this.readOnly = options.readOnly ?? false;
    }

    /**
     * Checks one decryption and, when it is the first, records it (durably,
     * before the caller hands out the plaintext). Serialised in this process.
     * A failed write rejects: the caller must not hand out the plaintext.
     */
    check(roomId: string, sessionId: string, index: number, eventId: string, originServerTs: number | null): Promise<ReplayVerdict> {
        const run = this.chain.then(() => this.checkNow(roomId, sessionId, index, eventId, originServerTs));
        this.chain = run.catch(() => undefined);
        return run;
    }

    private async checkNow(roomId: string, sessionId: string, index: number, eventId: string, originServerTs: number | null): Promise<ReplayVerdict> {
        if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_INDEX) return { verdict: "unverifiable" };
        const key = bucketKey(roomId, sessionId, Math.floor(index / BUCKET));
        const entries = parse(await this.storage.get(key));
        const digest = await keyedDigest(this.digestKey, eventId, DIGEST_CHARS);
        const seconds = originServerTs === null ? null : Math.floor(originServerTs / 1000);
        const found = entries.get(index);
        if (found) {
            if (found.digest === digest) return { verdict: "same" };
            const firstMs = found.seconds === null ? null : found.seconds * 1000;
            return { verdict: "replay", firstSeenOriginServerTs: firstMs, earlier: seconds !== null && found.seconds !== null && seconds < found.seconds };
        }
        if (this.readOnly) return { verdict: "not-recorded" };
        entries.set(index, { digest, seconds });
        await this.storage.write([[key, format(entries)]]);
        return { verdict: "first" };
    }
}
