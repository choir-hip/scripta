"use client";

import { useCallback, useEffect, useState } from "react";
import { MessageSquare } from "lucide-react";
import type {
    MemberState,
    RoomSummary,
    SyncStatus,
    TimelineView,
} from "@/app/lib/chat/model";
import { EmptyState } from "@/app/components/ui/empty-state";
import { LIQUID_GLASS_FLOAT_CLASS } from "@/app/components/ui/liquid-surface";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { cn } from "@/app/lib/utils";
import { RoomList } from "./RoomList";
import { RoomView } from "./RoomView";
import { StatusBanners } from "./StatusBanners";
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
    return {
        rooms,
        membersMap,
        status: client.status(),
        selectedRoom,
        selectedMembers:
            selectedRoom !== null
                ? (membersMap.get(selectedRoom.roomId) ?? [])
                : [],
        selectedTimeline:
            selectedRoom !== null ? client.timeline(selectedRoom.roomId) : null,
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
        memberIdentity,
        onAcceptIdentityChange,
        onShowIdentityDetails,
        onAcceptInvite,
        onDeclineInvite,
        onLeaveRoom,
        onNewChat,
        onShowDevices,
        resolveArtifactEmbed,
        roomsLoading = false,
        timelineLoading = false,
    } = session;

    const [selectedRoomId, setSelectedRoomId] = useState<string | null>(
        initialRoomId,
    );
    const [snapshot, setSnapshot] = useState<ClientSnapshot>(() =>
        readClientSnapshot(client, initialRoomId),
    );
    // In-memory only (D-UNSENT-TEXT): never written to IndexedDB or Web Storage.
    const [drafts, setDrafts] = useState<Record<string, string>>({});

    useEffect(() => {
        setSelectedRoomId(initialRoomId);
    }, [initialRoomId]);

    useEffect(() => {
        setSnapshot(readClientSnapshot(client, selectedRoomId));
        return client.subscribe(() => {
            setSnapshot(readClientSnapshot(client, selectedRoomId));
        });
    }, [client, selectedRoomId]);

    useEffect(() => {
        client.focusRoom(selectedRoomId);
        return () => client.focusRoom(null);
    }, [client, selectedRoomId]);

    const {
        rooms,
        membersMap,
        status,
        selectedRoom,
        selectedMembers,
        selectedTimeline,
    } = snapshot;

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
        setSelectedRoomId(roomId);
        onSelectRoomRoute?.(roomId);
    }

    const showRoomPaneOnMobile = selectedRoom !== null;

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
                        selectedRoomId={selectedRoom?.roomId ?? null}
                        status={status}
                        loading={roomsLoading}
                        onSelectRoom={(id) => selectRoom(id)}
                        onNewChat={onNewChat}
                        onAcceptInvite={onAcceptInvite}
                        onDeclineInvite={onDeclineInvite}
                        onShowDevices={onShowDevices}
                    />
                </div>

                <div
                    className={cn(
                        "flex h-full min-h-0 min-w-0 flex-1 flex-col",
                        showRoomPaneOnMobile ? "flex" : "hidden md:flex",
                    )}
                >
                    {selectedRoom ? (
                        <RoomView
                            room={selectedRoom}
                            ownUserId={ownUserId}
                            members={selectedMembers}
                            timeline={selectedTimeline}
                            status={status}
                            draft={drafts[selectedRoom.roomId] ?? ""}
                            onDraftChange={(value) =>
                                setDrafts((prev) => ({
                                    ...prev,
                                    [selectedRoom.roomId]: value,
                                }))
                            }
                            onSend={(text) =>
                                client.sendText(selectedRoom.roomId, text)
                            }
                            onRetrySend={(key) =>
                                client.retrySend(selectedRoom.roomId, key)
                            }
                            onDiscardSend={(key) =>
                                client.discardSend(selectedRoom.roomId, key)
                            }
                            onLoadOlder={() =>
                                client.loadOlder(selectedRoom.roomId)
                            }
                            onAcknowledgeContentLoss={() =>
                                client.acknowledgeContentLoss()
                            }
                            onBack={() => selectRoom(null)}
                            newDeviceNotice={newDeviceNotice}
                            onDismissNewDeviceNotice={onDismissNewDeviceNotice}
                            identityChangedUsers={
                                identityChangedUsers?.[selectedRoom.roomId]
                            }
                            memberIdentity={memberIdentity}
                            onAcceptIdentityChange={
                                onAcceptIdentityChange
                                    ? (users) =>
                                          onAcceptIdentityChange(
                                              selectedRoom.roomId,
                                              users,
                                          )
                                    : undefined
                            }
                            onShowIdentityDetails={
                                onShowIdentityDetails
                                    ? (users) =>
                                          onShowIdentityDetails(
                                              selectedRoom.roomId,
                                              users,
                                          )
                                    : undefined
                            }
                            onLeaveRoom={onLeaveRoom}
                            resolveArtifactEmbed={resolveArtifactEmbed}
                            timelineLoading={timelineLoading}
                        />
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
                                        onNewChat ? (
                                            <PillButtonUI
                                                tone="black"
                                                size="sm"
                                                onClick={onNewChat}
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
        </div>
    );
}
