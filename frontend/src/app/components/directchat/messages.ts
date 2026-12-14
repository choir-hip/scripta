import type {
    OwnIdentityNotReadyReason,
    SenderTrust,
    Shield,
    UndecryptableReason,
} from "@/app/lib/chat/cryptoPortTypes";
import type { SendRefusal } from "@/app/lib/chat/client";
import type {
    Caution,
    MemberState,
    Membership,
    RoomEncryptionState,
    RoomSummary,
    SendFailure,
} from "@/app/lib/chat/model";
import type { GateErrorCode, GateLockReason } from "./types";

export function sendRefusalMessage(code: SendRefusal): string {
    switch (code) {
        case "empty":
            return "Type a message before sending.";
        case "too-long":
            return "This message is too long to send.";
        case "invalid-text":
            return "This message contains unsupported characters.";
        case "invalid-reply":
            return "This reply reference is invalid.";
        case "room-not-encrypted":
            return "This room isn't encrypted, so messages can't be sent from this app.";
        case "room-encryption-pending":
            return "Encryption settings for this room are still settling. Try again in a moment.";
        case "room-unsupported":
            return "This room uses encryption this app doesn't support.";
        case "storage-full":
            return "Storage on this device is full. Free some space to keep reading and sending.";
        case "not-joined":
            return "You can't send messages until you join this room.";
        case "unknown-room":
            return "This room is no longer available.";
        case "not-running":
            return "Chat isn't connected right now.";
    }
}

export function ownIdentityNotReadyMessage(
    reason: OwnIdentityNotReadyReason,
): string {
    switch (reason) {
        case "identity-not-accepted":
            return "This device isn't set up yet.";
        case "device-not-verified":
            return "Approve this browser from another device to send messages.";
        case "cross-signing-not-set-up":
            return "Setting up chat on this account…";
    }
}

export function sendFailureMessage(failure: SendFailure): string {
    switch (failure.code) {
        case "identity-needs-acknowledgement": {
            const who =
                failure.users.length > 0
                    ? failure.users.join(", ")
                    : "Someone in this room";
            return `${who}'s identity changed. Messages in this room are paused until you accept the change.`;
        }
        case "own-identity-not-ready":
            return ownIdentityNotReadyMessage(failure.reason);
        case "room-not-encrypted":
            return "This room isn't encrypted, so messages can't be sent from this app.";
        case "room-unsupported":
            return "This room uses encryption this app doesn't support.";
        case "room-gone":
            return "This room is no longer available.";
        case "recipients-changing":
            return "The room's members kept changing while sending. Try again.";
        case "could-not-reach-devices":
            return "Couldn't reach everyone's devices. Try again.";
        case "not-sent":
            return failure.retryable ? "Not sent. Retry" : "Not sent.";
        case "too-long":
            return "This message is too long to send.";
        case "internal":
            return "Something went wrong. Try again.";
    }
}

export function undecryptableMessage(
    reason: UndecryptableReason,
    syncsWaited: number,
    withheldCode: string | null,
): string {
    switch (reason) {
        case "missing-key":
            if (syncsWaited < 3) {
                return "Waiting for this message's key…";
            }
            if (withheldCode) {
                return "This message can't be read on this device. The sender's device didn't share the key.";
            }
            return "This message can't be read on this device. It was sent before this device joined or was approved.";
        case "not-hybrid":
            return "This message wasn't sent with this app's encryption and can't be shown.";
        case "sender-mismatch":
            return "This message's sender couldn't be confirmed, so it isn't shown.";
        case "failed":
            return "This message can't be read.";
    }
}

export interface SenderTrustDisplay {
    readonly level: "verified" | "unverified" | "warning";
    readonly label: string | null;
}

export function senderTrustDisplay(
    trust: SenderTrust,
    shield: Shield,
): SenderTrustDisplay {
    if (trust === "verified" && shield.color === "none") {
        return { level: "verified", label: "Verified" };
    }
    switch (trust) {
        case "verified":
            return { level: "warning", label: "Verification check needed" };
        case "unverified":
            return {
                level: "unverified",
                label: shield.color === "red" ? "Not verified" : null,
            };
        case "identity-changed":
            return {
                level: "warning",
                label: "Sender's identity changed",
            };
        case "unsigned-device":
            return {
                level: "warning",
                label: "Sent from a device its owner hasn't approved",
            };
        case "unknown-device":
            return {
                level: "warning",
                label: "Sent from an unknown device",
            };
        case "insecure-source":
            return {
                level: "warning",
                label: "Sent from an unverified source",
            };
    }
}

export function cautionMessage(caution: Caution): string | null {
    switch (caution) {
        case "unverifiable":
            return "This sender's device is not following the rules for this conversation. Copies of this message can't be detected.";
        case "replayed-copy":
            return "Shown in place of an earlier copy that isn't loaded on this device.";
        case null:
            return null;
    }
}

export function memberEventMessage(
    userId: string,
    membership: Membership,
): string {
    switch (membership) {
        case "join":
            return `${userId} joined the room.`;
        case "invite":
            return `${userId} was invited.`;
        case "leave":
            return `${userId} left the room.`;
        case "ban":
            return `${userId} was removed from the room.`;
        case "knock":
            return `${userId} requested to join.`;
    }
}

