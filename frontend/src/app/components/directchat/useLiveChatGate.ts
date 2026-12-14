"use client";

import type { SafetyBlockEntry } from "@mike/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChatSession } from "@/app/hooks/useChatSession";
import type {
    IdentityState,
    VerificationState,
} from "@/app/lib/chat/cryptoPortTypes";
import {
    addOwnAgentToRoom,
    removeOwnAgentFromRoom,
} from "@/app/lib/chat/agentActions";
import { isAgentUser } from "@/app/lib/chat/eventKinds";
import type { EmbedOriginConfig } from "@/app/lib/chat/embeds/originPolicy";
import {
    devices as fetchMatrixDevices,
    invite as inviteMatrixUser,
    setAgentGrant as setMatrixAgentGrant,
} from "@/app/lib/chat/matrix/api";
import { failure } from "@/app/lib/chat/matrix/result";
import type { MatrixSession } from "@/app/lib/chat/matrix/session";
import type { ChatEvent } from "@/app/lib/chat/model";
import { createRoomActions } from "@/app/lib/chat/roomActions";
import {
    mapSafetyError,
    syncIgnoredUserList,
} from "@/app/lib/chat/safetyActions";
import type { ChatSession } from "@/app/lib/chat/session/session";
import type { MissingFeature } from "@/app/lib/chat/session/types";
import {
    createTrustActions,
    IDLE_VERIFICATION_VIEW,
    reduceVerificationState,
    reduceVerificationView,
    type DeviceActionFailureReason,
    type ManagedDevice,
    type VerificationView,
} from "@/app/lib/chat/trustActions";
import {
    acceptChatTerms,
    createAgentThreadGrant,
    createSafetyBlock,
    deleteSafetyBlock,
    getChatTermsStatus,
    listAgentThreadGrants,
    listMatrixDevices,
    listOrgs,
    listSafetyBlocks,
    MikeApiError,
    removeAllMatrixDevices,
    removeMatrixDevice,
    resolveMatrixContacts,
    revokeAgentThreadGrant,
    submitSafetyReport,
} from "@/app/lib/mikeApi";
import type { DevicesModalProps } from "./DevicesModal";
import type { IdentityChangeModalItem } from "./IdentityChangeModal";
import type { TermsAcceptanceGateProps } from "./safety/TermsAcceptanceGate";
import type {
    ChatAgentActions,
    ChatRoomActions,
    ChatSafetyActions,
    ChatSessionGateState,
    ChatWorkspaceClient,
    GateErrorCode,
    MemberIdentityStatus,
    OwnAgentPrincipal,
} from "./types";

export interface UseLiveChatGateOptions {
    readonly enabled: boolean;
    readonly appUserId: string | null;
    readonly createSession: () => ChatSession;
    readonly onNavigateLogin: () => void;
    readonly onChatOff?: () => void;
    readonly ownPrincipal?: OwnAgentPrincipal | null;
    readonly embedOriginConfig?: EmbedOriginConfig;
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
    readonly termsGate: TermsAcceptanceGateProps & {
        readonly accepted: boolean;
    };
}

interface ScopedVerificationState {
    readonly scope: string | null;
    readonly client: ChatWorkspaceClient | null;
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
    client: null,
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
    readonly client: ChatWorkspaceClient | null;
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
    client: null,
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
    readonly client: ChatWorkspaceClient | null;
    readonly map: Readonly<Record<string, IdentityState>>;
    readonly roomsVersion: number;
    readonly modalOpen: boolean;
    readonly items: readonly IdentityChangeModalItem[];
    readonly acceptingUserId: string | null;
}

const EMPTY_IDENTITY_STATE: ScopedIdentityState = {
    scope: null,
    client: null,
    map: {},
    roomsVersion: 0,
    modalOpen: false,
    items: [],
    acceptingUserId: null,
};

interface ScopedAgentAvailabilityState {
    readonly scope: string | null;
    readonly client: ChatWorkspaceClient | null;
    readonly status: "unknown" | "available" | "unavailable";
}

const EMPTY_AGENT_AVAILABILITY_STATE: ScopedAgentAvailabilityState = {
    scope: null,
    client: null,
    status: "unknown",
};

interface ScopedTermsState {
    readonly appUserId: string | null;
    readonly gen: number;
    readonly status: "idle" | "loading" | "accepted" | "required" | "error";
    readonly currentVersion: string | null;
    readonly submitting: boolean;
    readonly error: string | null;
}

const EMPTY_TERMS_STATE: ScopedTermsState = {
    appUserId: null,
    gen: -1,
    status: "idle",
    currentVersion: null,
    submitting: false,
    error: null,
};

interface ScopedBlocksState {
    readonly scope: string | null;
    readonly client: ChatWorkspaceClient | null;
    readonly status: "idle" | "loading" | "loaded" | "error";
    readonly blocks: readonly SafetyBlockEntry[];
    readonly error: string | null;
}

const EMPTY_BLOCKS_STATE: ScopedBlocksState = {
    scope: null,
    client: null,
    status: "idle",
    blocks: [],
    error: null,
};

