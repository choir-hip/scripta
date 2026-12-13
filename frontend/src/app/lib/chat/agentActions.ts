// Agent presence, thread address, and grant actions (S6 §B.1, §B.4, §C.5–C.7, §F3).
// Never exposes raw server error messages and never offers to verify or
// auto-acknowledge an agent identity.

import type { ArtifactEmbedKind, ArtifactEmbedRuntime } from "@mike/contracts";
import type { MemberIdentityStatus } from "@/app/components/directchat/types";
import {
    createAgentThreadGrant,
    MikeApiError,
    reportedUpstreamMessage,
    revokeAgentThreadGrant,
    type AgentThreadGrant,
    type CreateAgentThreadGrantRequest,
} from "@/app/lib/mikeApi";
import * as api from "./matrix/api";
import type { Failure, FailureCode } from "./matrix/result";
import type { MatrixSession } from "./matrix/session";
import { isRoomId, isServerName, isUserId } from "./matrix/validate";
import type { Membership, RoomAgentAttribution, RoomAgentState, RoomSummary } from "./model";

const MAX_GRANT_LABEL_LENGTH = 120;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

export type AgentActionErrorCode =
    | "invalid-input"
    | "grant-limit"
    | "forbidden"
    | "not-found"
    | "conflict"
    | "unavailable"
    | "session-ended"
    | "rate-limited"
    | "network"
    | "failed";

export interface AgentActionFailure {
    readonly ok: false;
    readonly code: AgentActionErrorCode;
    readonly message: string;
}

export type AddOwnAgentResult =
    | {
          readonly ok: true;
          readonly grant: AgentThreadGrant;
          readonly agents: readonly string[];
      }
    | AgentActionFailure;

export type RemoveOwnAgentResult =
    | {
          readonly ok: true;
          readonly grant: AgentThreadGrant | null;
          readonly agents: readonly string[];
      }
    | AgentActionFailure;

export interface AddOwnAgentArgs {
    readonly session: MatrixSession;
    readonly roomId: string;
    readonly principalId: string;
    readonly agentUserId: string;
    readonly label: string;
    readonly existingAgents?: readonly string[];
    readonly kinds?: readonly ArtifactEmbedKind[];
    readonly maxPerHour?: number;
    readonly maxPerDay?: number;
    readonly standing?: boolean;
    readonly expiresInDays?: number;
    readonly isDirect?: boolean;
}

export interface AddOwnAgentDeps {
    readonly createGrant?: (
        request: CreateAgentThreadGrantRequest,
        signal?: AbortSignal,
    ) => Promise<AgentThreadGrant>;
    readonly revokeGrant?: (
        grantId: string,
        signal?: AbortSignal,
    ) => Promise<AgentThreadGrant>;
    readonly setAgentGrant?: typeof api.setAgentGrant;
    readonly invite?: typeof api.invite;
    readonly signal?: AbortSignal;
}

export interface RemoveOwnAgentArgs {
    readonly session: MatrixSession;
    readonly roomId: string;
    readonly agentUserId: string;
    readonly grantId?: string | null;
    readonly existingAgents?: readonly string[];
    readonly isDirect?: boolean;
}

export interface RemoveOwnAgentDeps {
    readonly revokeGrant?: (
        grantId: string,
        signal?: AbortSignal,
    ) => Promise<AgentThreadGrant>;
    readonly setAgentGrant?: typeof api.setAgentGrant;
    readonly signal?: AbortSignal;
}

export interface AgentMemberSummary {
    readonly agentUserId: string;
    readonly ownerUserId: string | null;
    readonly ownerDisplayName: string | null;
    readonly ownerConfirmed: boolean;
    readonly ownerLabel: string;
    readonly runtime: ArtifactEmbedRuntime | null;
    readonly runtimeLabel: "Private agent" | "Computer" | null;
    readonly identityState: "unverified" | "changed";
    readonly identityLabel: "Not verified" | "Identity changed";
    readonly canRemove: boolean;
}

export interface AgentRoomSummary {
    readonly roomId: string;
    readonly threadAddress: string | null;
    readonly ownGrantedAgents: readonly string[];
    readonly agents: readonly AgentMemberSummary[];
    readonly identityChangedAgents: readonly AgentMemberSummary[];
}

