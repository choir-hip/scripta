"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChatSession } from "@/app/hooks/useChatSession";
import type {
    IdentityState,
    VerificationState,
} from "@/app/lib/chat/cryptoPortTypes";
import { devices as fetchMatrixDevices } from "@/app/lib/chat/matrix/api";
import { failure } from "@/app/lib/chat/matrix/result";
import type { MatrixSession } from "@/app/lib/chat/matrix/session";
import type { ChatEvent } from "@/app/lib/chat/model";
import { createRoomActions } from "@/app/lib/chat/roomActions";
import type { ChatSession } from "@/app/lib/chat/session/session";
import type { MissingFeature } from "@/app/lib/chat/session/types";
import {
    createTrustActions,
    IDLE_VERIFICATION_VIEW,
    reduceVerificationState,
    type DeviceActionFailureReason,
    type ManagedDevice,
    type VerificationView,
} from "@/app/lib/chat/trustActions";
import {
    listMatrixDevices,
    listOrgs,
    removeAllMatrixDevices,
    removeMatrixDevice,
    resolveMatrixContacts,
} from "@/app/lib/mikeApi";
import type { DevicesModalProps } from "./DevicesModal";
import type { IdentityChangeModalItem } from "./IdentityChangeModal";
import type {
    ChatRoomActions,
    ChatSessionGateState,
    GateErrorCode,
    MemberIdentityStatus,
} from "./types";

export interface UseLiveChatGateOptions {
    readonly enabled: boolean;
    readonly appUserId: string | null;
    readonly createSession: () => ChatSession;
    readonly onNavigateLogin: () => void;
    readonly onChatOff?: () => void;
}

export interface LiveChatGateResult {
    readonly gate: ChatSessionGateState;
    readonly chatOff: boolean;
    readonly verificationModal: {
        readonly open: boolean;
        readonly view: VerificationView;
        readonly otherDisplayName: string | null;
        readonly busy: boolean;
        readonly error: string | null;
        readonly verificationMayNeedRestart: boolean;
        readonly onClose: () => void;
        readonly onAcceptRequest: (flowId: string) => Promise<void>;
        readonly onDeclineRequest: (flowId: string) => Promise<void>;
        readonly onStartComparison: (flowId: string) => Promise<void>;
        readonly onAcceptComparison: (flowId: string) => Promise<void>;
        readonly onConfirmMatch: (flowId: string) => Promise<void>;
        readonly onRejectMismatch: (flowId: string) => Promise<void>;
        readonly onCancel: (flowId: string) => Promise<void>;
        readonly onRestart: () => Promise<void>;
    };
    readonly devicesModal: Omit<DevicesModalProps, "onSignInAgain"> & {
        readonly onSignInAgain: () => void;
    };
    readonly identityChangeModal: {
        readonly open: boolean;
        readonly items: readonly IdentityChangeModalItem[];
        readonly acceptingUserId: string | null;
        readonly onClose: () => void;
        readonly onAccept: (userId: string) => Promise<void>;
        readonly onAcceptAndVerifyAgain: (userId: string) => Promise<void>;
    };
    readonly helpModal: {
        readonly open: boolean;
        readonly onClose: () => void;
    };
}

interface ScopedVerificationState {
    readonly scope: string | null;
    readonly open: boolean;
    readonly view: VerificationView;
    readonly incoming: VerificationView | null;
    readonly busy: boolean;
    readonly error: string | null;
    readonly targetDisplayName: string | null;
    readonly mayNeedRestart: boolean | null;
}

const EMPTY_VERIFICATION_STATE: ScopedVerificationState = {
    scope: null,
    open: false,
    view: IDLE_VERIFICATION_VIEW,
    incoming: null,
    busy: false,
    error: null,
    targetDisplayName: null,
    mayNeedRestart: null,
};

interface ScopedDevicesState {
    readonly scope: string | null;
    readonly open: boolean;
    readonly loading: boolean;
    readonly thisDevice: ManagedDevice | null;
    readonly otherDevices: readonly ManagedDevice[];
    readonly error: string | null;
    readonly errorReason: DeviceActionFailureReason | null;
    readonly prekeyAttention: boolean;
    readonly removingDeviceId: string | null;
    readonly removingAll: boolean;
    readonly loaded: boolean;
}

const EMPTY_DEVICES_STATE: ScopedDevicesState = {
    scope: null,
    open: false,
    loading: false,
    thisDevice: null,
    otherDevices: [],
    error: null,
    errorReason: null,
    prekeyAttention: false,
    removingDeviceId: null,
    removingAll: false,
    loaded: false,
};

interface ScopedIdentityState {
    readonly scope: string | null;
    readonly map: Readonly<Record<string, IdentityState>>;
    readonly roomsVersion: number;
    readonly modalOpen: boolean;
    readonly items: readonly IdentityChangeModalItem[];
    readonly acceptingUserId: string | null;
}

