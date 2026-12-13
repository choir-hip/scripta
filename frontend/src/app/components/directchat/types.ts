import type { SendRefusal } from "@/app/lib/chat/client";
import type {
    ChatListener,
    ContentKind,
    MemberState,
    RoomSummary,
    SyncStatus,
    TimelineEntry,
    TimelineView,
} from "@/app/lib/chat/model";

/**
 * Minimal client interface consumed by the C4 UI shell.
 * Structurally compatible with `ChatClient` in `lib/chat/client.ts` and
 * easy to satisfy with in-memory fakes in component tests.
 */
export interface ChatWorkspaceClient {
    rooms(): RoomSummary[];
    room(roomId: string): RoomSummary | null;
    members(roomId: string): MemberState[];
    timeline(roomId: string): TimelineView | null;
    status(): SyncStatus;
    subscribe(listener: ChatListener): () => void;
    focusRoom(roomId: string | null): void;
    loadOlder(
        roomId: string,
    ): Promise<
        | { readonly ok: true; readonly added: number }
        | { readonly ok: false; readonly code: string }
    >;
    sendText(
        roomId: string,
        text: string,
    ):
        | { readonly ok: true; readonly key: string }
        | { readonly ok: false; readonly code: SendRefusal };
    retrySend(roomId: string, key: string): boolean;
    discardSend(roomId: string, key: string): boolean;
    acknowledgeContentLoss(): void;
}

/** Artifact embed kinds accepted from an agent sender (S6 schema seam). */
export const ARTIFACT_KINDS = [
    "document",
    "image",
    "video",
    "audio",
    "interactive_code",
    "external",
] as const;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface ArtifactEmbedPayload {
    readonly artifactKind: ArtifactKind;
    readonly title: string;
    readonly url: string;
    readonly agentAttribution: string;
    readonly version?: string | null;
    readonly mimeType?: string | null;
}

export type ArtifactEmbedResolver = (
    entry: TimelineEntry,
    content: Extract<ContentKind, { kind: "agent-content" }>,
) => ArtifactEmbedPayload | null;

export type MemberIdentityStatus = "verified" | "unverified" | "changed";

export type GateLockReason =
    | "session-expired"
    | "setting-up"
    | "bootstrap-failed"
    | "verify-this-device"
    | "no-other-device"
    | "waiting-for-secrets"
    | "other-user-store";

export type GateErrorCode =
    | "wrong-passphrase"
    | "store-incomplete"
    | "store-unavailable"
    | "store-deleted"
    | "bridge-unavailable"
    | "sync-stopped"
    | "unknown";

export interface ChatReadySession {
    readonly status: "ready";
    readonly ownUserId: string;
    readonly client: ChatWorkspaceClient;
    readonly newDeviceNotice?: boolean;
    readonly onDismissNewDeviceNotice?: () => void;
    /** Rooms with unaccepted key changes blocking sending (C6 seam). */
    readonly identityChangedUsers?: Readonly<Record<string, readonly string[]>>;
    /** Per-user verification status for the member list (C6 seam). */
    readonly memberIdentity?: Readonly<Record<string, MemberIdentityStatus>>;
    readonly onAcceptIdentityChange?: (
        roomId: string,
        userIds: readonly string[],
    ) => void;
    readonly onShowIdentityDetails?: (
        roomId: string,
        userIds: readonly string[],
    ) => void;
    /** C5 room/invite action seams. */
    readonly onAcceptInvite?: (roomId: string) => void;
    readonly onDeclineInvite?: (roomId: string) => void;
    readonly onLeaveRoom?: (roomId: string) => void;
    readonly onNewChat?: () => void;
    /** C6 device management seam. */
    readonly onShowDevices?: () => void;
    /** S6 structured artifact embed resolver seam. */
    readonly resolveArtifactEmbed?: ArtifactEmbedResolver;
    /** Loading state for the initial room list before first sync completes. */
    readonly roomsLoading?: boolean;
    /** Loading state for a room timeline while loading on demand. */
    readonly timelineLoading?: boolean;
}

/**
 * Typed session-lifecycle gate seam between C3 (`lib/chat/session/`) and
 * C4 (`components/directchat/ChatGate`).
 */
export type ChatSessionGateState =
    | { readonly status: "loading"; readonly message?: string }
    | { readonly status: "unsupported-browser"; readonly reason?: string }
    | {
          readonly status: "open-elsewhere";
          readonly takingOver?: boolean;
          readonly onTakeOver: () => void;
      }
    | {
          readonly status: "locked";
          readonly reason: GateLockReason;
          readonly onRetry?: () => void;
          readonly onStartVerification?: () => void;
          readonly onAcceptIncomingVerification?: () => void;
          readonly onOpenVerification?: () => void;
          readonly verificationWaiting?: boolean;
          readonly onShowDevices?: () => void;
          readonly onClearOtherStore?: () => void;
      }
    | {
          readonly status: "error";
          readonly code: GateErrorCode;
          readonly onRetry?: () => void;
      }
    | ChatReadySession;
