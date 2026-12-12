// The crypto port's transport types, as the chat-crypto package declares
// them in packages/chat-crypto/src/transport.ts.
//
// They are copied, not imported: production code here may reach outside
// frontend/ only through an alias whose target the image copies, the
// package's README forbids importing its src/ (its relative imports end in
// .ts), and its dist/ is not built for the web app yet (packages F1 and F2 of
// the S5 design deliver it). cryptoTransportTypes.test.ts fails to type-check
// when these drift from the package's own declarations.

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

export type TransportResponse =
    | { readonly ok: true; readonly body: string }
    | { readonly ok: false; readonly retryable: boolean; readonly message: string };

export interface CryptoTransport {
    send(request: OutgoingRequest, options?: { readonly signal?: AbortSignal }): Promise<TransportResponse>;
}