const EMPTY_IDENTITY_STATE: ScopedIdentityState = {
    scope: null,
    map: {},
    roomsVersion: 0,
    modalOpen: false,
    items: [],
    acceptingUserId: null,
};

function unsupportedReason(missing: readonly MissingFeature[]): string {
    if (missing.includes("web-locks")) {
        return "This browser does not support Web Locks (for example, some private browsing modes or older browsers).";
    }
    if (missing.includes("indexeddb")) {
        return "Local encrypted storage (IndexedDB) is unavailable in this browser.";
    }
    if (missing.includes("web-crypto")) {
        return "Browser cryptography APIs are unavailable in this context.";
    }
    if (missing.includes("workers")) {
        return "Web Workers are unavailable in this browser.";
    }
    return "Cross-tab messaging (BroadcastChannel) is unavailable in this browser.";
}

function startingMessage(
    step: "checking" | "signing-in" | "opening" | "setting-up" | "resetting",
): string {
    switch (step) {
        case "checking":
            return "Checking browser support…";
        case "signing-in":
            return "Signing in to encrypted chat…";
        case "opening":
            return "Opening encrypted chat store…";
        case "setting-up":
            return "Setting up encrypted chat…";
        case "resetting":
            return "Preparing encrypted chat on this browser…";
    }
}

function mapNoticeToErrorCode(notice: string): GateErrorCode {
    switch (notice) {
        case "cannot-open":
            return "wrong-passphrase";
        case "reset-incomplete":
            return "store-incomplete";
        case "storage-unavailable":
            return "store-unavailable";
        case "data-cleared":
            return "store-deleted";
        case "stopped":
            return "sync-stopped";
        case "cannot-reach":
            return "bridge-unavailable";
        case "account-unavailable":
            return "account-unavailable";
        case "sign-out-incomplete":
            return "sign-out-incomplete";
        default:
            return "unknown";
    }
}

function elsewhereMessage(notice: string): string | undefined {
    switch (notice) {
        case "open-elsewhere-stuck":
            return "Chat is still running in another tab: switch to it or close it, then try again.";
        case "declined-elsewhere":
            return "The other tab kept the chat.";
        case "closed-here":
            return "Chat isn't open anywhere right now.";
        default:
            return undefined;
    }
}

function toMemberIdentityStatus(state: IdentityState | undefined): MemberIdentityStatus {
    if (!state) return "unverified";
    if (state.kind === "verified") return "verified";
    if (state.kind === "own") return state.verified ? "verified" : "unverified";
    if (state.kind === "changed") return "changed";
    return "unverified";
}

function hasNoOtherApprovedDevice(
    hasLoaded: boolean,
    otherDevices: readonly ManagedDevice[],
): boolean {
    if (!hasLoaded) return false;
    if (otherDevices.length === 0) return true;
    const knowsCryptoStatus = otherDevices.some((d) => d.signedByOwner !== null);
    if (!knowsCryptoStatus) return false;
    return !otherDevices.some(
        (d) => d.signedByOwner === true || d.verified === true,
    );
}

