// Every transport code and every crypto error, by name, against what the
// loop and the send path do with it. Each table is a Record over the whole
// code union: a code added upstream fails to type-check here until it has a
// row (the type-level exhaustiveness check).

import { describe, expect, it } from "vitest";
import { portError } from "@/__tests__/support/chatPortDouble";
import type { CryptoErrorCode } from "./cryptoPortTypes";
import { isCryptoStop, sendErrorAction, sendTransportAction, syncErrorAction, transportAction } from "./decisions";
import { decryptErrorAction } from "./eventKinds";
import { failure, type FailureCode } from "./matrix/result";

const net = { a: "backoff", reason: "network", afterMs: null, long: false } as const;
const climb = { a: "climb" } as const;
const internal = { a: "stop", reason: "internal" } as const;

const SYNC_TRANSPORT: Record<FailureCode, { retryable: unknown; notRetryable: unknown }> = {
    network: { retryable: net, notRetryable: net },
    deadline: { retryable: net, notRetryable: net },
    "token-missing": { retryable: net, notRetryable: net },
    "server-error": { retryable: { a: "backoff", reason: "server", afterMs: null, long: false }, notRetryable: { a: "backoff", reason: "server", afterMs: null, long: false } },
    aborted: { retryable: net, notRetryable: net },
    "rate-limited": { retryable: { a: "backoff", reason: "rate-limited", afterMs: 7, long: false }, notRetryable: { a: "backoff", reason: "rate-limited", afterMs: 7, long: false } },
    "bad-response": { retryable: { a: "backoff", reason: "bad-response", afterMs: null, long: true }, notRetryable: { a: "backoff", reason: "bad-response", afterMs: null, long: true } },
    "token-rejected": { retryable: { a: "token-rejected" }, notRetryable: { a: "token-rejected" } },
    "renewal-failed": { retryable: { a: "backoff", reason: "token", afterMs: null, long: false }, notRetryable: { a: "session", signal: { kind: "sign-in-needed", code: "renewal-failed" } } },
    "bridge-failed": { retryable: { a: "backoff", reason: "token", afterMs: null, long: false }, notRetryable: { a: "session", signal: { kind: "sign-in-needed", code: "bridge-failed" } } },
    "invalid-homeserver": { retryable: { a: "session", signal: { kind: "sign-in-needed", code: "invalid-homeserver" } }, notRetryable: { a: "session", signal: { kind: "sign-in-needed", code: "invalid-homeserver" } } },
    "not-signed-in": { retryable: { a: "session", signal: { kind: "sign-in-needed", code: "not-signed-in" } }, notRetryable: { a: "session", signal: { kind: "sign-in-needed", code: "not-signed-in" } } },
    "logged-out": { retryable: { a: "session", signal: { kind: "session-ended", code: "logged-out" } }, notRetryable: { a: "session", signal: { kind: "session-ended", code: "logged-out" } } },
    "session-mismatch": { retryable: { a: "session", signal: { kind: "session-ended", code: "session-mismatch" } }, notRetryable: { a: "session", signal: { kind: "session-ended", code: "session-mismatch" } } },
    "since-refused": { retryable: { a: "start-over" }, notRetryable: { a: "start-over" } },
    refused: { retryable: climb, notRetryable: climb },
    forbidden: { retryable: climb, notRetryable: climb },
    "not-found": { retryable: climb, notRetryable: climb },
    "interactive-auth-required": { retryable: climb, notRetryable: climb },
    "response-too-large": { retryable: { a: "shrink" }, notRetryable: { a: "shrink" } },
    redirect: { retryable: { a: "stop", reason: "redirect" }, notRetryable: { a: "stop", reason: "redirect" } },
    "invalid-argument": { retryable: internal, notRetryable: internal },
    "unencrypted-refused": { retryable: internal, notRetryable: internal },
    "device-left-over": { retryable: internal, notRetryable: internal },
};

describe("transportAction (sync and filter upload)", () => {
    it.each(Object.entries(SYNC_TRANSPORT))("%s", (code, expected) => {
        const f = (retryable: boolean) => failure(code as FailureCode, retryable, { retryAfterMs: 7 });
        expect(transportAction(f(true), false)).toEqual(expected.retryable);
        expect(transportAction(f(false), false)).toEqual(expected.notRetryable);
    });

    it("an abort of the loop's own stop() stops; anything else stopping too", () => {
        expect(transportAction(failure("aborted", true), true)).toEqual({ a: "stop", reason: "stopped" });
        expect(transportAction(failure("network", true), true)).toEqual(net);
    });

    it("a code outside the union (a newer transport) is not silently mapped", () => {
        expect(transportAction(failure("future" as FailureCode, true), false)).toBe("future");
    });
});

const S = (failureCode: string) => ({ a: "fail", failure: { code: failureCode } });
const SEND_TRANSPORT: Record<FailureCode, unknown> = {
    "logged-out": { a: "session", signal: { kind: "session-ended", code: "logged-out" } },
    "session-mismatch": { a: "session", signal: { kind: "session-ended", code: "session-mismatch" } },
    "invalid-argument": S("internal"),
    "rate-limited": { a: "retry", afterMs: 7 },
    network: "by-retryable",
    "server-error": "by-retryable",
    deadline: "by-retryable",
    aborted: "by-retryable",
    "token-missing": "by-retryable",
    "token-rejected": "by-retryable",
    "renewal-failed": "by-retryable",
    "bridge-failed": "by-retryable",
    "not-signed-in": "by-retryable",
    "invalid-homeserver": "by-retryable",
    "since-refused": "by-retryable",
    "unencrypted-refused": "by-retryable",
    "interactive-auth-required": "by-retryable",
    "response-too-large": "by-retryable",
    "bad-response": "by-retryable",
    forbidden: "by-retryable",
    "not-found": "by-retryable",
    refused: "by-retryable",
    redirect: "by-retryable",
    "device-left-over": "by-retryable",
};

