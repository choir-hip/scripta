// Room & people operations over C1's Matrix client-server API (`matrix/api.ts`)
// and C2's `ChatClient`. Never calls `/user_directory/search`, never auto-joins,
// never forwards raw server error text, and preserves existing `m.direct`
// entries when updating direct-message account data.

import * as api from "./matrix/api";
import type { Failure, FailureCode } from "./matrix/result";
import type { MatrixSession } from "./matrix/session";
import { isDisplayText, isRoomId, isUserId, MAX_ID } from "./matrix/validate";
import type { RoomSummary } from "./model";

/**
 * Hybrid room encryption algorithm (`m.room.encryption`).
 * Copied from `packages/chat-crypto/src/driver.ts` because production web
 * code must not import `packages/chat-crypto` directly; `roomActions.test.ts`
 * verifies it stays identical to `HYBRID_ROOM_ALGORITHM`.
 */
export const HYBRID_ROOM_ALGORITHM = "x.megolm.v1.aes-sha2.olm-mlkem768";

/** Exact §D.9 wording for a refused or unreachable federated server. */
export const FEDERATION_UNREACHABLE_MESSAGE =
    "That person's server can't be reached from here. It may not be connected to this one.";

/** Exact §D.9 example prompt for federated exact-ID entry. */
export const EXACT_ID_HELPER_TEXT =
    "Their full chat address, like @name:their-server";

/** Exact §H11 helper note for group room names. */
export const GROUP_NAME_VISIBILITY_NOTE =
    "Room names are visible to the servers.";

export type RoomActionErrorCode =
    | "invalid-input"
    | "federation-unreachable"
    | "not-found"
    | "forbidden"
    | "session-ended"
    | "rate-limited"
    | "network"
    | "failed";

export interface RoomActionFailure {
    readonly ok: false;
    readonly code: RoomActionErrorCode;
    readonly message: string;
}

export type ProfileLookupResult =
    | {
          readonly ok: true;
          readonly userId: string;
          readonly displayName: string | null;
      }
    | RoomActionFailure;

export type CreateRoomResult =
    | {
          readonly ok: true;
          readonly roomId: string;
          readonly directUpdated: boolean;
      }
    | RoomActionFailure;

export type AcceptInviteResult =
    | {
          readonly ok: true;
          readonly roomId: string;
          readonly directUpdated: boolean;
      }
    | RoomActionFailure;

export type RoomActionResult =
    | {
          readonly ok: true;
          readonly roomId: string;
          readonly forgot?: boolean;
      }
    | RoomActionFailure;

export interface RoomActionsClient {
    rooms(): RoomSummary[];
    room(roomId: string): RoomSummary | null;
    directRooms?: () => Record<string, string[]>;
}

export interface RoomActions {
    lookupProfile(
        userId: string,
        options?: api.CallOptions,
    ): Promise<ProfileLookupResult>;
    createDirectRoom(
        userId: string,
        options?: api.CallOptions,
    ): Promise<CreateRoomResult>;
    createGroupRoom(
        args: { readonly inviteUserIds: readonly string[]; readonly name: string | null },
        options?: api.CallOptions,
    ): Promise<CreateRoomResult>;
    inviteMember(
        roomId: string,
        userId: string,
        options?: api.CallOptions,
    ): Promise<RoomActionResult>;
    acceptInvite(
        roomId: string,
        options?: api.CallOptions,
    ): Promise<AcceptInviteResult>;
    declineInvite(
        roomId: string,
        options?: api.CallOptions,
    ): Promise<RoomActionResult>;
    leaveRoom(
        roomId: string,
        options?: api.CallOptions & { readonly forget?: boolean },
    ): Promise<RoomActionResult>;
}

type ActionKind = "profile" | "create-room" | "invite" | "join" | "leave";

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

