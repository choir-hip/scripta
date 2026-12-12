import type { DriverStorage } from "./storage.ts";
/** Indices recorded per session: 0 to MAX_INDEX - 1. */
export declare const MAX_INDEX = 10000;
export declare const BUCKET = 256;
export type ReplayVerdict = {
    readonly verdict: "first";
}
/** The same event again (a re-sync, a re-render, a reload): not a replay. */
 | {
    readonly verdict: "same";
}
/**
 * Another event already carried this (session, index). `firstSeenOriginServerTs`
 * is that event's origin_server_ts; `earlier` says this copy claims an earlier one.
 */
 | {
    readonly verdict: "replay";
    readonly firstSeenOriginServerTs: number | null;
    readonly earlier: boolean;
}
/** Beyond the per-session bound: decrypts, but its replay status cannot be checked. */
 | {
    readonly verdict: "unverifiable";
}
/** A read-only process (decrypt-only) saw an index nobody recorded yet. */
 | {
    readonly verdict: "not-recorded";
};
export declare class ReplayGuard {
    private chain;
    private readonly storage;
    private readonly digestKey;
    private readonly readOnly;
    constructor(storage: DriverStorage, digestKey: CryptoKey, options?: {
        readonly readOnly?: boolean;
    });
    /**
     * Checks one decryption and, when it is the first, records it (durably,
     * before the caller hands out the plaintext). Serialised in this process.
     * A failed write rejects: the caller must not hand out the plaintext.
     */
    check(roomId: string, sessionId: string, index: number, eventId: string, originServerTs: number | null): Promise<ReplayVerdict>;
    private checkNow;
}
