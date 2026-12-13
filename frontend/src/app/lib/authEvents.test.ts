import { afterEach, describe, expect, it, vi } from "vitest";
import {
    authenticatedFetch,
    AUTH_SESSION_INVALIDATED_EVENT,
    parseAuthSyncMessage,
} from "./authEvents";

describe("authenticatedFetch", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("always includes cookies and invalidates auth after a 401", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(new Response(null, { status: 401 }));
        const listener = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        window.addEventListener(AUTH_SESSION_INVALIDATED_EVENT, listener);

        await authenticatedFetch("/api/projects", { credentials: "omit" });

        expect(fetchMock).toHaveBeenCalledWith(
            "/api/projects",
            expect.objectContaining({ credentials: "include" }),
        );
        expect(listener).toHaveBeenCalledTimes(1);
        window.removeEventListener(AUTH_SESSION_INVALIDATED_EVENT, listener);
    });

    it("does not invalidate auth for successful responses", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
        );
        const listener = vi.fn();
        window.addEventListener(AUTH_SESSION_INVALIDATED_EVENT, listener);

        await authenticatedFetch("/api/projects");

        expect(listener).not.toHaveBeenCalled();
        window.removeEventListener(AUTH_SESSION_INVALIDATED_EVENT, listener);
    });
});

describe("parseAuthSyncMessage", () => {
    it("reads a message with or without a cause, and nothing else", () => {
        expect(parseAuthSyncMessage({ state: "signed-out", nonce: "n", cause: "user" })).toEqual({ state: "signed-out", nonce: "n", cause: "user" });
        expect(parseAuthSyncMessage({ state: "signed-in", nonce: "n" })).toEqual({ state: "signed-in", nonce: "n" });
        // An older tab sends no cause.
        expect(parseAuthSyncMessage({ state: "signed-out", nonce: "n" })).toEqual({ state: "signed-out", nonce: "n" });
        expect(parseAuthSyncMessage({ state: "signed-out", nonce: "n", cause: "admin" })).toBeNull();
        expect(parseAuthSyncMessage({ state: "other", nonce: "n" })).toBeNull();
        expect(parseAuthSyncMessage({ state: "signed-out" })).toBeNull();
        expect(parseAuthSyncMessage("signed-out")).toBeNull();
        expect(parseAuthSyncMessage(null)).toBeNull();
    });
});