describe("sendTransportAction (member list and sendEncrypted)", () => {
    it.each(Object.entries(SEND_TRANSPORT))("%s", (code, expected) => {
        for (const retryable of [true, false]) {
            const got = sendTransportAction(failure(code as FailureCode, retryable, { retryAfterMs: 7 }));
            if (expected === "by-retryable") expect(got).toEqual(retryable ? { a: "retry", afterMs: null } : { a: "fail", failure: { code: "not-sent", retryable: false } });
            else expect(got).toEqual(expected);
        }
    });

    it("content over the limit is too long; another refused argument is a bug", () => {
        expect(sendTransportAction(failure("invalid-argument", false, { argument: "content" }))).toEqual(S("too-long"));
        expect(sendTransportAction(failure("invalid-argument", false, { argument: "roomId" }))).toEqual(S("internal"));
    });

    it("a code outside the union is not silently mapped", () => {
        expect(sendTransportAction(failure("future" as FailureCode, true))).toBe("future");
    });
});

type Row = { sync: unknown; send: unknown; decrypt: "stop" | "storage" | "error"; stop: boolean };
const cs = { a: "crypto-stop" } as const;
const stopRow: Row = { sync: cs, send: cs, decrypt: "stop", stop: true };
const bug: Row = { sync: { a: "stop" }, send: S("internal"), decrypt: "error", stop: false };
const CRYPTO: Record<CryptoErrorCode, Row> = {
    "module-stopped": stopRow,
    "not-open": stopRow,
    "store-deleted": stopRow,
    "store-unavailable": stopRow,
    "store-incomplete": stopRow,
    "wrong-passphrase": stopRow,
    "already-open": stopRow,
    "store-in-use": stopRow,
    "read-only": stopRow,
    "protocol-mismatch": stopRow,
    "sync-failed": { sync: { a: "refetch" }, send: S("internal"), decrypt: "error", stop: false },
    "sync-out-of-order": { sync: { a: "start-over", contentMayBeLost: false }, send: S("internal"), decrypt: "error", stop: false },
    "sync-unprocessable": { sync: { a: "start-over", contentMayBeLost: true }, send: S("internal"), decrypt: "error", stop: false },
    "storage-failed": { sync: { a: "refeed" }, send: { a: "pause" }, decrypt: "storage", stop: false },
    internal: { sync: { a: "backoff" }, send: S("internal"), decrypt: "error", stop: false },
    "sync-in-flight": bug,
    "invalid-argument": bug,
    "transport-failed": { sync: { a: "stop" }, send: "by-retryable", decrypt: "error", stop: false },
    "room-not-encrypted": { sync: { a: "stop" }, send: { a: "refeed-encryption" }, decrypt: "error", stop: false },
    "room-unsupported": { sync: { a: "stop" }, send: S("room-unsupported"), decrypt: "error", stop: false },
    "identity-needs-acknowledgement": { sync: { a: "stop" }, send: { a: "fail", failure: { code: "identity-needs-acknowledgement", users: ["@u:hs"] } }, decrypt: "error", stop: false },
    "own-identity-not-ready": { sync: { a: "stop" }, send: { a: "fail", failure: { code: "own-identity-not-ready", reason: "r" } }, decrypt: "error", stop: false },
    "room-key-not-shared": { sync: { a: "stop" }, send: S("could-not-reach-devices"), decrypt: "error", stop: false },
    "claims-did-not-settle": { sync: { a: "stop" }, send: S("could-not-reach-devices"), decrypt: "error", stop: false },
    "retirement-not-needed": bug,
    "keys-waiting-for-upload": bug,
    "unknown-verification": bug,
    "verification-step-refused": bug,
    "identity-exists": bug,
    "unknown-identity": bug,
};

describe("crypto errors", () => {
    it.each(Object.entries(CRYPTO))("%s", (code, row) => {
        const e = portError(code, { users: ["@u:hs"], reason: "r", retryable: true, restartRealm: true, expectedSince: "x" });
        expect(syncErrorAction(e)).toEqual(row.sync);
        expect(decryptErrorAction(e)).toBe(row.decrypt);
        expect(isCryptoStop(e.code)).toBe(row.stop);
        if (row.send === "by-retryable") {
            expect(sendErrorAction(e)).toEqual({ a: "retry" });
            expect(sendErrorAction(portError(code, { retryable: false }))).toEqual({ a: "fail", failure: { code: "not-sent", retryable: false } });
        } else {
            expect(sendErrorAction(e)).toEqual(row.send);
        }
    });

    it("a code outside the union is not silently mapped", () => {
        const e = portError("future");
        expect(syncErrorAction(e)).toBe(e);
        expect(sendErrorAction(e)).toBe(e);
        expect(decryptErrorAction(e)).toBe(e);
    });
});