const FORBIDDEN_MESSAGES: Readonly<Record<ActionKind, string>> = {
    profile: FEDERATION_UNREACHABLE_MESSAGE,
    "create-room": "You don't have permission to create this room.",
    invite: "You don't have permission to invite people to this room.",
    join: "You can't join this room. The invite may have been withdrawn.",
    leave: "You can't leave this room right now.",
};

const NOT_FOUND_MESSAGES: Readonly<Record<ActionKind, string>> = {
    profile: "No chat account was found for that address.",
    "create-room":
        "Could not create the room. One of those addresses may not exist.",
    invite: "That room or person could not be found.",
    join: "This invite is no longer available.",
    leave: "This room could not be found.",
};

/** Returns the server-name part after `:` of a Matrix `@user:server` or `!room:server` identifier. */
export function serverOfId(id: string): string | null {
    const colon = id.indexOf(":");
    return colon >= 2 ? id.slice(colon + 1) : null;
}

/** True when `targetId` belongs to a different homeserver than `ownUserId`. */
export function isFederatedId(ownUserId: string | null, targetId: string): boolean {
    if (!ownUserId) return false;
    const ownServer = serverOfId(ownUserId);
    const targetServer = serverOfId(targetId);
    return ownServer !== null && targetServer !== null && ownServer !== targetServer;
}

function actionFailure(
    code: RoomActionErrorCode,
    message: string,
): RoomActionFailure {
    return { ok: false, code, message };
}

/** Maps a C1 `Failure` onto a fixed, user-safe room action error without raw server text. */
export function mapRoomActionFailure(
    failure: Failure,
    context: { readonly action: ActionKind; readonly federated?: boolean },
): RoomActionFailure {
    if (failure.status === 502 || failure.status === 504) {
        return actionFailure("federation-unreachable", FEDERATION_UNREACHABLE_MESSAGE);
    }
    if (failure.code === "forbidden") {
        if (context.action === "profile" || context.federated) {
            return actionFailure("federation-unreachable", FEDERATION_UNREACHABLE_MESSAGE);
        }
        return actionFailure("forbidden", FORBIDDEN_MESSAGES[context.action]);
    }
    if (failure.code === "not-found") {
        return actionFailure("not-found", NOT_FOUND_MESSAGES[context.action]);
    }
    if (SESSION_ENDED_CODES.has(failure.code)) {
        return actionFailure(
            "session-ended",
            "Your chat session is not active. Sign in again to continue.",
        );
    }
    if (failure.code === "rate-limited") {
        return actionFailure(
            "rate-limited",
            "Too many requests. Wait a moment and try again.",
        );
    }
    if (failure.code === "invalid-argument") {
        return actionFailure(
            "invalid-input",
            "Check what you entered and try again.",
        );
    }
    if (NETWORK_CODES.has(failure.code)) {
        return actionFailure(
            "network",
            "Couldn't reach your chat server. Check your connection and try again.",
        );
    }
    return actionFailure("failed", "Something went wrong. Please try again.");
}

/**
 * Reads the current `m.direct` map from a `ChatClient` (preferring its full
 * `directRooms()` map) or falls back to scanning `rooms()` for a workspace fake.
 */
export function directRoomsFromClient(
    client: RoomActionsClient,
): Record<string, string[]> {
    if (client.directRooms) {
        return client.directRooms();
    }
    const out: Record<string, string[]> = {};
    for (const room of client.rooms()) {
        if (
            room.directWith !== null &&
            isUserId(room.directWith) &&
            isRoomId(room.roomId)
        ) {
            (out[room.directWith] ??= []).push(room.roomId);
        }
    }
    return out;
}

/**
 * Merges `(userId, roomId)` into an existing `m.direct` map without
 * clobbering any existing contacts or rooms.
 */
export function mergeDirectRooms(
    existing: Readonly<Record<string, readonly string[]>>,
    userId: string,
    roomId: string,
): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [k, list] of Object.entries(existing)) {
        if (!isUserId(k) || !Array.isArray(list)) continue;
        const valid = list.filter((id, idx) => isRoomId(id) && list.indexOf(id) === idx);
        out[k] = valid;
    }
    if (isUserId(userId) && isRoomId(roomId)) {
        const current = out[userId] ?? [];
        if (!current.includes(roomId)) {
            out[userId] = [...current, roomId];
        }
    }
    return out;
}

