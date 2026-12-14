// The typed state the chat client hands to the UI layer (C4) and the signals
// it hands to the session package (C3). Plain data, no framework: it runs in
// a dedicated worker. Decrypted content appears only in `TimelineEntry`
// values held in memory (client.ts); nothing here is written to storage.

import type { ArtifactEmbedContent, ArtifactEmbedRefusalReason, ArtifactEmbedRuntime } from "@mike/contracts";
import type { CryptoErrorCode, CryptoEvent, ClientToDeviceEvent, OwnIdentityNotReadyReason, SenderTrust, Shield, UndecryptableReason } from "./cryptoPortTypes";
import type { FailureCode } from "./matrix/result";

export type Membership = "join" | "invite" | "leave" | "ban" | "knock";

/**
 * A room's encryption as this client sees it.
 * - `none`: no `m.room.encryption` state seen. Nothing is sent into it.
 * - `pending`: seen, and the crypto port has not taken it yet (it is fed
 *   again at every sync until it answers).
 * - `hybrid`: the port took the hybrid room algorithm. The only state that
 *   sends.
 * - `unsupported`: another algorithm, a malformed setting, or a later change
 *   of algorithm (a downgrade). For good: nothing is sent, and the UI says so.
 */
export type RoomEncryptionState =
    | { readonly status: "none" }
    | { readonly status: "pending" }
    | { readonly status: "hybrid" }
    | { readonly status: "unsupported"; readonly algorithm: string | null };

export interface MemberState {
    readonly userId: string;
    readonly membership: Membership;
    readonly displayName: string | null;
    readonly powerLevel: number;
}

/** An invite, shown as an invite: nothing from the inviter but who they are. Never joined automatically. */
export interface InviteState {
    readonly inviter: string | null;
    readonly inviterDisplayName: string | null;
    readonly isDirect: boolean;
}

export interface UnreadState {
    /**
     * The server's count (`unread_notifications`). A HINT only: the server
     * counts events it cannot read, including ones this device cannot
     * decrypt.
     */
    readonly serverHint: number | null;
    readonly serverHighlightHint: number | null;
    /** Human messages from others, decrypted on this device, after the fully-read marker (within the window). */
    readonly local: number;
}

export interface RoomAgentAttribution {
    readonly agentUserId: string;
    readonly ownerUserId: string | null;
    readonly runtime: ArtifactEmbedRuntime | null;
    readonly ownerConfirmed: boolean;
}

export interface RoomAgentState {
    readonly grants: Readonly<Record<string, readonly string[]>>;
    readonly principals: Readonly<Record<string, { readonly owner: string; readonly runtime: ArtifactEmbedRuntime }>>;
    readonly knownAgents: readonly string[];
    readonly agents: Readonly<Record<string, RoomAgentAttribution>>;
}

export interface RoomSummary {
    readonly roomId: string;
    readonly membership: Membership;
    readonly encryption: RoomEncryptionState;
    /** Group rooms only (design H11: DMs are unnamed); the servers can read it. */
    readonly name: string | null;
    readonly topic: string | null;
    /** The other person, for a room `m.direct` names as a DM. */
    readonly directWith: string | null;
    readonly heroes: readonly string[];
    readonly joinedCount: number | null;
    readonly invitedCount: number | null;
    readonly invite: InviteState | null;
    readonly unread: UnreadState;
    readonly lastActivityTs: number | null;
    readonly historyVisibility: string | null;
    readonly agents: RoomAgentState;
}

// ---------------------------------------------------------------- events in a timeline

export type TrustRefusalReason = Exclude<SenderTrust, "verified" | "unverified">;

export type AgentRefusalReason =
    | ArtifactEmbedRefusalReason
    | TrustRefusalReason
    | "unknown-sender";

export interface EmbedReplyRef {
    readonly eventId: string;
    readonly pinnedVersion: number | null;
}

/**
 * The kinds a decrypted event can be (the event-kind registry, design D.7,
 * extended by S6 D.5). Only `text` from a `human` sender renders as a human
 * message. Agent senders may only produce validated `embed` items; every
 * other agent event, untrusted embed, human agency claim, or unknown-sender
 * event fails closed to `agent-refused` with a closed reason code and zero
 * event text.
 */
export type ContentKind =
    | { readonly kind: "text"; readonly body: string; readonly replyTo?: EmbedReplyRef }
    | { readonly kind: "embed"; readonly embed: ArtifactEmbedContent; readonly ownerConfirmed: boolean }
    | { readonly kind: "agent-refused"; readonly reason: AgentRefusalReason }
    | { readonly kind: "agent-content"; readonly type: string }
    | { readonly kind: "unsupported"; readonly type: string };

