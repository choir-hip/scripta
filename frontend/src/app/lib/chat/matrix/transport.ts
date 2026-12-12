// The CryptoTransport the crypto port sends its requests through (design
// A.4). Each request kind maps onto one allowed endpoint; the machine's body
// is sent byte for byte and the server's answer handed back as received.
//
// Never interactive auth: a 401 carrying flows answers
// `{ ok: false, retryable: false }` on every kind. Nothing here adds an
// `auth` field to a body or reads a session id from an answer.

import type { CryptoTransport, OutgoingRequest, RequestKind, TransportResponse } from "./cryptoTransportTypes";
import type { RequestEndpoint } from "./endpoints";
import type { Failure } from "./result";
import type { MatrixSession } from "./session";
import { isEventType, isTxnId } from "./validate";

/** The largest request body passed on: the crypto package's bound on one answer. */
export const MAX_REQUEST_BODY = 64 * 1_048_576;

/** Every request kind, handled. A kind added to the port fails to type-check here and in `endpointFor`. */
export const HANDLED_KINDS = {
    "keys-upload": true,
    "keys-query": true,
    "keys-claim": true,
    "to-device": true,
    "signature-upload": true,
    "signing-keys-upload": true,
    "room-message": true,
} as const satisfies Record<RequestKind, true>;

/** The endpoint for a request, or null when its identifiers cannot be path segments. */
export function endpointFor(request: OutgoingRequest): RequestEndpoint | null {
    switch (request.kind) {
        case "keys-upload":
            return { name: "keys-upload" };
        case "keys-query":
            return { name: "keys-query" };
        case "keys-claim":
            return { name: "keys-claim" };
        case "to-device":
            return isEventType(request.eventType) && isTxnId(request.txnId)
                ? { name: "send-to-device", eventType: request.eventType, txnId: request.txnId }
                : null;
        case "signature-upload":
            return { name: "signatures-upload" };
        case "signing-keys-upload":
            return { name: "device-signing-upload" };
        case "room-message":
            // Never sent: see UNENCRYPTED_REFUSED below.
            return null;
        default: {
            const unhandled: never = request;
            void unhandled;
            return null;
        }
    }
}

/** The fixed message of a failure: the kind and the layer's own code and status, nothing from the server. */
function message(kind: RequestKind | "request", f: Pick<Failure, "code" | "status">): string {
    return `${kind} failed: ${f.code}${f.status === null ? "" : ` ${f.status}`}`;
}

function refused(kind: RequestKind | "request", code: Failure["code"]): TransportResponse {
    return { ok: false, retryable: false, message: message(kind, { code, status: null }) };
}

/**
 * The `room-message` kind is refused. The binding emits it only for an
 * in-room verification flow (matrix-rust-sdk's RoomMessageRequest), whose
 * content is a plaintext `m.key.verification.*` event that the SDK's room
 * layer would encrypt before sending; the crypto port starts verifications
 * only over to-device (`requestVerification` of a device or of our own
 * identity, packages/chat-crypto/src/wasm/core.ts) and has no way to feed
 * in-room verification events, so no documented event type is sent raw.
 * Sending its body as is would put plaintext into an encrypted room.
 */
export const UNENCRYPTED_REFUSED: RequestKind = "room-message";

export function createCryptoTransport(session: MatrixSession): CryptoTransport {
    return {
        async send(request, options) {
            // The request is read once, into primitives; nothing after reads
            // `request` again (a getter could answer differently).
            let fields: { kind: unknown; body: unknown; eventType: unknown; txnId: unknown };
            let signal: AbortSignal | undefined;
            try {
                const { kind, body, eventType, txnId } = request as unknown as Record<string, unknown>;
                fields = { kind, body, eventType, txnId };
                signal = options?.signal;
            } catch {
                return refused("request", "invalid-argument");
            }
            const kind = typeof fields.kind === "string" && Object.hasOwn(HANDLED_KINDS, fields.kind) ? (fields.kind as RequestKind) : null;
            if (kind === null) return refused("request", "invalid-argument");
            if (kind === UNENCRYPTED_REFUSED) return refused(kind, "unencrypted-refused");
            const body = fields.body;
            if (typeof body !== "string" || body.length > MAX_REQUEST_BODY) return refused(kind, "invalid-argument");
            const endpoint = endpointFor(Object.freeze({ ...fields, kind, body }) as unknown as OutgoingRequest);
            if (endpoint === null) return refused(kind, "invalid-argument");
            const r = await session.request(endpoint, body, signal);
            if (r.ok) return { ok: true, body: r.value.text };
            return { ok: false, retryable: r.retryable, message: message(kind, r) };
        },
    };
}
