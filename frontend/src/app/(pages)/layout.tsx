"use no memo";

import type { ReactNode } from "react";
import { connection } from "next/server";
import { ChatFlagProvider } from "@/app/contexts/ChatFlagContext";
import { chatClientEnabled } from "@/app/lib/chat/clientFlag";
import PagesLayoutClient from "./PagesLayoutClient";

/**
 * Request-time server wrapper for authenticated app pages.
 * Reads `CHAT_CLIENT_ENABLED` without a wrapping `<Suspense>` boundary so
 * nested route gates like `/chat` can invoke `notFound()` with a true HTTP 404.
 */
export default async function PagesLayout({
    children,
}: {
    children: ReactNode;
}) {
    await connection();
    const enabled = chatClientEnabled();
    return (
        <ChatFlagProvider enabled={enabled}>
            <PagesLayoutClient>{children}</PagesLayoutClient>
        </ChatFlagProvider>
    );
}
