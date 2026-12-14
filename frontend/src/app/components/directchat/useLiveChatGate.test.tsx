import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
    Result as CryptoResult,
    TrustCryptoPort,
    VerificationState,
} from "@/app/lib/chat/cryptoPortTypes";
import {
    devices as fetchMatrixDevices,
    invite as inviteMatrixUser,
    setAgentGrant as setMatrixAgentGrant,
    setIgnoredUsers as setMatrixIgnoredUsers,
} from "@/app/lib/chat/matrix/api";
import { ok as matrixOk } from "@/app/lib/chat/matrix/result";
import type { ChatSession } from "@/app/lib/chat/session/session";
import type { ChatSessionSnapshot } from "@/app/lib/chat/session/types";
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
    type AgentThreadGrant,
} from "@/app/lib/mikeApi";
import { Modal } from "@/app/components/modals/Modal";
import { ChatGate } from "./ChatGate";
import { ChatHelpNotice } from "./ChatHelpNotice";
import { DevicesModal } from "./DevicesModal";
import { IdentityChangeModal } from "./IdentityChangeModal";
import { TermsAcceptanceGate } from "./safety/TermsAcceptanceGate";
import { VerificationModal } from "./VerificationModal";
import { deriveRoomAgentState } from "@/app/lib/chat/roomState";
import { FakeChatWorkspaceClient, makeRoom } from "./__tests__/fakeChatClient";
import type { ChatReadySession, OwnAgentPrincipal } from "./types";
import { useLiveChatGate } from "./useLiveChatGate";

vi.mock("@/app/lib/chat/matrix/api", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/app/lib/chat/matrix/api")>();
    return {
        ...actual,
        devices: vi.fn(),
        invite: vi.fn(),
        setAgentGrant: vi.fn(),
        setIgnoredUsers: vi.fn(),
    };
});

vi.mock("@/app/lib/mikeApi", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/app/lib/mikeApi")>();
    return {
        ...actual,
        listMatrixDevices: vi.fn(),
        removeMatrixDevice: vi.fn(),
        removeAllMatrixDevices: vi.fn(),
        listOrgs: vi.fn(),
        resolveMatrixContacts: vi.fn(),
        listAgentThreadGrants: vi.fn(),
        createAgentThreadGrant: vi.fn(),
        revokeAgentThreadGrant: vi.fn(),
        getChatTermsStatus: vi.fn(),
        acceptChatTerms: vi.fn(),
        listSafetyBlocks: vi.fn(),
        createSafetyBlock: vi.fn(),
        deleteSafetyBlock: vi.fn(),
        submitSafetyReport: vi.fn(),
    };
});

function ok<T>(value: T): CryptoResult<T> {
    return { ok: true, value };
}

function createMockCryptoPort() {
    return {
        userDevices: vi.fn<TrustCryptoPort["userDevices"]>(async () => ok([])),
        identityState: vi.fn<TrustCryptoPort["identityState"]>(async (userId) =>
            ok({ kind: "unknown", userId }),
        ),
        acknowledgeIdentityChange: vi.fn<TrustCryptoPort["acknowledgeIdentityChange"]>(async () =>
            ok({ action: "pinned", syncWithinMs: 0 }),
        ),
        withdrawVerification: vi.fn<TrustCryptoPort["withdrawVerification"]>(async () => ok(null)),
        crossSigningStatus: vi.fn<TrustCryptoPort["crossSigningStatus"]>(async () =>
            ok({
                status: "ready",
                heldIdentity: "accepted",
                hasMaster: true,
                hasSelfSigning: true,
                hasUserSigning: true,
                ownIdentityVerified: true,
                thisDeviceSigned: true,
                thisDeviceTrusted: true,
            }),
        ),
        startVerification: vi.fn<TrustCryptoPort["startVerification"]>(),
        acceptVerification: vi.fn<TrustCryptoPort["acceptVerification"]>(),
        startSas: vi.fn<TrustCryptoPort["startSas"]>(),
        acceptSas: vi.fn<TrustCryptoPort["acceptSas"]>(),
        confirmSas: vi.fn<TrustCryptoPort["confirmSas"]>(),
        rejectSas: vi.fn<TrustCryptoPort["rejectSas"]>(),
        cancelVerification: vi.fn<TrustCryptoPort["cancelVerification"]>(),
        verification: vi.fn<TrustCryptoPort["verification"]>(),
        verifications: vi.fn<TrustCryptoPort["verifications"]>(async () => ok([])),
        prekeyHealth: vi.fn<TrustCryptoPort["prekeyHealth"]>(async () =>
            ok({
                needsRetirement: false,
                waitingForUpload: false,
                waitingReports: 0,
                rotationHeldBack: null,
                lastError: null,
                problems: [],
            }),
        ),
    };
}

function createFakeChatSession(port: TrustCryptoPort) {
    let snap: ChatSessionSnapshot = {
        state: { phase: "idle" },
        notice: null,
        cleanup: "none",
    };
    let currentPort: TrustCryptoPort | null = port;
    let currentIdentity: { userId: string; deviceId: string } | null = {
        userId: "@alice:home.example",
        deviceId: "THISDEV",
    };
    const listeners = new Set<() => void>();
    const matrixSession = {
        userId: "@alice:home.example",
        deviceId: "THISDEV",
        start: vi.fn(),
        logout: vi.fn(),
        leftovers: vi.fn(),
        abortAll: vi.fn(),
        request: vi.fn(),
    };

    const session = {
        getSnapshot: () => snap,
        subscribe: (l: () => void) => {
            listeners.add(l);
            return () => listeners.delete(l);
        },
        cryptoPort: () => currentPort,
        matrixSession: () => matrixSession,
        identity: () => currentIdentity,
        setAppUser: vi.fn(),
        start: vi.fn(async () => undefined),
        retry: vi.fn(async () => undefined),
        useHere: vi.fn(async () => undefined),
        signOut: vi.fn(async () => undefined),
        removeOtherAccountData: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        emit(next: ChatSessionSnapshot) {
            snap = next;
            for (const l of [...listeners]) l();
        },
        setPort(next: TrustCryptoPort | null) {
            currentPort = next;
        },
        setIdentity(next: { userId: string; deviceId: string } | null) {
            currentIdentity = next;
        },
    };

    return session as unknown as ChatSession & {
        emit(next: ChatSessionSnapshot): void;
        setPort(next: TrustCryptoPort | null): void;
        setIdentity(next: { userId: string; deviceId: string } | null): void;
        start: ReturnType<typeof vi.fn>;
        retry: ReturnType<typeof vi.fn>;
        useHere: ReturnType<typeof vi.fn>;
        signOut: ReturnType<typeof vi.fn>;
        removeOtherAccountData: ReturnType<typeof vi.fn>;
    };
}

const SEVEN_EMOJI = [
    { symbol: "🐶", description: "Dog" },
    { symbol: "🐱", description: "Cat" },
    { symbol: "🐭", description: "Mouse" },
    { symbol: "🦊", description: "Fox" },
    { symbol: "🐻", description: "Bear" },
    { symbol: "🐼", description: "Panda" },
    { symbol: "🦁", description: "Lion" },
] as const;

