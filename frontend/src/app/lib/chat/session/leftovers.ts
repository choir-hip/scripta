// Devices a sign-out, a reset or a lost race left on the homeserver, and
// their removal through the backend's device route (the one call that can
// remove a device the browser holds no token for).
//
// What it removes: only ids this browser itself named as left over (the
// session's own `leftovers()` and `device-left-over`, a device it retired
// without being able to sign it out), kept per account until they are gone.
// Never "every device that is not this one": that would remove the person's
// phone and other browsers, with the messages only they can read. A device
// nobody can name (a sign-in whose answer was lost) stays in the person's
// device list for them to remove.
//
// The route needs a sign-in in the last five minutes and no credential change
// in the last day (docs/matrix-identity.md, "Fresh sign-in"). A refusal for
// either stops the pass at once and is reported as a state, never retried in
// a loop and never worked around: the next session start tries again.

import type { BridgeApi, CleanupState } from "./types";
import type { DeviceRecords } from "./deviceRecord";

function refusal(error: unknown): { status: number | null; code: string | null } {
    const e = typeof error === "object" && error !== null ? (error as { status?: unknown; code?: unknown }) : {};
    return { status: typeof e.status === "number" ? e.status : null, code: typeof e.code === "string" ? e.code : null };
}

/**
 * Removes the pending devices of `userId` (plus `extra`, written down
 * first so a crash keeps them), never `ownDeviceId`. Answers where it ended.
 */
export async function removeLeftovers(args: {
    readonly bridge: BridgeApi;
    readonly records: DeviceRecords;
    readonly userId: string;
    readonly ownDeviceId: string | null;
    readonly extra?: readonly string[];
}): Promise<CleanupState> {
    const { bridge, records, userId, ownDeviceId } = args;
    if (args.extra?.length) await records.addPending(userId, args.extra.filter((id) => id !== ownDeviceId));
    const listed = await records.pending(userId);
    if (!listed.ok) return "retry-later";
    const ids = listed.value.filter((id) => id !== ownDeviceId);
    const gone: string[] = [];
    let state: CleanupState = "none";
    for (const id of ids) {
        try {
            await bridge.removeDevice(id);
            gone.push(id);
        } catch (error) {
            const { status, code } = refusal(error);
            // Not this account's device, or already removed: nothing left to remove.
            if (status === 404 && code === "chat_device_not_found") gone.push(id);
            else {
                state = status === 403 && code === "recent_sign_in_required" ? "needs-fresh-sign-in" : status === 403 && code === "recent_credential_change" ? "waiting-cooling-off" : "retry-later";
                break;
            }
        }
    }
    if (gone.length > 0) await records.removePending(userId, gone);
    return state;
}
