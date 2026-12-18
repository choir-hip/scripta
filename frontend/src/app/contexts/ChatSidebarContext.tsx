"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import type { SafetyBlockEntry } from "@mike/contracts";
import type { MemberState, RoomSummary, SyncStatus } from "@/app/lib/chat/model";

export interface ChatSidebarSnapshot {
    readonly rooms: readonly RoomSummary[];
    readonly membersByRoom: (roomId: string) => readonly MemberState[];
    readonly status: SyncStatus;
    readonly selectedRoomId: string | null;
    readonly loading: boolean;
    readonly inviteBusy: Readonly<Record<string, "accept" | "decline">>;
    readonly inviteErrors: Readonly<Record<string, string>>;
    readonly blockedEntries: readonly SafetyBlockEntry[];
    readonly mutedRoomIds: ReadonlySet<string>;
    readonly onSelectRoom?: (roomId: string | null) => void;
    readonly onNewChat?: () => void;
    readonly onAcceptInvite?: (roomId: string) => void;
    readonly onDeclineInvite?: (roomId: string) => void;
}

const ChatSidebarStateContext = createContext<ChatSidebarSnapshot | null>(null);
const ChatSidebarSetterContext = createContext<
    (snapshot: ChatSidebarSnapshot | null) => void
>(() => {});

export function ChatSidebarProvider({ children }: { children: ReactNode }) {
    const [snapshot, setSnapshot] = useState<ChatSidebarSnapshot | null>(null);
    return (
        <ChatSidebarSetterContext.Provider value={setSnapshot}>
            <ChatSidebarStateContext.Provider value={snapshot}>
                {children}
            </ChatSidebarStateContext.Provider>
        </ChatSidebarSetterContext.Provider>
    );
}

/** The human chat rooms currently published into the shared left sidebar. */
export function useChatSidebarContext(): ChatSidebarSnapshot | null {
    return useContext(ChatSidebarStateContext);
}

export function useSetChatSidebar() {
    return useContext(ChatSidebarSetterContext);
}
