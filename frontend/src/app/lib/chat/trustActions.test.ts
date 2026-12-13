import { describe, expect, it, vi } from "vitest";
import type {
    CryptoError,
    CrossSigningState,
    DeviceInfo,
    IdentityState,
    PrekeyHealthReport,
    TrustCryptoPort,
    VerificationEmoji,
    VerificationPhase,
    VerificationState,
} from "./cryptoPortTypes";
import { ok as matrixOk, failure as matrixFailure } from "./matrix/result";
import {
    CANCEL_REASON_MESSAGES,
    IDLE_VERIFICATION_VIEW,
    PREKEY_ATTENTION_MESSAGE,
    cancelReasonMessage,
    createTrustActions,
    cryptoErrorToMessage,
    formatSafetyCode,
    mapDeviceActionError,
    mergeDeviceLists,
    reduceVerificationState,
} from "./trustActions";

const SAMPLE_EMOJI: readonly VerificationEmoji[] = [
    { symbol: "🐶", description: "Dog" },
    { symbol: "🐱", description: "Cat" },
    { symbol: "🐭", description: "Mouse" },
    { symbol: "🦊", description: "Fox" },
    { symbol: "🐻", description: "Bear" },
    { symbol: "🐼", description: "Panda" },
    { symbol: "🦁", description: "Lion" },
];

function makeVerificationState(overrides: Partial<VerificationState> = {}): VerificationState {
    return {
        flowId: "flow-1",
        otherUserId: "@bob:home.example",
        otherDeviceId: "BOBDEV1",
        ownDevice: false,
        weStarted: true,
        phase: "requested",
        emoji: null,
        qrCode: null,
        cancelReason: null,
        ...overrides,
    };
}

function makeFakePort(overrides: Partial<TrustCryptoPort> = {}): TrustCryptoPort {
    return {
        userDevices: vi.fn(async () => ({ ok: true as const, value: [] })),
        identityState: vi.fn(async (userId) => ({ ok: true as const, value: { kind: "unknown" as const, userId } })),
        acknowledgeIdentityChange: vi.fn(async () => ({ ok: true as const, value: { action: "pinned" as const, syncWithinMs: 60_000 } })),
        withdrawVerification: vi.fn(async () => ({ ok: true as const, value: null })),
        crossSigningStatus: vi.fn(async () => ({
            ok: true as const,
            value: {
                status: "ready" as const,
                heldIdentity: "accepted" as const,
                hasMaster: true,
                hasSelfSigning: true,
                hasUserSigning: true,
                ownIdentityVerified: true,
                thisDeviceSigned: true,
                thisDeviceTrusted: true,
            },
        })),
        startVerification: vi.fn(async (userId, deviceId) => ({
            ok: true as const,
            value: makeVerificationState({ otherUserId: userId, otherDeviceId: deviceId, ownDevice: deviceId === null }),
        })),
        acceptVerification: vi.fn(async (flowId) => ({ ok: true as const, value: makeVerificationState({ flowId, phase: "ready" }) })),
        startSas: vi.fn(async (flowId) => ({ ok: true as const, value: makeVerificationState({ flowId, phase: "sas-started" }) })),
        acceptSas: vi.fn(async (flowId) => ({ ok: true as const, value: makeVerificationState({ flowId, phase: "emoji", emoji: SAMPLE_EMOJI }) })),
        confirmSas: vi.fn(async (flowId) => ({ ok: true as const, value: makeVerificationState({ flowId, phase: "confirmed", emoji: SAMPLE_EMOJI }) })),
        rejectSas: vi.fn(async (flowId) => ({
            ok: true as const,
            value: makeVerificationState({ flowId, phase: "cancelled", cancelReason: "m.mismatched_sas" }),
        })),
        cancelVerification: vi.fn(async (flowId) => ({
            ok: true as const,
            value: makeVerificationState({ flowId, phase: "cancelled", cancelReason: "m.user" }),
        })),
        verification: vi.fn(async (flowId) => ({ ok: true as const, value: makeVerificationState({ flowId, phase: "ready" }) })),
        verifications: vi.fn(async () => ({ ok: true as const, value: [makeVerificationState({ flowId: "listed-1", phase: "ready" })] })),
        prekeyHealth: vi.fn(async () => ({
            ok: true as const,
            value: {
                needsRetirement: false,
                waitingForUpload: false,
                waitingReports: 0,
                rotationHeldBack: null,
                lastError: null,
                problems: [],
            },
        })),
        ...overrides,
    };
}

