"use client";

import {
    createContext,
    useCallback,
    useContext,
    useMemo,
    useState,
    type ReactNode,
} from "react";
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

interface ChatNewChatModalState {
    readonly open: boolean;
    readonly initialUserId: string | null;
    readonly openNewChat: (initialUserId?: string | null) => void;
    readonly closeNewChat: () => void;
}

const ChatNewChatModalContext = createContext<ChatNewChatModalState>({
    open: false,
    initialUserId: null,
    openNewChat: () => {},
    closeNewChat: () => {},
});

export function ChatSidebarProvider({ children }: { children: ReactNode }) {
    const [snapshot, setSnapshot] = useState<ChatSidebarSnapshot | null>(null);
    const [modal, setModal] = useState<{
        readonly open: boolean;
        readonly initialUserId: string | null;
    }>({ open: false, initialUserId: null });
    const openNewChat = useCallback(
        (initialUserId: string | null = null) =>
            setModal({ open: true, initialUserId }),
        [],
    );
    const closeNewChat = useCallback(
        () => setModal({ open: false, initialUserId: null }),
        [],
    );
    const newChatModal = useMemo<ChatNewChatModalState>(
        () => ({
            open: modal.open,
            initialUserId: modal.initialUserId,
            openNewChat,
            closeNewChat,
        }),
        [modal, openNewChat, closeNewChat],
    );
    return (
        <ChatSidebarSetterContext.Provider value={setSnapshot}>
            <ChatSidebarStateContext.Provider value={snapshot}>
                <ChatNewChatModalContext.Provider value={newChatModal}>
                    {children}
                </ChatNewChatModalContext.Provider>
            </ChatSidebarStateContext.Provider>
        </ChatSidebarSetterContext.Provider>
    );
}

/** The human chat rooms currently published into the shared left sidebar. */
export function useChatSidebarContext(): ChatSidebarSnapshot | null {
    return useContext(ChatSidebarStateContext);
}

/** New-chat modal state that survives moving between `/chat` and `/chat/:roomId`. */
export function useChatNewChatModal(): ChatNewChatModalState {
    return useContext(ChatNewChatModalContext);
}

export function useSetChatSidebar() {
    return useContext(ChatSidebarSetterContext);
}
