// A consumer of the built package, as the web app would be (bundler
// resolution, ES2017, strict, isolated modules): it imports every entry
// point by the package's name and uses a type or value from each, and hands
// the real binding module (its generated types, `hybrid-crypto-wasm`, which
// run.mjs links in) to WasmCrypto with no cast, as the web app's worker
// does: a binding whose types drift from HybridBinding fails here.
import { HYBRID_ROOM_ALGORITHM, forbidTestDoubles, type CryptoPort, type Result } from "chat-crypto";
import { WasmCrypto, type HybridBinding } from "chat-crypto/wasm";
import { FakeCrypto, testTransport } from "chat-crypto/testing";
import * as binding from "hybrid-crypto-wasm";
import { CryptoWorkerClient, PROTOCOL_VERSION, type SpawnedCryptoSide } from "chat-crypto/worker-protocol";

export const algorithm: string = HYBRID_ROOM_ALGORITHM;
export const version: number = PROTOCOL_VERSION;
export function production(): void {
    forbidTestDoubles();
}
export function ports(binding: HybridBinding, spawn: () => SpawnedCryptoSide): CryptoPort[] {
    const transport = testTransport({ send: async () => ({ ok: true as const, body: "{}" }) });
    return [new WasmCrypto({ binding, transport }), new FakeCrypto({ transport }), new CryptoWorkerClient({ spawn, transport })];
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
