// @vitest-environment node
// The local copy of the crypto port's transport types must equal the
// package's own. This file fails to type-check (`npm run typecheck`, part of
// verify) when they drift; a test file may import from outside frontend/.

import { describe, expect, it } from "vitest";
import type * as Upstream from "../../../../../../packages/chat-crypto/src/transport";
import type { CryptoTransport, OutgoingRequest, RequestKind, TransportResponse } from "./cryptoTransportTypes";
import { endpointFor, HANDLED_KINDS } from "./transport";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

export type Checks = [
    Expect<Equal<OutgoingRequest, Upstream.OutgoingRequest>>,
    Expect<Equal<RequestKind, Upstream.RequestKind>>,
    Expect<Equal<TransportResponse, Upstream.TransportResponse>>,
    Expect<Equal<CryptoTransport, Upstream.CryptoTransport>>,
    // The transport handles exactly the port's request kinds.
    Expect<Equal<keyof typeof HANDLED_KINDS, Upstream.RequestKind>>,
];

describe("the crypto port's transport types", () => {
    it("lists every request kind the port declares as handled", () => {
        expect(Object.keys(HANDLED_KINDS).sort()).toEqual(
            ["keys-claim", "keys-query", "keys-upload", "room-message", "signature-upload", "signing-keys-upload", "to-device"],
        );
    });

    it("has no endpoint for a kind the switch does not know", () => {
        expect(endpointFor({ kind: "room-keys-backup", id: "1", body: "{}" } as unknown as OutgoingRequest)).toBeNull();
    });
});
