// @vitest-environment node
// The local copy of the crypto port's types must equal the package's own.
// This file fails to type-check (`npm run typecheck`, part of verify) when
// they drift; a test file may import from outside frontend/.

import { describe, expect, it } from "vitest";
import type * as Upstream from "../../../../../packages/chat-crypto/src/port";
import { PORT_METHODS } from "../../../../../packages/chat-crypto/src/port";
import {
    CHAT_PORT_METHODS,
    TRUST_PORT_METHODS,
    type ChatCryptoPort,
    type TrustCryptoPort,
} from "./cryptoPortTypes";
import type * as Local from "./cryptoPortTypes";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

export type Checks = [
    Expect<Equal<ChatCryptoPort, Pick<Upstream.CryptoPort, (typeof CHAT_PORT_METHODS)[number]>>>,
    Expect<Equal<keyof ChatCryptoPort, (typeof CHAT_PORT_METHODS)[number]>>,
    Expect<Equal<TrustCryptoPort, Pick<Upstream.CryptoPort, (typeof TRUST_PORT_METHODS)[number]>>>,
    Expect<Equal<keyof TrustCryptoPort, (typeof TRUST_PORT_METHODS)[number]>>,
    Expect<Equal<Local.DeviceInfo, Upstream.DeviceInfo>>,
    Expect<Equal<Local.AcknowledgeOutcome, Upstream.AcknowledgeOutcome>>,
    Expect<Equal<Local.IdentityState, Upstream.IdentityState>>,
    Expect<Equal<Local.CrossSigningState, Upstream.CrossSigningState>>,
    Expect<Equal<Local.VerificationPhase, Upstream.VerificationPhase>>,
    Expect<Equal<Local.VerificationEmoji, Upstream.VerificationEmoji>>,
    Expect<Equal<Local.VerificationState, Upstream.VerificationState>>,
    Expect<Equal<Local.PrekeyHealthReport, Upstream.PrekeyHealthReport>>,
    Expect<Equal<Local.PrekeyProblem, Upstream.PrekeyProblem>>,
    Expect<Equal<Local.Result<number>, Upstream.Result<number>>>,
    Expect<Equal<Local.CryptoError, Upstream.CryptoError>>,
    Expect<Equal<Local.CryptoErrorCode, Upstream.CryptoErrorCode>>,
    Expect<Equal<Local.OwnIdentityNotReadyReason, Upstream.OwnIdentityNotReadyReason>>,
    Expect<Equal<Local.SyncInput, Upstream.SyncInput>>,
    Expect<Equal<Local.SyncOutput, Upstream.SyncOutput>>,
    Expect<Equal<Local.ClientToDeviceEvent, Upstream.ClientToDeviceEvent>>,
    Expect<Equal<Local.RoomKeyArrival, Upstream.RoomKeyArrival>>,
    Expect<Equal<Local.DropDetail, Upstream.DropDetail>>,
    Expect<Equal<Local.RoomEncryptionContent, Upstream.RoomEncryptionContent>>,
    Expect<Equal<Local.RoomEncryptionOutcome, Upstream.RoomEncryptionOutcome>>,
    Expect<Equal<Local.EncryptInput, Upstream.EncryptInput>>,
    Expect<Equal<Local.EncryptedContent, Upstream.EncryptedContent>>,
    Expect<Equal<Local.DecryptInput, Upstream.DecryptInput>>,
    Expect<Equal<Local.DecryptOutcome, Upstream.DecryptOutcome>>,
    Expect<Equal<Local.SenderTrust, Upstream.SenderTrust>>,
    Expect<Equal<Local.ReplayCheck, Upstream.ReplayCheck>>,
    Expect<Equal<Local.UndecryptableReason, Upstream.UndecryptableReason>>,
    Expect<Equal<Local.CryptoEvent, Upstream.CryptoEvent>>,
];

describe("the crypto port's types", () => {
    it("names only methods the port has", () => {
        for (const m of CHAT_PORT_METHODS) expect(PORT_METHODS).toContain(m);
        for (const m of TRUST_PORT_METHODS) expect(PORT_METHODS).toContain(m);
    });
});