describe("trustActions pure helpers", () => {
    it("reduces every VerificationPhase without exposing QR flows", () => {
        expect(reduceVerificationState(null)).toEqual(IDLE_VERIFICATION_VIEW);

        const cases: Array<[VerificationPhase, string, boolean, boolean]> = [
            ["requested", "requested", false, false],
            ["incoming", "incoming", false, false],
            ["ready", "ready", false, false],
            ["qr-shown", "ready", false, false],
            ["qr-scanned-by-other", "ready", false, false],
            ["qr-reciprocated", "ready", false, false],
            ["sas-started", "ready", true, false],
            ["sas-incoming", "ready", true, true],
            ["emoji", "showing-emojis", false, false],
            ["confirmed", "waiting-confirm", false, false],
            ["done", "done", false, false],
            ["cancelled", "cancelled", false, false],
        ];

        for (const [phase, expectedPhase, sasPending, sasIncoming] of cases) {
            const view = reduceVerificationState(
                makeVerificationState({
                    phase,
                    emoji: phase === "emoji" || phase === "confirmed" ? SAMPLE_EMOJI : null,
                    cancelReason: phase === "cancelled" ? "m.timeout" : null,
                }),
            );
            expect(view.phase).toBe(expectedPhase);
            expect(view.sasPending).toBe(sasPending);
            expect(view.sasIncoming).toBe(sasIncoming);
            if (phase === "emoji" || phase === "confirmed") {
                expect(view.emoji).toEqual(SAMPLE_EMOJI);
            } else {
                expect(view.emoji).toEqual([]);
            }
        }

        // Fallback when emoji array is null on emoji/confirmed phase
        expect(reduceVerificationState(makeVerificationState({ phase: "emoji", emoji: null })).emoji).toEqual([]);
        expect(reduceVerificationState(makeVerificationState({ phase: "confirmed", emoji: null })).emoji).toEqual([]);
    });

    it("maps every cancel reason to plain user-facing text", () => {
        for (const [code, text] of Object.entries(CANCEL_REASON_MESSAGES)) {
            expect(cancelReasonMessage(code)).toBe(text);
        }
        expect(cancelReasonMessage(null)).toBe(CANCEL_REASON_MESSAGES["m.unknown"]);
        expect(cancelReasonMessage("some.unrecognized.code")).toBe(CANCEL_REASON_MESSAGES["m.unknown"]);
        expect(cancelReasonMessage("constructor")).toBe(CANCEL_REASON_MESSAGES["m.unknown"]);
        expect(cancelReasonMessage("toString")).toBe(CANCEL_REASON_MESSAGES["m.unknown"]);
    });

    it("guards reduceVerificationState against stale flowIds and backward phase regressions", () => {
        const readyView = reduceVerificationState(makeVerificationState({ flowId: "flow-1", phase: "ready" }));
        const sasPendingView = reduceVerificationState(makeVerificationState({ flowId: "flow-1", phase: "sas-started" }), readyView);
        const emojisView = reduceVerificationState(
            makeVerificationState({ flowId: "flow-1", phase: "emoji", emoji: SAMPLE_EMOJI }),
            sasPendingView,
        );
        const waitingView = reduceVerificationState(
            makeVerificationState({ flowId: "flow-1", phase: "confirmed", emoji: SAMPLE_EMOJI }),
            emojisView,
        );
        const doneView = reduceVerificationState(makeVerificationState({ flowId: "flow-1", phase: "done" }), waitingView);
        const cancelledView = reduceVerificationState(
            makeVerificationState({ flowId: "flow-2", phase: "cancelled", cancelReason: "m.user" }),
        );

        // Backward phase regressions within the same flowId are ignored
        expect(reduceVerificationState(makeVerificationState({ flowId: "flow-1", phase: "ready" }), emojisView)).toBe(emojisView);
        expect(reduceVerificationState(makeVerificationState({ flowId: "flow-1", phase: "emoji", emoji: SAMPLE_EMOJI }), waitingView)).toBe(
            waitingView,
        );
        expect(reduceVerificationState(makeVerificationState({ flowId: "flow-1", phase: "ready" }), sasPendingView)).toBe(sasPendingView);
        expect(reduceVerificationState(makeVerificationState({ flowId: "flow-1", phase: "requested" }), readyView)).toBe(readyView);

        const requestedView = reduceVerificationState(makeVerificationState({ flowId: "flow-1", phase: "requested" }));
        expect(reduceVerificationState(makeVerificationState({ flowId: "flow-1", phase: "incoming" }), requestedView)).toBe(requestedView);

        // Terminal phases never revert or flip to another phase for the same flowId
        expect(reduceVerificationState(makeVerificationState({ flowId: "flow-1", phase: "emoji", emoji: SAMPLE_EMOJI }), doneView)).toBe(
            doneView,
        );
        expect(reduceVerificationState(makeVerificationState({ flowId: "flow-1", phase: "cancelled" }), doneView)).toBe(doneView);
        expect(reduceVerificationState(makeVerificationState({ flowId: "flow-2", phase: "ready" }), cancelledView)).toBe(cancelledView);

        // Stale updates for an older flowId are ignored when another flow is active or terminal
        expect(reduceVerificationState(makeVerificationState({ flowId: "flow-old", phase: "cancelled" }), emojisView)).toBe(emojisView);
        expect(reduceVerificationState(makeVerificationState({ flowId: "flow-old", phase: "done" }), doneView)).toBe(doneView);

        // Terminal prev allows transitioning to a brand new non-terminal flowId
        const nextNewFlow = reduceVerificationState(makeVerificationState({ flowId: "flow-new", phase: "incoming" }), doneView);
        expect(nextNewFlow.flowId).toBe("flow-new");
        expect(nextNewFlow.phase).toBe("incoming");

        // Explicit activeFlowId mismatch is ignored
        expect(
            reduceVerificationState(makeVerificationState({ flowId: "flow-old", phase: "sas-incoming" }), emojisView, {
                activeFlowId: "flow-1",
            }),
        ).toBe(emojisView);
        expect(
            reduceVerificationState(makeVerificationState({ flowId: "flow-old", phase: "sas-incoming" }), undefined, {
                activeFlowId: "flow-1",
            }),
        ).toBe(IDLE_VERIFICATION_VIEW);
    });

    it("formats safety codes into 4-character groups and handles empty/null", () => {
        expect(formatSafetyCode(null)).toBeNull();
        expect(formatSafetyCode("")).toBeNull();
        expect(formatSafetyCode("   ")).toBeNull();
        expect(formatSafetyCode("ABCDEFGHIJ")).toBe("ABCD EFGH IJ");
        expect(formatSafetyCode("ABCDEFGH")).toBe("ABCD EFGH");
    });

    it("maps CryptoError codes to fixed messages without leaking internal error text", () => {
        const leak = "RAW_INTERNAL_SECRET_DETAIL";
        const errors: Array<[CryptoError, string]> = [
            [{ code: "own-identity-not-ready", message: leak, reason: "identity-not-accepted" }, "This device isn't set up yet."],
            [{ code: "own-identity-not-ready", message: leak, reason: "device-not-verified" }, "Approve this browser from another device first."],
            [{ code: "own-identity-not-ready", message: leak, reason: "cross-signing-not-set-up" }, "Setting up chat on this account…"],
            [{ code: "transport-failed", message: leak, retryable: true, request: null }, "Couldn't reach the server. Try again."],
            [{ code: "transport-failed", message: leak, retryable: false, request: null }, "Couldn't reach the server."],
            [{ code: "unknown-verification", message: leak }, "This verification is no longer active."],
            [{ code: "verification-step-refused", message: leak, phase: "ready" }, "That verification step isn't available right now."],
            [{ code: "unknown-identity", message: leak }, "No security key is known for this person yet."],
            [{ code: "storage-failed", message: leak }, "Storage on this device is full. Free some space and try again."],
            [{ code: "store-deleted", message: leak }, "This browser's chat data was cleared."],
            [{ code: "store-unavailable", message: leak }, "Chat storage isn't available right now."],
            [{ code: "module-stopped", message: leak, restartRealm: false }, "Chat isn't ready right now. Try again."],
            [{ code: "not-open", message: leak }, "Chat isn't ready right now. Try again."],
            [{ code: "read-only", message: leak }, "Chat isn't ready right now. Try again."],
            [{ code: "internal", message: leak }, "Fallback message."],
        ];
        for (const [error, expected] of errors) {
            const msg = cryptoErrorToMessage(error, "Fallback message.");
            expect(msg).toBe(expected);
            expect(msg).not.toContain(leak);
        }
    });

    it("maps backend device action errors without exposing raw provider/backend text", () => {
        const leak = "postgres constraint failed on device";
        expect(mapDeviceActionError(null, "Fallback")).toEqual({ reason: "failed", message: "Fallback" });
        expect(mapDeviceActionError("boom", "Fallback")).toEqual({ reason: "failed", message: "Fallback" });
        expect(mapDeviceActionError({ status: "403", code: 123, message: leak }, "Fallback")).toEqual({
            reason: "failed",
            message: "Fallback",
        });
        expect(mapDeviceActionError({ status: 403, code: "recent_sign_in_required", message: leak }, "Fallback")).toEqual({
            reason: "needs-fresh-sign-in",
            message: "Sign in again to continue.",
        });
        expect(mapDeviceActionError({ status: 403, code: "recent_credential_change", message: leak }, "Fallback")).toEqual({
            reason: "cooling-off",
            message: "You changed your sign-in details recently. Wait 24 hours before removing chat devices.",
        });
        expect(mapDeviceActionError({ status: 404, code: "chat_device_not_found", message: leak }, "Fallback")).toEqual({
            reason: "not-found",
            message: "That device was already removed.",
        });
        expect(mapDeviceActionError({ status: 401, message: leak }, "Fallback")).toEqual({
            reason: "session-expired",
            message: "Your session ended. Sign in again to continue.",
        });
        expect(mapDeviceActionError({ status: 403, code: "chat_account_closed", message: leak }, "Fallback")).toEqual({
            reason: "failed",
            message: "Your chat account isn't available.",
        });
        expect(mapDeviceActionError({ status: 404, code: "chat_account_not_found", message: leak }, "Fallback")).toEqual({
            reason: "failed",
            message: "Your chat account isn't available.",
        });
        expect(mapDeviceActionError({ status: 429, message: leak }, "Fallback")).toEqual({
            reason: "failed",
            message: "Too many attempts. Wait a moment and try again.",
        });
        const generic = mapDeviceActionError({ status: 500, message: leak }, "Fallback");
        expect(generic).toEqual({ reason: "failed", message: "Fallback" });
        expect(generic.message).not.toContain(leak);
    });

    it("merges Matrix /devices, bridge /matrix/devices, and crypto devices cleanly", () => {
        const result = mergeDeviceLists({
            bridgeDevices: [
                { device_id: "THIS_DEV", display_name: "Bridge Browser", last_seen_at: "2026-12-10T10:00:00Z" },
                { device_id: "OLD_DEV", display_name: null, last_seen_at: "not-a-date" },
                { device_id: "BRIDGE_ONLY", display_name: "Tablet", last_seen_at: null },
            ],
            matrixDevices: [
                { deviceId: "THIS_DEV", displayName: "Live Browser", lastSeenTs: 2000 },
                { deviceId: "OLD_DEV", displayName: null, lastSeenTs: null },
                { deviceId: "MATRIX_ONLY", displayName: "Desktop", lastSeenTs: 5000 },
                { deviceId: "TIE_B", displayName: null, lastSeenTs: null },
                { deviceId: "TIE_A", displayName: null, lastSeenTs: null },
            ],
            cryptoDevices: [
                {
                    userId: "@alice:home.example",
                    deviceId: "THIS_DEV",
                    displayName: "Crypto Browser",
                    signedByOwner: true,
                    verified: true,
                    blacklisted: false,
                    isThisDevice: true,
                },
                {
                    userId: "@alice:home.example",
                    deviceId: "OLD_DEV",
                    displayName: "Crypto Phone",
                    signedByOwner: false,
                    verified: false,
                    blacklisted: false,
                    isThisDevice: false,
                },
                {
                    userId: "@alice:home.example",
                    deviceId: "STALE_CRYPTO_ONLY",
                    displayName: "Deleted",
                    signedByOwner: false,
                    verified: false,
                    blacklisted: false,
                    isThisDevice: false,
                },
            ],
            ownDeviceId: "THIS_DEV",
        });

        expect(result.thisDevice).toEqual({
            deviceId: "THIS_DEV",
            displayName: "Live Browser",
            lastSeenTs: 2000,
            isThisDevice: true,
            verified: true,
            signedByOwner: true,
        });
        expect(result.otherDevices.map((d) => d.deviceId)).toEqual([
            "MATRIX_ONLY",
            "BRIDGE_ONLY",
            "OLD_DEV",
            "TIE_A",
            "TIE_B",
        ]);
        expect(result.otherDevices.find((d) => d.deviceId === "OLD_DEV")?.displayName).toBe("Crypto Phone");

        // Default empty inputs
        expect(mergeDeviceLists({})).toEqual({ thisDevice: null, otherDevices: [] });
    });

    it("never puts an isThisDevice entry into otherDevices even when cryptoDevices conflicts with ownDeviceId", () => {
        const result = mergeDeviceLists({
            bridgeDevices: [
                { device_id: "OTHER_CLAIMS_THIS", display_name: "Other", last_seen_at: "2026-12-10T10:00:00Z" },
                { device_id: "REAL_THIS", display_name: "Real Browser", last_seen_at: "2026-12-11T10:00:00Z" },
                { device_id: "NORMAL_OTHER", display_name: "Phone", last_seen_at: "2026-12-09T10:00:00Z" },
            ],
            cryptoDevices: [
                {
                    userId: "@alice:home.example",
                    deviceId: "OTHER_CLAIMS_THIS",
                    displayName: "Other",
                    signedByOwner: true,
                    verified: true,
                    blacklisted: false,
                    isThisDevice: true,
                },
                {
                    userId: "@alice:home.example",
                    deviceId: "REAL_THIS",
                    displayName: "Real Browser",
                    signedByOwner: true,
                    verified: true,
                    blacklisted: false,
                    isThisDevice: true,
                },
            ],
            ownDeviceId: "REAL_THIS",
        });

        expect(result.thisDevice?.deviceId).toBe("REAL_THIS");
        expect(result.otherDevices.map((d) => d.deviceId)).toEqual(["NORMAL_OTHER"]);
        expect(result.otherDevices.some((d) => d.isThisDevice)).toBe(false);

        // When ownDeviceId is null and multiple cryptoDevices report isThisDevice: true,
        // first becomes thisDevice and none are placed into otherDevices
        const noOwnResult = mergeDeviceLists({
            matrixDevices: [
                { deviceId: "DEV_A", displayName: "A", lastSeenTs: 200 },
                { deviceId: "DEV_B", displayName: "B", lastSeenTs: 100 },
                { deviceId: "DEV_C", displayName: "C", lastSeenTs: 50 },
            ],
            cryptoDevices: [
                {
                    userId: "@alice:home.example",
                    deviceId: "DEV_A",
                    displayName: "A",
                    signedByOwner: true,
                    verified: true,
                    blacklisted: false,
                    isThisDevice: true,
                },
                {
                    userId: "@alice:home.example",
                    deviceId: "DEV_B",
                    displayName: "B",
                    signedByOwner: true,
                    verified: true,
                    blacklisted: false,
                    isThisDevice: true,
                },
            ],
            ownDeviceId: null,
        });
        expect(noOwnResult.thisDevice?.deviceId).toBe("DEV_A");
        expect(noOwnResult.otherDevices.map((d) => d.deviceId)).toEqual(["DEV_C"]);
        expect(noOwnResult.otherDevices.some((d) => d.isThisDevice)).toBe(false);

        // When ownDeviceId is provided but absent from device lists
        const missingOwnResult = mergeDeviceLists({
            matrixDevices: [{ deviceId: "OTHER_1", displayName: "Other", lastSeenTs: 100 }],
            ownDeviceId: "NOT_PRESENT",
        });
        expect(missingOwnResult.thisDevice).toBeNull();
        expect(missingOwnResult.otherDevices.map((d) => d.deviceId)).toEqual(["OTHER_1"]);
    });
});