/**
 * Who sent it, as far as this client can tell. S5 knows only humans; S6
 * classifies agent devices. `unknown`: the sending device is not known (no
 * device id): never shown as a person's message (it fails closed).
 */
export type SenderKind = "human" | "agent" | "unknown";

export type Caution =
    /** The replay check could not record it (`unverifiable`): show it with its own caution (README). */
    | "unverifiable"
    /**
     * A copy of a message (the same room key and index) that arrived under
     * another event id, shown because the copy first seen is not loaded. Its
     * shield is derived from its trust, never weaker (README, "Replays").
     */
    | "replayed-copy"
    /** A decrypt-only reader saw it first (`not-recorded`): cannot happen on the web; logged, shown as recorded. */
    | null;

export type SendFailure =
    | { readonly code: "identity-needs-acknowledgement"; readonly users: readonly string[] }
    | { readonly code: "own-identity-not-ready"; readonly reason: OwnIdentityNotReadyReason }
    | { readonly code: "room-not-encrypted" }
    | { readonly code: "room-unsupported" }
    /** The room was left, or forgotten by an initial sync, before the message went. */
    | { readonly code: "room-gone" }
    /**
     * The room's members could not be settled within the round budget while its key was being shared: they kept
     * changing, or, on a server that refuses `at` on `/members`, syncs of any room kept being applied meanwhile. Retry.
     */
    | { readonly code: "recipients-changing" }
    | { readonly code: "could-not-reach-devices" }
    | { readonly code: "not-sent"; readonly retryable: boolean }
    | { readonly code: "too-long" }
    | { readonly code: "internal" };

export type EventState =
    /** Ours, not yet acknowledged by the server. `text` is null after a reload: the text is not kept on this device. */
    | { readonly s: "pending"; readonly phase: "queued" | "encrypting" | "sending" | "waiting"; readonly text: string | null; readonly replyTo?: EmbedReplyRef }
    | { readonly s: "failed"; readonly failure: SendFailure; readonly text: string | null; readonly replyTo?: EmbedReplyRef }
    /** Sent; the server's copy has not come back in a sync yet. */
    | { readonly s: "sent"; readonly text: string | null; readonly replyTo?: EmbedReplyRef }
    /** Encrypted, not decrypted yet. */
    | { readonly s: "encrypted" }
    | {
          readonly s: "decrypted";
          readonly content: ContentKind;
          readonly senderKind: SenderKind;
          /** Fixed when first decrypted on this visit; never upgraded (README "Trust is fixed at first use"). */
          readonly trust: SenderTrust;
          readonly shield: Shield;
          readonly caution: Caution;
      }
    | {
          readonly s: "undecryptable";
          readonly reason: UndecryptableReason;
          readonly withheldCode: string | null;
          /** `missing-key` waits for a key: retried when one arrives. Others are final. */
          readonly retry: "waiting" | "none";
          /** Syncs seen while waiting (the UI words a long wait differently). */
          readonly syncsWaited: number;
      }
    /** Decrypting it needs storage the browser refused: shown as "storage full", never as unreadable. Retried. */
    | { readonly s: "storage-full" }
    /** Another copy of an earlier message: hidden, with a line saying so. */
    | { readonly s: "replay-hidden" }
    /** An unencrypted message in an encrypted room (design H5): hidden, with a line saying so. */
    | { readonly s: "hidden-plaintext" }
    | { readonly s: "redacted" }
    | { readonly s: "member"; readonly userId: string; readonly membership: Membership }
    /** A client bug or an unexpected answer: "Something went wrong" (logged). */
    | { readonly s: "error" }
    /** An event type this client does not show. */
    | { readonly s: "unknown"; readonly type: string };

export interface TimelineEntry {
    /** Stable within this visit: the event id, or `local:<txnId>` before the server answered. */
    readonly key: string;
    readonly eventId: string | null;
    readonly txnId: string | null;
    readonly sender: string;
    readonly ts: number | null;
    readonly state: EventState;
}

export interface TimelineView {
    readonly roomId: string;
    readonly entries: readonly TimelineEntry[];
    /** Older events exist on the server (`loadOlder` pages them in). */
    readonly hasOlder: boolean;
}

// ---------------------------------------------------------------- status and signals

export type BackoffReason = "network" | "server" | "rate-limited" | "bad-response" | "crypto-retry" | "token" | "storage";

