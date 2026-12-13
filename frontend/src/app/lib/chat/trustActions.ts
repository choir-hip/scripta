import type { MatrixDevice, MatrixDevicesRemovedResponse } from "@mike/contracts";
import type {
    AcknowledgeOutcome,
    CryptoError,
    DeviceInfo,
    PrekeyProblem,
    Result,
    TrustCryptoPort,
    VerificationEmoji,
    VerificationState,
} from "./cryptoPortTypes";
import type { OwnDevice } from "./matrix/api";
import type { Result as MatrixResult } from "./matrix/result";

export type VerificationUiPhase =
    | "idle"
    | "requested"
    | "incoming"
    | "ready"
    | "showing-emojis"
    | "waiting-confirm"
    | "done"
    | "cancelled";

export interface VerificationView {
    readonly phase: VerificationUiPhase;
    readonly flowId: string | null;
    readonly otherUserId: string | null;
    readonly otherDeviceId: string | null;
    readonly ownDevice: boolean;
    readonly weStarted: boolean;
    readonly sasPending: boolean;
    readonly sasIncoming: boolean;
    readonly emoji: readonly VerificationEmoji[];
    readonly cancelReason: string | null;
    readonly cancelMessage: string | null;
}

export const IDLE_VERIFICATION_VIEW: VerificationView = {
    phase: "idle",
    flowId: null,
    otherUserId: null,
    otherDeviceId: null,
    ownDevice: false,
    weStarted: false,
    sasPending: false,
    sasIncoming: false,
    emoji: [],
    cancelReason: null,
    cancelMessage: null,
};

export const CANCEL_REASON_MESSAGES: Readonly<Record<string, string>> = {
    "m.user": "Verification was cancelled.",
    "m.timeout": "Verification timed out. Start again when both devices are ready.",
    "m.unknown_transaction": "Verification could not continue because the request was no longer active.",
    "m.unknown_method": "The other device does not support emoji verification.",
    "m.unexpected_message": "Verification stopped because an unexpected message was received.",
    "m.key_mismatch": "The security keys did not match. Do not trust this device unless you verify again.",
    "m.user_mismatch": "The account being verified did not match.",
    "m.invalid_message": "Verification stopped because a message was invalid.",
    "m.accepted": "Verification was accepted on another device.",
    "m.mismatched_commitment": "The emoji comparison could not be confirmed because the verification data did not match.",
    "m.mismatched_sas": "The emoji did not match.",
    "ended-without-finishing": "Verification ended before finishing. Start again if needed.",
    "m.unknown": "Verification was cancelled.",
};

/** Maps a Matrix verification cancel code to plain user-facing text. */
export function cancelReasonMessage(reason: string | null): string {
    if (reason === null) return CANCEL_REASON_MESSAGES["m.unknown"];
    return CANCEL_REASON_MESSAGES[reason] ?? CANCEL_REASON_MESSAGES["m.unknown"];
}

/**
 * Pure reducer mapping a `CryptoPort` `VerificationState` into the S5 emoji
 * verification UI state machine. QR phases are treated as ready without QR UI (H2).
 */
export function reduceVerificationState(state: VerificationState | null): VerificationView {
    if (state === null) return IDLE_VERIFICATION_VIEW;

    const base = {
        flowId: state.flowId,
        otherUserId: state.otherUserId,
        otherDeviceId: state.otherDeviceId,
        ownDevice: state.ownDevice,
        weStarted: state.weStarted,
    };

    switch (state.phase) {
        case "requested":
            return { ...base, phase: "requested", sasPending: false, sasIncoming: false, emoji: [], cancelReason: null, cancelMessage: null };
        case "incoming":
            return { ...base, phase: "incoming", sasPending: false, sasIncoming: false, emoji: [], cancelReason: null, cancelMessage: null };
        case "ready":
        case "qr-shown":
        case "qr-scanned-by-other":
        case "qr-reciprocated":
            return { ...base, phase: "ready", sasPending: false, sasIncoming: false, emoji: [], cancelReason: null, cancelMessage: null };
        case "sas-started":
            return { ...base, phase: "ready", sasPending: true, sasIncoming: false, emoji: [], cancelReason: null, cancelMessage: null };
        case "sas-incoming":
            return { ...base, phase: "ready", sasPending: true, sasIncoming: true, emoji: [], cancelReason: null, cancelMessage: null };
        case "emoji":
            return { ...base, phase: "showing-emojis", sasPending: false, sasIncoming: false, emoji: state.emoji ?? [], cancelReason: null, cancelMessage: null };
        case "confirmed":
            return { ...base, phase: "waiting-confirm", sasPending: false, sasIncoming: false, emoji: state.emoji ?? [], cancelReason: null, cancelMessage: null };
        case "done":
            return { ...base, phase: "done", sasPending: false, sasIncoming: false, emoji: [], cancelReason: null, cancelMessage: null };
        case "cancelled":
            return {
                ...base,
                phase: "cancelled",
                sasPending: false,
                sasIncoming: false,
                emoji: [],
                cancelReason: state.cancelReason,
                cancelMessage: cancelReasonMessage(state.cancelReason),
            };
    }
}

