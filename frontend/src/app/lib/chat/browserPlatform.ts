"use client";

// Browser platform wiring for encrypted chat: the ONE client module (apart
// from `crypto.worker.ts`) allowed to import the vendored release's owner lock
// and worker protocol and spawn `crypto.worker.ts`. Loaded lazily by `/chat`
// only when `CHAT_CLIENT_ENABLED` and `GET /matrix/account` both report on.

import {
    destroyStore,
    forbidTestDoubles,
    openOwned,
    ownershipSupport,
    takeOverAndDestroy,
} from "@/vendor/chat-crypto/js/index.js";
import { CryptoWorkerClient } from "@/vendor/chat-crypto/js/worker-protocol/index.js";
import type { CryptoTransport } from "./matrix/cryptoTransportTypes";
import { browserSessionDeps } from "./session/browserDeps";
import { ChatSession } from "./session/session";

function spawnCryptoWorker() {
    const worker = new Worker(new URL("./crypto.worker.ts", import.meta.url), {
        type: "module",
    });
    return {
        endpoint: worker,
        terminate: () => worker.terminate(),
    };
}

/**
 * Constructs a browser `ChatSession` bound to the real owner lock and a
 * dedicated `crypto.worker.ts` client, enforcing `forbidTestDoubles()` in the
 * page realm before any crypto client can be created.
 */
export function createBrowserChatSession(): ChatSession {
    forbidTestDoubles();
    return new ChatSession(
        browserSessionDeps({
            ownership: {
                support: ownershipSupport,
                openOwned,
                destroyStore,
                takeOverAndDestroy,
            },
            makeCryptoClient: (transport: CryptoTransport) =>
                new CryptoWorkerClient({
                    spawn: spawnCryptoWorker,
                    transport,
                }),
        }),
    );
}
