// The event-kind registry (design D.7, extended by S6 C.5/D.1-D.5) and the
// mapping of every decryption outcome onto the state the UI renders.
//
// In S6, only `m.room.message` with `msgtype: "m.text"` from a `human` sender
// renders as a human message. Agent senders may only produce validated
// `x.artifact.embed` items (`embed`); every other agent event type, untrusted
// agent embed, attribution mismatch, human claim of agency, or unknown-sender
// event fails closed to `agent-refused` with a closed reason code and zero
// refused event strings.

import type { CryptoError, DecryptOutcome, SenderTrust, Shield } from "./cryptoPortTypes";
import { isPinnedVersion } from "./embeds/replyLabel";
import { ARTIFACT_EMBED_EVENT_TYPE, validateArtifactEmbed } from "./embeds/validateEmbed";
import { own, type JsonObject } from "./matrix/http";
import { isEventId, isUserId } from "./matrix/validate";
import type { ContentKind, EmbedReplyRef, EventState, RoomAgentState, SenderKind } from "./model";
import { isConfirmedAgentOwner, isObject, type StoredAgentPrincipal } from "./roomState";

export const AGENT_LOCALPART_RE = /^a[a-z2-7]{20}$/;

/**
 * Decides whether a sender's device is a human's or an agent's. A null or
 * empty device id (or an invalid user id) must never answer `human`:
 * `failClosed` enforces it whatever the classifier says.
 */
export type SenderClassifier = (userId: string, deviceId: string | null, roomAgentState?: RoomAgentState | null) => SenderKind;

export function isAgentLocalpart(userId: string): boolean {
    if (!isUserId(userId)) return false;
    const colon = userId.indexOf(":");
    return AGENT_LOCALPART_RE.test(userId.slice(1, colon));
}

export function isAgentUser(userId: string, roomAgentState?: RoomAgentState | null): boolean {
    if (isAgentLocalpart(userId)) return true;
    if (roomAgentState === undefined || roomAgentState === null) return false;
    if (own(roomAgentState.principals as JsonObject, userId) !== undefined) return true;
    for (const agents of Object.values(roomAgentState.grants)) {
        if (agents.includes(userId)) return true;
    }
    return false;
}

export const classifySender: SenderClassifier = (userId, deviceId, roomAgentState) => {
    if (typeof deviceId !== "string" || deviceId.length === 0 || !isUserId(userId)) return "unknown";
    return isAgentUser(userId, roomAgentState) ? "agent" : "human";
};

export const humanWhenDeviceKnown: SenderClassifier = (_userId, deviceId) =>
    typeof deviceId !== "string" || deviceId.length === 0 ? "unknown" : "human";

/** A classifier with the fail-closed rule applied: no device, no human; known agents stay agents. */
export function failClosed(classifyFn: SenderClassifier): SenderClassifier {
    return (userId, deviceId, roomAgentState) => {
        if (typeof deviceId !== "string" || deviceId.length === 0 || !isUserId(userId)) return "unknown";
        if (isAgentUser(userId, roomAgentState)) return "agent";
        const kind = classifyFn(userId, deviceId, roomAgentState);
        return kind === "human" || kind === "agent" ? kind : "unknown";
    };
}

/** Drops every user classified as an agent from a room's recipient list (§C.4 Layer 1). */
export function filterAgentRecipients(members: readonly string[], roomAgentState?: RoomAgentState | null): string[] {
    return members.filter((userId) => !isAgentUser(userId, roomAgentState));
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

export interface ClassifyOptions {
    readonly sender?: string;
    readonly ownOrigin?: string | null;
    readonly roomAgentState?: RoomAgentState | null;
    readonly trust?: SenderTrust;
}

function parseReplyTo(relates: unknown): EmbedReplyRef | undefined {
    if (!isObject(relates)) return undefined;
    const inReplyTo = own(relates, "m.in_reply_to");
    if (!isObject(inReplyTo)) return undefined;
    const eventId = own(inReplyTo, "event_id");
    if (!isEventId(eventId)) return undefined;
    const pin = own(relates, "x.artifact.pin");
    let pinnedVersion: number | null = null;
    if (isObject(pin)) {
        const n = own(pin, "n");
        if (isPinnedVersion(n)) {
            pinnedVersion = n;
        }
    }
    return { eventId, pinnedVersion };
}

/** The kind of a decrypted event. */
export function classify(
    type: string,
    content: Readonly<Record<string, unknown>>,
    senderKind: SenderKind,
    options: ClassifyOptions = {},
): ContentKind {
    if (senderKind === "agent") {
        if (type !== ARTIFACT_EMBED_EVENT_TYPE) {
            return { kind: "agent-refused", reason: "wrong-type" };
        }
        if (options.trust !== "verified" && options.trust !== "unverified") {
            return { kind: "agent-refused", reason: options.trust ?? "unknown-device" };
        }
        const validated = validateArtifactEmbed(content, {
            sender: options.sender,
            ownOrigin: options.ownOrigin,
        });
        if (!validated.ok) {
            return { kind: "agent-refused", reason: validated.reason };
        }
        const embed = validated.value;
        const senderId = options.sender ?? embed.agent_attribution.principal;
        const agentState = options.roomAgentState ?? null;
        const principal = agentState !== null ? (own(agentState.principals as JsonObject, senderId) as StoredAgentPrincipal | undefined) : undefined;
        if (
            principal !== undefined &&
            (principal.owner !== embed.agent_attribution.on_behalf_of ||
                principal.runtime !== embed.agent_attribution.runtime)
        ) {
            return { kind: "agent-refused", reason: "invalid-attribution" };
        }
        const ownerConfirmed = agentState !== null && isConfirmedAgentOwner(agentState, senderId, embed.agent_attribution.on_behalf_of);
        return { kind: "embed", embed, ownerConfirmed };
    }
    if (senderKind !== "human") {
        return { kind: "agent-refused", reason: "unknown-sender" };
    }
    if (claimsAgent(type, content)) return { kind: "agent-refused", reason: "claims-agent" };
    if (type !== "m.room.message") return { kind: "unsupported", type };
    const relates = own(content as JsonObject, "m.relates_to");
    if (isObject(relates) && own(relates, "rel_type") === "m.replace") return { kind: "unsupported", type: "m.replace" };
    const body = own(content as JsonObject, "body");
    if (own(content as JsonObject, "msgtype") !== "m.text" || typeof body !== "string") return { kind: "unsupported", type };
    const replyTo = parseReplyTo(relates);
    return replyTo !== undefined
        ? { kind: "text", body: displayable(body), replyTo }
        : { kind: "text", body: displayable(body) };
}

export interface OutcomeStateOptions {
    readonly roomAgentState?: RoomAgentState | null;
    readonly ownOrigin?: string | null;
}

/**
 * The state of a decrypted event, or of a replay (which the caller resolves
 * against the copy it already holds: see `client.ts`). `undecryptable` keeps
 * the reason; only `missing-key` waits for a key.
 */
export function outcomeState(
    outcome: DecryptOutcome,
    classifyFn: SenderClassifier = classifySender,
    options: OutcomeStateOptions = {},
): EventState | { readonly replay: Extract<DecryptOutcome, { kind: "replay" }> } {
    switch (outcome.kind) {
        case "decrypted": {
            const senderKind = failClosed(classifyFn)(outcome.sender, outcome.senderDevice, options.roomAgentState);
            return {
                s: "decrypted",
                content: classify(outcome.type, outcome.content, senderKind, {
                    sender: outcome.sender,
                    ownOrigin: options.ownOrigin,
                    roomAgentState: options.roomAgentState,
                    trust: outcome.trust,
                }),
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
