// Pure S8b safety moderation, blocking, mute, franked reporting, and context-share helpers.
// Never auto-attaches decrypted content to reports and never leaks raw server errors.

import type {
    ArtifactEmbedKind,
    SafetyBlockEntry,
    SafetyReportFrankedPayload,
} from "@mike/contracts";
import { userFacingApiError } from "@/app/lib/userFacingError";
import * as api from "./matrix/api";
import type { MatrixSession } from "./matrix/session";
import { isRoomId, isUserId } from "./matrix/validate";
import type { RoomSummary, TimelineEntry } from "./model";

export const SAFETY_FRANKED_PAYLOAD_MAX_BYTES = 8192;
export const SAFETY_DETAILS_MAX_CHARS = 1000;
const MAX_EMBED_URL_LENGTH = 2048;
const MAX_EMBED_TITLE_LENGTH = 500;
const MAX_DEVICE_ID_LENGTH = 255;
const MAX_IGNORED_USERS = 1000;
const MUTED_ROOMS_STORAGE_PREFIX = "chat:muted-rooms:";

const EMBED_KIND_SET = new Set<ArtifactEmbedKind>([
    "document",
    "image",
    "video",
    "audio",
    "interactive_code",
    "external",
]);

const DISALLOWED_TEXT_CONTROLS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const DISALLOWED_ID_CONTROLS_RE = /[\u0000-\u001f\u007f-\u009f\s]/;
const LONE_SURROGATE_RE =
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const utf8Encoder = new TextEncoder();

function stripDisallowedControls(value: string): string {
    return Array.from(value)
        .filter((ch) => !LONE_SURROGATE_RE.test(ch))
        .join("")
        .replace(DISALLOWED_TEXT_CONTROLS_RE, "");
}

function utf8ByteLength(value: unknown): number {
    return utf8Encoder.encode(JSON.stringify(value)).byteLength;
}

/** Extracts the lowercase Matrix server domain part from a valid `@user:server` ID. */
export function extractMatrixServer(userId: string): string | null {
    if (!isUserId(userId)) return null;
    const colon = userId.indexOf(":");
    return userId.slice(colon + 1).toLowerCase();
}

function normalizeMatrixUserId(userId: string): string | null {
    if (!isUserId(userId)) return null;
    const colon = userId.indexOf(":");
    return `${userId.slice(0, colon)}:${userId.slice(colon + 1).toLowerCase()}`;
}

/** True when `userId` matches any user block or case-insensitive server block. */
export function isSenderBlocked(
    userId: string,
    blocks: readonly SafetyBlockEntry[],
): boolean {
    if (!userId || blocks.length === 0) return false;
    const normalizedUser = normalizeMatrixUserId(userId);
    const userServer = extractMatrixServer(userId);
    for (const block of blocks) {
        if (block.blockKind === "user") {
            if (
                block.target === userId ||
                (normalizedUser !== null &&
                    normalizeMatrixUserId(block.target) === normalizedUser)
            ) {
                return true;
            }
        } else if (
            userServer !== null &&
            block.target.toLowerCase() === userServer
        ) {
            return true;
        }
    }
    return false;
}

/** True when a room ID's server suffix matches a server block. */
export function isRoomServerBlocked(
    roomId: string,
    blocks: readonly SafetyBlockEntry[],
): boolean {
    if (!isRoomId(roomId) || blocks.length === 0) return false;
    const colon = roomId.indexOf(":");
    if (colon < 2) return false;
    const roomServer = roomId.slice(colon + 1).toLowerCase();
    return blocks.some(
        (b) => b.blockKind === "server" && b.target.toLowerCase() === roomServer,
    );
}

/** True when an invite comes from a blocked user or blocked server. */
export function isInviteBlocked(
    room: Pick<RoomSummary, "roomId" | "invite">,
    blocks: readonly SafetyBlockEntry[],
): boolean {
    if (blocks.length === 0) return false;
    if (room.invite?.inviter && isSenderBlocked(room.invite.inviter, blocks)) {
        return true;
    }
    return isRoomServerBlocked(room.roomId, blocks);
}

/** True when a timeline entry is from a blocked sender/server (including an embed's blocked owner). */
export function isEntryBlocked(
    entry: TimelineEntry,
    blocks: readonly SafetyBlockEntry[],
): boolean {
    if (blocks.length === 0) return false;
    if (isSenderBlocked(entry.sender, blocks)) return true;
    if (
        entry.state.s === "decrypted" &&
        entry.state.content.kind === "embed" &&
        isSenderBlocked(entry.state.content.embed.agent_attribution.on_behalf_of, blocks)
    ) {
        return true;
    }
    return false;
}

export interface BuildFrankedReportInput {
    readonly includeFrankedPayload: boolean;
    readonly body?: string | null;
    readonly embedUrl?: string | null;
    readonly embedTitle?: string | null;
    readonly embedKind?: ArtifactEmbedKind | null;
    readonly senderDeviceId?: string | null;
}

/**
 * Builds the closed-key `<= 8 KB` franked payload ONLY when explicitly opted in.
 * Returns `undefined` when opt-in is false or when no valid fields remain.
 */