describe("createTrustActions", () => {
    it("handles missing crypto port gracefully across all crypto-backed actions", async () => {
        const actions = createTrustActions({ crypto: null, ownUserId: "@alice:home.example" });
        expect(await actions.startVerification("@bob:home.example")).toEqual({ ok: false, message: "Chat isn't ready right now. Try again." });
        expect(await actions.acceptVerification("f1")).toEqual({ ok: false, message: "Chat isn't ready right now. Try again." });
        expect(await actions.listVerifications()).toEqual({ ok: false, message: "Chat isn't ready right now. Try again." });
        expect(await actions.loadIdentityChange("@bob:home.example")).toEqual({ ok: false, message: "Chat isn't ready right now. Try again." });
        expect(await actions.acknowledgeIdentityChange("@bob:home.example")).toEqual({ ok: false, message: "Chat isn't ready right now. Try again." });
        expect(await actions.loadPrekeyHealth()).toEqual({ ok: false, message: "Chat isn't ready right now. Try again." });
    });

    it("resolves target devices for other users and drives all verification steps", async () => {
        const devUnsigned: DeviceInfo = {
            userId: "@bob:home.example",
            deviceId: "BOB_UNSIGNED",
            displayName: null,
            signedByOwner: false,
            verified: false,
            blacklisted: false,
            isThisDevice: false,
        };
        const devSigned: DeviceInfo = {
            userId: "@bob:home.example",
            deviceId: "BOB_SIGNED",
            displayName: "Bob Laptop",
            signedByOwner: true,
            verified: false,
            blacklisted: false,
            isThisDevice: false,
        };
        const devBlacklisted: DeviceInfo = {
            userId: "@bob:home.example",
            deviceId: "BOB_BLACK",
            displayName: null,
            signedByOwner: true,
            verified: false,
            blacklisted: true,
            isThisDevice: false,
        };

        const port = makeFakePort({
            userDevices: vi
                .fn()
                .mockResolvedValueOnce({ ok: true, value: [devBlacklisted, devUnsigned, devSigned] })
                .mockResolvedValueOnce({ ok: true, value: [devUnsigned] })
                .mockResolvedValueOnce({ ok: true, value: [devBlacklisted] })
                .mockResolvedValueOnce({ ok: false, error: { code: "transport-failed", message: "raw", retryable: true, request: null } }),
        });

        const actions = createTrustActions({ crypto: () => port, ownUserId: "@alice:home.example" });

        // Prefers signed non-blacklisted device
        const r1 = await actions.startVerification("@bob:home.example");
        expect(r1.ok).toBe(true);
        expect(port.startVerification).toHaveBeenCalledWith("@bob:home.example", "BOB_SIGNED");

        // Falls back to unsigned active device when none is signed
        await actions.startVerification("@bob:home.example");
        expect(port.startVerification).toHaveBeenLastCalledWith("@bob:home.example", "BOB_UNSIGNED");

        // Refuses when only blacklisted/no devices exist
        const rNoActive = await actions.startVerification("@bob:home.example");
        expect(rNoActive).toEqual({
            ok: false,
            message: "This person doesn't have an active chat device to verify right now.",
        });

        // Propagates userDevices error cleanly
        const rErrDevices = await actions.startVerification("@bob:home.example");
        expect(rErrDevices).toEqual({ ok: false, message: "Couldn't reach the server. Try again." });

        // Own device with null deviceId passes null directly without querying userDevices
        await actions.startVerification("@alice:home.example");
        expect(port.startVerification).toHaveBeenLastCalledWith("@alice:home.example", null);

        // Verification step methods + syncVerificationEvent
        expect((await actions.acceptVerification("f1")).ok).toBe(true);
        expect((await actions.startSas("f1")).ok).toBe(true);
        expect((await actions.acceptSas("f1")).ok).toBe(true);
        expect((await actions.confirmSas("f1")).ok).toBe(true);
        expect((await actions.rejectSas("f1")).ok).toBe(true);
        expect((await actions.cancelVerification("f1")).ok).toBe(true);
        expect((await actions.getVerification("f1")).ok).toBe(true);
        expect((await actions.listVerifications()).ok).toBe(true);

        // syncVerificationEvent auto-accepts sas-incoming for the active flow and reduces other phases directly
        const autoAccepted = await actions.syncVerificationEvent(makeVerificationState({ flowId: "f2", phase: "sas-incoming" }), {
            activeFlowId: "f2",
        });
        expect(autoAccepted).toMatchObject({ ok: true, value: { phase: "showing-emojis" } });
        const directReduced = await actions.syncVerificationEvent(makeVerificationState({ flowId: "f2", phase: "done" }));
        expect(directReduced).toMatchObject({ ok: true, value: { phase: "done" } });

        // Failure branches
        const failPort = makeFakePort({
            startVerification: vi.fn(async () => ({ ok: false as const, error: { code: "unknown-identity" as const, message: "secret" } })),
            acceptVerification: vi.fn(async () => ({ ok: false as const, error: { code: "verification-step-refused" as const, message: "secret", phase: "done" as const } })),
            verifications: vi.fn(async () => ({ ok: false as const, error: { code: "internal" as const, message: "secret" } })),
        });
        const failActions = createTrustActions({ crypto: failPort, ownUserId: "@alice:home.example" });
        expect(await failActions.startVerification("@alice:home.example", "DEV2")).toEqual({
            ok: false,
            message: "No security key is known for this person yet.",
        });
        expect(await failActions.acceptVerification("f1")).toEqual({
            ok: false,
            message: "That verification step isn't available right now.",
        });
        expect(await failActions.listVerifications()).toEqual({
            ok: false,
            message: "Couldn't load verifications.",
        });
    });

    it("scopes sas-incoming auto-accept to active flows and deduplicates concurrent syncs", async () => {
        let resolveAccept!: (value: { ok: true; value: VerificationState }) => void;
        const acceptSasMock = vi.fn(
            () =>
                new Promise<{ ok: true; value: VerificationState }>((resolve) => {
                    resolveAccept = resolve;
                }),
        );
        const port = makeFakePort({ acceptSas: acceptSasMock });
        const actions = createTrustActions({ crypto: port, ownUserId: "@alice:home.example" });

        // 1. Unsolicited sas-incoming with no active flow is NOT auto-accepted
        const unsolicited = await actions.syncVerificationEvent(makeVerificationState({ flowId: "unsolicited", phase: "sas-incoming" }));
        expect(unsolicited).toEqual({ ok: true, value: IDLE_VERIFICATION_VIEW });
        expect(acceptSasMock).not.toHaveBeenCalled();

        // 2. Incoming request that has not been accepted yet must NOT auto-accept sas-incoming
        const incoming = await actions.syncVerificationEvent(makeVerificationState({ flowId: "peer-flow", phase: "incoming" }));
        expect(incoming).toMatchObject({ ok: true, value: { phase: "incoming", flowId: "peer-flow" } });
        const prematureSas = await actions.syncVerificationEvent(makeVerificationState({ flowId: "peer-flow", phase: "sas-incoming" }));
        expect(prematureSas).toMatchObject({ ok: true, value: { phase: "incoming", flowId: "peer-flow" } });
        expect(acceptSasMock).not.toHaveBeenCalled();

        // 3. Accept verification, then fire duplicate concurrent sas-incoming events -> acceptSas called ONCE
        await actions.acceptVerification("peer-flow");
        const unrelatedWhileActive = await actions.syncVerificationEvent(
            makeVerificationState({ flowId: "other-flow", phase: "sas-incoming" }),
        );
        expect(unrelatedWhileActive).toMatchObject({ ok: true, value: { flowId: "peer-flow", phase: "ready" } });
        expect(acceptSasMock).not.toHaveBeenCalled();

        const firstSync = actions.syncVerificationEvent(makeVerificationState({ flowId: "peer-flow", phase: "sas-incoming" }));
        const secondSync = actions.syncVerificationEvent(makeVerificationState({ flowId: "peer-flow", phase: "sas-incoming" }));
        expect(acceptSasMock).toHaveBeenCalledTimes(1);
        expect((await secondSync)).toMatchObject({ ok: true, value: { flowId: "peer-flow", phase: "ready" } });

        resolveAccept({ ok: true, value: makeVerificationState({ flowId: "peer-flow", phase: "emoji", emoji: SAMPLE_EMOJI }) });
        expect(await firstSync).toMatchObject({ ok: true, value: { flowId: "peer-flow", phase: "showing-emojis" } });

        // Even with a stale currentView passed by caller, already-handled sas-incoming is not re-accepted
        const staleViewRes = await actions.syncVerificationEvent(
            makeVerificationState({ flowId: "peer-flow", phase: "sas-incoming" }),
            {
                currentView: reduceVerificationState(makeVerificationState({ flowId: "peer-flow", phase: "ready" })),
            },
        );
        expect(staleViewRes).toMatchObject({ ok: true, value: { flowId: "peer-flow", phase: "ready" } });
        expect(acceptSasMock).toHaveBeenCalledTimes(1);

        // Null currentView with explicit matching activeFlowId works and covers prevView === null branch on duplicate
        let resolveFlow2!: (value: { ok: true; value: VerificationState }) => void;
        const acceptFlow2 = vi.fn(
            () =>
                new Promise<{ ok: true; value: VerificationState }>((resolve) => {
                    resolveFlow2 = resolve;
                }),
        );
        const actions2 = createTrustActions({ crypto: makeFakePort({ acceptSas: acceptFlow2 }), ownUserId: "@alice:home.example" });
        const p1 = actions2.syncVerificationEvent(makeVerificationState({ flowId: "f-opt", phase: "sas-incoming" }), {
            activeFlowId: "f-opt",
            currentView: null,
        });
        const p2 = actions2.syncVerificationEvent(makeVerificationState({ flowId: "f-opt", phase: "sas-incoming" }), {
            activeFlowId: "f-opt",
            currentView: null,
        });
        expect(acceptFlow2).toHaveBeenCalledTimes(1);
        expect(await p2).toMatchObject({ ok: true, value: { flowId: "f-opt", phase: "ready", sasIncoming: true } });
        resolveFlow2({ ok: true, value: makeVerificationState({ flowId: "f-opt", phase: "emoji", emoji: SAMPLE_EMOJI }) });
        expect(await p1).toMatchObject({ ok: true, value: { flowId: "f-opt", phase: "showing-emojis" } });

        // Mismatched options.activeFlowId is ignored
        expect(
            await actions2.syncVerificationEvent(makeVerificationState({ flowId: "other", phase: "ready" }), {
                activeFlowId: "f-opt",
                currentView: null,
            }),
        ).toEqual({ ok: true, value: IDLE_VERIFICATION_VIEW });
        expect(
            await actions2.syncVerificationEvent(makeVerificationState({ flowId: "other", phase: "ready" }), {
                activeFlowId: "f-opt",
            }),
        ).toMatchObject({ ok: true, value: { flowId: "f-opt", phase: "showing-emojis" } });

        // Unsolicited sas-incoming with currentView: null (without activeFlowId) is NOT auto-accepted
        const nullCurrentViewRes = await actions.syncVerificationEvent(
            makeVerificationState({ flowId: "unsolicited-null-view", phase: "sas-incoming" }),
            { currentView: null },
        );
        expect(nullCurrentViewRes).toEqual({ ok: true, value: IDLE_VERIFICATION_VIEW });
        expect(acceptSasMock).toHaveBeenCalledTimes(1);

        // Cancelled flow is never auto-accepted even if caller passes activeFlowId
        await actions.cancelVerification("peer-flow");
        const afterCancel = await actions.syncVerificationEvent(
            makeVerificationState({ flowId: "peer-flow", phase: "sas-incoming" }),
            { activeFlowId: "peer-flow" },
        );
        expect(afterCancel).toMatchObject({ ok: true, value: { flowId: "peer-flow", phase: "cancelled" } });
        const afterCancelNullView = await actions.syncVerificationEvent(
            makeVerificationState({ flowId: "peer-flow", phase: "sas-incoming" }),
            { activeFlowId: "peer-flow", currentView: null },
        );
        expect(afterCancelNullView).toEqual({ ok: true, value: IDLE_VERIFICATION_VIEW });
        expect(acceptSasMock).toHaveBeenCalledTimes(1);

        // Cancel on a flow when another flow is active leaves activeFlowId intact; errors clear handledSasFlows
        const errPort = makeFakePort({
            acceptSas: vi
                .fn()
                .mockResolvedValueOnce({ ok: false, error: { code: "transport-failed", message: "raw", retryable: true, request: null } })
                .mockRejectedValueOnce(new Error("boom"))
                .mockResolvedValueOnce({ ok: true, value: makeVerificationState({ flowId: "f-retry", phase: "emoji", emoji: SAMPLE_EMOJI }) }),
        });
        const retryActions = createTrustActions({ crypto: errPort, ownUserId: "@alice:home.example" });
        await retryActions.startVerification("@alice:home.example", null); // activeFlowId = flow-1
        await retryActions.cancelVerification("other-cancelled"); // activeFlowId !== "other-cancelled"
        expect(
            await retryActions.syncVerificationEvent(makeVerificationState({ flowId: "f-retry", phase: "sas-incoming" }), {
                activeFlowId: "f-retry",
                currentView: null,
            }),
        ).toEqual({ ok: false, message: "Couldn't reach the server. Try again." });
        await expect(
            retryActions.syncVerificationEvent(makeVerificationState({ flowId: "f-retry", phase: "sas-incoming" }), {
                activeFlowId: "f-retry",
                currentView: null,
            }),
        ).rejects.toThrow("boom");
        expect(
            await retryActions.syncVerificationEvent(makeVerificationState({ flowId: "f-retry", phase: "sas-incoming" }), {
                activeFlowId: "f-retry",
                currentView: null,
            }),
        ).toMatchObject({ ok: true, value: { flowId: "f-retry", phase: "showing-emojis" } });
    });

    it("loads identity changes for pinned vs verified contacts and handles errors", async () => {
        const port = makeFakePort({
            identityState: vi
                .fn()
                .mockResolvedValueOnce({
                    ok: true,
                    value: { kind: "changed", userId: "@bob:home.example", masterKey: "NEWKEY12", previousMasterKey: "OLDKEY12", was: "verified" },
                })
                .mockResolvedValueOnce({
                    ok: true,
                    value: { kind: "changed", userId: "@carol:home.example", masterKey: "", previousMasterKey: null, was: "pinned" },
                })
                .mockResolvedValueOnce({
                    ok: true,
                    value: { kind: "verified", userId: "@dave:home.example", masterKey: "KEY" },
                })
                .mockResolvedValueOnce({
                    ok: false,
                    error: { code: "unknown-identity", message: "raw" },
                }),
            acknowledgeIdentityChange: vi
                .fn()
                .mockResolvedValueOnce({ ok: true, value: { action: "withdrawn", syncWithinMs: 60_000 } })
                .mockResolvedValueOnce({ ok: false, error: { code: "own-identity-not-ready", message: "raw", reason: "identity-not-accepted" } }),
        });

        const actions = createTrustActions({ crypto: port, ownUserId: "@alice:home.example" });

        expect(await actions.loadIdentityChange("@bob:home.example")).toEqual({
            ok: true,
            value: {
                userId: "@bob:home.example",
                was: "verified",
                requiresReverify: true,
                newSafetyCode: "NEWK EY12",
                previousSafetyCode: "OLDK EY12",
                rawMasterKey: "NEWKEY12",
                rawPreviousMasterKey: "OLDKEY12",
            },
        });

        expect(await actions.loadIdentityChange("@carol:home.example")).toEqual({
            ok: true,
            value: {
                userId: "@carol:home.example",
                was: "pinned",
                requiresReverify: false,
                newSafetyCode: "",
                previousSafetyCode: null,
                rawMasterKey: "",
                rawPreviousMasterKey: null,
            },
        });

        expect(await actions.loadIdentityChange("@dave:home.example")).toEqual({ ok: true, value: null });
        expect(await actions.loadIdentityChange("@eve:home.example")).toEqual({
            ok: false,
            message: "No security key is known for this person yet.",
        });

        expect(await actions.acknowledgeIdentityChange("@bob:home.example")).toEqual({
            ok: true,
            value: { action: "withdrawn", syncWithinMs: 60_000 },
        });
        expect(await actions.acknowledgeIdentityChange("@bob:home.example")).toEqual({
            ok: false,
            message: "This device isn't set up yet.",
        });
    });

    it("loads, merges, and removes devices with fresh-sign-in and cooling-off mapping", async () => {
        const unconfigured = createTrustActions({ crypto: null, ownUserId: null });
        expect(await unconfigured.loadDevices()).toEqual({
            ok: false,
            reason: "failed",
            message: "Device list is unavailable right now.",
        });
        expect(await unconfigured.removeDevice("DEV2")).toEqual({
            ok: false,
            reason: "failed",
            message: "Device removal is unavailable right now.",
        });
        expect(await unconfigured.removeAllDevices()).toEqual({
            ok: false,
            reason: "failed",
            message: "Device removal is unavailable right now.",
        });

        const port = makeFakePort({
            userDevices: vi.fn(async () => ({
                ok: true as const,
                value: [
                    {
                        userId: "@alice:home.example",
                        deviceId: "DEV1",
                        displayName: null,
                        signedByOwner: true,
                        verified: true,
                        blacklisted: false,
                        isThisDevice: true,
                    },
                ],
            })),
        });

        const actions = createTrustActions({
            crypto: port,
            ownUserId: "@alice:home.example",
            ownDeviceId: "DEV1",
            listMatrixDevices: vi
                .fn()
                .mockResolvedValueOnce(matrixOk({ devices: [{ deviceId: "DEV1", displayName: "This Browser", lastSeenTs: 100 }] }))
                .mockResolvedValueOnce(matrixFailure("network", true))
                .mockRejectedValueOnce(new Error("boom"))
                .mockResolvedValueOnce(matrixFailure("logged-out", false))
                .mockResolvedValueOnce(matrixFailure("not-signed-in", false))
                .mockResolvedValueOnce(matrixFailure("server-error", true)),
            listBridgeDevices: vi
                .fn()
                .mockResolvedValueOnce([{ device_id: "DEV2", display_name: "Lost Laptop", last_seen_at: "2026-12-01T00:00:00Z" }])
                .mockResolvedValueOnce([{ device_id: "DEV1", display_name: "Browser", last_seen_at: null }])
                .mockRejectedValueOnce({ status: 403, code: "recent_sign_in_required", message: "raw" }),
            removeBridgeDevice: vi
                .fn()
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce({ status: 403, code: "recent_sign_in_required", message: "raw" }),
            removeAllBridgeDevices: vi
                .fn()
                .mockResolvedValueOnce({ removed: 2 })
                .mockRejectedValueOnce({ status: 403, code: "recent_credential_change", message: "raw" }),
        });

        // 1. Both sources succeed
        const l1 = await actions.loadDevices();
        expect(l1).toMatchObject({
            ok: true,
            thisDevice: { deviceId: "DEV1", verified: true },
            otherDevices: [{ deviceId: "DEV2", displayName: "Lost Laptop" }],
            partialWarning: null,
        });

        // 2. Matrix fails, bridge succeeds -> partial warning
        const l2 = await actions.loadDevices();
        expect(l2).toMatchObject({ ok: true, partialWarning: "Some device details couldn't be refreshed." });

        // 3. Matrix rejects, bridge fails with 403 recent_sign_in_required
        const l3 = await actions.loadDevices();
        expect(l3).toEqual({ ok: false, reason: "needs-fresh-sign-in", message: "Sign in again to continue." });

        // Matrix-only failure branches
        const matrixOnlyActions = createTrustActions({
            crypto: port,
            ownUserId: "@alice:home.example",
            listMatrixDevices: vi
                .fn()
                .mockResolvedValueOnce(matrixFailure("logged-out", false))
                .mockResolvedValueOnce(matrixFailure("not-signed-in", false))
                .mockResolvedValueOnce(matrixFailure("server-error", true)),
        });
        expect(await matrixOnlyActions.loadDevices()).toEqual({
            ok: false,
            reason: "session-expired",
            message: "Your session ended. Sign in again to continue.",
        });
        expect(await matrixOnlyActions.loadDevices()).toEqual({
            ok: false,
            reason: "session-expired",
            message: "Your session ended. Sign in again to continue.",
        });
        expect(await matrixOnlyActions.loadDevices()).toEqual({
            ok: false,
            reason: "failed",
            message: "Couldn't load your devices.",
        });

        // Matrix-only success + rejection with no crypto and no bridge
        const matrixNoCrypto = createTrustActions({
            crypto: null,
            ownUserId: null,
            listMatrixDevices: vi
                .fn()
                .mockResolvedValueOnce(matrixOk({ devices: [{ deviceId: "M1", displayName: "M1", lastSeenTs: 10 }] }))
                .mockRejectedValueOnce(new Error("net")),
        });
        expect(await matrixNoCrypto.loadDevices()).toMatchObject({
            ok: true,
            otherDevices: [{ deviceId: "M1" }],
            partialWarning: null,
        });
        expect(await matrixNoCrypto.loadDevices()).toEqual({
            ok: false,
            reason: "failed",
            message: "Couldn't load your devices.",
        });

        // Bridge-only with failing crypto userDevices -> still succeeds
        const failingCryptoPort = makeFakePort({
            userDevices: vi.fn(async () => ({ ok: false as const, error: { code: "not-open" as const, message: "raw" } })),
        });
        const bridgeOnly = createTrustActions({
            crypto: failingCryptoPort,
            ownUserId: "@alice:home.example",
            listBridgeDevices: async () => [{ device_id: "DEV1", display_name: null, last_seen_at: null }],
        });
        expect(await bridgeOnly.loadDevices()).toMatchObject({ ok: true, partialWarning: null });

        // Remove single & remove all
        expect(await actions.removeDevice("DEV2")).toEqual({ ok: true, value: null });
        expect(await actions.removeDevice("DEV2")).toEqual({
            ok: false,
            reason: "needs-fresh-sign-in",
            message: "Sign in again to continue.",
        });
        expect(await actions.removeAllDevices()).toEqual({ ok: true, value: { removed: 2 } });
        expect(await actions.removeAllDevices()).toEqual({
            ok: false,
            reason: "cooling-off",
            message: "You changed your sign-in details recently. Wait 24 hours before removing chat devices.",
        });
    });

    it("loads prekey health and surfaces prekey attention message", async () => {
        const healthyReport: PrekeyHealthReport = {
            needsRetirement: false,
            waitingForUpload: false,
            waitingReports: 0,
            rotationHeldBack: null,
            lastError: null,
            problems: [],
        };
        const problemReport: PrekeyHealthReport = {
            ...healthyReport,
            needsRetirement: true,
            problems: ["needs-retirement"],
        };
        const port = makeFakePort({
            prekeyHealth: vi
                .fn()
                .mockResolvedValueOnce({ ok: true, value: healthyReport })
                .mockResolvedValueOnce({ ok: true, value: problemReport })
                .mockResolvedValueOnce({ ok: false, error: { code: "not-open", message: "raw" } }),
        });
        const actions = createTrustActions({ crypto: port, ownUserId: "@alice:home.example" });

        expect(await actions.loadPrekeyHealth()).toEqual({
            ok: true,
            value: { attentionRequired: false, message: null, problems: [] },
        });
        expect(await actions.loadPrekeyHealth()).toEqual({
            ok: true,
            value: {
                attentionRequired: true,
                message: PREKEY_ATTENTION_MESSAGE,
                problems: ["needs-retirement"],
            },
        });
        expect(await actions.loadPrekeyHealth()).toEqual({
            ok: false,
            message: "Chat isn't ready right now. Try again.",
        });
    });
});