export function useLiveChatGate({
    enabled,
    appUserId,
    createSession,
    onNavigateLogin,
    onChatOff,
}: UseLiveChatGateOptions): LiveChatGateResult {
    const { snapshot, actions, session } = useChatSession({
        enabled,
        appUserId,
        createSession,
    });

    const phase = snapshot.state.phase;
    const inSession = phase === "locked" || phase === "ready";
    const activeClient = inSession ? snapshot.state.client : null;
    const identity = inSession ? session?.identity() ?? null : null;
    const ownUserId = identity?.userId ?? null;
    const ownDeviceId = identity?.deviceId ?? null;
    const sessionScope =
        inSession && ownUserId && ownDeviceId
            ? `${ownUserId}:${ownDeviceId}`
            : null;

    const [dismissedNoticeKeys, setDismissedNoticeKeys] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const [rawVerification, setRawVerification] = useState<ScopedVerificationState>(
        EMPTY_VERIFICATION_STATE,
    );
    const [rawDevices, setRawDevices] = useState<ScopedDevicesState>(
        EMPTY_DEVICES_STATE,
    );
    const [rawIdentity, setRawIdentity] = useState<ScopedIdentityState>(
        EMPTY_IDENTITY_STATE,
    );
    const [helpModalScope, setHelpModalScope] = useState<string | null>(null);

    const verificationState =
        sessionScope !== null && rawVerification.scope === sessionScope
            ? rawVerification
            : EMPTY_VERIFICATION_STATE;
    const devicesState =
        sessionScope !== null && rawDevices.scope === sessionScope
            ? rawDevices
            : EMPTY_DEVICES_STATE;
    const identityState =
        sessionScope !== null && rawIdentity.scope === sessionScope
            ? rawIdentity
            : EMPTY_IDENTITY_STATE;
    const helpModalOpen = sessionScope !== null && helpModalScope === sessionScope;

    const updateVerification = useCallback(
        (
            updater: (prev: ScopedVerificationState) => ScopedVerificationState,
        ) => {
            if (!sessionScope) return;
            setRawVerification((prev) => {
                const base =
                    prev.scope === sessionScope
                        ? prev
                        : { ...EMPTY_VERIFICATION_STATE, scope: sessionScope };
                return updater(base);
            });
        },
        [sessionScope],
    );

    const updateDevices = useCallback(
        (updater: (prev: ScopedDevicesState) => ScopedDevicesState) => {
            if (!sessionScope) return;
            setRawDevices((prev) => {
                const base =
                    prev.scope === sessionScope
                        ? prev
                        : { ...EMPTY_DEVICES_STATE, scope: sessionScope };
                return updater(base);
            });
        },
        [sessionScope],
    );

    const updateIdentity = useCallback(
        (updater: (prev: ScopedIdentityState) => ScopedIdentityState) => {
            if (!sessionScope) return;
            setRawIdentity((prev) => {
                const base =
                    prev.scope === sessionScope
                        ? prev
                        : { ...EMPTY_IDENTITY_STATE, scope: sessionScope };
                return updater(base);
            });
        },
        [sessionScope],
    );

    const verificationViewRef = useRef<VerificationView>(verificationState.view);
    const verificationModalOpenRef = useRef<boolean>(verificationState.open);
    const devicesModalOpenRef = useRef<boolean>(devicesState.open);
    const phaseRef = useRef(phase);
    const fetchedIdentityUsersRef = useRef<Set<string>>(new Set());
    const devicesEpochRef = useRef(0);
    const identityModalEpochRef = useRef(0);

    useEffect(() => {
        verificationViewRef.current = verificationState.view;
    }, [verificationState.view]);

    useEffect(() => {
        verificationModalOpenRef.current = verificationState.open;
    }, [verificationState.open]);

    useEffect(() => {
        devicesModalOpenRef.current = devicesState.open;
    }, [devicesState.open]);

    useEffect(() => {
        phaseRef.current = phase;
    }, [phase]);

    useEffect(() => {
        if (phase === "chat-off") {
            onChatOff?.();
        }
    }, [phase, onChatOff]);

    const trustActions = useMemo(() => {
        if (!session || !ownUserId) return null;
        return createTrustActions({
            crypto: () => session.cryptoPort(),
            ownUserId,
            ownDeviceId,
            listMatrixDevices: () => {
                const ms = session.matrixSession();
                if (!ms) return Promise.resolve(failure("not-signed-in", false));
                return fetchMatrixDevices(ms as MatrixSession);
            },
            listBridgeDevices: () => listMatrixDevices(),
            removeBridgeDevice: (deviceId) => removeMatrixDevice(deviceId),
            removeAllBridgeDevices: () => removeAllMatrixDevices(),
        });
    }, [session, ownUserId, ownDeviceId]);

    const roomActions = useMemo<ChatRoomActions | undefined>(() => {
        if (snapshot.state.phase !== "ready" || !session) return undefined;
        const ms = session.matrixSession();
        if (!ms) return undefined;
        const base = createRoomActions({
            session: ms as MatrixSession,
            client: snapshot.state.client,
        });
        return {
            ...base,
            listOrganizations: () => listOrgs(),
            resolveContacts: (req, signal) => resolveMatrixContacts(req, signal),
        };
    }, [snapshot.state, session]);

    const lookupMemberDisplayName = useCallback(
        (userId: string | null): string | null => {
            if (!userId || !activeClient) return null;
            for (const r of activeClient.rooms()) {
                const match = activeClient
                    .members(r.roomId)
                    .find((m) => m.userId === userId);
                if (match?.displayName) return match.displayName;
            }
            return null;
        },
        [activeClient],
    );

    const refreshUserIdentity = useCallback(
        async (userId: string) => {
            const port = session?.cryptoPort();
            if (!port) return;
            const res = await port.identityState(userId);
            if (!res.ok) return;
            updateIdentity((prev) => ({
                ...prev,
                map: { ...prev.map, [userId]: res.value },
            }));
        },
        [session, updateIdentity],
    );

    const applyDeviceFetch = useCallback(
        async (showLoading: boolean) => {
            if (!trustActions) return;
            const epoch = ++devicesEpochRef.current;
            if (showLoading) {
                updateDevices((prev) => ({
                    ...prev,
                    loading: true,
                    error: null,
                    errorReason: null,
                }));
            }
            const [devRes, prekeyRes] = await Promise.all([
                trustActions.loadDevices(),
                trustActions.loadPrekeyHealth(),
            ]);
            if (epoch !== devicesEpochRef.current) return;
            updateDevices((prev) => ({
                ...prev,
                loading: false,
                ...(devRes.ok
                    ? {
                          thisDevice: devRes.thisDevice,
                          otherDevices: devRes.otherDevices,
                          error: devRes.partialWarning,
                          errorReason: null,
                          loaded: true,
                      }
                    : {
                          error: devRes.message,
                          errorReason: devRes.reason,
                      }),
                ...(prekeyRes.ok
                    ? { prekeyAttention: prekeyRes.value.attentionRequired }
                    : {}),
            }));
        },
        [trustActions, updateDevices],
    );

    // Check device list once when entering approve-this-browser lock so we know
    // whether any other approved device exists (`verify-this-device` vs `no-other-device`).
    const lockReason =
        snapshot.state.phase === "locked" ? snapshot.state.reason : null;
    useEffect(() => {
        if (
            phase !== "locked" ||
            lockReason !== "approve-this-browser" ||
            !trustActions ||
            !sessionScope ||
            devicesState.loaded
        ) {
            return;
        }
        let cancelled = false;
        const epoch = ++devicesEpochRef.current;
        void Promise.all([
            trustActions.loadDevices(),
            trustActions.loadPrekeyHealth(),
        ]).then(([devRes, prekeyRes]) => {
            if (cancelled || epoch !== devicesEpochRef.current) return;
            updateDevices((prev) => ({
                ...prev,
                loading: false,
                ...(devRes.ok
                    ? {
                          thisDevice: devRes.thisDevice,
                          otherDevices: devRes.otherDevices,
                          error: devRes.partialWarning,
                          errorReason: null,
                          loaded: true,
                      }
                    : {
                          error: devRes.message,
                          errorReason: devRes.reason,
                      }),
                ...(prekeyRes.ok
                    ? { prekeyAttention: prekeyRes.value.attentionRequired }
                    : {}),
            }));
        });
        return () => {
            cancelled = true;
        };
    }, [
        phase,
        lockReason,
        trustActions,
        sessionScope,
        devicesState.loaded,
        updateDevices,
    ]);

    // Sync identity states for joined room members, verifications, and live crypto events.
    useEffect(() => {
        if (!activeClient || !session || !trustActions || !sessionScope) return;
        let cancelled = false;
        fetchedIdentityUsersRef.current.clear();

        const syncRoomIdentities = () => {
            const port = session.cryptoPort();
            if (!port) return;
            const missing: string[] = [];
            for (const room of activeClient.rooms()) {
                if (room.membership !== "join") continue;
                for (const member of activeClient.members(room.roomId)) {
                    if (member.membership !== "join") continue;
                    if (!fetchedIdentityUsersRef.current.has(member.userId)) {
                        fetchedIdentityUsersRef.current.add(member.userId);
                        missing.push(member.userId);
                    }
                }
            }
            if (missing.length === 0) return;
            void Promise.all(
                missing.map(async (uid) => {
                    const res = await port.identityState(uid);
                    return res.ok ? ([uid, res.value] as const) : null;
                }),
            ).then((results) => {
                if (cancelled) return;
                const patch: Record<string, IdentityState> = {};
                for (const entry of results) {
                    if (entry) patch[entry[0]] = entry[1];
                }
                if (Object.keys(patch).length > 0) {
                    updateIdentity((prev) => ({
                        ...prev,
                        map: { ...prev.map, ...patch },
                    }));
                }
            });
        };

        const handleVerificationState = async (state: VerificationState) => {
            if (cancelled) return;
            if (state.phase === "incoming") {
                const view = reduceVerificationState(state);
                updateVerification((prev) => {
                    const autoOpen =
                        phaseRef.current === "ready" &&
                        !verificationModalOpenRef.current;
                    return {
                        ...prev,
                        incoming: view,
                        ...(autoOpen
                            ? {
                                  open: true,
                                  view,
                                  error: null,
                                  targetDisplayName: view.ownDevice
                                      ? null
                                      : lookupMemberDisplayName(view.otherUserId),
                              }
                            : {}),
                    };
                });
                return;
            }

            const synced = await trustActions.syncVerificationEvent(state, {
                currentView: verificationViewRef.current,
            });
            if (cancelled) return;
            if (!synced.ok) {
                updateVerification((prev) => ({ ...prev, error: synced.message }));
                return;
            }
            const nextView = synced.value;
            updateVerification((prev) => ({
                ...prev,
                view: nextView,
                incoming:
                    prev.incoming?.flowId === nextView.flowId &&
                    nextView.phase !== "incoming"
                        ? null
                        : prev.incoming,
            }));
            if (nextView.phase === "done") {
                if (!nextView.ownDevice && nextView.otherUserId) {
                    void refreshUserIdentity(nextView.otherUserId);
                } else if (nextView.ownDevice && devicesModalOpenRef.current) {
                    void applyDeviceFetch(false);
                }
            }
        };

        syncRoomIdentities();

        void trustActions.listVerifications().then((res) => {
            if (cancelled || !res.ok) return;
            const active = res.value.find(
                (v) =>
                    v.phase !== "idle" &&
                    v.phase !== "done" &&
                    v.phase !== "cancelled" &&
                    v.phase !== "incoming",
            );
            const incoming = res.value.find((v) => v.phase === "incoming") ?? null;
            if (active || incoming) {
                updateVerification((prev) => ({
                    ...prev,
                    view:
                        active && prev.view.flowId === null ? active : prev.view,
                    incoming: incoming ?? prev.incoming,
                }));
            }
        });

        void trustActions.loadPrekeyHealth().then((res) => {
            if (!cancelled && res.ok) {
                updateDevices((prev) => ({
                    ...prev,
                    prekeyAttention: res.value.attentionRequired,
                }));
            }
        });

        const unsubscribe = activeClient.subscribe((event: ChatEvent) => {
            if (cancelled) return;
            if (event.type === "rooms" || event.type === "timeline") {
                updateIdentity((prev) => ({
                    ...prev,
                    roomsVersion: prev.roomsVersion + 1,
                }));
                if (event.type === "rooms") syncRoomIdentities();
            } else if (event.type === "status") {
                updateVerification((prev) => ({
                    ...prev,
                    mayNeedRestart: event.status.verificationMayNeedRestart,
                }));
            } else if (event.type === "crypto-events") {
                for (const ce of event.events) {
                    if (ce.type === "verification") {
                        void handleVerificationState(ce.state);
                    } else if (ce.type === "identity-changed") {
                        updateIdentity((prev) => ({
                            ...prev,
                            map: { ...prev.map, [ce.userId]: ce.state },
                        }));
                    } else if (ce.type === "prekey-health") {
                        updateDevices((prev) => ({
                            ...prev,
                            prekeyAttention: ce.health.problems.length > 0,
                        }));
                    } else if (ce.type === "prekeys-retired") {
                        void trustActions.loadPrekeyHealth().then((res) => {
                            if (!cancelled && res.ok) {
                                updateDevices((prev) => ({
                                    ...prev,
                                    prekeyAttention: res.value.attentionRequired,
                                }));
                            }
                        });
                    }
                }
            }
        });

        return () => {
            cancelled = true;
            unsubscribe();
        };
    }, [
        activeClient,
        session,
        trustActions,
        sessionScope,
        lookupMemberDisplayName,
        refreshUserIdentity,
        applyDeviceFetch,
        updateIdentity,
        updateVerification,
        updateDevices,
    ]);

    const { map: identityMap, roomsVersion: identityRoomsVersion } = identityState;
    const {
        memberIdentity,
        identityChangedUsers,
        identityChangedVerifiedUsers,
    } = useMemo(() => {
        void identityRoomsVersion;
        const memberMap: Record<string, MemberIdentityStatus> = {};
        for (const [uid, st] of Object.entries(identityMap)) {
            memberMap[uid] = toMemberIdentityStatus(st);
        }

        const changedByRoom: Record<string, string[]> = {};
        const verifiedChangedSet = new Set<string>();
        if (activeClient) {
            for (const room of activeClient.rooms()) {
                if (room.membership !== "join") continue;
                const changed = new Set<string>();
                for (const member of activeClient.members(room.roomId)) {
                    if (member.membership !== "join" || member.userId === ownUserId) {
                        continue;
                    }
                    const st = identityMap[member.userId];
                    if (st?.kind === "changed") {
                        changed.add(member.userId);
                        if (st.was === "verified") {
                            verifiedChangedSet.add(member.userId);
                        }
                    }
                }
                const timeline = activeClient.timeline(room.roomId);
                for (const entry of timeline?.entries ?? []) {
                    if (
                        entry.state.s === "failed" &&
                        entry.state.failure.code === "identity-needs-acknowledgement"
                    ) {
                        for (const uid of entry.state.failure.users) {
                            changed.add(uid);
                            const st = identityMap[uid];
                            if (st?.kind === "changed" && st.was === "verified") {
                                verifiedChangedSet.add(uid);
                            }
                        }
                    }
                }
                if (changed.size > 0) {
                    changedByRoom[room.roomId] = [...changed];
                }
            }
        }

        return {
            memberIdentity: memberMap,
            identityChangedUsers: changedByRoom,
            identityChangedVerifiedUsers: [...verifiedChangedSet],
        };
    }, [activeClient, identityMap, identityRoomsVersion, ownUserId]);

    const startVerificationFlow = useCallback(
        async (userId: string, deviceId: string | null, displayName: string | null) => {
            if (!trustActions) return;
            updateDevices((prev) => ({ ...prev, open: false }));
            updateVerification((prev) => ({
                ...prev,
                open: true,
                targetDisplayName: displayName,
                error: null,
                busy: true,
            }));
            const res = await trustActions.startVerification(userId, deviceId);
            if (!res.ok) {
                updateVerification((prev) => ({
                    ...prev,
                    busy: false,
                    error: res.message,
                }));
                return;
            }
            updateVerification((prev) => ({
                ...prev,
                busy: false,
                view: res.value,
                incoming:
                    prev.incoming?.flowId === res.value.flowId
                        ? null
                        : prev.incoming,
            }));
        },
        [trustActions, updateDevices, updateVerification],
    );

    const runVerificationModalStep = useCallback(
        async (
            op: () => ReturnType<NonNullable<typeof trustActions>["acceptVerification"]>,
            options?: { readonly closeOnCancel?: boolean },
        ) => {
            updateVerification((prev) => ({ ...prev, error: null, busy: true }));
            const res = await op();
            if (!res.ok) {
                updateVerification((prev) => ({
                    ...prev,
                    busy: false,
                    error: res.message,
                }));
                return;
            }
            updateVerification((prev) => ({
                ...prev,
                busy: false,
                view: res.value,
                incoming:
                    prev.incoming?.flowId === res.value.flowId
                        ? null
                        : prev.incoming,
                open:
                    options?.closeOnCancel && res.value.phase === "cancelled"
                        ? false
                        : prev.open,
            }));
            if (res.value.phase === "done") {
                if (!res.value.ownDevice && res.value.otherUserId) {
                    void refreshUserIdentity(res.value.otherUserId);
                } else if (res.value.ownDevice && devicesModalOpenRef.current) {
                    void applyDeviceFetch(false);
                }
            }
        },
        [updateVerification, refreshUserIdentity, applyDeviceFetch],
    );

    const openDevicesModal = useCallback(() => {
        updateDevices((prev) => ({ ...prev, open: true }));
        void applyDeviceFetch(true);
    }, [updateDevices, applyDeviceFetch]);

    const handleRemoveDevice = useCallback(
        async (deviceId: string) => {
            if (!trustActions) return;
            updateDevices((prev) => ({ ...prev, removingDeviceId: deviceId }));
            const res = await trustActions.removeDevice(deviceId);
            if (!res.ok) {
                updateDevices((prev) => ({
                    ...prev,
                    removingDeviceId: null,
                    error: res.message,
                    errorReason: res.reason,
                }));
                return;
            }
            updateDevices((prev) => ({ ...prev, removingDeviceId: null }));
            await applyDeviceFetch(false);
        },
        [trustActions, updateDevices, applyDeviceFetch],
    );

    const handleRemoveAllDevices = useCallback(async () => {
        if (!trustActions) return;
        updateDevices((prev) => ({ ...prev, removingAll: true }));
        const res = await trustActions.removeAllDevices();
        if (!res.ok) {
            updateDevices((prev) => ({
                ...prev,
                removingAll: false,
                error: res.message,
                errorReason: res.reason,
            }));
            return;
        }
        updateDevices((prev) => ({ ...prev, removingAll: false, open: false }));
        actions.signOut();
    }, [trustActions, updateDevices, actions]);

    const openIdentityChangeModal = useCallback(
        async (_roomId: string, userIds: readonly string[]) => {
            if (!trustActions) return;
            const unique = [...new Set(userIds)];
            const epoch = ++identityModalEpochRef.current;
            updateIdentity((prev) => ({
                ...prev,
                modalOpen: true,
                items: unique.map((uid) => ({
                    userId: uid,
                    displayName: lookupMemberDisplayName(uid),
                    loading: true,
                    detail: null,
                })),
            }));

            const loaded = await Promise.all(
                unique.map(async (uid) => {
                    const res = await trustActions.loadIdentityChange(uid);
                    return {
                        userId: uid,
                        displayName: lookupMemberDisplayName(uid),
                        loading: false,
                        detail: res.ok ? res.value : null,
                        error: res.ok ? null : res.message,
                    } satisfies IdentityChangeModalItem;
                }),
            );
            if (epoch !== identityModalEpochRef.current) return;
            updateIdentity((prev) => ({ ...prev, items: loaded }));
        },
        [trustActions, lookupMemberDisplayName, updateIdentity],
    );

    const retryFailedIdentitySends = useCallback(
        (userId: string) => {
            if (!activeClient) return;
            for (const room of activeClient.rooms()) {
                if (room.membership !== "join") continue;
                const timeline = activeClient.timeline(room.roomId);
                for (const entry of timeline?.entries ?? []) {
                    if (
                        entry.state.s === "failed" &&
                        entry.state.failure.code === "identity-needs-acknowledgement" &&
                        entry.state.failure.users.includes(userId)
                    ) {
                        activeClient.retrySend(room.roomId, entry.key);
                    }
                }
            }
        },
        [activeClient],
    );

    const acknowledgeIdentityUser = useCallback(
        async (userId: string, verifyAfter: boolean) => {
            if (!trustActions) return;
            updateIdentity((prev) => ({ ...prev, acceptingUserId: userId }));
            const res = await trustActions.acknowledgeIdentityChange(userId);
            if (!res.ok) {
                updateIdentity((prev) => ({
                    ...prev,
                    acceptingUserId: null,
                    items: prev.items.map((item) =>
                        item.userId === userId
                            ? { ...item, error: res.message }
                            : item,
                    ),
                }));
                return;
            }
            await refreshUserIdentity(userId);
            retryFailedIdentitySends(userId);
            updateIdentity((prev) => {
                const nextItems = prev.items.filter(
                    (item) => item.userId !== userId,
                );
                return {
                    ...prev,
                    acceptingUserId: null,
                    items: nextItems,
                    modalOpen: verifyAfter || nextItems.length === 0 ? false : prev.modalOpen,
                };
            });
            if (verifyAfter) {
                await startVerificationFlow(
                    userId,
                    null,
                    lookupMemberDisplayName(userId),
                );
            }
        },
        [
            trustActions,
            updateIdentity,
            refreshUserIdentity,
            retryFailedIdentitySends,
            startVerificationFlow,
            lookupMemberDisplayName,
        ],
    );

    const gate: ChatSessionGateState = useMemo(() => {
        const s = snapshot.state;
        switch (s.phase) {
            case "idle":
                return { status: "loading", message: "Starting encrypted chat…" };
            case "chat-off":
                return { status: "loading" };
            case "starting":
                return { status: "loading", message: startingMessage(s.step) };
            case "signing-out":
                return { status: "loading", message: "Signing out of chat…" };
            case "signed-out":
                return { status: "signed-out", onStart: actions.start };
            case "unsupported":
                return {
                    status: "unsupported-browser",
                    reason: unsupportedReason(s.missing),
                };
            case "elsewhere":
                return {
                    status: "open-elsewhere",
                    message: elsewhereMessage(s.notice),
                    onTakeOver: actions.useHere,
                };
            case "other-account":
                return {
                    status: "locked",
                    reason: "other-user-store",
                    onClearOtherStore: actions.removeOtherAccountData,
                };
            case "expired":
                return {
                    status: "locked",
                    reason: "session-expired",
                    onRetry: onNavigateLogin,
                };
            case "ended":
                return {
                    status: "error",
                    code: "device-removed",
                    onRetry: actions.start,
                };
            case "failed":
                return {
                    status: "error",
                    code: mapNoticeToErrorCode(s.notice),
                    onRetry:
                        s.notice === "sign-out-incomplete"
                            ? actions.signOut
                            : s.retryable
                              ? actions.retry
                              : undefined,
                };
            case "locked": {
                if (s.reason === "setup-failed") {
                    return {
                        status: "locked",
                        reason: "bootstrap-failed",
                        onRetry: actions.retry,
                        onShowDevices: openDevicesModal,
                    };
                }
                if (s.reason === "finishing-setup") {
                    return {
                        status: "locked",
                        reason: "waiting-for-secrets",
                        onShowDevices: openDevicesModal,
                    };
                }
                const noOther = hasNoOtherApprovedDevice(
                    devicesState.loaded,
                    devicesState.otherDevices,
                );
                if (noOther) {
                    return {
                        status: "locked",
                        reason: "no-other-device",
                        onShowDevices: openDevicesModal,
                    };
                }
                const v = verificationState.view;
                const incoming = verificationState.incoming;
                const activeOwnFlow =
                    v.flowId !== null &&
                    v.ownDevice &&
                    (v.phase === "ready" ||
                        v.phase === "showing-emojis" ||
                        v.phase === "waiting-confirm");
                return {
                    status: "locked",
                    reason: "verify-this-device",
                    verificationWaiting: v.ownDevice && v.phase === "requested",
                    onStartVerification: ownUserId
                        ? () => void startVerificationFlow(ownUserId, null, null)
                        : undefined,
                    onAcceptIncomingVerification: incoming
                        ? () => {
                              const fid = incoming.flowId;
                              if (!fid || !trustActions) return;
                              updateVerification((prev) => ({
                                  ...prev,
                                  open: true,
                                  view: incoming,
                                  targetDisplayName: null,
                              }));
                              void runVerificationModalStep(() =>
                                  trustActions.acceptVerification(fid),
                              );
                          }
                        : undefined,
                    onOpenVerification: activeOwnFlow
                        ? () =>
                              updateVerification((prev) => ({
                                  ...prev,
                                  open: true,
                              }))
                        : undefined,
                    onShowDevices: openDevicesModal,
                };
            }
            case "ready": {
                const resolvedUserId = ownUserId ?? "";
                const showNewDevice =
                    s.newDevice &&
                    sessionScope !== null &&
                    !dismissedNoticeKeys.has(sessionScope);
                return {
                    status: "ready",
                    ownUserId: resolvedUserId,
                    client: s.client,
                    newDeviceNotice: showNewDevice,
                    onDismissNewDeviceNotice: sessionScope
                        ? () =>
                              setDismissedNoticeKeys((prev) => {
                                  const next = new Set(prev);
                                  next.add(sessionScope);
                                  return next;
                              })
                        : undefined,
                    identityChangedUsers,
                    identityChangedVerifiedUsers,
                    memberIdentity,
                    onAcceptIdentityChange: (roomId, users) =>
                        void openIdentityChangeModal(roomId, users),
                    onShowIdentityDetails: (roomId, users) =>
                        void openIdentityChangeModal(roomId, users),
                    onVerifyMember: (userId) =>
                        void startVerificationFlow(
                            userId,
                            null,
                            lookupMemberDisplayName(userId),
                        ),
                    roomActions,
                    onShowDevices: openDevicesModal,
                    onShowHelp: () => setHelpModalScope(sessionScope),
                };
            }
        }
    }, [
        snapshot.state,
        actions,
        onNavigateLogin,
        openDevicesModal,
        devicesState.loaded,
        devicesState.otherDevices,
        verificationState.view,
        verificationState.incoming,
        ownUserId,
        startVerificationFlow,
        trustActions,
        updateVerification,
        runVerificationModalStep,
        sessionScope,
        dismissedNoticeKeys,
        identityChangedUsers,
        identityChangedVerifiedUsers,
        memberIdentity,
        openIdentityChangeModal,
        lookupMemberDisplayName,
        roomActions,
    ]);

    const effectiveMayNeedRestart =
        verificationState.mayNeedRestart ??
        (activeClient ? activeClient.status().verificationMayNeedRestart : false);

    return {
        gate,
        chatOff: phase === "chat-off",
        verificationModal: {
            open: inSession && verificationState.open,
            view: verificationState.view,
            otherDisplayName: verificationState.targetDisplayName,
            busy: verificationState.busy,
            error: verificationState.error,
            verificationMayNeedRestart: effectiveMayNeedRestart,
            onClose: () =>
                updateVerification((prev) => ({ ...prev, open: false })),
            onAcceptRequest: (flowId) =>
                trustActions
                    ? runVerificationModalStep(() =>
                          trustActions.acceptVerification(flowId),
                      )
                    : Promise.resolve(),
            onDeclineRequest: (flowId) =>
                trustActions
                    ? runVerificationModalStep(
                          () => trustActions.cancelVerification(flowId),
                          { closeOnCancel: true },
                      )
                    : Promise.resolve(),
            onStartComparison: (flowId) =>
                trustActions
                    ? runVerificationModalStep(() => trustActions.startSas(flowId))
                    : Promise.resolve(),
            onAcceptComparison: (flowId) =>
                trustActions
                    ? runVerificationModalStep(() => trustActions.acceptSas(flowId))
                    : Promise.resolve(),
            onConfirmMatch: (flowId) =>
                trustActions
                    ? runVerificationModalStep(() => trustActions.confirmSas(flowId))
                    : Promise.resolve(),
            onRejectMismatch: (flowId) =>
                trustActions
                    ? runVerificationModalStep(() => trustActions.rejectSas(flowId))
                    : Promise.resolve(),
            onCancel: (flowId) =>
                trustActions
                    ? runVerificationModalStep(() =>
                          trustActions.cancelVerification(flowId),
                      )
                    : Promise.resolve(),
            onRestart: () => {
                const targetUser = verificationState.view.otherUserId ?? ownUserId;
                if (!targetUser) return Promise.resolve();
                return startVerificationFlow(
                    targetUser,
                    verificationState.view.otherDeviceId,
                    verificationState.targetDisplayName,
                );
            },
        },
        devicesModal: {
            open: inSession && devicesState.open,
            onClose: () => updateDevices((prev) => ({ ...prev, open: false })),
            loading: devicesState.loading,
            thisDevice: devicesState.thisDevice,
            otherDevices: devicesState.otherDevices,
            error: devicesState.error,
            errorReason: devicesState.errorReason,
            prekeyAttention: devicesState.prekeyAttention,
            removingDeviceId: devicesState.removingDeviceId,
            removingAll: devicesState.removingAll,
            onRefresh: () => void applyDeviceFetch(true),
            onRemoveDevice: handleRemoveDevice,
            onRemoveAllDevices: handleRemoveAllDevices,
            onVerifyDevice: ownUserId
                ? (deviceId) => void startVerificationFlow(ownUserId, deviceId, null)
                : undefined,
            onSignInAgain: onNavigateLogin,
        },
        identityChangeModal: {
            open: inSession && identityState.modalOpen,
            items: identityState.items,
            acceptingUserId: identityState.acceptingUserId,
            onClose: () =>
                updateIdentity((prev) => ({ ...prev, modalOpen: false })),
            onAccept: (userId) => acknowledgeIdentityUser(userId, false),
            onAcceptAndVerifyAgain: (userId) =>
                acknowledgeIdentityUser(userId, true),
        },
        helpModal: {
            open: inSession && helpModalOpen,
            onClose: () => setHelpModalScope(null),
        },
    };
}
