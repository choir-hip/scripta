"use client";

import { createContext, useContext, type ReactNode } from "react";

const ChatFlagContext = createContext<boolean>(false);

/**
 * Provides the server-read `CHAT_CLIENT_ENABLED` setting to client chrome
 * such as the sidebar without baking it into the build.
 */
export function ChatFlagProvider({
    enabled,
    children,
}: {
    enabled: boolean;
    children: ReactNode;
}) {
    return (
        <ChatFlagContext.Provider value={enabled}>
            {children}
        </ChatFlagContext.Provider>
    );
}

/** Whether the web app's `CHAT_CLIENT_ENABLED` setting was on for this request. */
export function useChatWebFlag(): boolean {
    return useContext(ChatFlagContext);
}
