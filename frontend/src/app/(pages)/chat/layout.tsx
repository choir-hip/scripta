"use no memo";

import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { chatClientEnabled } from "@/app/lib/chat/clientFlag";

/**
 * Request-time server gate for `/chat` and `/chat/[roomId]` (design G.0).
 * When `CHAT_CLIENT_ENABLED` is off, every `/chat*` route answers not-found
 * before any client chat code is mounted.
 */
export default async function ChatRouteLayout({
    children,
}: {
    children: ReactNode;
}) {
    await connection();
    if (!chatClientEnabled()) {
        notFound();
    }
    return <>{children}</>;
}
