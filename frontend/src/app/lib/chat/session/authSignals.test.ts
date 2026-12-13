import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    AUTH_SYNC_CHANNEL,
    AUTH_SYNC_STORAGE_KEY,
    AUTH_USER_SIGN_OUT_EVENT,
} from "@/app/lib/authEvents";
import { browserAuthSignals, toAuthSignal } from "./authSignals";

describe("toAuthSignal", () => {
    it("preserves user and expired causes, and treats missing causes as unknown", () => {
        expect(toAuthSignal({ state: "signed-in", nonce: "1" })).toEqual({ state: "signed-in" });
        expect(toAuthSignal({ state: "signed-out", nonce: "1", cause: "user" })).toEqual({ state: "signed-out", cause: "user" });
        expect(toAuthSignal({ state: "signed-out", nonce: "1", cause: "expired" })).toEqual({ state: "signed-out", cause: "expired" });
        expect(toAuthSignal({ state: "signed-out", nonce: "1" })).toEqual({ state: "signed-out", cause: "unknown" });
    });
});

describe("browserAuthSignals", () => {
    const channels: FakeChannel[] = [];
    class FakeChannel {
        listeners = new Set<(event: MessageEvent) => void>();
        closed = false;
        constructor(readonly name: string) {
            channels.push(this);
        }
        addEventListener(_type: "message", fn: (event: MessageEvent) => void) {
            this.listeners.add(fn);
        }
        removeEventListener(_type: "message", fn: (event: MessageEvent) => void) {
            this.listeners.delete(fn);
        }
        emit(data: unknown) {
            for (const l of this.listeners) l({ data } as MessageEvent);
        }
        close() {
            this.closed = true;
        }
    }

    beforeEach(() => {
        channels.length = 0;
        vi.stubGlobal("BroadcastChannel", FakeChannel);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("receives channel and storage messages, deduplicates by nonce, ignores invalid data, and cleans up", () => {
        const listener = vi.fn();
        const unsub = browserAuthSignals().subscribe(listener);
        expect(channels).toHaveLength(1);
        expect(channels[0].name).toBe(AUTH_SYNC_CHANNEL);

        channels[0].emit({ state: "signed-out", nonce: "n1", cause: "user" });
        // Same nonce over storage is ignored.
        window.dispatchEvent(new StorageEvent("storage", { key: AUTH_SYNC_STORAGE_KEY, newValue: JSON.stringify({ state: "signed-out", nonce: "n1", cause: "user" }) }));
        // Unrelated, empty, or malformed storage values are ignored.
        window.dispatchEvent(new StorageEvent("storage", { key: "other", newValue: JSON.stringify({ state: "signed-out", nonce: "n2" }) }));
        window.dispatchEvent(new StorageEvent("storage", { key: AUTH_SYNC_STORAGE_KEY, newValue: null }));
        window.dispatchEvent(new StorageEvent("storage", { key: AUTH_SYNC_STORAGE_KEY, newValue: "{bad json" }));
        window.dispatchEvent(new StorageEvent("storage", { key: AUTH_SYNC_STORAGE_KEY, newValue: JSON.stringify({ state: "bad" }) }));

        expect(listener).toHaveBeenCalledTimes(1);
        expect(listener).toHaveBeenCalledWith({ state: "signed-out", cause: "user" });

        // Sliding window of 16 remembered nonces evicts the oldest so memory stays bounded.
        for (let i = 0; i < 16; i += 1) channels[0].emit({ state: "signed-in", nonce: `k${i}` });
        channels[0].emit({ state: "signed-in", nonce: "n1" });
        expect(listener).toHaveBeenCalledTimes(18);

        unsub();
        expect(channels[0].closed).toBe(true);
    });

    it("works via storage events alone when BroadcastChannel is unavailable", () => {
        vi.stubGlobal("BroadcastChannel", undefined);
        const listener = vi.fn();
        const unsub = browserAuthSignals().subscribe(listener);
        window.dispatchEvent(new StorageEvent("storage", { key: AUTH_SYNC_STORAGE_KEY, newValue: JSON.stringify({ state: "signed-out", nonce: "s1", cause: "expired" }) }));
        expect(listener).toHaveBeenCalledWith({ state: "signed-out", cause: "expired" });
        unsub();
    });

    it("delivers synchronous user sign-out window events before unmount cleanup", () => {
        const listener = vi.fn();
        const unsub = browserAuthSignals().subscribe(listener);
        window.dispatchEvent(new Event(AUTH_USER_SIGN_OUT_EVENT));
        expect(listener).toHaveBeenCalledWith({ state: "signed-out", cause: "user" });
        unsub();
        window.dispatchEvent(new Event(AUTH_USER_SIGN_OUT_EVENT));
        expect(listener).toHaveBeenCalledTimes(1);
    });
});