export function buildFrankedReportPayload(
    input: BuildFrankedReportInput,
): SafetyReportFrankedPayload | undefined {
    if (!input.includeFrankedPayload) return undefined;

    const payload: SafetyReportFrankedPayload = {};

    if (typeof input.body === "string") {
        const cleaned = stripDisallowedControls(input.body);
        if (cleaned.length > 0) {
            payload.body = cleaned;
        }
    }

    if (
        typeof input.embedUrl === "string" &&
        input.embedUrl.length > 0 &&
        input.embedUrl.length <= MAX_EMBED_URL_LENGTH &&
        !DISALLOWED_ID_CONTROLS_RE.test(input.embedUrl) &&
        !LONE_SURROGATE_RE.test(input.embedUrl)
    ) {
        payload.embedUrl = input.embedUrl;
    }

    if (typeof input.embedTitle === "string") {
        const cleanedTitle = stripDisallowedControls(input.embedTitle).slice(
            0,
            MAX_EMBED_TITLE_LENGTH,
        );
        if (cleanedTitle.length > 0) {
            payload.embedTitle = cleanedTitle;
        }
    }

    if (
        typeof input.embedKind === "string" &&
        EMBED_KIND_SET.has(input.embedKind)
    ) {
        payload.embedKind = input.embedKind;
    }

    if (
        typeof input.senderDeviceId === "string" &&
        input.senderDeviceId.length > 0 &&
        input.senderDeviceId.length <= MAX_DEVICE_ID_LENGTH &&
        !DISALLOWED_ID_CONTROLS_RE.test(input.senderDeviceId) &&
        !LONE_SURROGATE_RE.test(input.senderDeviceId)
    ) {
        payload.senderDeviceId = input.senderDeviceId;
    }

    if (payload.body !== undefined && utf8ByteLength(payload) > SAFETY_FRANKED_PAYLOAD_MAX_BYTES) {
        const chars = Array.from(payload.body);
        let lo = 0;
        let hi = chars.length;
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            const candidate = { ...payload, body: chars.slice(0, mid).join("") };
            if (utf8ByteLength(candidate) <= SAFETY_FRANKED_PAYLOAD_MAX_BYTES) {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        const fitted = chars.slice(0, lo).join("");
        if (fitted.length > 0) {
            payload.body = fitted;
        } else {
            delete payload.body;
        }
    }

    return Object.keys(payload).length > 0 ? payload : undefined;
}

/**
 * Best-effort sync of blocked Matrix user IDs to `m.ignored_user_list`
 * account data alongside backend `/safety/blocks`. Never throws.
 */
export async function syncIgnoredUserList(
    session: MatrixSession | null | undefined,
    blockedUserIds: readonly string[],
    signal?: AbortSignal,
): Promise<{ readonly ok: boolean }> {
    if (!session || session.userId === null) {
        return { ok: false };
    }
    const uniqueUsers: string[] = [];
    const seen = new Set<string>();
    for (const raw of blockedUserIds) {
        if (!isUserId(raw) || seen.has(raw)) continue;
        seen.add(raw);
        uniqueUsers.push(raw);
        if (uniqueUsers.length >= MAX_IGNORED_USERS) break;
    }
    try {
        const res = await api.setIgnoredUsers(session, uniqueUsers, { signal });
        return { ok: res.ok };
    } catch {
        return { ok: false };
    }
}

export type ContextShareKind = "message" | "embed" | "context";

/**
 * Clear, non-leaking visible room notice posted when a human explicitly confirms
 * copying room context to their private assistant.
 */
export function formatContextShareRoomNotice(
    kind: ContextShareKind = "message",
): string {
    switch (kind) {
        case "message":
            return "Shared a message from this room to their private assistant.";
        case "embed":
            return "Shared an artifact link from this room to their private assistant.";
        case "context":
            return "Shared context from this room to their private assistant.";
    }
}

function mutedRoomsKey(userId: string): string | null {
    const trimmed = userId.trim();
    return trimmed.length > 0 ? `${MUTED_ROOMS_STORAGE_PREFIX}${trimmed}` : null;
}

function getLocalStorage(): Pick<Storage, "getItem" | "setItem"> | null {
    try {
        return globalThis.localStorage ?? null;
    } catch {
        return null;
    }
}

/** Reads per-user muted room IDs from localStorage, returning an empty set on unavailable/corrupt storage. */
export function readMutedRooms(userId: string): ReadonlySet<string> {
    const key = mutedRoomsKey(userId);
    const storage = getLocalStorage();
    if (!key || !storage) return new Set();
    try {
        const raw = storage.getItem(key);
        if (!raw) return new Set();
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return new Set();
        return new Set(parsed.filter((entry): entry is string => isRoomId(entry)));
    } catch {
        return new Set();
    }
}

/** Toggles mute state for `roomId` and persists best-effort to localStorage. */
export function toggleMutedRoom(
    userId: string,
    roomId: string,
): ReadonlySet<string> {
    const next = new Set(readMutedRooms(userId));
    if (!isRoomId(roomId)) return next;
    if (next.has(roomId)) {
        next.delete(roomId);
    } else {
        next.add(roomId);
    }
    const key = mutedRoomsKey(userId);
    const storage = getLocalStorage();
    if (key && storage) {
        try {
            storage.setItem(key, JSON.stringify([...next]));
        } catch {
            // Best-effort local persistence; ignore quota/private-browsing errors.
        }
    }
    return next;
}

/** Maps safety API errors onto user-safe copy without leaking internal diagnostics. */
export function mapSafetyError(error: unknown, fallback: string): string {
    return userFacingApiError(error, fallback);
}
