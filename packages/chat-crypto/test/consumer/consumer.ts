// A consumer of the built package, as the web app would be (bundler
// resolution, ES2017, strict, isolated modules): it imports every entry
// point by the package's name and uses a type or value from each, and hands
// the real binding module (its generated types, `hybrid-crypto-wasm`, which
// run.mjs links in) to WasmCrypto with no cast, as the web app's worker
// does: a binding whose types drift from HybridBinding fails here.
import { HYBRID_ROOM_ALGORITHM, forbidTestDoubles, openOwned, type CryptoPort, type OpenOwnedResult, type OwnershipEnd, type Result } from "chat-crypto";
import { WasmCrypto, type HybridBinding } from "chat-crypto/wasm";
import { FakeCrypto, testTransport } from "chat-crypto/testing";
import * as binding from "hybrid-crypto-wasm";
import { CryptoWorkerClient, PROTOCOL_VERSION, withStoreLocks, type SpawnedCryptoSide } from "chat-crypto/worker-protocol";

export const algorithm: string = HYBRID_ROOM_ALGORITHM;
export const version: number = PROTOCOL_VERSION;
export function production(): void {
    forbidTestDoubles();
}
export function ports(binding: HybridBinding, spawn: () => SpawnedCryptoSide): CryptoPort[] {
    const transport = testTransport({ send: async () => ({ ok: true as const, body: "{}" }) });
    return [new WasmCrypto({ binding, transport }), new FakeCrypto({ transport }), new CryptoWorkerClient({ spawn, transport })];
}
// The owner lock, as the web app uses it: the page's openOwned with a client made once the lock is held, the worker's withStoreLocks.
export function owned(spawn: () => SpawnedCryptoSide): Promise<OpenOwnedResult> {
    return openOwned({
        params: { userId: "@u:x", deviceId: "D", storeName: "s", passphrase: "p" },
        newClient: (guard) => new CryptoWorkerClient({ spawn, transport: guard(testTransport({ send: async () => ({ ok: true as const, body: "{}" }) })) }),
        takeOver: { answerWithinMs: 1_000, releaseWithinMs: 30_000 },
    });
}
export const ends: OwnershipEnd[] = ["closed", "destroyed", "handed-over", "hand-over-failed", "stolen", "context-ending", "failed"];
// What the web client shows for each end: exhaustive, so a new end fails to compile here until the UI handles it.
export function endMessage(end: OwnershipEnd): string {
    switch (end) {
        case "closed":
        case "destroyed":
            return "";
        case "handed-over":
        case "stolen":
            return "Chat is open in another tab.";
        case "hand-over-failed":
            return "Chat could not move to the other tab. Open it here?";
        case "context-ending":
            return "";
        case "failed":
            return "Chat stopped in this tab. Reload to continue.";
        default: {
            const unhandled: never = end;
            return unhandled;
        }
    }
}
export function served(port: CryptoPort): CryptoPort {
    return withStoreLocks(port, { previousWriterWithinMs: 10_000 });
}
export async function health(port: CryptoPort): Promise<Result<unknown>> {
    return port.health();
}
export function real(): CryptoPort {
    const transport = testTransport({ send: async () => ({ ok: true as const, body: "{}" }) });
    const port: CryptoPort = new WasmCrypto({ binding, transport });
    const typed: HybridBinding = binding;
    void typed;
    return port;
}

// HybridBinding types two parameter lists `never[]` (src/wasm/binding.ts):
// DeviceLists' constructor takes only the binding's own UserId objects, and
// the two identity classes' requestVerification differ. No structural type
// can check those calls without making WasmCrypto and WasmCore generic over
// the binding's UserId (it is both what UserId returns and what DeviceLists
// takes, so no single type fits both ways), so WasmCore narrows to never[]
// there (src/wasm/core.ts, receiveSyncChanges) and these pins check the
// real module instead: if either signature changes in the binding, this
// file stops typechecking and verify.sh fails.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
type OwnUserId = InstanceType<typeof binding.UserId>;
type BindingMachine = Awaited<ReturnType<HybridBinding["OlmMachine"]["initialize"]>>;
type BindingVerificationRequest = NonNullable<ReturnType<BindingMachine["getVerificationRequest"]>>;
type BindingRequest = Awaited<ReturnType<BindingMachine["outgoingRequests"]>>[number];
export type Pins = [
    // WasmCore passes arrays of what `new binding.UserId(...)` returned.
    Expect<Equal<ConstructorParameters<typeof binding.DeviceLists>, [changed?: OwnUserId[] | null, left?: OwnUserId[] | null]>>,
    // WasmCore calls our own identity's with the methods (numbers) and reads the pair.
    Expect<Equal<Parameters<binding.OwnUserIdentity["requestVerification"]>, [methods?: binding.VerificationMethod[]]>>,
    Expect<ReturnType<binding.OwnUserIdentity["requestVerification"]> extends Promise<[BindingVerificationRequest, BindingRequest]> ? true : false>,
];