export async function lookupUserProfile(
    session: MatrixSession,
    rawUserId: string,
    options?: api.CallOptions,
): Promise<ProfileLookupResult> {
    const userId = rawUserId.trim();
    if (!isUserId(userId)) {
        return actionFailure(
            "invalid-input",
            "Enter a full chat address, like @name:their-server.",
        );
    }
    const r = await api.profile(session, { userId }, options);
    if (!r.ok) {
        return mapRoomActionFailure(r, { action: "profile", federated: true });
    }
    return { ok: true, userId, displayName: r.value.displayName };
}

async function createDirectRoomRequest(
    session: MatrixSession,
    args: {
        readonly userId: string;
        readonly algorithm?: string;
    },
    options?: api.CallOptions,
): Promise<{ readonly ok: true; readonly roomId: string } | RoomActionFailure> {
    if (!isUserId(args.userId)) {
        return actionFailure(
            "invalid-input",
            "Enter a full chat address, like @name:their-server.",
        );
    }
    if (session.userId !== null && args.userId === session.userId) {
        return actionFailure(
            "invalid-input",
            "Enter someone else's chat address to start a direct message.",
        );
    }
    const created = await api.createRoom(
        session,
        {
            kind: "direct",
            invite: args.userId,
            algorithm: args.algorithm ?? HYBRID_ROOM_ALGORITHM,
        },
        options,
    );
    if (!created.ok) {
        return mapRoomActionFailure(created, {
            action: "create-room",
            federated: isFederatedId(session.userId, args.userId),
        });
    }
    return { ok: true, roomId: created.value.roomId };
}

async function writeDirectRoomUpdate(
    session: MatrixSession,
    existingDirect: Readonly<Record<string, readonly string[]>>,
    userId: string,
    roomId: string,
    options?: api.CallOptions,
): Promise<boolean> {
    const merged = mergeDirectRooms(existingDirect, userId, roomId);
    const direct = await api.setDirectRooms(session, merged, options);
    return direct.ok;
}

export async function createDirectMessage(
    session: MatrixSession,
    args: {
        readonly userId: string;
        readonly existingDirect: Readonly<Record<string, readonly string[]>>;
        readonly algorithm?: string;
    },
    options?: api.CallOptions,
): Promise<CreateRoomResult> {
    const userId = args.userId.trim();
    const created = await createDirectRoomRequest(
        session,
        { userId, algorithm: args.algorithm },
        options,
    );
    if (!created.ok) return created;
    const directUpdated = await writeDirectRoomUpdate(
        session,
        args.existingDirect,
        userId,
        created.roomId,
        options,
    );
    return {
        ok: true,
        roomId: created.roomId,
        directUpdated,
    };
}

export async function createGroupRoom(
    session: MatrixSession,
    args: {
        readonly inviteUserIds: readonly string[];
        readonly name: string | null;
        readonly algorithm?: string;
    },
    options?: api.CallOptions,
): Promise<CreateRoomResult> {
    const uniqueInvites: string[] = [];
    for (const raw of args.inviteUserIds) {
        const id = raw.trim();
        if (!isUserId(id)) {
            return actionFailure(
                "invalid-input",
                "One of those chat addresses isn't valid.",
            );
        }
        if (id !== session.userId && !uniqueInvites.includes(id)) {
            uniqueInvites.push(id);
        }
    }
    const trimmedName = args.name !== null ? args.name.trim() : "";
    const normalizedName = trimmedName.length > 0 ? trimmedName : null;
    if (normalizedName !== null && !isDisplayText(normalizedName, MAX_ID)) {
        return actionFailure(
            "invalid-input",
            "Room name is too long or contains unsupported characters.",
        );
    }
    const created = await api.createRoom(
        session,
        {
            kind: "group",
            invite: uniqueInvites,
            name: normalizedName,
            algorithm: args.algorithm ?? HYBRID_ROOM_ALGORITHM,
        },
        options,
    );
    if (!created.ok) {
        return mapRoomActionFailure(created, {
            action: "create-room",
            federated: uniqueInvites.some((id) =>
                isFederatedId(session.userId, id),
            ),
        });
    }
    return {
        ok: true,
        roomId: created.value.roomId,
        directUpdated: false,
    };
}