function LiveHarness({
    session,
    onNavigateLogin = vi.fn(),
    onChatOff = vi.fn(),
    initialRoomId = null,
    ownPrincipal = null,
    onReadyGate,
}: {
    session: ChatSession;
    onNavigateLogin?: () => void;
    onChatOff?: () => void;
    initialRoomId?: string | null;
    ownPrincipal?: OwnAgentPrincipal | null;
    onReadyGate?: (gate: ChatReadySession) => void;
}) {
    const live = useLiveChatGate({
        enabled: true,
        appUserId: "user-1",
        createSession: () => session,
        onNavigateLogin,
        onChatOff,
        ownPrincipal,
    });
    if (live.gate.status === "ready" && onReadyGate) {
        onReadyGate(live.gate);
    }

    if (live.gate.status === "ready" && !live.termsGate.accepted) {
        return <TermsAcceptanceGate {...live.termsGate} />;
    }

    return (
        <>
            <ChatGate gate={live.gate} initialRoomId={initialRoomId} />
            <VerificationModal {...live.verificationModal} />
            <DevicesModal {...live.devicesModal} />
            <IdentityChangeModal {...live.identityChangeModal} />
            <Modal
                open={live.helpModal.open}
                onClose={live.helpModal.onClose}
                size="md"
                breadcrumbs={["Browser storage and licences"]}
                cancelAction={{ label: "Close", onClick: live.helpModal.onClose }}
            >
                <ChatHelpNotice className="border-t-0 pt-0" />
            </Modal>
        </>
    );
}