/** Formats a base64 safety key into space-separated 4-character groups for comparison. */
export function formatSafetyCode(masterKey: string | null): string | null {
    if (masterKey === null) return null;
    const trimmed = masterKey.trim();
    if (trimmed.length === 0) return null;
    return trimmed.replace(/(.{4})(?=.)/g, "$1 ");
}

/** Maps a `CryptoError` to a fixed user-facing sentence without leaking `error.message`. */
export function cryptoErrorToMessage(error: CryptoError, fallback: string): string {
    switch (error.code) {
        case "own-identity-not-ready":
            if (error.reason === "identity-not-accepted") return "This device isn't set up yet.";
            if (error.reason === "device-not-verified") return "Approve this browser from another device first.";
            return "Setting up chat on this account…";
        case "transport-failed":
            return error.retryable ? "Couldn't reach the server. Try again." : "Couldn't reach the server.";
        case "unknown-verification":
            return "This verification is no longer active.";
        case "verification-step-refused":
            return "That verification step isn't available right now.";
        case "unknown-identity":
            return "No security key is known for this person yet.";
        case "storage-failed":
            return "Storage on this device is full. Free some space and try again.";
        case "store-deleted":
            return "This browser's chat data was cleared.";
        case "store-unavailable":
            return "Chat storage isn't available right now.";
        case "module-stopped":
        case "not-open":
        case "read-only":
            return "Chat isn't ready right now. Try again.";
        default:
            return fallback;
    }
}

export interface IdentityChangeDetail {
    readonly userId: string;
    readonly was: "pinned" | "verified";
    readonly requiresReverify: boolean;
    readonly newSafetyCode: string;
    readonly previousSafetyCode: string | null;
    readonly rawMasterKey: string;
    readonly rawPreviousMasterKey: string | null;
}

export interface ManagedDevice {
    readonly deviceId: string;
    readonly displayName: string | null;
    readonly lastSeenTs: number | null;
    readonly isThisDevice: boolean;
    readonly verified: boolean | null;
    readonly signedByOwner: boolean | null;
}

export type DeviceActionFailureReason = "needs-fresh-sign-in" | "cooling-off" | "not-found" | "session-expired" | "failed";

export type DeviceListResult =
    | {
          readonly ok: true;
          readonly thisDevice: ManagedDevice | null;
          readonly otherDevices: readonly ManagedDevice[];
          readonly partialWarning: string | null;
      }
    | {
          readonly ok: false;
          readonly reason: DeviceActionFailureReason;
          readonly message: string;
      };

export type DeviceActionResult<T = null> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly reason: DeviceActionFailureReason; message: string };

export type TrustActionResult<T> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly message: string };

export interface PrekeyAttentionState {
    readonly attentionRequired: boolean;
    readonly message: string | null;
    readonly problems: readonly PrekeyProblem[];
}

export const PREKEY_ATTENTION_MESSAGE = "This device's encryption keys need attention.";

function readStatusAndCode(error: unknown): { status: number | null; code: string | null } {
    if (typeof error !== "object" || error === null) return { status: null, code: null };
    const candidate = error as { status?: unknown; code?: unknown };
    return {
        status: typeof candidate.status === "number" ? candidate.status : null,
        code: typeof candidate.code === "string" ? candidate.code : null,
    };
}