export async function inviteToRoom(
    session: MatrixSession,
    args: { readonly roomId: string; readonly userId: string },
    options?: api.CallOptions,
): Promise<RoomActionResult> {
    const roomId = args.roomId.trim();
    const userId = args.userId.trim();
    if (!isRoomId(roomId)) {
        return actionFailure("invalid-input", "This room could not be found.");
    }
    if (!isUserId(userId)) {
        return actionFailure(
            "invalid-input",
            "Enter a full chat address, like @name:their-server.",
        );
    }
    if (session.userId !== null && userId === session.userId) {
        return actionFailure("invalid-input", "You are already in this room.");
    }
    const res = await api.invite(session, { roomId, userId }, options);
    if (!res.ok) {
        return mapRoomActionFailure(res, {
            action: "invite",
            federated: isFederatedId(session.userId, userId),
        });
    }
    return { ok: true, roomId };
}

async function joinRoomInviteRequest(
    session: MatrixSession,
    args: {
        readonly roomId: string;
        readonly inviterUserId: string | null;
    },
    options?: api.CallOptions,
): Promise<{ readonly ok: true; readonly roomId: string } | RoomActionFailure> {
    const roomId = args.roomId.trim();
    if (!isRoomId(roomId)) {
        return actionFailure("invalid-input", "This invite is no longer available.");
    }
    const joined = await api.join(session, { roomId }, options);
    if (!joined.ok) {
        const federated =
            isFederatedId(session.userId, roomId) ||
            (args.inviterUserId !== null &&
                isFederatedId(session.userId, args.inviterUserId));
        return mapRoomActionFailure(joined, { action: "join", federated });
    }
    return { ok: true, roomId: joined.value.roomId };
}

export async function acceptRoomInvite(
    session: MatrixSession,
    args: {
        readonly roomId: string;
        readonly isDirect: boolean;
        readonly inviterUserId: string | null;
        readonly existingDirect: Readonly<Record<string, readonly string[]>>;
    },
    options?: api.CallOptions,
): Promise<AcceptInviteResult> {
    const joined = await joinRoomInviteRequest(session, args, options);
    if (!joined.ok) return joined;
    let directUpdated = false;
    if (
        args.isDirect &&
        args.inviterUserId !== null &&
        isUserId(args.inviterUserId)
    ) {
        directUpdated = await writeDirectRoomUpdate(
            session,
            args.existingDirect,
            args.inviterUserId,
            joined.roomId,
            options,
        );
    }
    return { ok: true, roomId: joined.roomId, directUpdated };
}

export async function declineRoomInvite(
    session: MatrixSession,
    roomId: string,
    options?: api.CallOptions,
): Promise<RoomActionResult> {
    const trimmed = roomId.trim();
    if (!isRoomId(trimmed)) {
        return actionFailure("invalid-input", "This invite is no longer available.");
    }
    const left = await api.leave(session, { roomId: trimmed }, options);
    if (!left.ok) {
        return mapRoomActionFailure(left, { action: "leave" });
    }
    const forgot = await api.forget(session, { roomId: trimmed }, options);
    return { ok: true, roomId: trimmed, forgot: forgot.ok };
}

