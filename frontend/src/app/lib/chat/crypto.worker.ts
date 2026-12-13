// The chat's crypto worker: the release's driver (WasmCrypto) over the
// release's WebAssembly binding, served to the page over the package's
// worker protocol (packages/chat-crypto/README.md, "The worker protocol").
// Wiring only: the rules live in the package.
//
// Nothing starts it yet (docs/chat-client.md). The page will, through
// `CryptoWorkerClient` from the same release, with
// `new Worker(new URL("./crypto.worker.ts", import.meta.url), { type: "module" })`.
//
// The release is copied and hash-checked into src/vendor/chat-crypto by
// scripts/copy-chat-crypto.mjs; this is the only production file that may
// import it at run time (src/__tests__/architecture.test.ts). The binding's
// loader asks for its .wasm with `new URL("./pkg/…_bg.wasm", import.meta.url)`,
// which Turbopack emits fingerprinted under /_next/static/media/ and serves
// as application/wasm.
//
// The binding is imported without an extension on purpose: TypeScript then
// reads its declarations (binding/index.d.ts) and the bundler loads
// binding/index.mjs. With ".mjs" TypeScript would look for index.d.mts,
// which the binding does not ship, and type the module from its JavaScript
// instead (allowJs), which `next build`'s TypeScript rejects as a
// HybridBinding. No cast: the declarations satisfy it as they are.
import * as binding from "@/vendor/chat-crypto/binding/index";
import { forbidTestDoubles } from "@/vendor/chat-crypto/js/index.js";
import { WasmCrypto } from "@/vendor/chat-crypto/js/wasm/index.js";
import { serveCryptoPort, withStoreLocks } from "@/vendor/chat-crypto/js/worker-protocol/index.js";
import { withDeviceSecret } from "./session/deviceSecret";

// First, in this realm: no test double may be constructed here.
forbidTestDoubles();
// Then the module, before the worker says "ready", so no call meets an
// unloaded binding.
await binding.initAsync();
// The port is wrapped in the store's locks: this worker holds a stored
// store's writer lock for as long as it has the store open, so two tabs'
// workers never write one store, and the release refuses to serve a stored
// store from a worker any other way (packages/chat-crypto/README.md, the
// ownership sections). The device secret's wrapper goes inside that one
// (session/deviceSecret.ts): the page opens with a null passphrase, and the
// secret is made, read and deleted here, under the locks, never by the page.
serveCryptoPort(self, (transport) =>
    withStoreLocks(
        withDeviceSecret(new WasmCrypto({ binding, transport }), {
            indexedDB: self.indexedDB,
            getRandomValues: (bytes) => crypto.getRandomValues(bytes),
        }),
    ),
);