/** Maps a backend bridge device error without exposing raw server/provider text. */
export function mapDeviceActionError(
    error: unknown,
    fallback: string,
): { readonly reason: DeviceActionFailureReason; readonly message: string } {
    const { status, code } = readStatusAndCode(error);
    if (status === 403 && code === "recent_sign_in_required") {
        return { reason: "needs-fresh-sign-in", message: "Sign in again to continue." };
    }
    if (status === 403 && code === "recent_credential_change") {
        return {
            reason: "cooling-off",
            message: "You changed your sign-in details recently. Wait 24 hours before removing chat devices.",
        };
    }
    if (status === 404 && code === "chat_device_not_found") {
        return { reason: "not-found", message: "That device was already removed." };
    }
    if (status === 401) {
        return { reason: "session-expired", message: "Your session ended. Sign in again to continue." };
    }
    if ((status === 403 && code === "chat_account_closed") || (status === 404 && code === "chat_account_not_found")) {
        return { reason: "failed", message: "Your chat account isn't available." };
    }
    if (status === 429) {
        return { reason: "failed", message: "Too many attempts. Wait a moment and try again." };
    }
    return { reason: "failed", message: fallback };
}

function parseIsoTimestamp(value: string | null): number | null {
    if (!value) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
}

export interface MergeDeviceListsInput {
    readonly matrixDevices?: readonly OwnDevice[];
    readonly bridgeDevices?: readonly MatrixDevice[];
    readonly cryptoDevices?: readonly DeviceInfo[];
    readonly ownDeviceId?: string | null;
}

/**
 * Merges Matrix `/devices` metadata, backend `/matrix/devices` records, and
 * `CryptoPort` device trust flags into `thisDevice` + sorted `otherDevices`.
 */
export function mergeDeviceLists({
    matrixDevices = [],
    bridgeDevices = [],
    cryptoDevices = [],
    ownDeviceId = null,
}: MergeDeviceListsInput): { readonly thisDevice: ManagedDevice | null; readonly otherDevices: readonly ManagedDevice[] } {
    const merged = new Map<
        string,
        {
            deviceId: string;
            displayName: string | null;
            lastSeenTs: number | null;
            isThisDevice: boolean;
            verified: boolean | null;
            signedByOwner: boolean | null;
        }
    >();

    for (const d of bridgeDevices) {
        merged.set(d.device_id, {
            deviceId: d.device_id,
            displayName: d.display_name,
            lastSeenTs: parseIsoTimestamp(d.last_seen_at),
            isThisDevice: ownDeviceId !== null && d.device_id === ownDeviceId,
            verified: null,
            signedByOwner: null,
        });
    }

    for (const d of matrixDevices) {
        const existing = merged.get(d.deviceId);
        merged.set(d.deviceId, {
            deviceId: d.deviceId,
            displayName: d.displayName ?? existing?.displayName ?? null,
            lastSeenTs: d.lastSeenTs ?? existing?.lastSeenTs ?? null,
            isThisDevice: existing?.isThisDevice ?? (ownDeviceId !== null && d.deviceId === ownDeviceId),
            verified: null,
            signedByOwner: null,
        });
    }

    for (const c of cryptoDevices) {
        const existing = merged.get(c.deviceId);
        if (!existing) continue;
        existing.displayName = existing.displayName ?? c.displayName;
        existing.isThisDevice = existing.isThisDevice || c.isThisDevice;
        existing.verified = c.verified;
        existing.signedByOwner = c.signedByOwner;
    }

    let thisDevice: ManagedDevice | null = null;
    const otherDevices: ManagedDevice[] = [];

    for (const device of merged.values()) {
        if (device.isThisDevice && thisDevice === null) thisDevice = device;
        else otherDevices.push(device);
    }

    otherDevices.sort((a, b) => {
        const byTime = (b.lastSeenTs ?? -1) - (a.lastSeenTs ?? -1);
        return byTime !== 0 ? byTime : a.deviceId.localeCompare(b.deviceId);
    });

    return { thisDevice, otherDevices };
}

export interface TrustActionsDeps {
    readonly crypto: TrustCryptoPort | null | (() => TrustCryptoPort | null);
    readonly ownUserId: string | null;
    readonly ownDeviceId?: string | null;
    readonly listMatrixDevices?: () => Promise<MatrixResult<{ devices: OwnDevice[] }>>;
    readonly listBridgeDevices?: () => Promise<readonly MatrixDevice[]>;
    readonly removeBridgeDevice?: (deviceId: string) => Promise<void>;
    readonly removeAllBridgeDevices?: () => Promise<MatrixDevicesRemovedResponse>;
}

function selectVerificationDevice(devices: readonly DeviceInfo[]): DeviceInfo | null {
    const active = devices.filter((d) => !d.blacklisted);
    if (active.length === 0) return null;
    return active.find((d) => d.signedByOwner) ?? active[0];
}

