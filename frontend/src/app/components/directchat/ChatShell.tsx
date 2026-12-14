"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, MessageSquare } from "lucide-react";
import type {
    MemberState,
    RoomSummary,
    SyncStatus,
    TimelineView,
} from "@/app/lib/chat/model";
import type { AgentThreadGrant } from "@/app/lib/mikeApi";
import { readMutedRooms, toggleMutedRoom } from "@/app/lib/chat/safetyActions";
import { EmptyState } from "@/app/components/ui/empty-state";
import { LIQUID_GLASS_FLOAT_CLASS } from "@/app/components/ui/liquid-surface";
import { GlassIconButtonUI } from "@/shared/ui/GlassIconButtonUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { cn } from "@/app/lib/utils";
import { AgentGrantsModal } from "./agents/AgentGrantsModal";
import { BlockedUsersModal } from "./safety/BlockedUsersModal";
import { InviteCard } from "./InviteCard";
import { InviteMemberModal } from "./InviteMemberModal";
import { NewChatModal } from "./NewChatModal";
import { RoomList } from "./RoomList";
import { RoomView } from "./RoomView";
import { StatusBanners } from "./StatusBanners";
import { roomDisplayTitle } from "./messages";
import type { ChatReadySession, ChatWorkspaceClient } from "./types";

interface ChatShellProps {
    session: ChatReadySession;
    initialRoomId?: string | null;
    onSelectRoomRoute?: (roomId: string | null) => void;
}

interface ClientSnapshot {
    readonly rooms: readonly RoomSummary[];
    readonly membersMap: ReadonlyMap<string, readonly MemberState[]>;
    readonly status: SyncStatus;
    readonly selectedRoom: RoomSummary | null;
    readonly selectedMembers: readonly MemberState[];
    readonly selectedTimeline: TimelineView | null;
}

function readClientSnapshot(
    client: ChatWorkspaceClient,
    selectedRoomId: string | null,
): ClientSnapshot {
    const rooms = client.rooms();
    const membersMap = new Map<string, readonly MemberState[]>();
    for (const room of rooms) {
        membersMap.set(room.roomId, client.members(room.roomId));
    }
    const selectedRoom =
        selectedRoomId !== null ? client.room(selectedRoomId) : null;
    const isJoinedRoom = selectedRoom?.membership === "join";
    return {
        rooms,
        membersMap,
        status: client.status(),
        selectedRoom,
        selectedMembers:
            isJoinedRoom && selectedRoom !== null
                ? (membersMap.get(selectedRoom.roomId) ?? [])
                : [],
        selectedTimeline:
            isJoinedRoom && selectedRoom !== null
                ? client.timeline(selectedRoom.roomId)
                : null,
    };
}

/**
 * Main two-pane chat workspace rendered once the C3 session gate reaches `ready`.
 * Keeps unsent draft text in memory only and registers a `beforeunload` warning
 * while any draft or `status.unsentAtRisk` message has not reached the server.
 */
