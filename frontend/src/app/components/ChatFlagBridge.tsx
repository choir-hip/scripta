import { connection } from "next/server";
import type { ReactNode } from "react";
import { chatClientEnabled } from "@/app/lib/chat/clientFlag";
import { Providers } from "@/app/components/providers";

/**
 * Reads `CHAT_CLIENT_ENABLED` at request time inside a Suspense boundary so
 * static error pages can prerender while client chrome receives the current flag.
 */
export async function ChatFlagBridge({ children }: { children: ReactNode }) {
    await connection();
    const enabled = chatClientEnabled();
    return <Providers chatClientEnabled={enabled}>{children}</Providers>;
}