export async function leaveChatRoom(
    session: MatrixSession,
    args: { readonly roomId: string; readonly forget?: boolean },
    options?: api.CallOptions,
): Promise<RoomActionResult> {
    const trimmed = args.roomId.trim();
    if (!isRoomId(trimmed)) {
        return actionFailure("invalid-input", "This room could not be found.");
    }
    const left = await api.leave(session, { roomId: trimmed }, options);
    if (!left.ok) {
        return mapRoomActionFailure(left, { action: "leave" });
    }
    let forgot = false;
    if (args.forget) {
        const res = await api.forget(session, { roomId: trimmed }, options);
        forgot = res.ok;
    }
    return { ok: true, roomId: trimmed, forgot };
}

/**
 * Stateful room-actions adapter bound to a live `MatrixSession` and `ChatClient`
 * (or compatible `RoomActionsClient`). Preserves `m.direct` across rapid
 * consecutive DM creations before the next `/sync` echoes them back.
 */
export function createRoomActions(deps: {
    readonly session: MatrixSession;
    readonly client: RoomActionsClient;
    readonly algorithm?: string;
}): RoomActions {
    const pendingDirect = new Map<string, Set<string>>();
    let directWriteQueue: Promise<void> = Promise.resolve();

    function currentDirectMap(): Record<string, string[]> {
        const base = directRoomsFromClient(deps.client);
        for (const [userId, rooms] of pendingDirect) {
            const synced = base[userId];
            for (const roomId of rooms) {
                if (synced?.includes(roomId)) {
                    rooms.delete(roomId);
                } else {
                    base[userId] = [...(base[userId] ?? []), roomId];
                }
            }
            if (rooms.size === 0) pendingDirect.delete(userId);
        }
        return base;
    }

    function recordPendingDirect(userId: string, roomId: string): void {
        let set = pendingDirect.get(userId);
        if (!set) {
            set = new Set();
            pendingDirect.set(userId, set);
        }
        set.add(roomId);
    }

    function enqueueDirectWrite(
        userId: string,
        roomId: string,
        options?: api.CallOptions,
    ): Promise<boolean> {
        const run = directWriteQueue.then(async () => {
            try {
                const updated = await writeDirectRoomUpdate(
                    deps.session,
                    currentDirectMap(),
                    userId,
                    roomId,
                    options,
                );
                if (updated) {
                    recordPendingDirect(userId, roomId);
                }
                return updated;
            } catch {
                return false;
            }
        });
        directWriteQueue = run.then(() => undefined);
        return run;
    }

    return {
        lookupProfile(userId, options) {
            return lookupUserProfile(deps.session, userId, options);
        },
        async createDirectRoom(userId, options) {
            const trimmedUserId = userId.trim();
            const created = await createDirectRoomRequest(
                deps.session,
                { userId: trimmedUserId, algorithm: deps.algorithm },
                options,
            );
            if (!created.ok) return created;
            const directUpdated = await enqueueDirectWrite(
                trimmedUserId,
                created.roomId,
                options,
            );
            return { ok: true, roomId: created.roomId, directUpdated };
        },
        createGroupRoom(args, options) {
            return createGroupRoom(
                deps.session,
                { ...args, algorithm: deps.algorithm },
                options,
            );
        },
        inviteMember(roomId, userId, options) {
            return inviteToRoom(deps.session, { roomId, userId }, options);
        },
        async acceptInvite(roomId, options) {
            const summary = deps.client.room(roomId);
            const isDirect = summary?.invite?.isDirect ?? false;
            const inviterUserId = summary?.invite?.inviter ?? null;
            const joined = await joinRoomInviteRequest(
                deps.session,
                { roomId, inviterUserId },
                options,
            );
            if (!joined.ok) return joined;
            const directUpdated =
                isDirect && inviterUserId !== null && isUserId(inviterUserId)
                    ? await enqueueDirectWrite(
                          inviterUserId,
                          joined.roomId,
                          options,
                      )
                    : false;
            return { ok: true, roomId: joined.roomId, directUpdated };
        },
        declineInvite(roomId, options) {
            return declineRoomInvite(deps.session, roomId, options);
        },
        leaveRoom(roomId, options) {
            return leaveChatRoom(
                deps.session,
                { roomId, forget: options?.forget },
                options,
            );
        },
    };
}
