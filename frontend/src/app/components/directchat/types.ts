import type {
    AddOwnAgentResult,
    RemoveOwnAgentResult,
} from "@/app/lib/chat/agentActions";
import type { SendRefusal, SendTextOptions } from "@/app/lib/chat/client";
import type { EmbedOriginConfig } from "@/app/lib/chat/embeds/originPolicy";
import type {
    AgentThreadGrant,
    ListAgentThreadGrantsParams,
} from "@/app/lib/mikeApi";
import type {
    AcceptInviteResult,
    CreateRoomResult,
    ProfileLookupResult,
    RoomActionResult,
} from "@/app/lib/chat/roomActions";
import type {
    ChatListener,
    ContentKind,
    MemberState,
    RoomSummary,
    SyncStatus,
    TimelineEntry,
    TimelineView,
} from "@/app/lib/chat/model";
import type {
    ArtifactEmbedKind,
    ArtifactEmbedRuntime,
    CreateSafetyBlockRequest,
    CreateSafetyReportRequest,
    MatrixContactsResolveRequest,
    MatrixContactsResolveResponse,
    SafetyBlockEntry,
    SafetyReportResponse,
} from "@mike/contracts";

export interface ChatOrganization {
    readonly id: string;
    readonly name: string;
}

export interface OwnAgentPrincipal {
    readonly principalId: string;
    readonly agentUserId: string;
    readonly runtime?: ArtifactEmbedRuntime;
}

export interface ChatAgentActions {
    readonly ownPrincipal?: OwnAgentPrincipal | null;
    readonly listGrants: (
        params?: ListAgentThreadGrantsParams,
        signal?: AbortSignal,
    ) => Promise<AgentThreadGrant[]>;
    readonly addOwnAgent?: (
        args: {
            readonly roomId: string;
            readonly label: string;
            readonly kinds?: readonly ArtifactEmbedKind[];
            readonly standing?: boolean;
            readonly existingAgents?: readonly string[];
            readonly isDirect?: boolean;
        },
        signal?: AbortSignal,
    ) => Promise<AddOwnAgentResult>;
    readonly removeOwnAgent?: (
        args: {
            readonly roomId: string;
            readonly agentUserId: string;
            readonly grantId?: string | null;
            readonly existingAgents?: readonly string[];
            readonly isDirect?: boolean;
        },
        signal?: AbortSignal,
    ) => Promise<RemoveOwnAgentResult>;
    readonly revokeGrant?: (
        grantId: string,
        signal?: AbortSignal,
    ) => Promise<AgentThreadGrant>;
}

export interface ChatSafetyActions {
    readonly blocks: readonly SafetyBlockEntry[];
    readonly blocksLoading?: boolean;
    readonly blocksError?: string | null;
    readonly refreshBlocks?: (signal?: AbortSignal) => Promise<void>;
    readonly submitReport: (
        request: CreateSafetyReportRequest,
        signal?: AbortSignal,
    ) => Promise<SafetyReportResponse>;
    readonly createBlock: (
        request: CreateSafetyBlockRequest,
        signal?: AbortSignal,
    ) => Promise<SafetyBlockEntry>;
    readonly deleteBlock: (
        blockId: string,
        signal?: AbortSignal,
    ) => Promise<void>;
}

export interface ChatRoomActions {
    lookupProfile(userId: string): Promise<ProfileLookupResult>;
    createDirectRoom(userId: string): Promise<CreateRoomResult>;
    createGroupRoom(args: {
        readonly inviteUserIds: readonly string[];
        readonly name: string | null;
    }): Promise<CreateRoomResult>;
    inviteMember(roomId: string, userId: string): Promise<RoomActionResult>;
    acceptInvite(roomId: string): Promise<AcceptInviteResult>;
    declineInvite(roomId: string): Promise<RoomActionResult>;
    leaveRoom(roomId: string): Promise<RoomActionResult>;
    listOrganizations?: () => Promise<readonly ChatOrganization[]>;
    resolveContacts?: (
        request: MatrixContactsResolveRequest,
        signal?: AbortSignal,
    ) => Promise<MatrixContactsResolveResponse>;
}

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
    directRooms?: () => Record<string, string[]>;
    loadOlder(
        roomId: string,
    ): Promise<
        | { readonly ok: true; readonly added: number }
        | { readonly ok: false; readonly code: string }
    >;
    sendText(
        roomId: string,
        text: string,
        options?: SendTextOptions,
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
    | "device-removed"
    | "account-unavailable"
    | "sign-out-incomplete"
    | "unknown";

export interface ChatReadySession {
    readonly status: "ready";
    readonly ownUserId: string;
    readonly client: ChatWorkspaceClient;
    readonly newDeviceNotice?: boolean;
    readonly onDismissNewDeviceNotice?: () => void;
    /** Rooms with unaccepted key changes blocking sending (C6 seam). */
    readonly identityChangedUsers?: Readonly<Record<string, readonly string[]>>;
    /** Users whose identity changed after previously being verified (C6 seam). */
    readonly identityChangedVerifiedUsers?: readonly string[];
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
    readonly onVerifyMember?: (userId: string) => void;
    /** Rooms with unaccepted agent identity changes (never pauses human sends). */
    readonly agentIdentityChangedUsers?: Readonly<Record<string, readonly string[]>>;
    readonly onAcceptAgentIdentityChange?: (
        roomId: string,
        agentUserId: string,
    ) => void | Promise<unknown>;
    /** S6 agent presence, thread-address, and grant actions seam. */
    readonly agentActions?: ChatAgentActions;
    /** S8b in-app safety reporting and blocking actions seam. */
    readonly safetyActions?: ChatSafetyActions;
    /** C5 room/invite action seams. */
    readonly roomActions?: ChatRoomActions;
    readonly onAcceptInvite?: (
        roomId: string,
    ) => void | Promise<AcceptInviteResult | RoomActionResult | void>;
    readonly onDeclineInvite?: (
        roomId: string,
    ) => void | Promise<RoomActionResult | void>;
    readonly onLeaveRoom?: (
        roomId: string,
    ) => void | Promise<RoomActionResult | void>;
    readonly onInviteMember?: (roomId: string) => void;
    readonly onNewChat?: () => void;
    /** C6 device management & help seam. */
    readonly onShowDevices?: () => void;
    readonly onShowHelp?: () => void;
    /** S6 structured artifact embed resolver seam. */
    readonly resolveArtifactEmbed?: ArtifactEmbedResolver;
    /** S6 publication content origin & app own-origin configuration for URL embeds. */
    readonly embedOriginConfig?: EmbedOriginConfig;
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
          readonly message?: string;
          readonly onTakeOver: () => void;
      }
    | {
          readonly status: "signed-out";
          readonly onStart: () => void;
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