function isAgentThreadsUnavailableError(err: unknown): boolean {
    return (
        err instanceof MikeApiError &&
        err.status === 404 &&
        (err.code === "agent_threads_unavailable" || err.code === null)
    );
}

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
    ownPrincipal = null,
    embedOriginConfig,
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

    const [sessionGen, setSessionGen] = useState(0);
    const sessionScope =
        inSession && ownUserId && ownDeviceId
            ? `${sessionGen}:${ownUserId}:${ownDeviceId}`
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
    const [rawAgentAvailability, setRawAgentAvailability] =
        useState<ScopedAgentAvailabilityState>(EMPTY_AGENT_AVAILABILITY_STATE);
    const [rawTerms, setRawTerms] =
        useState<ScopedTermsState>(EMPTY_TERMS_STATE);
    const [rawBlocks, setRawBlocks] =
        useState<ScopedBlocksState>(EMPTY_BLOCKS_STATE);
    const [helpModalScope, setHelpModalScope] = useState<{
        readonly scope: string;
        readonly client: ChatWorkspaceClient | null;
    } | null>(null);

    const verificationState =
        sessionScope !== null &&
        rawVerification.scope === sessionScope &&
        rawVerification.client === activeClient
            ? rawVerification
            : EMPTY_VERIFICATION_STATE;
    const devicesState =
        sessionScope !== null &&
        rawDevices.scope === sessionScope &&
        rawDevices.client === activeClient
            ? rawDevices
            : EMPTY_DEVICES_STATE;
    const identityState =
        sessionScope !== null &&
        rawIdentity.scope === sessionScope &&
        rawIdentity.client === activeClient
            ? rawIdentity
            : EMPTY_IDENTITY_STATE;
    const agentAvailability =
        sessionScope !== null &&
        rawAgentAvailability.scope === sessionScope &&
        rawAgentAvailability.client === activeClient
            ? rawAgentAvailability.status
            : "unknown";
    const termsActive = enabled && appUserId !== null && phase !== "chat-off";
    const termsState =
        termsActive &&
        rawTerms.appUserId === appUserId &&
        rawTerms.gen === sessionGen
            ? rawTerms
            : EMPTY_TERMS_STATE;
    const termsAccepted = termsState.status === "accepted";
    const blocksState =
        sessionScope !== null &&
        rawBlocks.scope === sessionScope &&
        rawBlocks.client === activeClient
            ? rawBlocks
            : EMPTY_BLOCKS_STATE;
    const helpModalOpen =
        sessionScope !== null &&
        helpModalScope !== null &&
        helpModalScope.scope === sessionScope &&
        helpModalScope.client === activeClient;

    const updateVerification = useCallback(
        (
            updater: (prev: ScopedVerificationState) => ScopedVerificationState,
        ) => {
            if (!sessionScope) return;
            setRawVerification((prev) => {
                const base =
                    prev.scope === sessionScope && prev.client === activeClient
                        ? prev
                        : {
                              ...EMPTY_VERIFICATION_STATE,
                              scope: sessionScope,
                              client: activeClient,
                          };
                return updater(base);
            });
        },
        [sessionScope, activeClient],
    );

    const updateDevices = useCallback(
        (updater: (prev: ScopedDevicesState) => ScopedDevicesState) => {
            if (!sessionScope) return;
            setRawDevices((prev) => {
                const base =
                    prev.scope === sessionScope && prev.client === activeClient
                        ? prev
                        : {
                              ...EMPTY_DEVICES_STATE,
                              scope: sessionScope,
                              client: activeClient,
                          };
                return updater(base);
            });
        },
        [sessionScope, activeClient],
    );

    const updateIdentity = useCallback(
        (updater: (prev: ScopedIdentityState) => ScopedIdentityState) => {
            if (!sessionScope) return;
            setRawIdentity((prev) => {
                const base =
                    prev.scope === sessionScope && prev.client === activeClient
                        ? prev
                        : {
                              ...EMPTY_IDENTITY_STATE,
                              scope: sessionScope,
                              client: activeClient,
                          };
                return updater(base);
            });
        },
        [sessionScope, activeClient],
    );

    const mountedRef = useRef(true);
    const sessionGenRef = useRef(0);
    const appUserIdRef = useRef(appUserId);
    const prevSessionKeyRef = useRef({
        inSession,
        activeClient,
        ownUserId,
        ownDeviceId,
        session,
    });
    const verificationViewRef = useRef<VerificationView>(IDLE_VERIFICATION_VIEW);
    const verificationModalOpenRef = useRef<boolean>(false);
    const devicesModalOpenRef = useRef<boolean>(false);
    const phaseRef = useRef(phase);
    const fetchedIdentityUsersRef = useRef<Set<string>>(new Set());
    const verificationQueueRef = useRef<Promise<void>>(Promise.resolve());
    const verificationRequestEpochRef = useRef(0);
    const devicesEpochRef = useRef(0);
    const identityModalEpochRef = useRef(0);
    const termsEpochRef = useRef(0);
    const termsAbortRef = useRef<AbortController | null>(null);
    const acceptingTermsRef = useRef(false);
    const blocksEpochRef = useRef(0);
    const blocksAbortRef = useRef<AbortController | null>(null);
    const blocksRef = useRef<readonly SafetyBlockEntry[]>([]);
    const acknowledgingUsersRef = useRef<Set<string>>(new Set());

    useEffect(() => {
        appUserIdRef.current = appUserId;
        acceptingTermsRef.current = false;
        termsAbortRef.current?.abort();
        termsEpochRef.current += 1;
    }, [appUserId]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            termsAbortRef.current?.abort();
            blocksAbortRef.current?.abort();
        };
    }, []);

    useEffect(() => {
        phaseRef.current = phase;
    }, [phase]);

    useEffect(() => {
        const prev = prevSessionKeyRef.current;
        const leftSession = prev.inSession && !inSession;
        const switchedClientOrIdentity =
            prev.activeClient !== activeClient ||
            prev.ownUserId !== ownUserId ||
            prev.ownDeviceId !== ownDeviceId ||
            prev.session !== session;

        if (!leftSession && !switchedClientOrIdentity) {
            return;
        }

        prevSessionKeyRef.current = {
            inSession,
            activeClient,
            ownUserId,
            ownDeviceId,
            session,
        };

        const shouldBump =
            leftSession || (prev.inSession && switchedClientOrIdentity);
        if (shouldBump) {
            const nextGen = sessionGenRef.current + 1;
            sessionGenRef.current = nextGen;
            setSessionGen(nextGen);
        }

        setRawVerification(EMPTY_VERIFICATION_STATE);
        setRawDevices(EMPTY_DEVICES_STATE);
        setRawIdentity(EMPTY_IDENTITY_STATE);
        setRawAgentAvailability(EMPTY_AGENT_AVAILABILITY_STATE);
        setRawBlocks(EMPTY_BLOCKS_STATE);
        blocksRef.current = [];
        setHelpModalScope(null);

        verificationViewRef.current = IDLE_VERIFICATION_VIEW;
        verificationModalOpenRef.current = false;
        devicesModalOpenRef.current = false;
        fetchedIdentityUsersRef.current.clear();
        verificationQueueRef.current = Promise.resolve();
        verificationRequestEpochRef.current += 1;
        devicesEpochRef.current += 1;
        identityModalEpochRef.current += 1;
        blocksEpochRef.current += 1;
        blocksAbortRef.current?.abort();
        if (shouldBump) {
            termsEpochRef.current += 1;
            termsAbortRef.current?.abort();
            acceptingTermsRef.current = false;
            setRawTerms(EMPTY_TERMS_STATE);
        }
        acknowledgingUsersRef.current.clear();
    }, [inSession, activeClient, ownUserId, ownDeviceId, session]);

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

    const loadTermsStatus = useCallback(async () => {
        if (!termsActive || !appUserId) return;
        const gen = sessionGenRef.current;
        if (sessionGen !== gen) return;
        const targetUserId = appUserId;
        termsAbortRef.current?.abort();
        const controller = new AbortController();
        termsAbortRef.current = controller;
        const epoch = ++termsEpochRef.current;

        setRawTerms({
            appUserId: targetUserId,
            gen,
            status: "loading",
            currentVersion: null,
            submitting: false,
            error: null,
        });

        try {
            const res = await getChatTermsStatus(controller.signal);
            if (
                controller.signal.aborted ||
                !mountedRef.current ||
                sessionGenRef.current !== gen ||
                appUserIdRef.current !== targetUserId ||
                termsEpochRef.current !== epoch
            ) {
                return;
            }
            setRawTerms({
                appUserId: targetUserId,
                gen,
                status: res.accepted ? "accepted" : "required",
                currentVersion: res.currentVersion,
                submitting: false,
                error: null,
            });
        } catch (err: unknown) {
            if (
                controller.signal.aborted ||
                !mountedRef.current ||
                sessionGenRef.current !== gen ||
                appUserIdRef.current !== targetUserId ||
                termsEpochRef.current !== epoch
            ) {
                return;
            }
            setRawTerms({
                appUserId: targetUserId,
                gen,
                status: "error",
                currentVersion: null,
                submitting: false,
                error: mapSafetyError(
                    err,
                    "Could not verify Terms of Use acceptance. Please try again.",
                ),
            });
        }
    }, [termsActive, appUserId, sessionGen]);

    useEffect(() => {
        if (!termsActive || termsState.status !== "idle") return;
        void loadTermsStatus();
    }, [termsActive, termsState.status, loadTermsStatus]);

    const handleAcceptTerms = useCallback(async () => {
        const version = termsState.currentVersion;
        if (!termsActive || !appUserId || !version || acceptingTermsRef.current) {
            return;
        }
        const gen = sessionGenRef.current;
        const targetUserId = appUserId;
        acceptingTermsRef.current = true;
        setRawTerms((prev) =>
            prev.appUserId === targetUserId && prev.gen === gen
                ? { ...prev, submitting: true, error: null }
                : prev,
        );
        try {
            const res = await acceptChatTerms({ termsVersion: version });
            if (
                !mountedRef.current ||
                sessionGenRef.current !== gen ||
                appUserIdRef.current !== targetUserId
            ) {
                return;
            }
            setRawTerms({
                appUserId: targetUserId,
                gen,
                status: res.accepted ? "accepted" : "required",
                currentVersion: res.currentVersion,
                submitting: false,
                error: null,
            });
        } catch (err: unknown) {
            if (
                !mountedRef.current ||
                sessionGenRef.current !== gen ||
                appUserIdRef.current !== targetUserId
            ) {
                return;
            }
            setRawTerms((prev) =>
                prev.appUserId === targetUserId && prev.gen === gen
                    ? {
                          ...prev,
                          submitting: false,
                          error: mapSafetyError(
                              err,
                              "Could not record Terms of Use acceptance. Please try again.",
                          ),
                      }
                    : prev,
            );
        } finally {
            acceptingTermsRef.current = false;
        }
    }, [termsActive, appUserId, termsState.currentVersion]);

    const loadSafetyBlocks = useCallback(
        async (signal?: AbortSignal) => {
            if (
                phase !== "ready" ||
                !termsAccepted ||
                !sessionScope ||
                !activeClient
            ) {
                return;
            }
            const gen = sessionGenRef.current;
            if (sessionGen !== gen) return;
            const scope = sessionScope;
            const client = activeClient;
            blocksAbortRef.current?.abort();
            const controller = new AbortController();
            blocksAbortRef.current = controller;
            const onCallerAbort = () => controller.abort();
            signal?.addEventListener("abort", onCallerAbort, { once: true });
            const epoch = ++blocksEpochRef.current;

            setRawBlocks((prev) => ({
                scope,
                client,
                status: "loading",
                blocks:
                    prev.scope === scope && prev.client === client
                        ? prev.blocks
                        : [],
                error: null,
            }));

            try {
                const blocks = await listSafetyBlocks(controller.signal);
                if (
                    controller.signal.aborted ||
                    !mountedRef.current ||
                    sessionGenRef.current !== gen ||
                    blocksEpochRef.current !== epoch
                ) {
                    return;
                }
                blocksRef.current = blocks;
                setRawBlocks({
                    scope,
                    client,
                    status: "loaded",
                    blocks,
                    error: null,
                });
            } catch (err: unknown) {
                if (
                    controller.signal.aborted ||
                    !mountedRef.current ||
                    sessionGenRef.current !== gen ||
                    blocksEpochRef.current !== epoch
                ) {
                    return;
                }
                setRawBlocks((prev) => ({
                    scope,
                    client,
                    status: "error",
                    blocks:
                        prev.scope === scope && prev.client === client
                            ? prev.blocks
                            : [],
                    error: mapSafetyError(
                        err,
                        "Could not load blocked users and servers. Please try again.",
                    ),
                }));
            } finally {
                signal?.removeEventListener("abort", onCallerAbort);
            }
        },
        [phase, termsAccepted, sessionScope, activeClient, sessionGen],
    );

    useEffect(() => {
        if (
            phase !== "ready" ||
            !termsAccepted ||
            !sessionScope ||
            !activeClient ||
            blocksState.status !== "idle"
        ) {
            return;
        }
        void loadSafetyBlocks();
    }, [
        phase,
        termsAccepted,
        sessionScope,
        activeClient,
        blocksState.status,
        loadSafetyBlocks,
    ]);

    const safetyActions = useMemo<ChatSafetyActions | undefined>(() => {
        if (
            snapshot.state.phase !== "ready" ||
            !session ||
            !sessionScope ||
            !termsAccepted
        ) {
            return undefined;
        }
        const ms = session.matrixSession();
        if (!ms) return undefined;
        const gen = sessionGenRef.current;
        if (sessionGen !== gen) return undefined;
        const scope = sessionScope;
        const client = snapshot.state.client;

        const isCurrentSession = () =>
            mountedRef.current &&
            sessionGenRef.current === gen &&
            session.matrixSession() === ms &&
            ms.userId !== null;

        const sessionEndedError = () =>
            new MikeApiError({
                status: 401,
                code: null,
                message: "Sign in again to continue.",
            });

        return {
            blocks: blocksState.blocks,
            blocksLoading:
                blocksState.status === "idle" ||
                blocksState.status === "loading",
            blocksError: blocksState.error,
            refreshBlocks: async (signal) => {
                if (!isCurrentSession()) return;
                await loadSafetyBlocks(signal);
            },
            submitReport: async (request, signal) => {
                if (!isCurrentSession()) throw sessionEndedError();
                const report = await submitSafetyReport(request, signal);
                if (!isCurrentSession()) throw sessionEndedError();
                return report;
            },
            createBlock: async (request, signal) => {
                if (!isCurrentSession()) throw sessionEndedError();
                const created = await createSafetyBlock(request, signal);
                if (!isCurrentSession()) throw sessionEndedError();
                const nextBlocks = [
                    created,
                    ...blocksRef.current.filter((entry) => entry.id !== created.id),
                ];
                blocksRef.current = nextBlocks;
                setRawBlocks({
                    scope,
                    client,
                    status: "loaded",
                    blocks: nextBlocks,
                    error: null,
                });
                if (created.blockKind === "user") {
                    const nextBlockedUserIds = nextBlocks
                        .filter((entry) => entry.blockKind === "user")
                        .map((entry) => entry.target);
                    void syncIgnoredUserList(
                        ms as MatrixSession,
                        nextBlockedUserIds,
                        signal,
                    );
                }
                return created;
            },
            deleteBlock: async (blockId, signal) => {
                if (!isCurrentSession()) throw sessionEndedError();
                await deleteSafetyBlock(blockId, signal);
                if (!isCurrentSession()) throw sessionEndedError();
                const remaining = blocksRef.current.filter(
                    (entry) => entry.id !== blockId,
                );
                blocksRef.current = remaining;
                setRawBlocks({
                    scope,
                    client,
                    status: "loaded",
                    blocks: remaining,
                    error: null,
                });
                const remainingUserIds = remaining
                    .filter((entry) => entry.blockKind === "user")
                    .map((entry) => entry.target);
                void syncIgnoredUserList(
                    ms as MatrixSession,
                    remainingUserIds,
                    signal,
                );
            },
        };
    }, [
        snapshot.state,
        session,
        sessionScope,
        termsAccepted,
        sessionGen,
        blocksState.blocks,
        blocksState.status,
        blocksState.error,
        loadSafetyBlocks,
    ]);

    useEffect(() => {
        if (
            phase !== "ready" ||
            !sessionScope ||
            !activeClient ||
            agentAvailability !== "unknown"
        ) {
            return;
        }
        const gen = sessionGenRef.current;
        if (sessionGen !== gen) return;
        let cancelled = false;
        const controller = new AbortController();
        void (async () => {
            try {
                await listAgentThreadGrants(undefined, controller.signal);
                if (
                    cancelled ||
                    controller.signal.aborted ||
                    !mountedRef.current ||
                    sessionGenRef.current !== gen
                ) {
                    return;
                }
                setRawAgentAvailability({
                    scope: sessionScope,
                    client: activeClient,
                    status: "available",
                });
            } catch (err: unknown) {
                if (
                    cancelled ||
                    controller.signal.aborted ||
                    !mountedRef.current ||
                    sessionGenRef.current !== gen
                ) {
                    return;
                }
                setRawAgentAvailability({
                    scope: sessionScope,
                    client: activeClient,
                    status: isAgentThreadsUnavailableError(err)
                        ? "unavailable"
                        : "available",
                });
            }
        })();
        return () => {
            cancelled = true;
            controller.abort();
        };
    }, [phase, sessionScope, activeClient, agentAvailability, sessionGen]);

    const markAgentThreadsUnavailable = useCallback(
        (gen: number, scope: string, client: ChatWorkspaceClient | null) => {
            if (!mountedRef.current || sessionGenRef.current !== gen) return;
            setRawAgentAvailability((prev) =>
                prev.scope === scope && prev.client === client
                    ? { ...prev, status: "unavailable" }
                    : { scope, client, status: "unavailable" },
            );
        },
        [],
    );

    const agentActions = useMemo<ChatAgentActions | undefined>(() => {
        if (
            snapshot.state.phase !== "ready" ||
            !session ||
            !sessionScope ||
            agentAvailability !== "available"
        ) {
            return undefined;
        }
        const ms = session.matrixSession();
        if (!ms) return undefined;
        const gen = sessionGenRef.current;
        if (sessionGen !== gen) return undefined;
        const scope = sessionScope;
        const client = snapshot.state.client;

        const isCurrentSession = () =>
            mountedRef.current &&
            sessionGenRef.current === gen &&
            session.matrixSession() === ms &&
            ms.userId !== null;

        const sessionEndedApiError = () =>
            new MikeApiError({
                status: 401,
                code: null,
                message: "Sign in again to manage agents.",
            });

        const resolvedPrincipal = ownPrincipal ?? null;

        return {
            ownPrincipal: resolvedPrincipal,
            listGrants: async (params, signal) => {
                if (!isCurrentSession()) {
                    throw sessionEndedApiError();
                }
                try {
                    const grants = await listAgentThreadGrants(params, signal);
                    if (!isCurrentSession()) {
                        throw sessionEndedApiError();
                    }
                    return grants;
                } catch (err: unknown) {
                    if (
                        mountedRef.current &&
                        sessionGenRef.current === gen &&
                        isAgentThreadsUnavailableError(err)
                    ) {
                        markAgentThreadsUnavailable(gen, scope, client);
                    }
                    throw err;
                }
            },
            revokeGrant: async (grantId, signal) => {
                if (!isCurrentSession()) {
                    throw sessionEndedApiError();
                }
                try {
                    const grant = await revokeAgentThreadGrant(grantId, signal);
                    if (!isCurrentSession()) {
                        throw sessionEndedApiError();
                    }
                    return grant;
                } catch (err: unknown) {
                    if (
                        mountedRef.current &&
                        sessionGenRef.current === gen &&
                        isAgentThreadsUnavailableError(err)
                    ) {
                        markAgentThreadsUnavailable(gen, scope, client);
                    }
                    throw err;
                }
            },
            addOwnAgent: async (args, signal) => {
                if (!isCurrentSession()) {
                    return {
                        ok: false,
                        code: "session-ended",
                        message:
                            "Your chat session is not active. Sign in again to continue.",
                    };
                }
                if (!resolvedPrincipal) {
                    return {
                        ok: false,
                        code: "invalid-input",
                        message: "Your agent is not available right now.",
                    };
                }
                const res = await addOwnAgentToRoom(
                    {
                        session: ms as MatrixSession,
                        roomId: args.roomId,
                        principalId: resolvedPrincipal.principalId,
                        agentUserId: resolvedPrincipal.agentUserId,
                        label: args.label,
                        kinds: args.kinds,
                        standing: args.standing,
                        existingAgents: args.existingAgents,
                        isDirect: args.isDirect,
                    },
                    {
                        createGrant: async (req, reqSignal) => {
                            if (!isCurrentSession()) {
                                throw sessionEndedApiError();
                            }
                            try {
                                const created = await createAgentThreadGrant(
                                    req,
                                    reqSignal,
                                );
                                if (!isCurrentSession()) {
                                    void revokeAgentThreadGrant(
                                        created.id,
                                    ).catch(() => undefined);
                                    throw sessionEndedApiError();
                                }
                                return created;
                            } catch (err: unknown) {
                                if (
                                    mountedRef.current &&
                                    sessionGenRef.current === gen &&
                                    isAgentThreadsUnavailableError(err)
                                ) {
                                    markAgentThreadsUnavailable(
                                        gen,
                                        scope,
                                        client,
                                    );
                                }
                                throw err;
                            }
                        },
                        revokeGrant: async (grantId, reqSignal) => {
                            if (!isCurrentSession()) {
                                throw sessionEndedApiError();
                            }
                            return revokeAgentThreadGrant(grantId, reqSignal);
                        },
                        setAgentGrant: (sessionArg, stateArgs, opts) => {
                            if (!isCurrentSession()) {
                                return Promise.resolve(
                                    failure("not-signed-in", false),
                                );
                            }
                            return setMatrixAgentGrant(
                                sessionArg,
                                stateArgs,
                                opts,
                            );
                        },
                        invite: (sessionArg, inviteArgs, opts) => {
                            if (!isCurrentSession()) {
                                return Promise.resolve(
                                    failure("not-signed-in", false),
                                );
                            }
                            return inviteMatrixUser(
                                sessionArg,
                                inviteArgs,
                                opts,
                            );
                        },
                        signal,
                    },
                );
                if (!isCurrentSession()) {
                    return {
                        ok: false,
                        code: "session-ended",
                        message:
                            "Your chat session is not active. Sign in again to continue.",
                    };
                }
                return res;
            },
            removeOwnAgent: async (args, signal) => {
                if (!isCurrentSession()) {
                    return {
                        ok: false,
                        code: "session-ended",
                        message:
                            "Your chat session is not active. Sign in again to continue.",
                    };
                }
                const res = await removeOwnAgentFromRoom(
                    {
                        session: ms as MatrixSession,
                        roomId: args.roomId,
                        agentUserId: args.agentUserId,
                        grantId: args.grantId,
                        existingAgents: args.existingAgents,
                        isDirect: args.isDirect,
                    },
                    {
                        revokeGrant: async (grantId, reqSignal) => {
                            if (!isCurrentSession()) {
                                throw sessionEndedApiError();
                            }
                            try {
                                const revoked = await revokeAgentThreadGrant(
                                    grantId,
                                    reqSignal,
                                );
                                if (!isCurrentSession()) {
                                    throw sessionEndedApiError();
                                }
                                return revoked;
                            } catch (err: unknown) {
                                if (
                                    mountedRef.current &&
                                    sessionGenRef.current === gen &&
                                    isAgentThreadsUnavailableError(err)
                                ) {
                                    markAgentThreadsUnavailable(
                                        gen,
                                        scope,
                                        client,
                                    );
                                }
                                throw err;
                            }
                        },
                        setAgentGrant: (sessionArg, stateArgs, opts) => {
                            if (!isCurrentSession()) {
                                return Promise.resolve(
                                    failure("not-signed-in", false),
                                );
                            }
                            return setMatrixAgentGrant(
                                sessionArg,
                                stateArgs,
                                opts,
                            );
                        },
                        signal,
                    },
                );
                if (!isCurrentSession()) {
                    return {
                        ok: false,
                        code: "session-ended",
                        message:
                            "Your chat session is not active. Sign in again to continue.",
                    };
                }
                return res;
            },
        };
    }, [
        snapshot.state,
        session,
        sessionScope,
        agentAvailability,
        sessionGen,
        ownPrincipal,
        markAgentThreadsUnavailable,
    ]);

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
            const gen = sessionGenRef.current;
            const port = session?.cryptoPort();
            if (!port) return;
            const res = await port.identityState(userId);
            if (sessionGenRef.current !== gen || !res.ok) return;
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
            const gen = sessionGenRef.current;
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
            if (
                sessionGenRef.current !== gen ||
                epoch !== devicesEpochRef.current
            ) {
                return;
            }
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
        const gen = sessionGenRef.current;
        if (sessionGen !== gen) return;
        let cancelled = false;
        const epoch = ++devicesEpochRef.current;
        void Promise.all([
            trustActions.loadDevices(),
            trustActions.loadPrekeyHealth(),
        ]).then(([devRes, prekeyRes]) => {
            if (
                cancelled ||
                sessionGenRef.current !== gen ||
                epoch !== devicesEpochRef.current
            ) {
                return;
            }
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
        sessionGen,
        devicesState.loaded,
        updateDevices,
    ]);

    // Sync identity states for joined room members, verifications, and live crypto events.
    useEffect(() => {
        if (!activeClient || !session || !trustActions || !sessionScope) return;
        const gen = sessionGenRef.current;
        if (sessionGen !== gen) return;
        let cancelled = false;
        fetchedIdentityUsersRef.current.clear();
        const inFlightIdentityUsers = new Set<string>();

        const syncRoomIdentities = () => {
            if (cancelled || sessionGenRef.current !== gen) return;
            const port = session.cryptoPort();
            if (!port) return;
            const missing = new Set<string>();
            for (const room of activeClient.rooms()) {
                if (room.membership !== "join") continue;
                for (const member of activeClient.members(room.roomId)) {
                    if (member.membership !== "join") continue;
                    if (
                        !fetchedIdentityUsersRef.current.has(member.userId) &&
                        !inFlightIdentityUsers.has(member.userId)
                    ) {
                        inFlightIdentityUsers.add(member.userId);
                        missing.add(member.userId);
                    }
                }
                for (const agentId of room.agents.knownAgents) {
                    if (
                        !fetchedIdentityUsersRef.current.has(agentId) &&
                        !inFlightIdentityUsers.has(agentId)
                    ) {
                        inFlightIdentityUsers.add(agentId);
                        missing.add(agentId);
                    }
                }
            }
            if (missing.size === 0) return;
            void Promise.all(
                [...missing].map(async (uid) => {
                    try {
                        const res = await port.identityState(uid);
                        return res.ok ? ([uid, res.value] as const) : null;
                    } finally {
                        inFlightIdentityUsers.delete(uid);
                    }
                }),
            ).then((results) => {
                if (cancelled || sessionGenRef.current !== gen) return;
                const patch: Record<string, IdentityState> = {};
                for (const entry of results) {
                    if (entry) {
                        fetchedIdentityUsersRef.current.add(entry[0]);
                        patch[entry[0]] = entry[1];
                    }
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
            if (cancelled || sessionGenRef.current !== gen) return;
            if (state.phase === "incoming") {
                const view = reduceVerificationState(state);
                const autoOpen =
                    !verificationModalOpenRef.current &&
                    (phaseRef.current === "ready" ||
                        (phaseRef.current === "locked" && view.ownDevice));
                if (autoOpen) {
                    verificationViewRef.current = view;
                    verificationModalOpenRef.current = true;
                }
                updateVerification((prev) => ({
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
                }));
                return;
            }

            const synced = await trustActions.syncVerificationEvent(state, {
                currentView: verificationViewRef.current,
            });
            if (cancelled || sessionGenRef.current !== gen) return;
            if (!synced.ok) {
                const cur = verificationViewRef.current;
                const alreadyAdvanced =
                    cur.flowId === state.flowId &&
                    (cur.phase === "showing-emojis" ||
                        cur.phase === "waiting-confirm" ||
                        cur.phase === "done" ||
                        cur.phase === "cancelled");
                if (!alreadyAdvanced) {
                    updateVerification((prev) => ({ ...prev, error: synced.message }));
                }
                return;
            }
            const prevView = verificationViewRef.current;
            const nextView = reduceVerificationView(synced.value, prevView);
            const autoOpenLockedEmoji =
                phaseRef.current === "locked" &&
                nextView.ownDevice &&
                nextView.phase === "showing-emojis" &&
                prevView.phase !== "showing-emojis" &&
                !verificationModalOpenRef.current;
            verificationViewRef.current = nextView;
            if (autoOpenLockedEmoji) {
                verificationModalOpenRef.current = true;
            }
            updateVerification((prev) => ({
                ...prev,
                view: nextView,
                ...(autoOpenLockedEmoji
                    ? {
                          open: true,
                          error: null,
                          targetDisplayName: null,
                      }
                    : {}),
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
            if (cancelled || sessionGenRef.current !== gen || !res.ok) return;
            const active = res.value.find(
                (v) =>
                    v.phase !== "idle" &&
                    v.phase !== "done" &&
                    v.phase !== "cancelled" &&
                    v.phase !== "incoming",
            );
            const incoming = res.value.find((v) => v.phase === "incoming") ?? null;
            if (active || incoming) {
                const prevView = verificationViewRef.current;
                const nextActive =
                    active && prevView.flowId === null
                        ? reduceVerificationView(active, prevView)
                        : null;
                const autoOpenLockedEmoji =
                    phaseRef.current === "locked" &&
                    nextActive !== null &&
                    nextActive.ownDevice &&
                    nextActive.phase === "showing-emojis" &&
                    !verificationModalOpenRef.current;
                const autoOpenIncoming =
                    !nextActive &&
                    incoming !== null &&
                    !verificationModalOpenRef.current &&
                    (phaseRef.current === "ready" ||
                        (phaseRef.current === "locked" && incoming.ownDevice));

                if (autoOpenIncoming && incoming) {
                    verificationViewRef.current = incoming;
                    verificationModalOpenRef.current = true;
                } else if (nextActive) {
                    verificationViewRef.current = nextActive;
                    if (autoOpenLockedEmoji) {
                        verificationModalOpenRef.current = true;
                    }
                }

                updateVerification((prev) => ({
                    ...prev,
                    view:
                        autoOpenIncoming && incoming
                            ? incoming
                            : nextActive && prev.view.flowId === null
                              ? nextActive
                              : prev.view,
                    incoming: incoming ?? prev.incoming,
                    ...(autoOpenIncoming && incoming
                        ? {
                              open: true,
                              error: null,
                              targetDisplayName: incoming.ownDevice
                                  ? null
                                  : lookupMemberDisplayName(incoming.otherUserId),
                          }
                        : autoOpenLockedEmoji
                          ? {
                                open: true,
                                error: null,
                                targetDisplayName: null,
                            }
                          : {}),
                }));
            }
        });

        void trustActions.loadPrekeyHealth().then((res) => {
            if (!cancelled && sessionGenRef.current === gen && res.ok) {
                updateDevices((prev) => ({
                    ...prev,
                    prekeyAttention: res.value.attentionRequired,
                }));
            }
        });

        const unsubscribe = activeClient.subscribe((event: ChatEvent) => {
            if (cancelled || sessionGenRef.current !== gen) return;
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
                        const state = ce.state;
                        verificationQueueRef.current = verificationQueueRef.current
                            .then(() => {
                                const run = handleVerificationState(state);
                                return state.phase === "sas-incoming"
                                    ? Promise.resolve()
                                    : run;
                            })
                            .catch(() => undefined);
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
                            if (
                                !cancelled &&
                                sessionGenRef.current === gen &&
                                res.ok
                            ) {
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
        sessionGen,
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
        agentIdentityChangedUsers,
    } = useMemo(() => {
        void identityRoomsVersion;
        const memberMap: Record<string, MemberIdentityStatus> = {};
        for (const [uid, st] of Object.entries(identityMap)) {
            memberMap[uid] = toMemberIdentityStatus(st);
        }

        const changedByRoom: Record<string, string[]> = {};
        const agentChangedByRoom: Record<string, string[]> = {};
        const verifiedChangedSet = new Set<string>();
        if (activeClient) {
            for (const room of activeClient.rooms()) {
                if (room.membership !== "join") continue;
                const changed = new Set<string>();
                const agentChanged = new Set<string>();
                for (const member of activeClient.members(room.roomId)) {
                    if (member.membership !== "join" || member.userId === ownUserId) {
                        continue;
                    }
                    const st = identityMap[member.userId];
                    if (st?.kind === "changed") {
                        if (isAgentUser(member.userId, room.agents)) {
                            agentChanged.add(member.userId);
                        } else {
                            changed.add(member.userId);
                            if (st.was === "verified") {
                                verifiedChangedSet.add(member.userId);
                            }
                        }
                    }
                }
                for (const agentId of room.agents.knownAgents) {
                    if (identityMap[agentId]?.kind === "changed") {
                        agentChanged.add(agentId);
                    }
                }
                const timeline = activeClient.timeline(room.roomId);
                for (const entry of timeline?.entries ?? []) {
                    if (
                        entry.state.s === "failed" &&
                        entry.state.failure.code === "identity-needs-acknowledgement"
                    ) {
                        for (const uid of entry.state.failure.users) {
                            if (isAgentUser(uid, room.agents)) {
                                agentChanged.add(uid);
                                continue;
                            }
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
                if (agentChanged.size > 0) {
                    agentChangedByRoom[room.roomId] = [...agentChanged];
                }
            }
        }

        return {
            memberIdentity: memberMap,
            identityChangedUsers: changedByRoom,
            identityChangedVerifiedUsers: [...verifiedChangedSet],
            agentIdentityChangedUsers: agentChangedByRoom,
        };
    }, [activeClient, identityMap, identityRoomsVersion, ownUserId]);

    const startVerificationFlow = useCallback(
        async (userId: string, deviceId: string | null, displayName: string | null) => {
            if (!trustActions) return;
            const gen = sessionGenRef.current;
            const reqEpoch = ++verificationRequestEpochRef.current;
            devicesModalOpenRef.current = false;
            verificationModalOpenRef.current = true;
            verificationViewRef.current = IDLE_VERIFICATION_VIEW;
            updateDevices((prev) => ({ ...prev, open: false }));
            updateVerification((prev) => ({
                ...prev,
                open: true,
                view: IDLE_VERIFICATION_VIEW,
                targetDisplayName: displayName,
                error: null,
                busy: true,
            }));
            const res = await trustActions.startVerification(userId, deviceId);
            if (
                sessionGenRef.current !== gen ||
                verificationRequestEpochRef.current !== reqEpoch
            ) {
                return;
            }
            if (!res.ok) {
                updateVerification((prev) => ({
                    ...prev,
                    busy: false,
                    error: res.message,
                }));
                return;
            }
            const nextView = reduceVerificationView(
                res.value,
                verificationViewRef.current,
            );
            verificationViewRef.current = nextView;
            updateVerification((prev) => ({
                ...prev,
                busy: false,
                view: nextView,
                incoming:
                    prev.incoming?.flowId === nextView.flowId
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
            const gen = sessionGenRef.current;
            const startView = verificationViewRef.current;
            updateVerification((prev) => ({ ...prev, error: null, busy: true }));
            const res = await op();
            if (sessionGenRef.current !== gen) return;
            if (!res.ok) {
                const cur = verificationViewRef.current;
                const superseded =
                    cur.flowId !== startView.flowId ||
                    cur.phase !== startView.phase;
                updateVerification((prev) => ({
                    ...prev,
                    busy: false,
                    ...(superseded ? {} : { error: res.message }),
                }));
                return;
            }
            const nextView = reduceVerificationView(
                res.value,
                verificationViewRef.current,
            );
            const shouldClose = Boolean(
                options?.closeOnCancel && nextView.phase === "cancelled",
            );
            verificationViewRef.current = nextView;
            if (shouldClose) {
                verificationModalOpenRef.current = false;
            }
            updateVerification((prev) => ({
                ...prev,
                busy: false,
                view: nextView,
                incoming:
                    prev.incoming?.flowId === nextView.flowId
                        ? null
                        : prev.incoming,
                open: shouldClose ? false : prev.open,
            }));
            if (nextView.phase === "done") {
                if (!nextView.ownDevice && nextView.otherUserId) {
                    void refreshUserIdentity(nextView.otherUserId);
                } else if (nextView.ownDevice && devicesModalOpenRef.current) {
                    void applyDeviceFetch(false);
                }
            }
        },
        [updateVerification, refreshUserIdentity, applyDeviceFetch],
    );

    const openDevicesModal = useCallback(() => {
        devicesModalOpenRef.current = true;
        updateDevices((prev) => ({ ...prev, open: true }));
        void applyDeviceFetch(true);
    }, [updateDevices, applyDeviceFetch]);

    const handleRemoveDevice = useCallback(
        async (deviceId: string) => {
            if (!trustActions) return;
            const gen = sessionGenRef.current;
            updateDevices((prev) => ({
                ...prev,
                removingDeviceId: deviceId,
                error: null,
                errorReason: null,
            }));
            const res = await trustActions.removeDevice(deviceId);
            if (sessionGenRef.current !== gen) return;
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
        const gen = sessionGenRef.current;
        updateDevices((prev) => ({
            ...prev,
            removingAll: true,
            error: null,
            errorReason: null,
        }));
        const res = await trustActions.removeAllDevices();
        if (sessionGenRef.current !== gen) return;
        if (!res.ok) {
            updateDevices((prev) => ({
                ...prev,
                removingAll: false,
                error: res.message,
                errorReason: res.reason,
            }));
            return;
        }
        devicesModalOpenRef.current = false;
        updateDevices((prev) => ({ ...prev, removingAll: false, open: false }));
        actions.signOut();
    }, [trustActions, updateDevices, actions]);

    const openIdentityChangeModal = useCallback(
        async (_roomId: string, userIds: readonly string[]) => {
            if (!trustActions) return;
            const gen = sessionGenRef.current;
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
            if (
                sessionGenRef.current !== gen ||
                epoch !== identityModalEpochRef.current
            ) {
                return;
            }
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
            if (!trustActions || acknowledgingUsersRef.current.has(userId)) {
                return;
            }
            const gen = sessionGenRef.current;
            acknowledgingUsersRef.current.add(userId);
            try {
                updateIdentity((prev) => ({ ...prev, acceptingUserId: userId }));
                const res = await trustActions.acknowledgeIdentityChange(userId);
                if (sessionGenRef.current !== gen) return;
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
                if (sessionGenRef.current !== gen) return;
                retryFailedIdentitySends(userId);
                updateIdentity((prev) => {
                    const nextItems = prev.items.filter(
                        (item) => item.userId !== userId,
                    );
                    return {
                        ...prev,
                        acceptingUserId: null,
                        items: nextItems,
                        modalOpen:
                            verifyAfter || nextItems.length === 0
                                ? false
                                : prev.modalOpen,
                    };
                });
                if (verifyAfter) {
                    await startVerificationFlow(
                        userId,
                        null,
                        lookupMemberDisplayName(userId),
                    );
                }
            } finally {
                if (sessionGenRef.current === gen) {
                    acknowledgingUsersRef.current.delete(userId);
                }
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

    const acknowledgeAgentIdentityUser = useCallback(
        async (_roomId: string, agentUserId: string) => {
            if (!trustActions || acknowledgingUsersRef.current.has(agentUserId)) {
                return { ok: true as const };
            }
            const gen = sessionGenRef.current;
            acknowledgingUsersRef.current.add(agentUserId);
            try {
                const res = await trustActions.acknowledgeIdentityChange(agentUserId);
                if (sessionGenRef.current !== gen) return { ok: true as const };
                if (!res.ok) {
                    return { ok: false as const, message: res.message };
                }
                await refreshUserIdentity(agentUserId);
                return { ok: true as const };
            } finally {
                if (sessionGenRef.current === gen) {
                    acknowledgingUsersRef.current.delete(agentUserId);
                }
            }
        },
        [trustActions, refreshUserIdentity],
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
                const v = verificationState.view;
                const incoming = verificationState.incoming;
                const activeOwnFlow =
                    v.flowId !== null &&
                    v.ownDevice &&
                    (v.phase === "ready" ||
                        v.phase === "showing-emojis" ||
                        v.phase === "waiting-confirm");
                const noOther = hasNoOtherApprovedDevice(
                    devicesState.loaded,
                    devicesState.otherDevices,
                );
                if (noOther && !incoming && !activeOwnFlow) {
                    return {
                        status: "locked",
                        reason: "no-other-device",
                        onShowDevices: openDevicesModal,
                    };
                }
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
                              const targetDisplayName = incoming.ownDevice
                                  ? null
                                  : lookupMemberDisplayName(incoming.otherUserId);
                              verificationViewRef.current = incoming;
                              verificationModalOpenRef.current = true;
                              updateVerification((prev) => ({
                                  ...prev,
                                  open: true,
                                  view: incoming,
                                  error: null,
                                  targetDisplayName,
                              }));
                              void runVerificationModalStep(() =>
                                  trustActions.acceptVerification(fid),
                              );
                          }
                        : undefined,
                    onOpenVerification: activeOwnFlow
                        ? () => {
                              verificationModalOpenRef.current = true;
                              updateVerification((prev) => ({
                                  ...prev,
                                  open: true,
                              }));
                          }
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
                    agentIdentityChangedUsers,
                    onAcceptAgentIdentityChange: (roomId, agentUserId) =>
                        acknowledgeAgentIdentityUser(roomId, agentUserId),
                    onAcceptIdentityChange: (roomId, users) =>
                        void openIdentityChangeModal(roomId, users),
                    onShowIdentityDetails: (roomId, users) =>
                        void openIdentityChangeModal(roomId, users),
                    onVerifyMember: (userId) => {
                        if (isAgentUser(userId)) return;
                        void startVerificationFlow(
                            userId,
                            null,
                            lookupMemberDisplayName(userId),
                        );
                    },
                    roomActions,
                    agentActions,
                    safetyActions,
                    embedOriginConfig,
                    onShowDevices: openDevicesModal,
                    onShowHelp: sessionScope
                        ? () =>
                              setHelpModalScope({
                                  scope: sessionScope,
                                  client: activeClient,
                              })
                        : undefined,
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
        agentIdentityChangedUsers,
        acknowledgeAgentIdentityUser,
        openIdentityChangeModal,
        lookupMemberDisplayName,
        roomActions,
        agentActions,
        safetyActions,
        embedOriginConfig,
        activeClient,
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
            onClose: () => {
                verificationModalOpenRef.current = false;
                updateVerification((prev) => ({ ...prev, open: false }));
            },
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
            onClose: () => {
                devicesModalOpenRef.current = false;
                updateDevices((prev) => ({ ...prev, open: false }));
            },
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
        termsGate: {
            accepted: termsAccepted,
            loading:
                termsState.status === "idle" || termsState.status === "loading",
            termsVersion: termsState.currentVersion,
            error: termsState.error,
            submitting: termsState.submitting,
            onAccept: handleAcceptTerms,
            onRetry: () => {
                void loadTermsStatus();
            },
        },
    };
}