export type StopReason =
    | "stopped"
    /** The start-over ladder ran out: refused with the filter, without it, and the position. */
    | "sync-refused"
    | "sync-too-large"
    /** A redirect from the homeserver: misconfigured; never followed. */
    | "redirect"
    | "session"
    | "crypto"
    | "client-store"
    | "internal";

export interface SyncStatus {
    readonly phase: "idle" | "connecting" | "live" | "backing-off" | "storage-full" | "stopped";
    readonly backoff: { readonly reason: BackoffReason; readonly retryAt: number; readonly failures: number } | null;
    /** Network-class failures in a row reached the threshold: "can't reach the server" (retries go on). */
    readonly cannotReach: boolean;
    readonly stopReason: StopReason | null;
    /** After `sync-unprocessable`: some content may have been lost. Cleared by `acknowledgeContentLoss()`. */
    readonly contentMayBeLost: boolean;
    /** The crypto module stopped on the same sync three times or more: "syncing is held up". */
    readonly heldUp: boolean;
    /** A verification in progress may need restarting (events possibly processed, refused or trapped). */
    readonly verificationMayNeedRestart: boolean;
    /** Joined rooms the server named that are not kept (past `LIMITS.rooms`), since the last initial sync. */
    readonly roomsNotShown: number;
    /** Invites the server named that are not kept (past `LIMITS.invites`), since the last initial sync. */
    readonly invitesNotShown: number;
    /**
     * Messages a reload would lose: queued and not in the outbox yet (typed
     * and not encrypted, or encrypted and not stored). Their text is in
     * memory only: warn before unload while this is above 0. Messages in the
     * outbox survive a reload and are resent, shown without their text.
     */
    readonly unsentAtRisk: number;
}

/** What the session package (C3) must act on. The loop has stopped when it emits one. */
export type SessionSignal =
    /** The homeserver ended this device, or the session named another user or device: destroy, as the transport README says. */
    | { readonly kind: "session-ended"; readonly code: Extract<FailureCode, "logged-out" | "session-mismatch"> }
    /** Renewing the session failed for good, or tokens were refused repeatedly: sign in again (same device id). */
    | { readonly kind: "sign-in-needed"; readonly code: Extract<FailureCode, "renewal-failed" | "token-rejected" | "not-signed-in" | "bridge-failed" | "invalid-homeserver"> }
    /**
     * The crypto port answered an error the session package handles:
     * `module-stopped` (recreate, then `start()` again), `not-open`, and the
     * store errors (design C.5).
     */
    | { readonly kind: "crypto-unavailable"; readonly code: CryptoErrorCode }
    /** This library's own store failed to open, was closed under it, or could not be read. */
    | { readonly kind: "client-store-unavailable"; readonly code: StoreErrorCode }
    /**
     * The loop stopped on its own for a reason no other signal covers: the
     * start-over ladder ran out (`sync-refused`), the answer stayed too large
     * (`sync-too-large`), a redirect, or a bug (`internal`, with the code that
     * caused it, or `exception`). Report it; `start()` again only after a fix
     * or a new session.
     */
    | { readonly kind: "sync-stopped"; readonly reason: "sync-refused" | "sync-too-large" | "redirect" | "internal"; readonly code: FailureCode | CryptoErrorCode | "exception" | null };

/**
 * `closed`: the connection closed (another tab's upgrade, the browser):
 * reopen the store (`reopen()`) and `start()` the same client again.
 * `deleted`: another tab deleted the database (a sign-out elsewhere): do
 * not reopen; sign out here too.
 */
export type StoreErrorCode = "quota" | "unavailable" | "failed" | "closed" | "deleted";

export type ChatEvent =
    | { readonly type: "rooms" }
    | { readonly type: "timeline"; readonly roomId: string }
    | { readonly type: "send-state"; readonly roomId: string; readonly key: string }
    | { readonly type: "status"; readonly status: SyncStatus }
    | { readonly type: "session"; readonly signal: SessionSignal }
    /** The port's queued events after a sync (verification, identity changes, prekey health…), for C6. */
    | { readonly type: "crypto-events"; readonly events: readonly CryptoEvent[] }
    /** Decrypted to-device events for the client (not the crypto protocol's own), each once. */
    | { readonly type: "to-device"; readonly events: readonly ClientToDeviceEvent[] };

export type ChatListener = (event: ChatEvent) => void;

/** One log line: closed vocabularies and numbers only. No identifiers, no content. */
export interface ChatLogEntry {
    readonly event: string;
    readonly code: string | null;
    readonly count: number | null;
}

export type ChatLogger = (entry: ChatLogEntry) => void;
