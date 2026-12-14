"use no memo";

import { notFound } from "next/navigation";
import { connection } from "next/server";
import { chatClientEnabled } from "@/app/lib/chat/clientFlag";
import { readEmbedOriginConfig } from "@/app/lib/chat/embedOriginConfig";
import { ChatRouteEntry } from "./ChatRouteEntry";

export default async function ChatPage() {
    await connection();
    if (!chatClientEnabled()) {
        notFound();
    }
    return (
        <ChatRouteEntry
            initialRoomId={null}
            embedOriginConfig={readEmbedOriginConfig()}
        />
    );
}
