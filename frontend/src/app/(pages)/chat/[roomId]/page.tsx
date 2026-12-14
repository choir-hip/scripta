"use no memo";

import { notFound } from "next/navigation";
import { connection } from "next/server";
import { chatClientEnabled } from "@/app/lib/chat/clientFlag";
import { readEmbedOriginConfig } from "@/app/lib/chat/embedOriginConfig";
import { ChatRouteEntry } from "../ChatRouteEntry";

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export default async function ChatRoomPage({
    params,
}: {
    params: Promise<{ roomId: string }>;
}) {
    await connection();
    if (!chatClientEnabled()) {
        notFound();
    }
    const { roomId } = await params;
    return (
        <ChatRouteEntry
            initialRoomId={safeDecode(roomId)}
            embedOriginConfig={readEmbedOriginConfig()}
        />
    );
}