export function ChatShell({
    session,
    initialRoomId = null,
    onSelectRoomRoute,
}: ChatShellProps) {
    const {
        client,
        ownUserId,
        newDeviceNotice,
        onDismissNewDeviceNotice,
        identityChangedUsers,
        identityChangedVerifiedUsers,
        memberIdentity,
        onAcceptIdentityChange,
        onShowIdentityDetails,
        onVerifyMember,
        agentIdentityChangedUsers,
        onAcceptAgentIdentityChange,
        agentActions,
        safetyActions,
        roomActions,
        onAcceptInvite,
        onDeclineInvite,
        onLeaveRoom,
        onInviteMember,
        onNewChat,
        onShowDevices,
        onShowHelp,
        resolveArtifactEmbed,
        embedOriginConfig,
        roomsLoading = false,
        timelineLoading = false,
    } = session;

    const [selectedRoomId, setSelectedRoomId] = useState<string | null>(
        initialRoomId,
    );
    const selectedRoomIdRef = useRef<string | null>(initialRoomId);
    const inviteBusyRef = useRef<Set<string>>(new Set());
    const [snapshot, setSnapshot] = useState<ClientSnapshot>(() =>
        readClientSnapshot(client, initialRoomId),
    );
    // In-memory only (D-UNSENT-TEXT): never written to IndexedDB or Web Storage.
    const [drafts, setDrafts] = useState<Record<string, string>>({});
    const [hiddenAgentRooms, setHiddenAgentRooms] = useState<
        Record<string, boolean>
    >({});
    const [newChatOpen, setNewChatOpen] = useState(false);
    const [grantsModalOpen, setGrantsModalOpen] = useState(false);
    const [blockedUsersModalOpen, setBlockedUsersModalOpen] = useState(false);
    const [mutedRoomIds, setMutedRoomIds] = useState<ReadonlySet<string>>(() =>
        readMutedRooms(ownUserId),
    );
    const [inviteModalRoomId, setInviteModalRoomId] = useState<string | null>(
        null,
    );
    const [inviteBusy, setInviteBusy] = useState<
        Record<string, "accept" | "decline">
    >({});
    const [inviteErrors, setInviteErrors] = useState<Record<string, string>>(
        {},
    );

    useEffect(() => {
        selectedRoomIdRef.current = initialRoomId;
        setSelectedRoomId(initialRoomId);
    }, [initialRoomId]);

    useEffect(() => {
        setSnapshot(readClientSnapshot(client, selectedRoomId));
        return client.subscribe(() => {
            setSnapshot(readClientSnapshot(client, selectedRoomId));
        });
    }, [client, selectedRoomId]);

    const {
        rooms,
        membersMap,
        status,
        selectedRoom,
        selectedMembers,
        selectedTimeline,
    } = snapshot;

    const selectedJoinedRoom =
        selectedRoom?.membership === "join" ? selectedRoom : null;
    const selectedInviteRoom =
        selectedRoom?.membership === "invite" ? selectedRoom : null;
    const focusedJoinedRoomId = selectedJoinedRoom?.roomId ?? null;

    useEffect(() => {
        client.focusRoom(focusedJoinedRoomId);
        return () => client.focusRoom(null);
    }, [client, focusedJoinedRoomId]);

    const hasUnsentDraft = Object.values(drafts).some(
        (text) => text.trim().length > 0,
    );
    const warnBeforeUnload = hasUnsentDraft || status.unsentAtRisk > 0;

    useEffect(() => {
        if (!warnBeforeUnload) return;
        function handleBeforeUnload(event: BeforeUnloadEvent) {
            event.preventDefault();
            event.returnValue = "";
        }
        window.addEventListener("beforeunload", handleBeforeUnload);
        return () =>
            window.removeEventListener("beforeunload", handleBeforeUnload);
    }, [warnBeforeUnload]);

    const membersByRoom = useCallback(
        (id: string) => membersMap.get(id) ?? [],
        [membersMap],
    );

    function selectRoom(roomId: string | null) {
        selectedRoomIdRef.current = roomId;
        setSelectedRoomId(roomId);
        onSelectRoomRoute?.(roomId);
    }

    function clearInviteBusy(roomId: string) {
        setInviteBusy((prev) => {
            if (!Object.hasOwn(prev, roomId)) return prev;
            const next = { ...prev };
            delete next[roomId];
            return next;
        });
    }

    function clearInviteError(roomId: string) {
        setInviteErrors((prev) => {
            if (!Object.hasOwn(prev, roomId)) return prev;
            const next = { ...prev };
            delete next[roomId];
            return next;
        });
    }

    async function handleInviteAction(
        roomId: string,
        kind: "accept" | "decline",
    ) {
        if (inviteBusyRef.current.has(roomId)) return;
        const handler =
            kind === "accept"
                ? roomActions
                    ? (id: string) => roomActions.acceptInvite(id)
                    : onAcceptInvite
                : roomActions
                  ? (id: string) => roomActions.declineInvite(id)
                  : onDeclineInvite;
        if (!handler) return;

        inviteBusyRef.current.add(roomId);
        clearInviteError(roomId);
        setInviteBusy((prev) => ({ ...prev, [roomId]: kind }));
        try {
            const res = await handler(roomId);
            if (res && "ok" in res) {
                if (!res.ok) {
                    setInviteErrors((prev) => ({
                        ...prev,
                        [roomId]: res.message,
                    }));
                    return;
                }
                if (kind === "accept") {
                    selectRoom(res.roomId);
                } else if (selectedRoomIdRef.current === roomId) {
                    selectRoom(null);
                }
            }
        } catch {
            setInviteErrors((prev) => ({
                ...prev,
                [roomId]:
                    kind === "accept"
                        ? "Could not join this room. Please try again."
                        : "Could not decline this invite. Please try again.",
            }));
        } finally {
            inviteBusyRef.current.delete(roomId);
            clearInviteBusy(roomId);
        }
    }

    async function handleLeaveRoom(roomId: string) {
        const handler = roomActions
            ? (id: string) => roomActions.leaveRoom(id)
            : onLeaveRoom;
        if (!handler) return;
        const res = await handler(roomId);
        const succeeded = !res || !("ok" in res) || res.ok;
        if (succeeded) {
            setDrafts((prev) => {
                if (!Object.hasOwn(prev, roomId)) return prev;
                const next = { ...prev };
                delete next[roomId];
                return next;
            });
            if (selectedRoomIdRef.current === roomId) {
                selectRoom(null);
            }
        }
        return res;
    }

    const canNewChat = Boolean(roomActions || onNewChat);
    const canAcceptInvite = Boolean(roomActions || onAcceptInvite);
    const canDeclineInvite = Boolean(roomActions || onDeclineInvite);
    const canLeaveRoom = Boolean(roomActions || onLeaveRoom);
    const canInviteMember = Boolean(roomActions || onInviteMember);

    function handleNewChatTrigger() {
        if (roomActions) {
            setNewChatOpen(true);
        }
        onNewChat?.();
    }

    function handleInviteMemberTrigger(roomId: string) {
        if (roomActions) {
            setInviteModalRoomId(roomId);
        }
        onInviteMember?.(roomId);
    }

    const inviteModalRoom =
        inviteModalRoomId !== null
            ? rooms.find((r) => r.roomId === inviteModalRoomId) ?? null
            : null;
    const inviteModalMembers =
        inviteModalRoom !== null ? membersByRoom(inviteModalRoom.roomId) : [];

    const showRoomPaneOnMobile =
        selectedJoinedRoom !== null || selectedInviteRoom !== null;

    return (
        <div className="flex h-full min-h-0 w-full flex-1 p-2 md:p-3">
            <div
                className={cn(
                    "flex h-full min-h-0 w-full overflow-hidden rounded-2xl",
                    LIQUID_GLASS_FLOAT_CLASS,
                )}
            >
                <div
                    className={cn(
                        "h-full min-h-0 w-full shrink-0 md:w-72 lg:w-80",
                        showRoomPaneOnMobile ? "hidden md:block" : "block",
                    )}
                >
                    <RoomList
                        rooms={rooms}
                        membersByRoom={membersByRoom}
                        selectedRoomId={selectedJoinedRoom?.roomId ?? null}
                        status={status}
                        loading={roomsLoading}
                        onSelectRoom={(id) => selectRoom(id)}
                        onNewChat={
                            canNewChat ? handleNewChatTrigger : undefined
                        }
                        onAcceptInvite={
                            canAcceptInvite
                                ? (id) => void handleInviteAction(id, "accept")
                                : undefined
                        }
                        onDeclineInvite={
                            canDeclineInvite
                                ? (id) => void handleInviteAction(id, "decline")
                                : undefined
                        }
                        inviteBusy={inviteBusy}
                        inviteErrors={inviteErrors}
                        onShowDevices={onShowDevices}
                        onShowAgentGrants={
                            agentActions
                                ? () => setGrantsModalOpen(true)
                                : undefined
                        }
                        onShowBlockedUsers={
                            safetyActions
                                ? () => setBlockedUsersModalOpen(true)
                                : undefined
                        }
                        onShowHelp={onShowHelp}
                        blockedEntries={safetyActions?.blocks}
                        mutedRoomIds={mutedRoomIds}
                    />
                </div>

                <div
                    className={cn(
                        "flex h-full min-h-0 min-w-0 flex-1 flex-col",
                        showRoomPaneOnMobile ? "flex" : "hidden md:flex",
                    )}
                >
                    {selectedJoinedRoom ? (
                        <RoomView
                            room={selectedJoinedRoom}
                            ownUserId={ownUserId}
                            members={selectedMembers}
                            timeline={selectedTimeline}
                            status={status}
                            draft={drafts[selectedJoinedRoom.roomId] ?? ""}
                            onDraftChange={(value) =>
                                setDrafts((prev) => ({
                                    ...prev,
                                    [selectedJoinedRoom.roomId]: value,
                                }))
                            }
                            onSend={(text, options) =>
                                client.sendText(
                                    selectedJoinedRoom.roomId,
                                    text,
                                    options,
                                )
                            }
                            onRetrySend={(key) =>
                                client.retrySend(selectedJoinedRoom.roomId, key)
                            }
                            onDiscardSend={(key) =>
                                client.discardSend(selectedJoinedRoom.roomId, key)
                            }
                            onLoadOlder={() =>
                                client.loadOlder(selectedJoinedRoom.roomId)
                            }
                            onAcknowledgeContentLoss={() =>
                                client.acknowledgeContentLoss()
                            }
                            onBack={() => selectRoom(null)}
                            newDeviceNotice={newDeviceNotice}
                            onDismissNewDeviceNotice={onDismissNewDeviceNotice}
                            identityChangedUsers={
                                identityChangedUsers?.[selectedJoinedRoom.roomId]
                            }
                            identityChangedVerifiedUsers={
                                identityChangedVerifiedUsers
                            }
                            memberIdentity={memberIdentity}
                            onAcceptIdentityChange={
                                onAcceptIdentityChange
                                    ? (users) =>
                                          onAcceptIdentityChange(
                                              selectedJoinedRoom.roomId,
                                              users,
                                          )
                                    : undefined
                            }
                            onShowIdentityDetails={
                                onShowIdentityDetails
                                    ? (users) =>
                                          onShowIdentityDetails(
                                              selectedJoinedRoom.roomId,
                                              users,
                                          )
                                    : undefined
                            }
                            onVerifyMember={onVerifyMember}
                            onInviteMember={
                                canInviteMember
                                    ? handleInviteMemberTrigger
                                    : undefined
                            }
                            onLeaveRoom={
                                canLeaveRoom ? handleLeaveRoom : undefined
                            }
                            agentIdentityChangedUsers={
                                agentIdentityChangedUsers?.[
                                    selectedJoinedRoom.roomId
                                ]
                            }
                            onAcceptAgentIdentityChange={
                                onAcceptAgentIdentityChange
                                    ? (agentUserId) =>
                                          onAcceptAgentIdentityChange(
                                              selectedJoinedRoom.roomId,
                                              agentUserId,
                                          )
                                    : undefined
                            }
                            agentActions={agentActions}
                            safetyActions={safetyActions}
                            onShowBlockedUsers={
                                safetyActions
                                    ? () => setBlockedUsersModalOpen(true)
                                    : undefined
                            }
                            isMuted={mutedRoomIds.has(selectedJoinedRoom.roomId)}
                            onToggleMute={() =>
                                setMutedRoomIds(
                                    toggleMutedRoom(
                                        ownUserId,
                                        selectedJoinedRoom.roomId,
                                    ),
                                )
                            }
                            hideAgents={Boolean(
                                hiddenAgentRooms[selectedJoinedRoom.roomId],
                            )}
                            onToggleHideAgents={(hide) =>
                                setHiddenAgentRooms((prev) => ({
                                    ...prev,
                                    [selectedJoinedRoom.roomId]: hide,
                                }))
                            }
                            resolveArtifactEmbed={resolveArtifactEmbed}
                            embedOriginConfig={embedOriginConfig}
                            timelineLoading={timelineLoading}
                        />
                    ) : selectedInviteRoom ? (
                        <div className="flex h-full min-h-0 flex-1 flex-col">
                            <StatusBanners
                                status={status}
                                newDeviceNotice={newDeviceNotice}
                                onDismissNewDeviceNotice={
                                    onDismissNewDeviceNotice
                                }
                                onAcknowledgeContentLoss={() =>
                                    client.acknowledgeContentLoss()
                                }
                            />
                            <div className="flex shrink-0 items-center px-4 pt-3 md:hidden">
                                <GlassIconButtonUI
                                    aria-label="Back to rooms"
                                    onClick={() => selectRoom(null)}
                                >
                                    <ArrowLeft
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5"
                                    />
                                </GlassIconButtonUI>
                            </div>
                            <div className="flex flex-1 items-center justify-center p-6">
                                <div className="w-full max-w-md">
                                    <InviteCard
                                        room={selectedInviteRoom}
                                        onAccept={
                                            canAcceptInvite
                                                ? (id) =>
                                                      void handleInviteAction(
                                                          id,
                                                          "accept",
                                                      )
                                                : undefined
                                        }
                                        onDecline={
                                            canDeclineInvite
                                                ? (id) =>
                                                      void handleInviteAction(
                                                          id,
                                                          "decline",
                                                      )
                                                : undefined
                                        }
                                        busyAction={
                                            inviteBusy[
                                                selectedInviteRoom.roomId
                                            ] ?? null
                                        }
                                        error={
                                            inviteErrors[
                                                selectedInviteRoom.roomId
                                            ] ?? null
                                        }
                                    />
                                </div>
                            </div>
                        </div>
                    ) : (
                        <div className="flex h-full min-h-0 flex-1 flex-col">
                            <StatusBanners
                                status={status}
                                newDeviceNotice={newDeviceNotice}
                                onDismissNewDeviceNotice={
                                    onDismissNewDeviceNotice
                                }
                                onAcknowledgeContentLoss={() =>
                                    client.acknowledgeContentLoss()
                                }
                            />
                            <div className="flex flex-1 items-center justify-center p-8">
                                <EmptyState
                                    icon={
                                        <MessageSquare className="text-gray-400" />
                                    }
                                    title="Select a conversation"
                                    description="Choose a direct message or group room from the list to read and send encrypted messages."
                                    action={
                                        canNewChat ? (
                                            <PillButtonUI
                                                tone="black"
                                                size="sm"
                                                onClick={handleNewChatTrigger}
                                            >
                                                New chat
                                            </PillButtonUI>
                                        ) : undefined
                                    }
                                />
                            </div>
                        </div>
                    )}
                </div>
            </div>

            {roomActions && (
                <>
                    <NewChatModal
                        open={newChatOpen}
                        ownUserId={ownUserId}
                        onClose={() => setNewChatOpen(false)}
                        onCreated={(roomId) => selectRoom(roomId)}
                        lookupProfile={(userId) =>
                            roomActions.lookupProfile(userId)
                        }
                        createDirectRoom={(userId) =>
                            roomActions.createDirectRoom(userId)
                        }
                        createGroupRoom={(args) =>
                            roomActions.createGroupRoom(args)
                        }
                        listOrganizations={roomActions.listOrganizations}
                        resolveContacts={roomActions.resolveContacts}
                    />
                    <InviteMemberModal
                        open={inviteModalRoom !== null}
                        roomId={inviteModalRoom?.roomId ?? ""}
                        roomTitle={
                            inviteModalRoom
                                ? roomDisplayTitle(inviteModalRoom)
                                : ""
                        }
                        ownUserId={ownUserId}
                        existingMemberIds={inviteModalMembers
                            .filter(
                                (m) =>
                                    m.membership === "join" ||
                                    m.membership === "invite",
                            )
                            .map((m) => m.userId)}
                        onClose={() => setInviteModalRoomId(null)}
                        lookupProfile={(userId) =>
                            roomActions.lookupProfile(userId)
                        }
                        inviteMember={(rId, uId) =>
                            roomActions.inviteMember(rId, uId)
                        }
                        listOrganizations={roomActions.listOrganizations}
                        resolveContacts={roomActions.resolveContacts}
                    />
                </>
            )}

            {agentActions && (
                <AgentGrantsModal
                    open={grantsModalOpen}
                    onClose={() => setGrantsModalOpen(false)}
                    listGrants={agentActions.listGrants}
                    revokeGrant={agentActions.revokeGrant}
                    onRevoked={(grant: AgentThreadGrant) => {
                        if (!agentActions.removeOwnAgent) return;
                        const room = client.room(grant.room_id);
                        if (!room || room.membership !== "join") return;
                        const ownGranted = Object.hasOwn(
                            room.agents.grants,
                            ownUserId,
                        )
                            ? room.agents.grants[ownUserId]
                            : [];
                        if (ownGranted.length === 0) return;

                        let targetAgentUserId: string | null = null;
                        if (agentActions.ownPrincipal) {
                            if (
                                agentActions.ownPrincipal.principalId ===
                                    grant.principal_id &&
                                ownGranted.includes(
                                    agentActions.ownPrincipal.agentUserId,
                                )
                            ) {
                                targetAgentUserId =
                                    agentActions.ownPrincipal.agentUserId;
                            }
                        } else if (ownGranted.length === 1) {
                            targetAgentUserId = ownGranted[0];
                        }
                        if (!targetAgentUserId) return;

                        void Promise.resolve(
                            agentActions.removeOwnAgent({
                                roomId: room.roomId,
                                agentUserId: targetAgentUserId,
                                grantId: null,
                                existingAgents: ownGranted,
                                isDirect: room.directWith !== null,
                            }),
                        ).catch(() => undefined);
                    }}
                />
            )}

            {safetyActions && (
                <BlockedUsersModal
                    open={blockedUsersModalOpen}
                    onClose={() => setBlockedUsersModalOpen(false)}
                    blocks={safetyActions.blocks}
                    loading={safetyActions.blocksLoading}
                    error={safetyActions.blocksError}
                    onRefresh={safetyActions.refreshBlocks}
                    onUnblock={(blockId) => safetyActions.deleteBlock(blockId)}
                />
            )}
        </div>
    );
}
