// The session's dependencies on a real browser: the app's own backend
// calls, IndexedDB, the Matrix session and the chat client. Two things are
// not here, on purpose, and the platform passes them in: the release's
// owner-lock functions and the page's crypto worker client. Only the worker
// entry may import the vendored release, and nothing starts the worker until
// the real-crypto package (C7) flips that rule; this file stays free of both.

import { createMatrixSession as bridgeSession, getMatrixAccount, removeMatrixDevice } from "@/app/lib/mikeApi";
import { ChatClient } from "../client";
import { MatrixSession } from "../matrix/session";
import { createCryptoTransport } from "../matrix/transport";
import { IndexedDbClientStore } from "../store";
import { browserAuthSignals } from "./authSignals";
import { indexedDbDeviceRecords } from "./deviceRecord";
import type { ChatSessionDeps, MissingFeature, OwnershipApi } from "./types";

export function isLoopbackPageOrigin(): boolean {
    if (typeof window === "undefined" || !window.location) return false;
    if (window.location.protocol !== "http:") return false;
    const host = window.location.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export function browserMissingFeatures(): MissingFeature[] {
    const missing: MissingFeature[] = [];
    if (typeof indexedDB === "undefined") missing.push("indexeddb");
    if (typeof crypto === "undefined" || !crypto.subtle) missing.push("web-crypto");
    if (typeof Worker === "undefined") missing.push("workers");
    return missing;
}

export function browserSessionDeps(platform: { readonly ownership: OwnershipApi; readonly makeCryptoClient: ChatSessionDeps["makeCryptoClient"] }): ChatSessionDeps {
    return {
        ...platform,
        bridge: { account: getMatrixAccount, session: bridgeSession, removeDevice: removeMatrixDevice },
        records: indexedDbDeviceRecords(indexedDB),
        authSignals: browserAuthSignals(),
        features: browserMissingFeatures,
        createMatrixSession: ({ deviceId }) =>
            new MatrixSession({
                bridge: { session: bridgeSession },
                deviceId,
                baseUrlPolicy: { allowLoopbackHttp: isLoopbackPageOrigin() },
            }),
        transportFor: (session) => createCryptoTransport(session as MatrixSession),
        createClient: ({ session, crypto: port, userId }) => {
            const store = new IndexedDbClientStore(userId, indexedDB);
            const ownOrigin = typeof window !== "undefined" ? window.location.origin : null;
            return { client: new ChatClient({ session: session as MatrixSession, crypto: port, store, ownOrigin }), reopenStore: async () => (await store.reopen()).ok };
        },
        destroyClientStore: async (userId) => {
            await new IndexedDbClientStore(userId, indexedDB).destroy();
        },
    };
}
