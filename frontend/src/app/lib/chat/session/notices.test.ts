// @vitest-environment node
import { describe, expect, it } from "vitest";
import { failure } from "../matrix/result";
import { bridgeFailure, matrixOutcome, NOTICE_TEXT } from "./notices";

describe("notices", () => {
    it("maps every notice to a fixed, name-free, non-quantum sentence", () => {
        for (const text of Object.values(NOTICE_TEXT)) {
            expect(text.length).toBeGreaterThan(10);
            expect(text).not.toMatch(/quantum|mike|scripta/i);
        }
    });

    it("maps bridge failures by HTTP status", () => {
        expect(bridgeFailure({ status: 401 })).toBe("app-session-ended");
        expect(bridgeFailure({ status: 403 })).toBe("account-unavailable");
        expect(bridgeFailure({ status: 404 })).toBe("account-unavailable");
        expect(bridgeFailure({ status: 409 })).toBe("account-unavailable");
        expect(bridgeFailure({ status: 400 })).toBe("refused");
        expect(bridgeFailure({ status: 422 })).toBe("refused");
        expect(bridgeFailure({ status: 408 })).toBe("retryable");
        expect(bridgeFailure({ status: 429 })).toBe("retryable");
        expect(bridgeFailure({ status: 503 })).toBe("retryable");
        expect(bridgeFailure(new Error("offline"))).toBe("retryable");
        expect(bridgeFailure(null)).toBe("retryable");
    });

    it("maps Matrix failures to session outcomes", () => {
        expect(matrixOutcome(failure("logged-out", false))).toBe("device-ended");
        expect(matrixOutcome(failure("bridge-failed", false, { status: 401 }))).toBe("app-session-ended");
        expect(matrixOutcome(failure("renewal-failed", false, { status: 401 }))).toBe("app-session-ended");
        expect(matrixOutcome(failure("bridge-failed", false, { status: 403 }))).toBe("account-unavailable");
        expect(matrixOutcome(failure("bridge-failed", false, { status: 404 }))).toBe("account-unavailable");
        expect(matrixOutcome(failure("renewal-failed", false, { status: 409 }))).toBe("account-unavailable");
        expect(matrixOutcome(failure("bridge-failed", true, { status: 503 }))).toBe("retry");
        expect(matrixOutcome(failure("session-mismatch", false))).toBe("broken");
        expect(matrixOutcome(failure("invalid-homeserver", false))).toBe("broken");
        expect(matrixOutcome(failure("network", true))).toBe("retry");
        expect(matrixOutcome(failure("forbidden", false))).toBe("broken");
    });
});
