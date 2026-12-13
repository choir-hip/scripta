// The event-kind registry (design D.7) and the mapping of every decryption
// outcome onto the state the UI renders (design D.5).
//
// This module decides what KIND a decrypted event is. In S5 exactly one kind
// renders as a human message: `m.room.message` with `msgtype: "m.text"` from
// a sender classified `human`. Anything that claims to come from an agent
// (an `agent_attribution` field, a notice, an artifact or embed type) or
// whose sender is classified `agent` is `agent-content`, which the S5 UI
// refuses to render as prose. Every other type is `unsupported`. S6 replaces
// the sender classifier and gives `agent-content` its renderer.

import type { CryptoError, DecryptOutcome, SenderTrust, Shield } from "./cryptoPortTypes";
import { own, type JsonObject } from "./matrix/http";
import type { ContentKind, EventState, SenderKind } from "./model";
import { isObject } from "./roomState";

/**
 * Decides whether a sender's device is a human's or an agent's. S5: every
 * known device is a human's; S6 supplies its own. A null device id (the port
 * could not name the device) must never answer `human`: the client enforces
 * it whatever the classifier says (fail closed).
 */
export type SenderClassifier = (userId: string, deviceId: string | null) => SenderKind;

export const humanWhenDeviceKnown: SenderClassifier = (_userId, deviceId) => (deviceId === null ? "unknown" : "human");

/** A classifier with the fail-closed rule applied: no device, no human. */
export function failClosed(classify: SenderClassifier): SenderClassifier {
    return (userId, deviceId) => {
        if (deviceId === null) return "unknown";
        const kind = classify(userId, deviceId);
        return kind === "human" || kind === "agent" ? kind : "unknown";
    };
}

/**
 * The shield for a trust level when the port gave none (a replayed copy):
 * no warning only for `verified`; red for everything else, with the trust
 * as its code. It is never weaker than the strict shield for that trust.
 */
export function shieldFor(trust: SenderTrust): Shield {
    return trust === "verified" ? { color: "none", code: null, message: null } : { color: "red", code: trust, message: null };
}

/** The longest message body kept for display (the content bound of one event). */
export const MAX_BODY = 65_536;

/** Text safe to display: lone surrogates replaced, bounded. */
export function displayable(body: string): string {
    return body.slice(0, MAX_BODY).toWellFormed();
}

/** Whether decrypted content claims to come from an agent or carries an embed. */
export function claimsAgent(type: string, content: Readonly<Record<string, unknown>>): boolean {
    if (type.startsWith("x.artifact") || type.includes("embed")) return true;
    if (own(content as JsonObject, "agent_attribution") !== undefined) return true;
    return own(content as JsonObject, "msgtype") === "m.notice";
}

/** The kind of a decrypted event. */
export function classify(type: string, content: Readonly<Record<string, unknown>>, senderKind: SenderKind): ContentKind {
    if (senderKind !== "human" || claimsAgent(type, content)) return { kind: "agent-content", type };
    if (type !== "m.room.message") return { kind: "unsupported", type };
    const relates = own(content as JsonObject, "m.relates_to");
    if (isObject(relates) && own(relates, "rel_type") === "m.replace") return { kind: "unsupported", type: "m.replace" };
    const body = own(content as JsonObject, "body");
    if (own(content as JsonObject, "msgtype") !== "m.text" || typeof body !== "string") return { kind: "unsupported", type };
    return { kind: "text", body: displayable(body) };
}

/**
 * The state of a decrypted event, or of a replay (which the caller resolves
 * against the copy it already holds: see `client.ts`). `undecryptable` keeps
 * the reason; only `missing-key` waits for a key.
 */
export function outcomeState(outcome: DecryptOutcome, classifySender: SenderClassifier): EventState | { readonly replay: Extract<DecryptOutcome, { kind: "replay" }> } {
    switch (outcome.kind) {
        case "decrypted": {
            const senderKind = classifySender(outcome.sender, outcome.senderDevice);
            return {
                s: "decrypted",
                content: classify(outcome.type, outcome.content, senderKind),
                senderKind,
                trust: outcome.trust,
                shield: outcome.shieldStrict,
                // `not-recorded` cannot happen without a decrypt-only reader (none on the web): shown as recorded, and logged.
                caution: outcome.replayCheck === "unverifiable" ? "unverifiable" : null,
            };
        }
        case "replay":
            return { replay: outcome };
        case "undecryptable":
            return {
                s: "undecryptable",
                reason: outcome.reason,
                withheldCode: outcome.withheldCode,
                retry: outcome.reason === "missing-key" ? "waiting" : "none",
                syncsWaited: 0,
            };
        default: {
            const unhandled: never = outcome;
            return unhandled;
        }
    }
}

/**
 * What a decryption error means. `stop`: hand control to the session
 * package (the module stopped, the store went away); `storage`: storage is
 * full (shown as such, retried); `error`: a client bug or race (logged,
 * "something went wrong").
 */
export type DecryptErrorAction = "stop" | "storage" | "error";

export function decryptErrorAction(error: CryptoError): DecryptErrorAction {
    switch (error.code) {
        case "module-stopped":
        case "not-open":
        case "store-deleted":
        case "store-unavailable":
        case "store-incomplete":
        case "wrong-passphrase":
        case "protocol-mismatch":
        case "already-open":
        case "store-in-use":
        case "read-only":
            return "stop";
        case "storage-failed":
            return "storage";
        case "invalid-argument":
        case "sync-in-flight":
        case "sync-out-of-order":
        case "sync-failed":
        case "sync-unprocessable":
        case "transport-failed":
        case "room-not-encrypted":
        case "room-unsupported":
        case "identity-needs-acknowledgement":
        case "own-identity-not-ready":
        case "room-key-not-shared":
        case "claims-did-not-settle":
        case "retirement-not-needed":
        case "keys-waiting-for-upload":
        case "unknown-verification":
        case "verification-step-refused":
        case "identity-exists":
        case "unknown-identity":
        case "recipient-refused":
        case "internal":
            return "error";
        default: {
            const unhandled: never = error;
            return unhandled;
        }
    }
}
