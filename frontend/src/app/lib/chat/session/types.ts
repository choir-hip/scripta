// The session package's public types: the state a UI renders, and the
// dependencies the platform supplies. Plain data and functions: no React,
// no `window`. The state carries codes and fixed sentences only (notices.ts).

import type { MatrixAccountResponse, MatrixSessionResponse } from "@mike/contracts";
import type * as Release from "@/vendor/chat-crypto/js/index.js";
import type { AuthSignOutCause } from "@/app/lib/authEvents";
import type { ChatClient } from "../client";
import type { ChatCryptoPort } from "../cryptoPortTypes";
import type { CryptoTransport } from "../matrix/cryptoTransportTypes";
import type { MatrixSession } from "../matrix/session";
import type { ChatLogger } from "../model";
import type { DeviceRecords } from "./deviceRecord";
import type { Notice } from "./notices";

/** What this browser lacks for encrypted chat. Chat is refused, never run without (design H9). */
export type MissingFeature = "web-locks" | "broadcast-channel" | "indexeddb" | "web-crypto" | "workers";

/** Why a device that is set up is not yet unlocked. Nothing here offers a reset. */
export type LockReason =
    /** The first-run set-up (cross-signing) did not finish; `retry()` runs it again. The person's messages are kept. */
    | "setup-failed"
    /** An identity exists on the account: approve this browser from another device. */
    | "approve-this-browser"
    /** Approved; the identity's keys have not arrived yet. */
    | "finishing-setup";

export type ChatSessionState =
    | { readonly phase: "idle" }
    /** The bridge is off: no chat entry at all. */
    | { readonly phase: "chat-off" }
    | { readonly phase: "unsupported"; readonly missing: readonly MissingFeature[]; readonly notice: Notice }
    | { readonly phase: "starting"; readonly step: "checking" | "signing-in" | "opening" | "setting-up" | "resetting" }
    /** Another tab owns the chat, or nobody does after a hand-over failed or a lock was lost. `useHere()` takes it. */
    | { readonly phase: "elsewhere"; readonly holder: "other-tab" | "unknown" | "nobody"; readonly notice: Notice }
    /** Open and syncing, but this device cannot send or read yet. `client` is null while the set-up failed. */
    | { readonly phase: "locked"; readonly reason: LockReason; readonly client: ChatClient | null; readonly newDevice: boolean }
    | { readonly phase: "ready"; readonly client: ChatClient; readonly newDevice: boolean }
    /** The app session ended without a sign-out: the chat is locked and nothing was destroyed. */
    | { readonly phase: "expired"; readonly notice: Notice }
    /** This browser holds another account's chat data: never opened. `removeOtherAccountData()` clears it. */
    | { readonly phase: "other-account"; readonly notice: Notice }
    /** The server ended this browser's chat device; its data here is gone. `start()` sets chat up again as a new device. */
    | { readonly phase: "ended"; readonly notice: Notice }
    | { readonly phase: "failed"; readonly notice: Notice; readonly retryable: boolean }
    | { readonly phase: "signing-out" }
    | { readonly phase: "signed-out" };

/** Where the clean-up of devices a sign-out left on the server stands (it never blocks anything). */
export type CleanupState = "none" | "needs-fresh-sign-in" | "waiting-cooling-off" | "retry-later";

export interface ChatSessionSnapshot {
    readonly state: ChatSessionState;
    /** A notice that outlives the recovery that produced it (a reset browser starts again, but the person is told). */
    readonly notice: Notice | null;
    readonly cleanup: CleanupState;
}

/** The release's owner-lock functions (`@/vendor/chat-crypto`), supplied by the platform: this package never imports the release itself. */
export interface OwnershipApi {
    readonly support: typeof Release.ownershipSupport;
    readonly openOwned: typeof Release.openOwned;
    readonly destroyStore: typeof Release.destroyStore;
    readonly takeOverAndDestroy: typeof Release.takeOverAndDestroy;
}

/** The backend bridge's calls (all in mikeApi.ts). */
export interface BridgeApi {
    account(): Promise<MatrixAccountResponse>;
    session(signal: AbortSignal): Promise<MatrixSessionResponse>;
    removeDevice(deviceId: string): Promise<void>;
}

/** The app's auth broadcast, as the chat reads it. */
export type AuthSignal = { readonly state: "signed-in" } | { readonly state: "signed-out"; readonly cause: AuthSignOutCause | "unknown" };

export interface AuthSignals {
    subscribe(listener: (signal: AuthSignal) => void): () => void;
}

/** A chat client and the way back into its store after the browser closed the connection (`store.reopen()`). */
export interface ClientHandle {
    readonly client: ChatClient;
    reopenStore(): Promise<boolean>;
}

/** What the session package uses of `MatrixSession`. */
export type MatrixSessionLike = Pick<MatrixSession, "start" | "logout" | "leftovers" | "abortAll" | "userId" | "deviceId">;

export interface ChatSessionDeps {
    readonly bridge: BridgeApi;
    readonly records: DeviceRecords;
    readonly ownership: OwnershipApi;
    readonly authSignals: AuthSignals;
    /** What the browser lacks besides the owner lock's own needs (IndexedDB, WebCrypto, workers). */
    readonly features: () => readonly MissingFeature[];
    readonly createMatrixSession: (options: { readonly deviceId: string | null }) => MatrixSessionLike;
    readonly transportFor: (session: MatrixSessionLike) => CryptoTransport;
    /** The page's side of the crypto worker (`CryptoWorkerClient`), over a transport that has been through the lock's guard. */
    readonly makeCryptoClient: (transport: CryptoTransport) => Release.StoppableCryptoPort;
    readonly createClient: (args: { readonly session: MatrixSessionLike; readonly crypto: ChatCryptoPort; readonly userId: string }) => ClientHandle;
    /** Deletes the chat client's own store of an account (rooms and position; no secrets). */
    readonly destroyClientStore: (userId: string) => Promise<void>;
    readonly log?: ChatLogger;
}

/** How long "Use here" waits for the other tab to answer, and for it to let go (design B.2: about 5 s, then a steal). */
export const TAKE_OVER = { answerWithinMs: 5_000, releaseWithinMs: 30_000 } as const;
/** `store-unavailable` is retried this many times before the person is told. */
export const STORE_ATTEMPTS = 3;
