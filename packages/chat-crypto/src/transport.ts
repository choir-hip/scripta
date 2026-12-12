// The requests the crypto machine needs sent to the homeserver, and the
// transport the client supplies to send them. This package has no HTTP
// client: the chat client (S5) maps each request onto the client-server API
// and answers with the response body.

/**
 * One request to the homeserver, as plain data. `body` is the JSON body as
 * the machine wrote it; send it unchanged. `id` is the machine's request id
 * (null for the requests a machine does not track: the signing-key and
 * bootstrap signature uploads).
 *
 * - `keys-upload`: POST /_matrix/client/v3/keys/upload
 * - `keys-query`: POST /_matrix/client/v3/keys/query
 * - `keys-claim`: POST /_matrix/client/v3/keys/claim
 * - `to-device`: PUT /_matrix/client/v3/sendToDevice/{eventType}/{txnId}
 * - `signature-upload`: POST /_matrix/client/v3/keys/signatures/upload
 * - `signing-keys-upload`: POST /_matrix/client/v3/keys/device_signing/upload.
 *   Always a first identity (or the same keys again): send it as is, a
 *   homeserver lets a first upload through without interactive auth. That
 *   it also lets the same keys again through without it is assumed (the
 *   test homeserver does), not verified against a real homeserver; if one
 *   asks, the upload fails as below and the device stays not accepted. This
 *   package never asks for an identity to be replaced (README, "What the
 *   port does not offer"). A 401 with interactive-auth flows is a FAILURE
 *   to report as `{ ok: false, retryable: false }`, never a challenge to
 *   complete: a homeserver asks for it only when the upload would replace
 *   the identity, and completing it would make that replacement real.
 * - `room-message`: never sent. The kind stays in the type (the binding
 *   has it), but the driver hands the transport no room event at all: the
 *   machine makes one only for a verification in a room (plaintext
 *   `m.room.message` / `m.key.verification.*`), this port verifies over
 *   to-device only, and the driver refuses one should it appear. A
 *   transport should refuse the kind: the set of event types it may carry
 *   is empty. Room messages the client sends itself are encrypted by
 *   `encryptRoomEvent` and sent by the client, not through this transport.
 */
export type OutgoingRequest =
    | { readonly kind: "keys-upload"; readonly id: string; readonly body: string }
    | { readonly kind: "keys-query"; readonly id: string; readonly body: string }
    | { readonly kind: "keys-claim"; readonly id: string; readonly body: string }
    | { readonly kind: "to-device"; readonly id: string; readonly eventType: string; readonly txnId: string; readonly body: string }
    | { readonly kind: "signature-upload"; readonly id: string | null; readonly body: string }
    | { readonly kind: "signing-keys-upload"; readonly id: null; readonly body: string }
    | {
          readonly kind: "room-message";
          readonly id: string;
          readonly roomId: string;
          readonly eventType: string;
          readonly txnId: string;
          readonly body: string;
      };

export type RequestKind = OutgoingRequest["kind"];

/** The homeserver's answer: the response body (JSON text), or why there is none. */
export type TransportResponse =
    | { readonly ok: true; readonly body: string }
    /** `retryable`: a network failure or a 5xx/429, as opposed to a refusal (4xx). */
    | { readonly ok: false; readonly retryable: boolean; readonly message: string };

/**
 * Supplied by the client. A rejection is taken as a retryable failure.
 * Every `send` must settle: the driver keeps its one-key-upload gate closed
 * until it does. `signal`, when given, is aborted when the driver gives up
 * on the request (the worker protocol's transport deadline): stop the HTTP
 * request then, and answer (a failure) once it has stopped.
 */
export interface CryptoTransport {
    send(request: OutgoingRequest, options?: { readonly signal?: AbortSignal }): Promise<TransportResponse>;
}
