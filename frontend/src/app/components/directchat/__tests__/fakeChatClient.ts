import type { SendRefusal, SendTextOptions } from "@/app/lib/chat/client";
import type {
    ChatEvent,
    ChatListener,
    MemberState,
    RoomSummary,
    SyncStatus,
    TimelineEntry,
    TimelineView,
} from "@/app/lib/chat/model";
import { emptyRoomAgentState } from "@/app/lib/chat/roomState";
import type { ChatWorkspaceClient } from "../types";

export const DEFAULT_SYNC_STATUS: SyncStatus = {
    phase: "live",
    backoff: null,
    cannotReach: false,
    stopReason: null,
    contentMayBeLost: false,
    heldUp: false,
    verificationMayNeedRestart: false,
    roomsNotShown: 0,
    invitesNotShown: 0,
    unsentAtRisk: 0,
};

export function makeRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
    return {
        roomId: "!room1:home.example",
        membership: "join",
        encryption: { status: "hybrid" },
        name: null,
        topic: null,
        directWith: "@bob:other.example",
        heroes: [],
        joinedCount: 2,
        invitedCount: 0,
        invite: null,
        unread: { serverHint: null, serverHighlightHint: null, local: 0 },
        lastActivityTs: 1_700_000_000_000,
        historyVisibility: "joined",
        agents: emptyRoomAgentState(),
        ...overrides,
    };
}

export class FakeChatWorkspaceClient implements ChatWorkspaceClient {
    #rooms = new Map<string, RoomSummary>();
    #members = new Map<string, MemberState[]>();
    #timelines = new Map<string, TimelineView>();
    #status: SyncStatus = DEFAULT_SYNC_STATUS;
    #listeners = new Set<ChatListener>();

    focusedRoom: string | null = null;
    sentTexts: Array<{ roomId: string; text: string; options?: SendTextOptions }> = [];
    retriedSends: Array<{ roomId: string; key: string }> = [];
    discardedSends: Array<{ roomId: string; key: string }> = [];
    olderLoaded: string[] = [];
    acknowledgedContentLoss = 0;
    nextSendResult:
        | { readonly ok: true; readonly key: string }
        | { readonly ok: false; readonly code: SendRefusal }
        | null = null;

    setRooms(rooms: RoomSummary[]) {
        this.#rooms = new Map(rooms.map((r) => [r.roomId, r]));
        this.emit({ type: "rooms" });
    }

    setMembers(roomId: string, members: MemberState[]) {
        this.#members.set(roomId, members);
        this.emit({ type: "rooms" });
    }

    setTimeline(
        roomId: string,
        entries: TimelineEntry[],
        hasOlder = false,
    ) {
        this.#timelines.set(roomId, { roomId, entries, hasOlder });
        this.emit({ type: "timeline", roomId });
    }

    setStatus(patch: Partial<SyncStatus>) {
        this.#status = { ...this.#status, ...patch };
        this.emit({ type: "status", status: this.#status });
    }

    emit(event: ChatEvent) {
        for (const listener of [...this.#listeners]) listener(event);
    }

    rooms(): RoomSummary[] {
        return [...this.#rooms.values()];
    }

    room(roomId: string): RoomSummary | null {
        return this.#rooms.get(roomId) ?? null;
    }

    members(roomId: string): MemberState[] {
        return this.#members.get(roomId) ?? [];
    }

    timeline(roomId: string): TimelineView | null {
        return this.#timelines.get(roomId) ?? null;
    }

    status(): SyncStatus {
        return this.#status;
    }

    subscribe(listener: ChatListener): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    focusRoom(roomId: string | null): void {
        this.focusedRoom = roomId;
    }

    async loadOlder(roomId: string) {
        this.olderLoaded.push(roomId);
        return { ok: true as const, added: 0 };
    }

    sendText(roomId: string, text: string, options?: SendTextOptions) {
        this.sentTexts.push(options ? { roomId, text, options } : { roomId, text });
        if (this.nextSendResult) return this.nextSendResult;
        const key = `local:txn-${this.sentTexts.length}`;
        const existing = this.#timelines.get(roomId) ?? {
            roomId,
            entries: [],
            hasOlder: false,
        };
        this.setTimeline(
            roomId,
            [
                ...existing.entries,
                {
                    key,
                    eventId: null,
                    txnId: `txn-${this.sentTexts.length}`,
                    sender: "@alice:home.example",
                    ts: null,
                    state: {
                        s: "pending",
                        phase: "sending",
                        text,
                        ...(options?.replyTo !== undefined
                            ? { replyTo: options.replyTo }
                            : {}),
                    },
                },
            ],
            existing.hasOlder,
        );
        return { ok: true as const, key };
    }

    retrySend(roomId: string, key: string): boolean {
        this.retriedSends.push({ roomId, key });
        return true;
    }

    discardSend(roomId: string, key: string): boolean {
        this.discardedSends.push({ roomId, key });
        return true;
    }

    acknowledgeContentLoss(): void {
        this.acknowledgedContentLoss += 1;
        this.setStatus({ contentMayBeLost: false });
    }
}