export function createTrustActions(deps: TrustActionsDeps) {
    const getCrypto = (): TrustCryptoPort | null => (typeof deps.crypto === "function" ? deps.crypto() : deps.crypto);

    const requireCrypto = (): TrustCryptoPort | { readonly ok: false; readonly message: string } => {
        const crypto = getCrypto();
        return crypto ?? { ok: false, message: "Chat isn't ready right now. Try again." };
    };

    const runVerificationStep = async (
        fallback: string,
        op: (crypto: TrustCryptoPort) => Promise<Result<VerificationState>>,
    ): Promise<TrustActionResult<VerificationView>> => {
        const crypto = requireCrypto();
        if ("ok" in crypto) return crypto;
        const result = await op(crypto);
        if (!result.ok) return { ok: false, message: cryptoErrorToMessage(result.error, fallback) };
        return { ok: true, value: reduceVerificationState(result.value) };
    };

    return {
        async startVerification(userId: string, deviceId: string | null = null): Promise<TrustActionResult<VerificationView>> {
            const crypto = requireCrypto();
            if ("ok" in crypto) return crypto;

            let targetDeviceId = deviceId;
            if (targetDeviceId === null && userId !== deps.ownUserId) {
                const listed = await crypto.userDevices(userId);
                if (!listed.ok) return { ok: false, message: cryptoErrorToMessage(listed.error, "Couldn't check this person's devices.") };
                const chosen = selectVerificationDevice(listed.value);
                if (!chosen) return { ok: false, message: "This person doesn't have an active chat device to verify right now." };
                targetDeviceId = chosen.deviceId;
            }

            const started = await crypto.startVerification(userId, targetDeviceId);
            if (!started.ok) return { ok: false, message: cryptoErrorToMessage(started.error, "Couldn't start verification.") };
            return { ok: true, value: reduceVerificationState(started.value) };
        },

        acceptVerification(flowId: string): Promise<TrustActionResult<VerificationView>> {
            return runVerificationStep("Couldn't accept the verification request.", (c) => c.acceptVerification(flowId));
        },

        startSas(flowId: string): Promise<TrustActionResult<VerificationView>> {
            return runVerificationStep("Couldn't start the emoji comparison.", (c) => c.startSas(flowId));
        },

        acceptSas(flowId: string): Promise<TrustActionResult<VerificationView>> {
            return runVerificationStep("Couldn't accept the emoji comparison.", (c) => c.acceptSas(flowId));
        },

        confirmSas(flowId: string): Promise<TrustActionResult<VerificationView>> {
            return runVerificationStep("Couldn't confirm the emoji match.", (c) => c.confirmSas(flowId));
        },

        rejectSas(flowId: string): Promise<TrustActionResult<VerificationView>> {
            return runVerificationStep("Couldn't cancel the verification.", (c) => c.rejectSas(flowId));
        },

        cancelVerification(flowId: string): Promise<TrustActionResult<VerificationView>> {
            return runVerificationStep("Couldn't cancel the verification.", (c) => c.cancelVerification(flowId));
        },

        getVerification(flowId: string): Promise<TrustActionResult<VerificationView>> {
            return runVerificationStep("Couldn't load the verification state.", (c) => c.verification(flowId));
        },

        async listVerifications(): Promise<TrustActionResult<readonly VerificationView[]>> {
            const crypto = requireCrypto();
            if ("ok" in crypto) return crypto;
            const res = await crypto.verifications();
            if (!res.ok) return { ok: false, message: cryptoErrorToMessage(res.error, "Couldn't load verifications.") };
            return { ok: true, value: res.value.map(reduceVerificationState) };
        },

        async syncVerificationEvent(state: VerificationState): Promise<TrustActionResult<VerificationView>> {
            if (state.phase === "sas-incoming") {
                return runVerificationStep("Couldn't accept the emoji comparison.", (c) => c.acceptSas(state.flowId));
            }
            return { ok: true, value: reduceVerificationState(state) };
        },

        async loadIdentityChange(userId: string): Promise<TrustActionResult<IdentityChangeDetail | null>> {
            const crypto = requireCrypto();
            if ("ok" in crypto) return crypto;
            const res = await crypto.identityState(userId);
            if (!res.ok) return { ok: false, message: cryptoErrorToMessage(res.error, "Couldn't load security key details.") };
            if (res.value.kind !== "changed") return { ok: true, value: null };
            const { masterKey, previousMasterKey, was } = res.value;
            return {
                ok: true,
                value: {
                    userId,
                    was,
                    requiresReverify: was === "verified",
                    newSafetyCode: formatSafetyCode(masterKey) ?? masterKey,
                    previousSafetyCode: formatSafetyCode(previousMasterKey),
                    rawMasterKey: masterKey,
                    rawPreviousMasterKey: previousMasterKey,
                },
            };
        },

        async acknowledgeIdentityChange(userId: string): Promise<TrustActionResult<AcknowledgeOutcome>> {
            const crypto = requireCrypto();
            if ("ok" in crypto) return crypto;
            const res = await crypto.acknowledgeIdentityChange(userId);
            if (!res.ok) return { ok: false, message: cryptoErrorToMessage(res.error, "Couldn't accept this security key change.") };
            return { ok: true, value: res.value };
        },

        async loadDevices(): Promise<DeviceListResult> {
            const hasMatrix = Boolean(deps.listMatrixDevices);
            const hasBridge = Boolean(deps.listBridgeDevices);
            if (!hasMatrix && !hasBridge) {
                return { ok: false, reason: "failed", message: "Device list is unavailable right now." };
            }

            const crypto = getCrypto();
            const [matrixRes, bridgeRes, cryptoRes] = await Promise.all([
                deps.listMatrixDevices ? deps.listMatrixDevices().catch(() => null) : Promise.resolve(null),
                deps.listBridgeDevices
                    ? deps.listBridgeDevices().then(
                          (devices) => ({ ok: true as const, devices }),
                          (error) => ({ ok: false as const, error }),
                      )
                    : Promise.resolve(null),
                crypto && deps.ownUserId ? crypto.userDevices(deps.ownUserId) : Promise.resolve(null),
            ]);

            const matrixDevices = matrixRes && matrixRes.ok ? matrixRes.value.devices : null;
            const bridgeDevices = bridgeRes && bridgeRes.ok ? bridgeRes.devices : null;

            if (matrixDevices === null && bridgeDevices === null) {
                if (bridgeRes && !bridgeRes.ok) {
                    return { ok: false, ...mapDeviceActionError(bridgeRes.error, "Couldn't load your devices.") };
                }
                const matrixCode = matrixRes && !matrixRes.ok ? matrixRes.code : null;
                if (matrixCode === "logged-out" || matrixCode === "not-signed-in") {
                    return { ok: false, reason: "session-expired", message: "Your session ended. Sign in again to continue." };
                }
                return { ok: false, reason: "failed", message: "Couldn't load your devices." };
            }

            const partialWarning =
                (hasMatrix && matrixDevices === null) || (hasBridge && bridgeDevices === null)
                    ? "Some device details couldn't be refreshed."
                    : null;

            const merged = mergeDeviceLists({
                matrixDevices: matrixDevices ?? [],
                bridgeDevices: bridgeDevices ?? [],
                cryptoDevices: cryptoRes && cryptoRes.ok ? cryptoRes.value : [],
                ownDeviceId: deps.ownDeviceId ?? null,
            });

            return { ok: true, ...merged, partialWarning };
        },

        async removeDevice(deviceId: string): Promise<DeviceActionResult<null>> {
            if (!deps.removeBridgeDevice) {
                return { ok: false, reason: "failed", message: "Device removal is unavailable right now." };
            }
            try {
                await deps.removeBridgeDevice(deviceId);
                return { ok: true, value: null };
            } catch (error) {
                return { ok: false, ...mapDeviceActionError(error, "Couldn't remove that device. Try again.") };
            }
        },

        async removeAllDevices(): Promise<DeviceActionResult<MatrixDevicesRemovedResponse>> {
            if (!deps.removeAllBridgeDevices) {
                return { ok: false, reason: "failed", message: "Device removal is unavailable right now." };
            }
            try {
                const value = await deps.removeAllBridgeDevices();
                return { ok: true, value };
            } catch (error) {
                return { ok: false, ...mapDeviceActionError(error, "Couldn't sign out of chat everywhere. Try again.") };
            }
        },

        async loadPrekeyHealth(): Promise<TrustActionResult<PrekeyAttentionState>> {
            const crypto = requireCrypto();
            if ("ok" in crypto) return crypto;
            const res = await crypto.prekeyHealth();
            if (!res.ok) return { ok: false, message: cryptoErrorToMessage(res.error, "Couldn't check encryption key health.") };
            const attentionRequired = res.value.problems.length > 0;
            return {
                ok: true,
                value: {
                    attentionRequired,
                    message: attentionRequired ? PREKEY_ATTENTION_MESSAGE : null,
                    problems: res.value.problems,
                },
            };
        },
    };
}