export interface AgentSystemNotice {
    readonly key: string;
    readonly agentUserId: string;
    readonly kind: "added" | "removed";
    readonly text: string;
}

const SESSION_ENDED_CODES: ReadonlySet<FailureCode> = new Set([
    "not-signed-in",
    "logged-out",
    "token-rejected",
    "renewal-failed",
    "session-mismatch",
]);

const NETWORK_CODES: ReadonlySet<FailureCode> = new Set([
    "network",
    "deadline",
    "aborted",
]);

const BACKEND_CODE_MESSAGES: Readonly<
    Record<string, { readonly code: AgentActionErrorCode; readonly message: string }>
> = {
    agent_threads_unavailable: {
        code: "unavailable",
        message: "Agents are not available on this server.",
    },
    chat_identity_unavailable: {
        code: "unavailable",
        message: "Agents are not available on this server.",
    },
    agent_principal_not_found: {
        code: "not-found",
        message: "Your agent could not be found.",
    },
    agent_grant_not_found: {
        code: "not-found",
        message: "That agent grant could not be found.",
    },
    agent_principal_inactive: {
        code: "conflict",
        message: "Your agent is not active and cannot be added.",
    },
    agent_grant_exists: {
        code: "conflict",
        message: "This agent already has access to this room.",
    },
    room_membership_required: {
        code: "forbidden",
        message: "You must be a joined member of this room to add an agent.",
    },
    chat_account_not_active: {
        code: "forbidden",
        message: "An active chat account is required to manage agents.",
    },
    mfa_verification_required: {
        code: "forbidden",
        message: "Multi-factor authentication is required to continue.",
    },
};

function agentFailure(
    code: AgentActionErrorCode,
    message: string,
): AgentActionFailure {
    return { ok: false, code, message };
}

