import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
    Result as CryptoResult,
    TrustCryptoPort,
    VerificationState,
} from "@/app/lib/chat/cryptoPortTypes";
import { devices as fetchMatrixDevices } from "@/app/lib/chat/matrix/api";
import { ok as matrixOk } from "@/app/lib/chat/matrix/result";
import type { ChatSession } from "@/app/lib/chat/session/session";
import type { ChatSessionSnapshot } from "@/app/lib/chat/session/types";
import {
    listMatrixDevices,
    listOrgs,
    removeAllMatrixDevices,
    removeMatrixDevice,
    resolveMatrixContacts,
} from "@/app/lib/mikeApi";
import { Modal } from "@/app/components/modals/Modal";
import { ChatGate } from "./ChatGate";
import { ChatHelpNotice } from "./ChatHelpNotice";
import { DevicesModal } from "./DevicesModal";
import { IdentityChangeModal } from "./IdentityChangeModal";
import { VerificationModal } from "./VerificationModal";
import { FakeChatWorkspaceClient, makeRoom } from "./__tests__/fakeChatClient";
import { useLiveChatGate } from "./useLiveChatGate";

vi.mock("@/app/lib/chat/matrix/api", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/app/lib/chat/matrix/api")>();
    return {
        ...actual,
        devices: vi.fn(),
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
}: {
    session: ChatSession;
    onNavigateLogin?: () => void;
    onChatOff?: () => void;
    initialRoomId?: string | null;
}) {
    const live = useLiveChatGate({
        enabled: true,
        appUserId: "user-1",
        createSession: () => session,
        onNavigateLogin,
        onChatOff,
    });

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
});