export function encryptionStateMessage(
    encryption: RoomEncryptionState,
): string {
    switch (encryption.status) {
        case "hybrid":
            return "Messages in this room are end-to-end encrypted.";
        case "none":
            return "This room isn't encrypted, so messages can't be sent from this app.";
        case "pending":
            return "Checking encryption settings…";
        case "unsupported":
            return "This room uses encryption this app doesn't support.";
    }
}

export function lockScreenCopy(reason: GateLockReason): {
    readonly title: string;
    readonly body: string;
} {
    switch (reason) {
        case "session-expired":
            return {
                title: "Session expired",
                body: "Sign in again to unlock your encrypted chat on this browser.",
            };
        case "setting-up":
            return {
                title: "Setting up chat on this account…",
                body: "Your device keys and encrypted session are being prepared.",
            };
        case "bootstrap-failed":
            return {
                title: "This device isn't set up yet",
                body: "Setup did not finish. Try again to prepare this browser for chat.",
            };
        case "verify-this-device":
            return {
                title: "Approve this browser from another device of yours",
                body: "Open chat on another signed-in device and confirm this browser to read and send messages.",
            };
        case "no-other-device":
            return {
                title: "No other approved device available",
                body: "To use chat here, approve this browser from another device where your chat is open. If you no longer have any such device, your chat can't be recovered on this account. Your past messages can't be recovered either.",
            };
        case "waiting-for-secrets":
            return {
                title: "Finishing set-up…",
                body: "Waiting for your other device to finish sharing approval details.",
            };
        case "other-user-store":
            return {
                title: "Another account's chat data is on this browser",
                body: "Sign in as that account or clear the previous local chat data before opening a new session here.",
            };
    }
}

export function gateErrorCopy(code: GateErrorCode): {
    readonly title: string;
    readonly body: string;
    readonly actionLabel: string;
} {
    switch (code) {
        case "wrong-passphrase":
            return {
                title: "Chat couldn't be opened on this browser",
                body: "This browser could not unlock its local key store. Nothing was deleted.",
                actionLabel: "Try again",
            };
        case "store-incomplete":
            return {
                title: "Chat was reset on this browser",
                body: "The previous local setup did not finish, so this browser needs to sign in as a new device.",
                actionLabel: "Try again",
            };
        case "store-unavailable":
            return {
                title: "Chat storage isn't available right now",
                body: "The browser could not access local storage for encrypted chat.",
                actionLabel: "Try again",
            };
        case "store-deleted":
            return {
                title: "This browser's chat data was cleared",
                body: "This browser's chat data was cleared. Messages you received here can't be shown again.",
                actionLabel: "Continue as a new device",
            };
        case "bridge-unavailable":
            return {
                title: "Chat isn't available right now",
                body: "We couldn't reach your chat account service. Try again shortly.",
                actionLabel: "Try again",
            };
        case "device-removed":
            return {
                title: "This browser was signed out of chat",
                body: "This browser was signed out of chat from another device. Past messages on this browser can't be shown again.",
                actionLabel: "Continue as a new device",
            };
        case "account-unavailable":
            return {
                title: "Chat account unavailable",
                body: "Your chat account isn't available. Contact your administrator.",
                actionLabel: "Try again",
            };
        case "sign-out-incomplete":
            return {
                title: "Chat sign-out incomplete",
                body: "Chat data couldn't be removed from this browser. Try signing out again.",
                actionLabel: "Try again",
            };
        case "sync-stopped":
        case "unknown":
            return {
                title: "Chat isn't available right now",
                body: "Something went wrong starting encrypted chat. Try again.",
                actionLabel: "Try again",
            };
    }
}

export function roomOtherMemberName(
    room: RoomSummary,
    members: readonly MemberState[],
): string | null {
    if (room.directWith === null) return null;
    const match = members.find((m) => m.userId === room.directWith);
    return match?.displayName ?? null;
}

/**
 * Display title for a room:
 * - DMs are strictly unnamed (design H11): always return the other person's full Matrix ID.
 * - Group rooms use `room.name`, or fall back to heroes / "Unnamed group".
 */
export function roomDisplayTitle(room: RoomSummary): string {
    if (room.directWith !== null) {
        return room.directWith;
    }
    if (room.name && room.name.trim().length > 0) {
        return room.name;
    }
    if (room.heroes.length > 0) {
        return room.heroes.join(", ");
    }
    return "Unnamed group";
}

export function formatRoomTimestamp(ts: number | null): string {
    if (ts === null || !Number.isFinite(ts)) return "";
    const date = new Date(ts);
    const now = new Date();
    const sameDay =
        date.getFullYear() === now.getFullYear() &&
        date.getMonth() === now.getMonth() &&
        date.getDate() === now.getDate();
    if (sameDay) {
        return date.toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
        });
    }
    return date.toLocaleDateString([], {
        month: "short",
        day: "numeric",
    });
}

export function formatDaySeparator(ts: number): string {
    return new Date(ts).toLocaleDateString([], {
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
    });
}