/** Formats a Matrix room id as a `matrix:roomid/...` thread address (§B.1). */
export function formatThreadAddress(
    roomId: string,
    viaServer?: string | null,
): string | null {
    const trimmed = roomId.trim();
    if (!isRoomId(trimmed) || /[?#/]/.test(trimmed)) return null;
    const base = `matrix:roomid/${trimmed.slice(1)}`;
    if (typeof viaServer === "string") {
        const server = viaServer.trim();
        if (server.length > 0 && isServerName(server)) {
            return `${base}?via=${encodeURIComponent(server)}`;
        }
    }
    return base;
}

/** Maps backend `/agent-threads` errors onto fixed, user-safe copy without raw server detail. */
export function mapBackendGrantError(error: unknown): AgentActionFailure {
    if (error instanceof MikeApiError) {
        if (error.code) {
            const upstream = reportedUpstreamMessage(error.code);
            if (upstream) {
                return agentFailure("unavailable", upstream);
            }
            if (Object.hasOwn(BACKEND_CODE_MESSAGES, error.code)) {
                const mapped = BACKEND_CODE_MESSAGES[error.code];
                return agentFailure(mapped.code, mapped.message);
            }
        }
        if (error.status === 429) {
            return agentFailure(
                "rate-limited",
                "Too many requests. Wait a moment and try again.",
            );
        }
        if (error.status === 401) {
            return agentFailure(
                "session-ended",
                "Sign in again to manage agents.",
            );
        }
        if (error.status === 403) {
            return agentFailure(
                "forbidden",
                "You don't have permission to manage agents here.",
            );
        }
        if (error.status === 400) {
            return agentFailure(
                "invalid-input",
                "Check the agent settings and try again.",
            );
        }
    }
    return agentFailure(
        "failed",
        "Could not update agent access right now. Please try again.",
    );
}

function mapAgentMatrixFailure(
    failure: Failure,
    context: {
        readonly action: "grant-state" | "invite" | "remove-state";
        readonly isDirect?: boolean;
    },
): AgentActionFailure {
    if (failure.code === "forbidden") {
        if (context.action === "remove-state") {
            return agentFailure(
                "forbidden",
                "Only room moderators and admins can change agent permissions here.",
            );
        }
        return agentFailure(
            "forbidden",
            context.isDirect
                ? "Only room admins can add an agent here. Older 1:1 rooms require a room admin to allow agents first."
                : "Only room moderators and admins can add an agent here.",
        );
    }
    if (failure.code === "not-found") {
        return agentFailure("not-found", "This room could not be found.");
    }
    if (SESSION_ENDED_CODES.has(failure.code)) {
        return agentFailure(
            "session-ended",
            "Your chat session is not active. Sign in again to continue.",
        );
    }
    if (failure.code === "rate-limited") {
        return agentFailure(
            "rate-limited",
            "Too many requests. Wait a moment and try again.",
        );
    }
    if (failure.code === "invalid-argument") {
        return agentFailure(
            "invalid-input",
            "Check the agent settings and try again.",
        );
    }
    if (NETWORK_CODES.has(failure.code)) {
        return agentFailure(
            "network",
            "Couldn't reach your chat server. Check your connection and try again.",
        );
    }
    return agentFailure(
        "failed",
        "Could not update agent access right now. Please try again.",
    );
}

function uniqueValidUserIds(list: readonly string[] | undefined): string[] {
    if (!list) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of list) {
        const trimmed = raw.trim();
        if (!isUserId(trimmed) || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
}

/**
 * Adds the caller's own agent to a room in strict §C.6 order:
 * (1) create pending backend grant, (2) update owner's `x.agent.grant` state
 * event (`<= 8` unique IDs), (3) invite the agent into the room.
 */
export async function addOwnAgentToRoom(
    args: AddOwnAgentArgs,
    deps?: AddOwnAgentDeps,
): Promise<AddOwnAgentResult> {
    const roomId = args.roomId.trim();
    const agentUserId = args.agentUserId.trim();
    const principalId = args.principalId.trim();
    const label = args.label.trim();

    if (!isRoomId(roomId)) {
        return agentFailure("invalid-input", "This room could not be found.");
    }
    if (!isUserId(agentUserId)) {
        return agentFailure("invalid-input", "Enter a valid agent address.");
    }
    if (principalId.length === 0) {
        return agentFailure(
            "invalid-input",
            "Your agent is not available right now.",
        );
    }
    if (
        label.length === 0 ||
        label.length > MAX_GRANT_LABEL_LENGTH ||
        CONTROL_CHARS_RE.test(label)
    ) {
        return agentFailure(
            "invalid-input",
            "Enter a short room label (up to 120 characters).",
        );
    }
    if (args.session.userId === null) {
        return agentFailure(
            "session-ended",
            "Your chat session is not active. Sign in again to continue.",
        );
    }

    const previousAgents = uniqueValidUserIds(args.existingAgents);
    const alreadyGranted = previousAgents.includes(agentUserId);
    const mergedAgents = alreadyGranted
        ? previousAgents
        : [...previousAgents, agentUserId];

    if (mergedAgents.length > api.MAX_AGENT_GRANT_AGENTS) {
        return agentFailure(
            "grant-limit",
            "You can add up to 8 agents to a room.",
        );
    }

    const createGrant = deps?.createGrant ?? createAgentThreadGrant;
    const revokeGrant =
        deps?.revokeGrant ??
        (deps?.createGrant ? undefined : revokeAgentThreadGrant);
    const setAgentGrant = deps?.setAgentGrant ?? api.setAgentGrant;
    const invite = deps?.invite ?? api.invite;

    let createdGrant: AgentThreadGrant;
    try {
        createdGrant = await createGrant(
            {
                principalId,
                roomId,
                label,
                kinds: args.kinds,
                maxPerHour: args.maxPerHour,
                maxPerDay: args.maxPerDay,
                standing: args.standing,
                expiresInDays: args.expiresInDays,
            },
            deps?.signal,
        );
    } catch (error) {
        return mapBackendGrantError(error);
    }

    const stateResult = await setAgentGrant(
        args.session,
        { roomId, agents: mergedAgents },
        { signal: deps?.signal },
    );
    if (!stateResult.ok) {
        if (revokeGrant) {
            await revokeGrant(createdGrant.id).catch(() => undefined);
        }
        return mapAgentMatrixFailure(stateResult, {
            action: "grant-state",
            isDirect: args.isDirect,
        });
    }

    const inviteResult = await invite(
        args.session,
        { roomId, userId: agentUserId },
        { signal: deps?.signal },
    );
    if (!inviteResult.ok) {
        if (!alreadyGranted) {
            await setAgentGrant(args.session, {
                roomId,
                agents: previousAgents,
            }).catch(() => undefined);
        }
        if (revokeGrant) {
            await revokeGrant(createdGrant.id).catch(() => undefined);
        }
        return mapAgentMatrixFailure(inviteResult, {
            action: "invite",
            isDirect: args.isDirect,
        });
    }

    return { ok: true, grant: createdGrant, agents: mergedAgents };
}

/**
 * Removes the caller's own agent from a room by revoking its backend grant
 * (when provided) and updating the owner's `x.agent.grant` list (to `[]` if last).
 */
export async function removeOwnAgentFromRoom(
    args: RemoveOwnAgentArgs,
    deps?: RemoveOwnAgentDeps,
): Promise<RemoveOwnAgentResult> {
    const roomId = args.roomId.trim();
    const agentUserId = args.agentUserId.trim();

    if (!isRoomId(roomId)) {
        return agentFailure("invalid-input", "This room could not be found.");
    }
    if (!isUserId(agentUserId)) {
        return agentFailure("invalid-input", "Enter a valid agent address.");
    }
    if (args.session.userId === null) {
        return agentFailure(
            "session-ended",
            "Your chat session is not active. Sign in again to continue.",
        );
    }

    let revokedGrant: AgentThreadGrant | null = null;
    const grantId = args.grantId?.trim();
    if (grantId) {
        const revokeGrant = deps?.revokeGrant ?? revokeAgentThreadGrant;
        try {
            revokedGrant = await revokeGrant(grantId, deps?.signal);
        } catch (error) {
            return mapBackendGrantError(error);
        }
    }

    const remainingAgents = uniqueValidUserIds(args.existingAgents).filter(
        (id) => id !== agentUserId,
    );
    const setAgentGrant = deps?.setAgentGrant ?? api.setAgentGrant;
    const stateResult = await setAgentGrant(
        args.session,
        { roomId, agents: remainingAgents },
        { signal: deps?.signal },
    );
    if (!stateResult.ok) {
        return mapAgentMatrixFailure(stateResult, {
            action: "remove-state",
            isDirect: args.isDirect,
        });
    }

    return { ok: true, grant: revokedGrant, agents: remainingAgents };
}

function resolveMemberName(
    memberNames: Readonly<Record<string, string | null | undefined>>,
    userId: string,
): string {
    const raw = Object.hasOwn(memberNames, userId)
        ? memberNames[userId]
        : undefined;
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    return trimmed.length > 0 ? trimmed : userId;
}

function runtimeLabelFor(
    runtime: ArtifactEmbedRuntime | null,
): "Private agent" | "Computer" | null {
    if (runtime === "private-agent") return "Private agent";
    if (runtime === "computer") return "Computer";
    return null;
}

/**
 * Produces deterministic plain-text summaries for every agent in a room
 * (`"Agent of <owner>"`, `"An agent (owner not confirmed)"`,
 * `"Private agent"` / `"Computer"`, `"Not verified"` / `"Identity changed"`).
 */
export function buildAgentRoomSummary(
    room: Pick<RoomSummary, "roomId" | "agents">,
    ownUserId: string,
    memberNames: Readonly<Record<string, string | null | undefined>>,
    agentIdentity: Readonly<Record<string, MemberIdentityStatus | undefined>> = {},
): AgentRoomSummary {
    const ownGrantedAgents = Object.hasOwn(room.agents.grants, ownUserId)
        ? [...room.agents.grants[ownUserId]]
        : [];
    const ownGrantSet = new Set(ownGrantedAgents);

    const sortedAgentIds = [...room.agents.knownAgents].sort((a, b) => {
        const aOwn = ownGrantSet.has(a);
        const bOwn = ownGrantSet.has(b);
        if (aOwn !== bOwn) return aOwn ? -1 : 1;
        return a.localeCompare(b);
    });

    const agents: AgentMemberSummary[] = sortedAgentIds.map((agentUserId) => {
        const attr: RoomAgentAttribution | undefined = Object.hasOwn(
            room.agents.agents,
            agentUserId,
        )
            ? room.agents.agents[agentUserId]
            : undefined;
        const ownerConfirmed = attr?.ownerConfirmed ?? false;
        const ownerUserId = attr?.ownerUserId ?? null;
        const ownerDisplayName =
            ownerConfirmed && ownerUserId
                ? resolveMemberName(memberNames, ownerUserId)
                : null;
        const ownerLabel = ownerDisplayName
            ? `Agent of ${ownerDisplayName}`
            : "An agent (owner not confirmed)";
        const runtime = attr?.runtime ?? null;
        const identityStatus = Object.hasOwn(agentIdentity, agentUserId)
            ? agentIdentity[agentUserId]
            : undefined;
        const identityState =
            identityStatus === "changed" ? "changed" : "unverified";

        return {
            agentUserId,
            ownerUserId,
            ownerDisplayName,
            ownerConfirmed,
            ownerLabel,
            runtime,
            runtimeLabel: runtimeLabelFor(runtime),
            identityState,
            identityLabel:
                identityState === "changed"
                    ? "Identity changed"
                    : "Not verified",
            canRemove: ownGrantSet.has(agentUserId),
        };
    });

    return {
        roomId: room.roomId,
        threadAddress: formatThreadAddress(room.roomId),
        ownGrantedAgents,
        agents,
        identityChangedAgents: agents.filter(
            (agent) => agent.identityState === "changed",
        ),
    };
}

/**
 * Produces deterministic quiet one-line system notices when agents join or
 * leave a room (`"<Owner> added an agent"`, `"An agent was added"`,
 * `"An agent was removed"`).
 */
export function buildAgentSystemNotices(
    prevAgents: RoomAgentState,
    nextAgents: RoomAgentState,
    memberNames: Readonly<Record<string, string | null | undefined>> = {},
): AgentSystemNotice[] {
    const prevSet = new Set(prevAgents.knownAgents);
    const nextSet = new Set(nextAgents.knownAgents);
    const notices: AgentSystemNotice[] = [];

    const added = [...nextSet]
        .filter((id) => !prevSet.has(id))
        .sort((a, b) => a.localeCompare(b));
    for (const agentUserId of added) {
        const attr = Object.hasOwn(nextAgents.agents, agentUserId)
            ? nextAgents.agents[agentUserId]
            : undefined;
        const text =
            attr?.ownerConfirmed && attr.ownerUserId
                ? `${resolveMemberName(memberNames, attr.ownerUserId)} added an agent`
                : "An agent was added";
        notices.push({
            key: `agent-added:${agentUserId}`,
            agentUserId,
            kind: "added",
            text,
        });
    }

    const removed = [...prevSet]
        .filter((id) => !nextSet.has(id))
        .sort((a, b) => a.localeCompare(b));
    for (const agentUserId of removed) {
        notices.push({
            key: `agent-removed:${agentUserId}`,
            agentUserId,
            kind: "removed",
            text: "An agent was removed",
        });
    }

    return notices;
}

/** Formats a timeline `m.room.member` event for an agent user without exposing its profile name. */
export function agentMemberEventMessage(
    agentUserId: string,
    membership: Membership,
    roomAgents: RoomAgentState | undefined,
    memberNames: Readonly<Record<string, string | null | undefined>>,
): string {
    if (membership === "leave" || membership === "ban") {
        return "An agent was removed";
    }
    if (membership === "invite") {
        return "An agent was invited";
    }
    if (membership === "knock") {
        return "An agent requested to join";
    }
    const attr =
        roomAgents && Object.hasOwn(roomAgents.agents, agentUserId)
            ? roomAgents.agents[agentUserId]
            : undefined;
    if (attr?.ownerConfirmed && attr.ownerUserId) {
        return `${resolveMemberName(memberNames, attr.ownerUserId)} added an agent`;
    }
    return "An agent was added";
}