describe("useLiveChatGate", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(fetchMatrixDevices).mockResolvedValue(
            matrixOk({
                devices: [
                    { deviceId: "THISDEV", displayName: "Web browser", lastSeenTs: 1_700_000_000_000 },
                    { deviceId: "OTHERDEV", displayName: "Work laptop", lastSeenTs: 1_699_000_000_000 },
                ],
            }),
        );
        vi.mocked(listMatrixDevices).mockResolvedValue([
            { device_id: "THISDEV", display_name: "Web browser", last_seen_at: "2026-12-01T00:00:00Z" },
            { device_id: "OTHERDEV", display_name: "Work laptop", last_seen_at: "2026-11-30T00:00:00Z" },
        ]);
        vi.mocked(removeMatrixDevice).mockResolvedValue(undefined);
        vi.mocked(removeAllMatrixDevices).mockResolvedValue({ removed: 2 });
        vi.mocked(listOrgs).mockResolvedValue([]);
        vi.mocked(resolveMatrixContacts).mockResolvedValue({
            contacts: [],
            next_cursor: null,
        });
        vi.mocked(listAgentThreadGrants).mockResolvedValue([]);
        vi.mocked(setMatrixAgentGrant).mockResolvedValue(
            matrixOk({ eventId: "$agent-grant-1" }),
        );
        vi.mocked(inviteMatrixUser).mockResolvedValue(matrixOk(null));
        vi.mocked(setMatrixIgnoredUsers).mockResolvedValue(matrixOk(null));
        vi.mocked(getChatTermsStatus).mockResolvedValue({
            currentVersion: "2026-12-13",
            accepted: true,
            acceptedAt: "2026-12-13T00:00:00.000Z",
        });
        vi.mocked(acceptChatTerms).mockResolvedValue({
            currentVersion: "2026-12-13",
            accepted: true,
            acceptedAt: "2026-12-13T00:01:00.000Z",
        });
        vi.mocked(listSafetyBlocks).mockResolvedValue([]);
    });

    it("maps all session lifecycle gate phases cleanly (loading, unsupported, elsewhere, other-account, expired, ended, failed, signed-out, chat-off)", async () => {
        const user = userEvent.setup();
        const port = createMockCryptoPort();
        const session = createFakeChatSession(port);
        const onNavigateLogin = vi.fn();
        const onChatOff = vi.fn();

        render(
            <LiveHarness
                session={session}
                onNavigateLogin={onNavigateLogin}
                onChatOff={onChatOff}
            />,
        );

        expect(screen.getByText("Starting encrypted chat…")).toBeInTheDocument();

        act(() => session.emit({ state: { phase: "starting", step: "opening" }, notice: null, cleanup: "none" }));
        expect(screen.getByText("Opening encrypted chat store…")).toBeInTheDocument();

        act(() => session.emit({ state: { phase: "unsupported", missing: ["web-locks"], notice: "no-web-locks" }, notice: null, cleanup: "none" }));
        expect(screen.getByText("This browser can't run encrypted chat")).toBeInTheDocument();

        act(() => session.emit({ state: { phase: "elsewhere", holder: "other-tab", notice: "open-elsewhere" }, notice: null, cleanup: "none" }));
        await user.click(screen.getByRole("button", { name: "Use here" }));
        expect(session.useHere).toHaveBeenCalledTimes(1);

        act(() => session.emit({ state: { phase: "other-account", notice: "other-account" }, notice: null, cleanup: "none" }));
        await user.click(screen.getByRole("button", { name: "Remove previous account data" }));
        expect(session.removeOtherAccountData).toHaveBeenCalledTimes(1);

        act(() => session.emit({ state: { phase: "expired", notice: "session-expired" }, notice: null, cleanup: "none" }));
        await user.click(screen.getByRole("button", { name: "Sign in again" }));
        expect(onNavigateLogin).toHaveBeenCalledTimes(1);

        act(() => session.emit({ state: { phase: "ended", notice: "device-removed" }, notice: null, cleanup: "none" }));
        expect(screen.getByText("This browser was signed out of chat")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Continue as a new device" }));
        expect(session.start).toHaveBeenCalledTimes(1);

        act(() => session.emit({ state: { phase: "failed", notice: "storage-unavailable", retryable: true }, notice: null, cleanup: "none" }));
        expect(screen.getByText("Chat storage isn't available right now")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Try again" }));
        expect(session.retry).toHaveBeenCalledTimes(1);

        act(() => session.emit({ state: { phase: "signed-out" }, notice: null, cleanup: "none" }));
        expect(screen.getByText("Signed out of chat")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Set up chat on this browser" }));
        expect(session.start).toHaveBeenCalledTimes(2);

        act(() => session.emit({ state: { phase: "chat-off" }, notice: null, cleanup: "none" }));
        expect(onChatOff).toHaveBeenCalledTimes(1);
    });

    it("wires locked screen (verify-this-device vs no-other-device) to emoji verification and DevicesModal without reset or QR", async () => {
        const user = userEvent.setup();
        const port = createMockCryptoPort();
        port.userDevices.mockResolvedValue(
            ok([
                { userId: "@alice:home.example", deviceId: "THISDEV", displayName: "Web browser", signedByOwner: false, verified: false, blacklisted: false, isThisDevice: true },
                { userId: "@alice:home.example", deviceId: "OTHERDEV", displayName: "Work laptop", signedByOwner: true, verified: true, blacklisted: false, isThisDevice: false },
            ]),
        );
        const startVerState: VerificationState = {
            flowId: "own-flow-1",
            otherUserId: "@alice:home.example",
            otherDeviceId: null,
            ownDevice: true,
            weStarted: true,
            phase: "requested",
            emoji: null,
            qrCode: null,
            cancelReason: null,
        };
        port.startVerification.mockResolvedValue(ok(startVerState));
        port.confirmSas.mockResolvedValue(
            ok({ ...startVerState, phase: "done" }),
        );

        const client = new FakeChatWorkspaceClient();
        const session = createFakeChatSession(port);
        render(<LiveHarness session={session} />);

        act(() => {
            session.emit({
                state: {
                    phase: "locked",
                    reason: "approve-this-browser",
                    client: client as never,
                    newDevice: true,
                },
                notice: null,
                cleanup: "none",
            });
        });

        expect(
            await screen.findByText("Approve this browser from another device of yours"),
        ).toBeInTheDocument();
        expect(screen.getByRole("link", { name: "Contact your administrator" })).toHaveAttribute("href", "/contact");
        expect(screen.queryByRole("button", { name: /reset/i })).toBeNull();
        expect(document.body.textContent).not.toMatch(/qr|quantum/i);

        await user.click(screen.getByRole("button", { name: "Verify this browser" }));
        expect(port.startVerification).toHaveBeenCalledWith("@alice:home.example", null);
        expect(await screen.findByText("Waiting for the other device to accept…")).toBeInTheDocument();

        // Live emoji phase from crypto-events updates VerificationModal
        act(() => {
            client.emit({
                type: "crypto-events",
                events: [
                    {
                        type: "verification",
                        state: { ...startVerState, phase: "emoji", emoji: [...SEVEN_EMOJI] },
                    },
                ],
            });
        });
        expect(await screen.findByText("Dog")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "They match" }));
        expect(port.confirmSas).toHaveBeenCalledWith("own-flow-1");
        expect(await screen.findByText("Verification complete")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Done" }));

        // Now simulate no other approved device remaining after device list refresh
        vi.mocked(fetchMatrixDevices).mockResolvedValueOnce(
            matrixOk({ devices: [{ deviceId: "THISDEV", displayName: "Web browser", lastSeenTs: 1_700_000_000_000 }] }),
        );
        vi.mocked(listMatrixDevices).mockResolvedValueOnce([
            { device_id: "THISDEV", display_name: "Web browser", last_seen_at: "2026-12-01T00:00:00Z" },
        ]);
        port.userDevices.mockResolvedValueOnce(
            ok([{ userId: "@alice:home.example", deviceId: "THISDEV", displayName: "Web browser", signedByOwner: false, verified: false, blacklisted: false, isThisDevice: true }]),
        );

        await user.click(screen.getByRole("button", { name: "Show my devices" }));
        await waitFor(() =>
            expect(screen.getByText("No other approved device available")).toBeInTheDocument(),
        );
        expect(screen.getByText("No other devices")).toBeInTheDocument();
    });

    it("wires ready workspace: DevicesModal (403 fresh sign-in + sign-out everywhere), ChatHelpNotice, member Verify, and IdentityChangeModal", async () => {
        const user = userEvent.setup();
        const port = createMockCryptoPort();
        port.identityState.mockImplementation(async (uid: string) => {
            if (uid === "@bob:other.example") {
                return ok({
                    kind: "changed" as const,
                    userId: "@bob:other.example",
                    masterKey: "NEWKEY1234",
                    previousMasterKey: "OLDKEY5678",
                    was: "verified" as const,
                });
            }
            if (uid === "@carol:other.example") {
                return ok({ kind: "pinned" as const, userId: "@carol:other.example", masterKey: "CAROLKEY" });
            }
            return ok({ kind: "own" as const, userId: uid, masterKey: "ALICEKEY", verified: true });
        });
        port.acknowledgeIdentityChange.mockResolvedValue(
            ok({ action: "withdrawn" as const, syncWithinMs: 0 }),
        );
        port.userDevices.mockImplementation(async (uid: string) =>
            ok(
                uid === "@bob:other.example"
                    ? [
                          { userId: "@bob:other.example", deviceId: "BOBDEV1", displayName: "Bob browser", signedByOwner: true, verified: false, blacklisted: false, isThisDevice: false },
                      ]
                    : [
                          { userId: "@alice:home.example", deviceId: "THISDEV", displayName: "Web browser", signedByOwner: true, verified: true, blacklisted: false, isThisDevice: true },
                          { userId: "@alice:home.example", deviceId: "OTHERDEV", displayName: "Work laptop", signedByOwner: true, verified: false, blacklisted: false, isThisDevice: false },
                      ],
            ),
        );
        const bobVerify: VerificationState = {
            flowId: "bob-flow-1",
            otherUserId: "@bob:other.example",
            otherDeviceId: "BOBDEV1",
            ownDevice: false,
            weStarted: true,
            phase: "requested",
            emoji: null,
            qrCode: null,
            cancelReason: null,
        };
        port.startVerification.mockResolvedValue(ok(bobVerify));

        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!group:home.example",
                name: "Counsel Room",
                directWith: null,
                joinedCount: 3,
            }),
        ]);
        client.setMembers("!group:home.example", [
            { userId: "@alice:home.example", membership: "join", displayName: "Alice", powerLevel: 100 },
            { userId: "@bob:other.example", membership: "join", displayName: "Bob", powerLevel: 0 },
            { userId: "@carol:other.example", membership: "join", displayName: "Carol", powerLevel: 0 },
        ]);
        client.setTimeline("!group:home.example", [
            {
                key: "local:retry-1",
                eventId: null,
                txnId: "retry-1",
                sender: "@alice:home.example",
                ts: null,
                state: {
                    s: "failed",
                    failure: { code: "identity-needs-acknowledgement", users: ["@bob:other.example"] },
                    text: "Paused msg",
                },
            },
        ]);

        const session = createFakeChatSession(port);
        const onNavigateLogin = vi.fn();
        render(
            <LiveHarness
                session={session}
                onNavigateLogin={onNavigateLogin}
                initialRoomId="!group:home.example"
            />,
        );

        act(() => {
            session.emit({
                state: { phase: "ready", client: client as never, newDevice: true },
                notice: null,
                cleanup: "none",
            });
        });

        // New device notice + previously-verified identity-change banner wording
        expect(
            await screen.findByText("This browser can read messages from now on. It cannot show earlier ones."),
        ).toBeInTheDocument();
        expect(
            await screen.findByRole("button", { name: "Accept and verify again" }),
        ).toBeInTheDocument();

        // Clicking Accept and verify again in StatusBanners opens IdentityChangeModal
        await user.click(screen.getByRole("button", { name: "Accept and verify again" }));
        expect(await screen.findByText("Security key changed")).toBeInTheDocument();
        expect(screen.getByText("OLDK EY56 78")).toBeInTheDocument();
        expect(screen.getByText("NEWK EY12 34")).toBeInTheDocument();

        // Confirming "Accept and verify again" inside IdentityChangeModal acknowledges, retries paused send, and starts verification
        const modalButtons = screen.getAllByRole("button", { name: "Accept and verify again" });
        await user.click(modalButtons[modalButtons.length - 1]);
        expect(port.acknowledgeIdentityChange).toHaveBeenCalledWith("@bob:other.example");
        expect(client.retriedSends).toEqual([{ roomId: "!group:home.example", key: "local:retry-1" }]);
        expect(port.startVerification).toHaveBeenCalledWith("@bob:other.example", "BOBDEV1");
        expect(await screen.findByText("Verify contact")).toBeInTheDocument();
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);

        // ChatHelpNotice via Chat options -> Browser storage & licences
        await user.click(screen.getByRole("button", { name: "Chat options" }));
        await user.click(await screen.findByText("Browser storage & licences"));
        expect(screen.getByText("How browser storage protects your chat")).toBeInTheDocument();
        expect(screen.getByRole("link", { name: "Third-party notices" })).toHaveAttribute(
            "href",
            "/licences/chat-crypto/THIRD-PARTY-NOTICES.txt",
        );
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);

        // DevicesModal via Chat options -> Devices + 403 recent_sign_in_required redirect
        await user.click(screen.getByRole("button", { name: "Chat options" }));
        await user.click(await screen.findByText("Devices"));
        expect(await screen.findByText("Work laptop")).toBeInTheDocument();

        vi.mocked(removeMatrixDevice).mockRejectedValueOnce(
            Object.assign(new Error("fresh"), { status: 403, code: "recent_sign_in_required" }),
        );
        await user.click(screen.getByRole("button", { name: "Remove" }));
        const confirmRemove = screen.getAllByRole("button", { name: "Remove" }).at(-1)!;
        await user.click(confirmRemove);

        expect(await screen.findByText("Sign in again to continue")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Sign in again" }));
        expect(onNavigateLogin).toHaveBeenCalledTimes(1);

        // Sign out of chat everywhere calls removeAllMatrixDevices and session.signOut()
        await user.click(screen.getByRole("button", { name: "Sign out of chat everywhere" }));
        await user.click(screen.getByRole("button", { name: "Sign out everywhere" }));
        expect(removeAllMatrixDevices).toHaveBeenCalledTimes(1);
        expect(session.signOut).toHaveBeenCalledTimes(1);
    });

    it("clears scoped state and re-runs loadDevices across locked -> elsewhere -> locked with the same userId:deviceId", async () => {
        const user = userEvent.setup();
        const port = createMockCryptoPort();
        port.userDevices.mockResolvedValue(
            ok([
                { userId: "@alice:home.example", deviceId: "THISDEV", displayName: "Web browser", signedByOwner: false, verified: false, blacklisted: false, isThisDevice: true },
                { userId: "@alice:home.example", deviceId: "OTHERDEV", displayName: "Work laptop", signedByOwner: true, verified: true, blacklisted: false, isThisDevice: false },
            ]),
        );

        const client = new FakeChatWorkspaceClient();
        const session = createFakeChatSession(port);
        render(<LiveHarness session={session} />);

        act(() => {
            session.emit({
                state: { phase: "locked", reason: "approve-this-browser", client: client as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        expect(await screen.findByText("Approve this browser from another device of yours")).toBeInTheDocument();
        await waitFor(() => expect(fetchMatrixDevices).toHaveBeenCalledTimes(1));

        await user.click(screen.getByRole("button", { name: "Show my devices" }));
        expect(await screen.findByText("Work laptop")).toBeInTheDocument();

        // Transition to elsewhere, then back to locked with the exact same client and userId:deviceId.
        act(() => {
            session.emit({
                state: { phase: "elsewhere", holder: "other-tab", notice: "open-elsewhere" },
                notice: null,
                cleanup: "none",
            });
        });
        expect(screen.getByText("Chat is open in another tab")).toBeInTheDocument();
        expect(screen.queryByText("Work laptop")).toBeNull();

        vi.mocked(fetchMatrixDevices).mockResolvedValueOnce(
            matrixOk({ devices: [{ deviceId: "THISDEV", displayName: "Web browser", lastSeenTs: 1_700_000_000_000 }] }),
        );
        vi.mocked(listMatrixDevices).mockResolvedValueOnce([
            { device_id: "THISDEV", display_name: "Web browser", last_seen_at: "2026-12-01T00:00:00Z" },
        ]);
        port.userDevices.mockResolvedValueOnce(
            ok([{ userId: "@alice:home.example", deviceId: "THISDEV", displayName: "Web browser", signedByOwner: false, verified: false, blacklisted: false, isThisDevice: true }]),
        );

        act(() => {
            session.emit({
                state: { phase: "locked", reason: "approve-this-browser", client: client as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        await waitFor(() => expect(fetchMatrixDevices).toHaveBeenCalledTimes(3));
        expect(await screen.findByText("No other approved device available")).toBeInTheDocument();
        // Stale DevicesModal must remain closed.
        expect(screen.queryByText("No other devices")).toBeNull();
    });

    it("guards in-flight removeAllDevices and acknowledgeIdentityUser against session expiry so late resolutions never affect a newer session", async () => {
        const user = userEvent.setup();
        const port = createMockCryptoPort();
        port.identityState.mockImplementation(async (uid: string) => {
            if (uid === "@bob:other.example") {
                return ok({
                    kind: "changed" as const,
                    userId: "@bob:other.example",
                    masterKey: "NEWKEY1234",
                    previousMasterKey: "OLDKEY5678",
                    was: "verified" as const,
                });
            }
            return ok({ kind: "own" as const, userId: uid, masterKey: "ALICEKEY", verified: true });
        });

        let resolveRemoveAll!: (v: { removed: number }) => void;
        vi.mocked(removeAllMatrixDevices).mockImplementationOnce(
            () => new Promise((r) => (resolveRemoveAll = r)),
        );

        let resolveAck!: (v: CryptoResult<{ action: "withdrawn"; syncWithinMs: number }>) => void;
        port.acknowledgeIdentityChange.mockImplementationOnce(
            () => new Promise((r) => (resolveAck = r)),
        );

        const client1 = new FakeChatWorkspaceClient();
        client1.setRooms([
            makeRoom({ roomId: "!group:home.example", name: "Room 1", directWith: null, joinedCount: 2 }),
        ]);
        client1.setMembers("!group:home.example", [
            { userId: "@alice:home.example", membership: "join", displayName: "Alice", powerLevel: 100 },
            { userId: "@bob:other.example", membership: "join", displayName: "Bob", powerLevel: 0 },
        ]);
        client1.setTimeline("!group:home.example", [
            {
                key: "local:retry-1",
                eventId: null,
                txnId: "retry-1",
                sender: "@alice:home.example",
                ts: null,
                state: {
                    s: "failed",
                    failure: { code: "identity-needs-acknowledgement", users: ["@bob:other.example"] },
                    text: "Paused msg",
                },
            },
        ]);

        const client2 = new FakeChatWorkspaceClient();
        const session = createFakeChatSession(port);
        render(<LiveHarness session={session} initialRoomId="!group:home.example" />);

        act(() => {
            session.emit({
                state: { phase: "ready", client: client1 as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        // 1) Start removeAllDevices, expire session, start new session, then resolve stale removeAllDevices.
        await user.click(await screen.findByRole("button", { name: "Chat options" }));
        await user.click(await screen.findByText("Devices"));
        await user.click(await screen.findByRole("button", { name: "Sign out of chat everywhere" }));
        await user.click(screen.getByRole("button", { name: "Sign out everywhere" }));
        await waitFor(() => expect(resolveRemoveAll).toBeDefined());

        // Also start acknowledgeIdentityUser on client1 after closing devices or directly while in client1?
        // Expire first to verify removeAllDevices guard, then test acknowledgeIdentityUser on a new session.
        act(() => {
            session.emit({ state: { phase: "expired", notice: "session-expired" }, notice: null, cleanup: "none" });
        });
        act(() => {
            session.emit({
                state: { phase: "ready", client: client1 as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        await act(async () => {
            resolveRemoveAll({ removed: 2 });
            await Promise.resolve();
        });
        expect(session.signOut).not.toHaveBeenCalled();

        // 2) Start acknowledgeIdentityUser (with rapid double-click guard) in client1, expire, enter client2, then resolve stale ack.
        await user.click(await screen.findByRole("button", { name: "Accept and verify again" }));
        expect(await screen.findByText("Security key changed")).toBeInTheDocument();
        const ackBtns = screen.getAllByRole("button", { name: "Accept and verify again" });
        const modalAckBtn = ackBtns[ackBtns.length - 1];
        await user.click(modalAckBtn);
        await user.click(modalAckBtn);
        expect(port.acknowledgeIdentityChange).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(resolveAck).toBeDefined());

        act(() => {
            session.emit({ state: { phase: "expired", notice: "session-expired" }, notice: null, cleanup: "none" });
        });
        act(() => {
            session.emit({
                state: { phase: "ready", client: client2 as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        await act(async () => {
            resolveAck(ok({ action: "withdrawn", syncWithinMs: 0 }));
            await Promise.resolve();
        });

        expect(client1.retriedSends).toEqual([]);
        expect(client2.retriedSends).toEqual([]);
        expect(port.startVerification).not.toHaveBeenCalled();
        expect(screen.queryByText("Verify contact")).toBeNull();
    });

    it("serializes back-to-back ready + sas-incoming events and never lets a slower acceptSas/startSas overwrite emoji or cancelled", async () => {
        const user = userEvent.setup();
        const port = createMockCryptoPort();
        const baseState: VerificationState = {
            flowId: "own-race-1",
            otherUserId: "@alice:home.example",
            otherDeviceId: "OTHERDEV",
            ownDevice: true,
            weStarted: true,
            phase: "requested",
            emoji: null,
            qrCode: null,
            cancelReason: null,
        };
        port.startVerification.mockResolvedValueOnce(ok(baseState));

        let resolveAcceptSas!: (v: CryptoResult<VerificationState>) => void;
        port.acceptSas.mockImplementationOnce(
            () => new Promise((r) => (resolveAcceptSas = r)),
        );

        const client = new FakeChatWorkspaceClient();
        const session = createFakeChatSession(port);
        render(<LiveHarness session={session} />);

        act(() => {
            session.emit({
                state: { phase: "locked", reason: "approve-this-browser", client: client as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        await user.click(await screen.findByRole("button", { name: "Verify this browser" }));
        expect(await screen.findByText("Waiting for the other device to accept…")).toBeInTheDocument();

        // Back-to-back ready + sas-incoming in one crypto-events batch.
        act(() => {
            client.emit({
                type: "crypto-events",
                events: [
                    { type: "verification", state: { ...baseState, phase: "ready" } },
                    { type: "verification", state: { ...baseState, phase: "sas-incoming" } },
                ],
            });
        });

        await waitFor(() => expect(port.acceptSas).toHaveBeenCalledWith("own-race-1"));
        expect(resolveAcceptSas).toBeDefined();

        // Emoji arrives while acceptSas is still pending.
        act(() => {
            client.emit({
                type: "crypto-events",
                events: [{ type: "verification", state: { ...baseState, phase: "emoji", emoji: [...SEVEN_EMOJI] } }],
            });
        });
        expect(await screen.findByText("Dog")).toBeInTheDocument();

        // Slower acceptSas resolves with sas-started (ready) — must NOT regress showing-emojis.
        await act(async () => {
            resolveAcceptSas(ok({ ...baseState, phase: "sas-started" }));
            await Promise.resolve();
        });
        expect(screen.getByText("Dog")).toBeInTheDocument();
        expect(screen.queryByText("Preparing emoji comparison…")).toBeNull();

        // Second race: slower startSas via modal button vs live cancelled event.
        const cancelFlowState: VerificationState = {
            ...baseState,
            flowId: "own-race-2",
            phase: "ready",
        };
        port.cancelVerification.mockResolvedValueOnce(
            ok({ ...baseState, phase: "cancelled", cancelReason: "m.user" }),
        );
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByText("Verification cancelled")).toBeInTheDocument();

        port.startVerification.mockResolvedValueOnce(ok(cancelFlowState));
        let resolveStartSas!: (v: CryptoResult<VerificationState>) => void;
        port.startSas.mockImplementationOnce(
            () => new Promise((r) => (resolveStartSas = r)),
        );

        await user.click(screen.getByRole("button", { name: "Start again" }));
        expect(await screen.findByRole("button", { name: "Compare emoji" })).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Compare emoji" }));
        await waitFor(() => expect(resolveStartSas).toBeDefined());

        act(() => {
            client.emit({
                type: "crypto-events",
                events: [{ type: "verification", state: { ...cancelFlowState, phase: "cancelled", cancelReason: "m.user" } }],
            });
        });
        expect(await screen.findByText("Verification cancelled")).toBeInTheDocument();

        await act(async () => {
            resolveStartSas(ok({ ...cancelFlowState, phase: "sas-started" }));
            await Promise.resolve();
        });
        expect(screen.getByText("Verification cancelled")).toBeInTheDocument();
        expect(screen.queryByText("Preparing emoji comparison…")).toBeNull();
    });

    it("surfaces VerificationModal on locked screen for auto-started showing-emojis and incoming own-device verification even after no-other-device was cached", async () => {
        const user = userEvent.setup();
        const port = createMockCryptoPort();
        vi.mocked(fetchMatrixDevices).mockResolvedValue(
            matrixOk({ devices: [{ deviceId: "THISDEV", displayName: "Web browser", lastSeenTs: 1_700_000_000_000 }] }),
        );
        vi.mocked(listMatrixDevices).mockResolvedValue([
            { device_id: "THISDEV", display_name: "Web browser", last_seen_at: "2026-12-01T00:00:00Z" },
        ]);
        port.userDevices.mockResolvedValue(
            ok([{ userId: "@alice:home.example", deviceId: "THISDEV", displayName: "Web browser", signedByOwner: false, verified: false, blacklisted: false, isThisDevice: true }]),
        );

        const client = new FakeChatWorkspaceClient();
        const session = createFakeChatSession(port);
        render(<LiveHarness session={session} />);

        act(() => {
            session.emit({
                state: { phase: "locked", reason: "approve-this-browser", client: client as never, newDevice: true },
                notice: null,
                cleanup: "none",
            });
        });

        expect(await screen.findByText("No other approved device available")).toBeInTheDocument();

        // 1) Auto-started own-device verification enters showing-emojis while locked -> auto-opens VerificationModal.
        const autoFlow: VerificationState = {
            flowId: "auto-own-1",
            otherUserId: "@alice:home.example",
            otherDeviceId: "OTHER2",
            ownDevice: true,
            weStarted: true,
            phase: "requested",
            emoji: null,
            qrCode: null,
            cancelReason: null,
        };
        act(() => {
            client.emit({
                type: "crypto-events",
                events: [
                    { type: "verification", state: autoFlow },
                    { type: "verification", state: { ...autoFlow, phase: "ready" } },
                    { type: "verification", state: { ...autoFlow, phase: "emoji", emoji: [...SEVEN_EMOJI] } },
                ],
            });
        });

        expect(await screen.findByText("Dog")).toBeInTheDocument();
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
        // Even though devicesState cached no-other-device, onOpenVerification is exposed.
        expect(screen.getByRole("button", { name: "Compare verification emoji" })).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Compare verification emoji" }));
        expect(await screen.findByText("Dog")).toBeInTheDocument();

        // Cancel autoFlow to test incoming own-device verification while locked.
        port.cancelVerification.mockResolvedValueOnce(ok({ ...autoFlow, phase: "cancelled", cancelReason: "m.user" }));
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await screen.findByText("Verification cancelled")).toBeInTheDocument();
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);

        // 2) Incoming own-device verification arrives while locked -> auto-opens VerificationModal and exposes Accept incoming verification.
        act(() => {
            client.emit({
                type: "crypto-events",
                events: [
                    {
                        type: "verification",
                        state: {
                            flowId: "inc-own-1",
                            otherUserId: "@alice:home.example",
                            otherDeviceId: "OTHER2",
                            ownDevice: true,
                            weStarted: false,
                            phase: "incoming",
                            emoji: null,
                            qrCode: null,
                            cancelReason: null,
                        },
                    },
                ],
            });
        });

        expect(
            await screen.findByText("Another browser or device on your account is asking to be verified."),
        ).toBeInTheDocument();
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
        expect(screen.getByRole("button", { name: "Accept incoming verification" })).toBeInTheDocument();
    });

    it("resets VerificationModal immediately in startVerificationFlow so Contact B never flashes or retains Contact A's completed/cancelled view", async () => {
        const user = userEvent.setup();
        const port = createMockCryptoPort();
        port.identityState.mockImplementation(async (uid: string) =>
            ok({ kind: "unknown" as const, userId: uid }),
        );
        port.userDevices.mockImplementation(async (uid: string) =>
            ok([
                {
                    userId: uid,
                    deviceId: uid === "@bob:other.example" ? "BOBDEV" : "CAROLDEV",
                    displayName: "Browser",
                    signedByOwner: true,
                    verified: false,
                    blacklisted: false,
                    isThisDevice: false,
                },
            ]),
        );

        const bobStart: VerificationState = {
            flowId: "bob-flow",
            otherUserId: "@bob:other.example",
            otherDeviceId: "BOBDEV",
            ownDevice: false,
            weStarted: true,
            phase: "requested",
            emoji: null,
            qrCode: null,
            cancelReason: null,
        };
        let resolveCarolStart!: (v: CryptoResult<VerificationState>) => void;
        port.startVerification
            .mockResolvedValueOnce(ok(bobStart))
            .mockImplementationOnce(() => new Promise((r) => (resolveCarolStart = r)));
        port.confirmSas.mockResolvedValueOnce(ok({ ...bobStart, phase: "done" }));

        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({ roomId: "!group:home.example", name: "Group", directWith: null, joinedCount: 3 }),
        ]);
        client.setMembers("!group:home.example", [
            { userId: "@alice:home.example", membership: "join", displayName: "Alice", powerLevel: 100 },
            { userId: "@bob:other.example", membership: "join", displayName: "Bob", powerLevel: 0 },
            { userId: "@carol:other.example", membership: "join", displayName: "Carol", powerLevel: 0 },
        ]);

        const session = createFakeChatSession(port);
        render(<LiveHarness session={session} initialRoomId="!group:home.example" />);

        act(() => {
            session.emit({
                state: { phase: "ready", client: client as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        await user.click(await screen.findByRole("button", { name: "Members" }));
        const verifyBtns = await screen.findAllByRole("button", { name: "Verify" });
        await user.click(verifyBtns[0]);
        expect(await screen.findByText("Waiting for the other device to accept…")).toBeInTheDocument();

        act(() => {
            client.emit({
                type: "crypto-events",
                events: [{ type: "verification", state: { ...bobStart, phase: "emoji", emoji: [...SEVEN_EMOJI] } }],
            });
        });
        await user.click(await screen.findByRole("button", { name: "They match" }));
        expect(await screen.findByText("Verification complete")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Done" }));

        // Start verification for Carol while Bob's "Verification complete" was the prior view.
        const verifyBtns2 = screen.getAllByRole("button", { name: "Verify" });
        await user.click(verifyBtns2[1]);
        await waitFor(() => expect(resolveCarolStart).toBeDefined());

        // During loading, Bob's "Verification complete" must NEVER flash.
        expect(screen.queryByText("Verification complete")).toBeNull();
        expect(screen.getByText("No verification is in progress right now.")).toBeInTheDocument();

        // When Carol's startVerification fails, Bob's view must STILL not show; error must show.
        await act(async () => {
            resolveCarolStart({
                ok: false,
                error: { code: "transport-failed", message: "net", retryable: true, request: null },
            });
            await Promise.resolve();
        });
        expect(screen.queryByText("Verification complete")).toBeNull();
        expect(screen.getByText("Couldn't reach the server. Try again.")).toBeInTheDocument();

        // Now verify Bob -> cancel Bob -> start Carol (slow) -> Carol must never flash "Verification cancelled".
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
        const bobCancelFlow: VerificationState = { ...bobStart, flowId: "bob-flow-cancel" };
        port.startVerification.mockResolvedValueOnce(ok(bobCancelFlow));
        port.cancelVerification.mockResolvedValueOnce(
            ok({ ...bobCancelFlow, phase: "cancelled", cancelReason: "m.user" }),
        );
        await user.click(screen.getAllByRole("button", { name: "Verify" })[0]);
        expect(await screen.findByText("Waiting for the other device to accept…")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Cancel verification" }));
        expect(await screen.findByText("Verification cancelled")).toBeInTheDocument();
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);

        let resolveCarolStart2!: (v: CryptoResult<VerificationState>) => void;
        port.startVerification.mockImplementationOnce(
            () => new Promise((r) => (resolveCarolStart2 = r)),
        );
        await user.click(screen.getAllByRole("button", { name: "Verify" })[1]);
        await waitFor(() => expect(resolveCarolStart2).toBeDefined());
        expect(screen.queryByText("Verification cancelled")).toBeNull();

        await act(async () => {
            resolveCarolStart2({
                ok: false,
                error: { code: "transport-failed", message: "net", retryable: true, request: null },
            });
            await Promise.resolve();
        });
        expect(screen.queryByText("Verification cancelled")).toBeNull();
        expect(screen.getByText("Couldn't reach the server. Try again.")).toBeInTheDocument();
    });

    it("retries member identityState after transient errors and clears device errors on retry", async () => {
        const user = userEvent.setup();
        const port = createMockCryptoPort();
        port.identityState
            .mockResolvedValueOnce({ ok: false, error: { code: "transport-failed", message: "net", retryable: true, request: null } })
            .mockResolvedValue(ok({ kind: "verified" as const, userId: "@bob:other.example", masterKey: "BOBKEY" }));

        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({ roomId: "!dm:home.example", name: null, directWith: "@bob:other.example", joinedCount: 2 }),
        ]);
        client.setMembers("!dm:home.example", [
            { userId: "@alice:home.example", membership: "join", displayName: "Alice", powerLevel: 100 },
            { userId: "@bob:other.example", membership: "join", displayName: "Bob", powerLevel: 0 },
        ]);

        const session = createFakeChatSession(port);
        render(<LiveHarness session={session} initialRoomId="!dm:home.example" />);

        act(() => {
            session.emit({
                state: { phase: "ready", client: client as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        await waitFor(() => expect(port.identityState).toHaveBeenCalledWith("@bob:other.example"));

        // Transient error did NOT permanently cache @bob:other.example; next rooms event retries and succeeds.
        act(() => {
            client.emit({ type: "rooms" });
        });
        await waitFor(() => expect(port.identityState).toHaveBeenCalledTimes(3));

        // Device removal error is cleared when starting a retry.
        await user.click(screen.getByRole("button", { name: "Chat options" }));
        await user.click(await screen.findByText("Devices"));
        expect(await screen.findByText("Work laptop")).toBeInTheDocument();

        vi.mocked(removeMatrixDevice).mockRejectedValueOnce(new Error("boom"));
        await user.click(screen.getByRole("button", { name: "Remove" }));
        await user.click(screen.getAllByRole("button", { name: "Remove" }).at(-1)!);
        expect(await screen.findByText("Couldn't remove that device. Try again.")).toBeInTheDocument();

        let resolveRetry!: () => void;
        vi.mocked(removeMatrixDevice).mockImplementationOnce(
            () => new Promise<void>((r) => (resolveRetry = r)),
        );
        await user.click(screen.getByRole("button", { name: "Remove" }));
        await user.click(screen.getAllByRole("button", { name: "Remove" }).at(-1)!);
        await waitFor(() => expect(resolveRetry).toBeDefined());
        expect(screen.queryByText("Couldn't remove that device. Try again.")).toBeNull();

        await act(async () => {
            resolveRetry();
            await Promise.resolve();
        });
    });

    it("routes agent identity changes separately without blocking human sends and acknowledges only on explicit click", async () => {
        const user = userEvent.setup();
        const agentId = "@aaaaaaaaaaaaaaaaaaaa2:home.example";
        const port = createMockCryptoPort();
        port.identityState.mockImplementation(async (uid) =>
            ok(
                uid === agentId
                    ? {
                          kind: "changed" as const,
                          userId: agentId,
                          masterKey: "NEWKEY",
                          previousMasterKey: "OLDKEY",
                          was: "pinned" as const,
                      }
                    : { kind: "verified" as const, userId: uid, masterKey: "KEY" },
            ),
        );

        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!group:home.example",
                name: "Working Group",
                directWith: null,
                agents: deriveRoomAgentState(
                    { "@alice:home.example": [agentId] },
                    { [agentId]: { owner: "@alice:home.example", runtime: "private-agent" } },
                    { "@alice:home.example": { m: "join", n: "Alice" } },
                ),
            }),
        ]);
        client.setMembers("!group:home.example", [
            { userId: "@alice:home.example", membership: "join", displayName: "Alice", powerLevel: 100 },
            { userId: agentId, membership: "join", displayName: "Agent", powerLevel: 0 },
        ]);

        const session = createFakeChatSession(port);
        render(<LiveHarness session={session} initialRoomId="!group:home.example" />);

        act(() => {
            session.emit({
                state: { phase: "ready", client: client as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        expect(
            await screen.findByText(
                "An agent's identity changed. Its artifacts won't appear until you accept the new identity.",
            ),
        ).toBeInTheDocument();
        expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled();
        expect(screen.queryByText(/Messages in this room are paused/)).toBeNull();
        expect(port.acknowledgeIdentityChange).not.toHaveBeenCalled();

        await user.click(
            screen.getByRole("button", { name: "Accept new agent identity" }),
        );
        await waitFor(() =>
            expect(port.acknowledgeIdentityChange).toHaveBeenCalledWith(agentId),
        );
    });

    it("wires live agentActions when agents are enabled (with ownPrincipal: null for grants/remove, and addOwnAgent when principal present)", async () => {
        const user = userEvent.setup();
        const port = createMockCryptoPort();
        const agentId = "@aaaaaaaaaaaaaaaaaaaa2:home.example";
        const roomId = "!group:home.example";

        const activeGrant: AgentThreadGrant = {
            id: "grant-live-1",
            principal_id: "principal-1",
            owner_user_id: "user-1",
            room_id: roomId,
            label: "Quarterly Working Group Grant",
            kinds: ["document", "external"],
            max_per_hour: 10,
            max_per_day: 40,
            standing: false,
            expires_at: "2027-03-13T00:00:00.000Z",
            state: "active",
            revoke_reason: null,
            created_at: "2026-12-13T00:00:00.000Z",
            activated_at: "2026-12-13T00:01:00.000Z",
            revoked_at: null,
        };
        const revokedGrant: AgentThreadGrant = {
            ...activeGrant,
            state: "revoked",
            revoke_reason: "owner",
            revoked_at: "2026-12-13T01:00:00.000Z",
        };
        vi.mocked(listAgentThreadGrants).mockResolvedValue([activeGrant]);
        vi.mocked(revokeAgentThreadGrant).mockResolvedValue(revokedGrant);
        vi.mocked(createAgentThreadGrant).mockResolvedValue({
            ...activeGrant,
            id: "grant-live-2",
            state: "pending",
        });

        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId,
                name: "Working Group",
                directWith: null,
                agents: deriveRoomAgentState(
                    { "@alice:home.example": [agentId] },
                    { [agentId]: { owner: "@alice:home.example", runtime: "private-agent" } },
                    { "@alice:home.example": { m: "join", n: "Alice" } },
                ),
            }),
        ]);
        client.setMembers(roomId, [
            { userId: "@alice:home.example", membership: "join", displayName: "Alice", powerLevel: 100 },
        ]);
        client.setTimeline(roomId, []);

        const session = createFakeChatSession(port);
        render(<LiveHarness session={session} initialRoomId={roomId} />);

        act(() => {
            session.emit({
                state: { phase: "ready", client: client as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        // Probe completes -> Agent grants menu item appears in Chat options
        await user.click(await screen.findByRole("button", { name: "Chat options" }));
        await user.click(await screen.findByText("Agent grants"));
        expect(
            await screen.findByText("Quarterly Working Group Grant"),
        ).toBeInTheDocument();

        // Revoking from AgentGrantsModal calls revokeAgentThreadGrant AND cleans up x.agent.grant
        await user.click(screen.getByRole("button", { name: "Revoke" }));
        await user.click(screen.getAllByRole("button", { name: "Revoke" }).at(-1)!);
        await waitFor(() =>
            expect(revokeAgentThreadGrant).toHaveBeenCalledWith("grant-live-1", undefined),
        );
        await waitFor(() =>
            expect(setMatrixAgentGrant).toHaveBeenCalledWith(
                expect.anything(),
                { roomId, agents: [] },
                { signal: undefined },
            ),
        );
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);

        // With ownPrincipal: null, Add my agent stays disabled with clear copy, while Remove works live
        await user.click(await screen.findByRole("button", { name: "Members" }));
        expect(screen.getByText("No agent is set up on this account yet.")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Add my agent" })).toBeDisabled();

        vi.mocked(revokeAgentThreadGrant).mockClear();
        vi.mocked(setMatrixAgentGrant).mockClear();
        await user.click(screen.getByRole("button", { name: "Remove" }));
        await user.click(screen.getAllByRole("button", { name: "Remove" }).at(-1)!);
        await waitFor(() =>
            expect(revokeAgentThreadGrant).toHaveBeenCalledWith("grant-live-1", undefined),
        );
        await waitFor(() =>
            expect(setMatrixAgentGrant).toHaveBeenCalledWith(
                expect.anything(),
                { roomId, agents: [] },
                { signal: undefined },
            ),
        );

        // When ownPrincipal is supplied, addOwnAgent wires createAgentThreadGrant -> setAgentGrant -> invite
        const session2 = createFakeChatSession(port);
        const gateRef: { current: ChatReadySession | null } = { current: null };
        render(
            <LiveHarness
                session={session2}
                initialRoomId={roomId}
                ownPrincipal={{ principalId: "principal-1", agentUserId: agentId }}
                onReadyGate={(g) => {
                    gateRef.current = g;
                }}
            />,
        );
        act(() => {
            session2.emit({
                state: { phase: "ready", client: client as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });
        await waitFor(() => expect(gateRef.current?.agentActions).toBeDefined());
        const addRes = await gateRef.current!.agentActions!.addOwnAgent!({
            roomId,
            label: "Quarterly Working Group Grant",
            kinds: ["document"],
            standing: false,
            existingAgents: [],
            isDirect: false,
        });
        expect(addRes.ok).toBe(true);
        expect(createAgentThreadGrant).toHaveBeenCalled();
        expect(inviteMatrixUser).toHaveBeenCalledWith(
            expect.anything(),
            { roomId, userId: agentId },
            { signal: undefined },
        );
    });

    it("hides agent grants UI cleanly without error banners when server returns 404 agent_threads_unavailable", async () => {
        const user = userEvent.setup();
        const port = createMockCryptoPort();
        vi.mocked(listAgentThreadGrants).mockRejectedValue(
            new MikeApiError({
                status: 404,
                code: "agent_threads_unavailable",
                message: "Agent threads are not available on this server.",
            }),
        );

        const client = new FakeChatWorkspaceClient();
        const roomId = "!group:home.example";
        client.setRooms([makeRoom({ roomId, name: "Working Group", directWith: null })]);
        client.setMembers(roomId, [
            { userId: "@alice:home.example", membership: "join", displayName: "Alice", powerLevel: 100 },
        ]);
        client.setTimeline(roomId, []);

        const gateRef: { current: ChatReadySession | null } = { current: null };
        const session = createFakeChatSession(port);
        render(
            <LiveHarness
                session={session}
                initialRoomId={roomId}
                onReadyGate={(g) => {
                    gateRef.current = g;
                }}
            />,
        );

        act(() => {
            session.emit({
                state: { phase: "ready", client: client as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        await waitFor(() => expect(listAgentThreadGrants).toHaveBeenCalledTimes(1));
        expect(gateRef.current).not.toBeNull();
        expect(gateRef.current?.agentActions).toBeUndefined();

        // Normal /chat usage works without error alerts and Agent grants menu is hidden
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled();
        await user.click(screen.getByRole("button", { name: "Chat options" }));
        expect(await screen.findByText("Devices")).toBeInTheDocument();
        expect(screen.queryByText("Agent grants")).toBeNull();
    });

    it("guards async agentActions callbacks with sessionGenRef so stale sessions cannot mutate state or call Matrix", async () => {
        const port = createMockCryptoPort();
        const agentId = "@aaaaaaaaaaaaaaaaaaaa2:home.example";
        const roomId = "!group:home.example";
        const client1 = new FakeChatWorkspaceClient();
        const client2 = new FakeChatWorkspaceClient();
        client1.setRooms([makeRoom({ roomId, name: "R1", directWith: null })]);
        client2.setRooms([makeRoom({ roomId, name: "R2", directWith: null })]);

        const gateRef: { current: ChatReadySession | null } = { current: null };
        const session = createFakeChatSession(port);
        render(
            <LiveHarness
                session={session}
                ownPrincipal={{ principalId: "principal-1", agentUserId: agentId }}
                onReadyGate={(g) => {
                    gateRef.current = g;
                }}
            />,
        );

        act(() => {
            session.emit({
                state: { phase: "ready", client: client1 as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
        });

        await waitFor(() => expect(gateRef.current?.agentActions).toBeDefined());
        const staleActions = gateRef.current!.agentActions!;

        // 1) In-flight createAgentThreadGrant settles AFTER session switches -> must NOT call setAgentGrant or invite
        let resolveCreate!: (g: AgentThreadGrant) => void;
        vi.mocked(createAgentThreadGrant).mockImplementationOnce(
            () => new Promise((r) => (resolveCreate = r)),
        );
        vi.mocked(revokeAgentThreadGrant).mockResolvedValue({} as AgentThreadGrant);

        const inFlightAdd = staleActions.addOwnAgent!({
            roomId,
            label: "R1",
            kinds: ["document"],
            standing: false,
            existingAgents: [],
            isDirect: false,
        });
        await waitFor(() => expect(resolveCreate).toBeDefined());

        // Switch to a new session/client
        act(() => {
            session.emit({
                state: { phase: "expired", notice: "session-expired" },
                notice: null,
                cleanup: "none",
            });
        });
        await act(async () => {
            session.emit({
                state: { phase: "ready", client: client2 as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
            await Promise.resolve();
        });

        let addOutcome!: Awaited<typeof inFlightAdd>;
        await act(async () => {
            resolveCreate({
                id: "stale-grant-1",
                principal_id: "principal-1",
                owner_user_id: "user-1",
                room_id: roomId,
                label: "R1",
                kinds: ["document"],
                max_per_hour: 10,
                max_per_day: 40,
                standing: false,
                expires_at: "2027-03-13T00:00:00.000Z",
                state: "pending",
                revoke_reason: null,
                created_at: "2026-12-13T00:00:00.000Z",
                activated_at: null,
                revoked_at: null,
            });
            addOutcome = await inFlightAdd;
        });
        expect(addOutcome).toMatchObject({ ok: false, code: "session-ended" });
        expect(setMatrixAgentGrant).not.toHaveBeenCalled();
        expect(inviteMatrixUser).not.toHaveBeenCalled();

        // 2) Calling stale callbacks directly after session switch does not hit backend or Matrix
        vi.mocked(listAgentThreadGrants).mockClear();
        vi.mocked(revokeAgentThreadGrant).mockClear();
        await expect(staleActions.listGrants()).rejects.toThrow();
        await expect(staleActions.revokeGrant!("g-old")).rejects.toThrow();
        expect(await staleActions.removeOwnAgent!({ roomId, agentUserId: agentId })).toMatchObject({
            ok: false,
            code: "session-ended",
        });
        expect(listAgentThreadGrants).not.toHaveBeenCalled();
        expect(revokeAgentThreadGrant).not.toHaveBeenCalled();
        expect(setMatrixAgentGrant).not.toHaveBeenCalled();
    });

    it("gates interactive chat rooms behind TermsAcceptanceGate when accepted === false and syncs blocks + m.ignored_user_list", async () => {
        const user = userEvent.setup();
        vi.mocked(getChatTermsStatus).mockResolvedValueOnce({
            currentVersion: "2026-12-13",
            accepted: false,
            acceptedAt: null,
        });
        vi.mocked(acceptChatTerms).mockResolvedValueOnce({
            currentVersion: "2026-12-13",
            accepted: true,
            acceptedAt: "2026-12-13T02:00:00.000Z",
        });
        const createdBlock = {
            id: "blk-1",
            blockKind: "user" as const,
            target: "@bob:other.example",
            createdAt: "2026-12-13T02:01:00.000Z",
        };
        vi.mocked(createSafetyBlock).mockResolvedValueOnce(createdBlock);
        vi.mocked(deleteSafetyBlock).mockResolvedValueOnce(undefined);
        vi.mocked(submitSafetyReport).mockResolvedValueOnce({
            id: "rep-1",
            targetKind: "user",
            reason: "harassment",
            status: "open",
            reviewQueue: "operator-safety",
            createdAt: "2026-12-13T02:02:00.000Z",
        });

        const port = createMockCryptoPort();
        const session = createFakeChatSession(port);
        const client = new FakeChatWorkspaceClient();
        client.setRooms([
            makeRoom({
                roomId: "!r1:home.example",
                name: "Secret Room",
                directWith: null,
            }),
        ]);
        client.setTimeline("!r1:home.example", []);

        let latestGate: ChatReadySession | null = null;
        render(
            <LiveHarness
                session={session}
                initialRoomId="!r1:home.example"
                onReadyGate={(g) => {
                    latestGate = g;
                }}
            />,
        );

        await act(async () => {
            session.emit({
                state: { phase: "ready", client: client as never, newDevice: false },
                notice: null,
                cleanup: "none",
            });
            await Promise.resolve();
        });

        // TermsAcceptanceGate blocks chat rooms before accepted === true
        expect(
            screen.getByText("Accept chat terms to continue"),
        ).toBeInTheDocument();
        expect(screen.queryByText("Secret Room")).toBeNull();
        expect(listSafetyBlocks).not.toHaveBeenCalled();

        const checkbox = screen.getByRole("checkbox");
        const acceptBtn = screen.getByRole("button", {
            name: "Accept and continue",
        });
        expect(acceptBtn).toBeDisabled();

        await user.click(checkbox);
        expect(acceptBtn).toBeEnabled();
        await user.click(acceptBtn);

        await waitFor(() =>
            expect(
                screen.getByRole("heading", { name: "Secret Room" }),
            ).toBeInTheDocument(),
        );
        expect(acceptChatTerms).toHaveBeenCalledWith({
            termsVersion: "2026-12-13",
        });
        await waitFor(() =>
            expect(listSafetyBlocks).toHaveBeenCalledTimes(1),
        );

        // Safety actions create/delete blocks and sync m.ignored_user_list best-effort
        await act(async () => {
            await latestGate!.safetyActions!.createBlock({
                blockKind: "user",
                target: "@bob:other.example",
            });
        });
        expect(setMatrixIgnoredUsers).toHaveBeenCalledWith(
            expect.anything(),
            ["@bob:other.example"],
            { signal: undefined },
        );

        await act(async () => {
            await latestGate!.safetyActions!.deleteBlock("blk-1");
        });
        expect(setMatrixIgnoredUsers).toHaveBeenLastCalledWith(
            expect.anything(),
            [],
            { signal: undefined },
        );

        await act(async () => {
            await latestGate!.safetyActions!.submitReport({
                targetKind: "user",
                roomId: "!r1:home.example",
                reportedMatrixUserId: "@bob:other.example",
                reason: "harassment",
            });
        });
        expect(submitSafetyReport).toHaveBeenCalledTimes(1);
    });
});