describe("Stateful verification & identity-change flow", () => {
    it("drives own-device verification, user verification with mismatch reject, and identity-change acknowledgement unblocking", async () => {
        const ALICE = "@alice:a.test";
        const BOB = "@bob:b.test";

        let ownStatus: CrossSigningState["status"] = "verify-this-device";
        let bobIdentity: IdentityState = { kind: "pinned", userId: BOB, masterKey: "BOB_OLD_MASTER_KEY" };
        let sendBlocked = false;
        let flowSeq = 0;

        const flows = new Map<string, VerificationState>();
        const makePeerPort = (ownUser: string): TrustCryptoPort =>
            makeFakePort({
                userDevices: async (userId) => ({
                    ok: true as const,
                    value: [
                        {
                            userId,
                            deviceId: userId === BOB ? "BOB1" : "ALICE1",
                            displayName: "Primary",
                            signedByOwner: true,
                            verified: false,
                            blacklisted: false,
                            isThisDevice: userId === ownUser,
                        },
                    ],
                }),
                identityState: async (userId) => ({
                    ok: true as const,
                    value: userId === BOB ? bobIdentity : { kind: "unknown" as const, userId },
                }),
                acknowledgeIdentityChange: async (userId) => {
                    if (userId === BOB && bobIdentity.kind === "changed") {
                        const wasVerified = bobIdentity.was === "verified";
                        bobIdentity = { kind: "pinned", userId: BOB, masterKey: bobIdentity.masterKey };
                        sendBlocked = false;
                        return {
                            ok: true as const,
                            value: { action: wasVerified ? ("withdrawn" as const) : ("pinned" as const), syncWithinMs: 60_000 },
                        };
                    }
                    return { ok: true as const, value: { action: "nothing" as const, syncWithinMs: 60_000 } };
                },
                crossSigningStatus: async () => ({
                    ok: true as const,
                    value: {
                        status: ownStatus,
                        heldIdentity: "accepted",
                        hasMaster: ownStatus === "ready",
                        hasSelfSigning: ownStatus === "ready",
                        hasUserSigning: ownStatus === "ready",
                        ownIdentityVerified: ownStatus === "ready",
                        thisDeviceSigned: ownStatus === "ready",
                        thisDeviceTrusted: ownStatus === "ready",
                    },
                }),
                startVerification: async (userId, deviceId) => {
                    const flowId = `flow-${++flowSeq}`;
                    const state: VerificationState = {
                        flowId,
                        otherUserId: userId,
                        otherDeviceId: deviceId,
                        ownDevice: userId === ownUser,
                        weStarted: true,
                        phase: "requested",
                        emoji: null,
                        qrCode: null,
                        cancelReason: null,
                    };
                    flows.set(flowId, state);
                    return { ok: true as const, value: state };
                },
                acceptVerification: async (flowId) => {
                    const cur = flows.get(flowId)!;
                    const next: VerificationState = { ...cur, phase: "ready" };
                    flows.set(flowId, next);
                    return { ok: true as const, value: next };
                },
                startSas: async (flowId) => {
                    const cur = flows.get(flowId)!;
                    const next: VerificationState = { ...cur, phase: "sas-started" };
                    flows.set(flowId, next);
                    return { ok: true as const, value: next };
                },
                acceptSas: async (flowId) => {
                    const cur = flows.get(flowId)!;
                    const next: VerificationState = { ...cur, phase: "emoji", emoji: SAMPLE_EMOJI };
                    flows.set(flowId, next);
                    return { ok: true as const, value: next };
                },
                confirmSas: async (flowId) => {
                    const cur = flows.get(flowId)!;
                    const next: VerificationState = { ...cur, phase: "done", emoji: null };
                    flows.set(flowId, next);
                    if (cur.ownDevice) ownStatus = "ready";
                    else if (cur.otherUserId === BOB && bobIdentity.kind !== "unknown" && bobIdentity.kind !== "own") {
                        bobIdentity = { kind: "verified", userId: BOB, masterKey: bobIdentity.masterKey };
                    }
                    return { ok: true as const, value: next };
                },
                rejectSas: async (flowId) => {
                    const cur = flows.get(flowId)!;
                    const next: VerificationState = { ...cur, phase: "cancelled", emoji: null, cancelReason: "m.mismatched_sas" };
                    flows.set(flowId, next);
                    return { ok: true as const, value: next };
                },
                verification: async (flowId) => ({ ok: true as const, value: flows.get(flowId)! }),
            });

        const a2Port = makePeerPort(ALICE);
        const a2Trust = createTrustActions({ crypto: a2Port, ownUserId: ALICE, ownDeviceId: "ALICE2" });

        // 1. Own second device emoji verification
        const ownStart = await a2Trust.startVerification(ALICE, null);
        expect(ownStart.ok && ownStart.value.phase).toBe("requested");
        const ownFlow = ownStart.ok ? ownStart.value.flowId! : "";
        expect((await a2Trust.acceptVerification(ownFlow)).ok).toBe(true);
        expect((await a2Trust.startSas(ownFlow)).ok).toBe(true);
        const sasEvt = await a2Trust.syncVerificationEvent({ ...flows.get(ownFlow)!, phase: "sas-incoming" });
        expect(sasEvt).toMatchObject({ ok: true, value: { phase: "showing-emojis", emoji: SAMPLE_EMOJI } });
        const ownDone = await a2Trust.confirmSas(ownFlow);
        expect(ownDone).toMatchObject({ ok: true, value: { phase: "done" } });
        expect(await a2Port.crossSigningStatus()).toMatchObject({ ok: true, value: { status: "ready" } });

        // 2. Contact emoji mismatch rejection
        const mismatchStart = await a2Trust.startVerification(BOB);
        const mismatchFlow = mismatchStart.ok ? mismatchStart.value.flowId! : "";
        await a2Trust.acceptVerification(mismatchFlow);
        await a2Trust.startSas(mismatchFlow);
        await a2Trust.acceptSas(mismatchFlow);
        const rejected = await a2Trust.rejectSas(mismatchFlow);
        expect(rejected).toMatchObject({
            ok: true,
            value: { phase: "cancelled", cancelReason: "m.mismatched_sas", cancelMessage: "The emoji did not match." },
        });

        // 3. Verify Bob, then Bob's identity changes and blocks until acknowledged
        const bobStart = await a2Trust.startVerification(BOB);
        const bobFlow = bobStart.ok ? bobStart.value.flowId! : "";
        await a2Trust.acceptVerification(bobFlow);
        await a2Trust.startSas(bobFlow);
        await a2Trust.acceptSas(bobFlow);
        await a2Trust.confirmSas(bobFlow);
        expect(await a2Port.identityState(BOB)).toMatchObject({ ok: true, value: { kind: "verified" } });

        bobIdentity = {
            kind: "changed",
            userId: BOB,
            masterKey: "BOB_NEW_MASTER_KEY",
            previousMasterKey: "BOB_OLD_MASTER_KEY",
            was: "verified",
        };
        sendBlocked = true;

        const detail = await a2Trust.loadIdentityChange(BOB);
        expect(detail).toMatchObject({
            ok: true,
            value: {
                userId: BOB,
                was: "verified",
                requiresReverify: true,
                previousSafetyCode: "BOB_ OLD_ MAST ER_K EY",
                newSafetyCode: "BOB_ NEW_ MAST ER_K EY",
            },
        });
        expect(sendBlocked).toBe(true);
        const ack = await a2Trust.acknowledgeIdentityChange(BOB);
        expect(ack).toMatchObject({ ok: true, value: { action: "withdrawn" } });
        expect(sendBlocked).toBe(false);
    });
});
