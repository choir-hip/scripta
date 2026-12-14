import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SafetyBlockEntry } from "@mike/contracts";
import { MikeApiError } from "@/app/lib/mikeApi";
import * as api from "./matrix/api";
import { ok as matrixOk, failure as matrixFailure } from "./matrix/result";
import type { MatrixSession } from "./matrix/session";
import type { TimelineEntry } from "./model";
import {
    buildFrankedReportPayload,
    extractMatrixServer,
    formatContextShareRoomNotice,
    isEntryBlocked,
    isInviteBlocked,
    isRoomServerBlocked,
    isSenderBlocked,
    mapSafetyError,
    readMutedRooms,
    SAFETY_FRANKED_PAYLOAD_MAX_BYTES,
    syncIgnoredUserList,
    toggleMutedRoom,
} from "./safetyActions";

function makeBlock(overrides: Partial<SafetyBlockEntry> = {}): SafetyBlockEntry {
    return {
        id: "blk-1",
        blockKind: "user",
        target: "@bob:other.example",
        createdAt: "2026-12-13T00:00:00.000Z",
        ...overrides,
    };
}

function makeHumanEntry(sender = "@bob:other.example"): TimelineEntry {
    return {
        key: "ev-1",
        eventId: "$ev1",
        txnId: null,
        sender,
        ts: 1_700_000_000_000,
        state: {
            s: "decrypted",
            content: { kind: "text", body: "Hello" },
            senderKind: "human",
            trust: "verified",
            shield: { color: "none", code: null, message: null },
            caution: null,
        },
    };
}

function makeEmbedEntry(
    sender: string,
    owner: string,
): TimelineEntry {
    return {
        key: "ev-embed",
        eventId: "$embed1",
        txnId: null,
        sender,
        ts: 1_700_000_000_000,
        state: {
            s: "decrypted",
            content: {
                kind: "embed",
                embed: {
                    v: 1,
                    kind: "external",
                    url: "https://example.com/doc.pdf",
                    title: "Doc",
                    mime_type: "application/pdf",
                    version: { n: 1, living: false },
                    access: "open",
                    size_bytes: 128,
                    agent_attribution: {
                        principal: sender,
                        on_behalf_of: owner,
                        runtime: "private-agent",
                    },
                },
                ownerConfirmed: true,
            },
            senderKind: "agent",
            trust: "unverified",
            shield: { color: "red", code: "unverified", message: null },
            caution: null,
        },
    };
}

describe("safetyActions", () => {
    beforeEach(() => {
        window.localStorage.clear();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("extracts lowercase Matrix server domains and rejects malformed user IDs", () => {
        expect(extractMatrixServer("@alice:Home.Example")).toBe("home.example");
        expect(extractMatrixServer("@bob:chat.example:8448")).toBe("chat.example:8448");
        expect(extractMatrixServer("alice")).toBeNull();
        expect(extractMatrixServer("@:home.example")).toBeNull();
        expect(extractMatrixServer("@alice:bad host")).toBeNull();
    });

    it("matches user blocks (case-insensitive domain) and server blocks", () => {
        const userBlock = makeBlock({ blockKind: "user", target: "@bob:other.example" });
        const serverBlock = makeBlock({
            id: "blk-2",
            blockKind: "server",
            target: "blocked.example",
        });

        expect(isSenderBlocked("", [userBlock])).toBe(false);
        expect(isSenderBlocked("@bob:other.example", [])).toBe(false);
        expect(isSenderBlocked("@bob:other.example", [userBlock])).toBe(true);
        expect(isSenderBlocked("@bob:OTHER.example", [userBlock])).toBe(true);
        expect(isSenderBlocked("not-a-user-id", [userBlock])).toBe(false);
        expect(isSenderBlocked("@carol:other.example", [userBlock])).toBe(false);

        expect(isSenderBlocked("@dave:BLOCKED.EXAMPLE", [serverBlock])).toBe(true);
        expect(isSenderBlocked("@dave:allowed.example", [serverBlock])).toBe(false);
    });

    it("detects blocked room servers, invites, and timeline entries including embed owners", () => {
        const userBlock = makeBlock({ blockKind: "user", target: "@bob:other.example" });
        const serverBlock = makeBlock({
            id: "blk-2",
            blockKind: "server",
            target: "evil.example",
        });

        expect(isRoomServerBlocked("!room:evil.example", [])).toBe(false);
        expect(isRoomServerBlocked("not-a-room", [serverBlock])).toBe(false);
        expect(isRoomServerBlocked("!noserver", [serverBlock])).toBe(false);
        expect(isRoomServerBlocked("!room:EVIL.example", [serverBlock])).toBe(true);
        expect(isRoomServerBlocked("!room:home.example", [serverBlock])).toBe(false);

        expect(isInviteBlocked({ roomId: "!r:home.example", invite: null }, [])).toBe(false);
        expect(
            isInviteBlocked(
                {
                    roomId: "!r:home.example",
                    invite: { inviter: "@bob:other.example", inviterDisplayName: "Bob", isDirect: true },
                },
                [userBlock],
            ),
        ).toBe(true);
        expect(
            isInviteBlocked(
                {
                    roomId: "!r:evil.example",
                    invite: { inviter: "@alice:home.example", inviterDisplayName: "Alice", isDirect: false },
                },
                [serverBlock],
            ),
        ).toBe(true);
        expect(
            isInviteBlocked(
                {
                    roomId: "!r:home.example",
                    invite: { inviter: "@alice:home.example", inviterDisplayName: "Alice", isDirect: true },
                },
                [userBlock, serverBlock],
            ),
        ).toBe(false);

        expect(isEntryBlocked(makeHumanEntry("@bob:other.example"), [])).toBe(false);
        expect(isEntryBlocked(makeHumanEntry("@bob:other.example"), [userBlock])).toBe(true);
        expect(isEntryBlocked(makeHumanEntry("@alice:home.example"), [userBlock])).toBe(false);
        expect(
            isEntryBlocked(
                makeEmbedEntry("@agent1:home.example", "@bob:other.example"),
                [userBlock],
            ),
        ).toBe(true);
        expect(
            isEntryBlocked(
                makeEmbedEntry("@agent1:home.example", "@alice:home.example"),
                [userBlock],
            ),
        ).toBe(false);
    });

    it("builds franked payload ONLY on explicit opt-in and enforces closed keys + 8 KB cap", () => {
        expect(
            buildFrankedReportPayload({
                includeFrankedPayload: false,
                body: "Secret message",
                embedUrl: "https://example.com",
            }),
        ).toBeUndefined();

        expect(
            buildFrankedReportPayload({
                includeFrankedPayload: true,
                body: "\u0000\uD800",
                embedUrl: "https://bad url with spaces",
                embedTitle: "\u0007",
                embedKind: "unknown" as never,
                senderDeviceId: "bad device",
            }),
        ).toBeUndefined();

        expect(
            buildFrankedReportPayload({
                includeFrankedPayload: true,
                body: "Hello\u0000 world",
                embedUrl: "https://example.com/file.pdf",
                embedTitle: "Brief\u0007",
                embedKind: "document",
                senderDeviceId: "DEV1",
            }),
        ).toEqual({
            body: "Hello world",
            embedUrl: "https://example.com/file.pdf",
            embedTitle: "Brief",
            embedKind: "document",
            senderDeviceId: "DEV1",
        });

        const hugeBody = "😀".repeat(4000);
        const bounded = buildFrankedReportPayload({
            includeFrankedPayload: true,
            body: hugeBody,
            embedTitle: "Doc",
        });
        expect(bounded).toBeDefined();
        expect(
            new TextEncoder().encode(JSON.stringify(bounded)).byteLength,
        ).toBeLessThanOrEqual(SAFETY_FRANKED_PAYLOAD_MAX_BYTES);
        expect(bounded?.body?.length).toBeGreaterThan(0);

        const maxTitle = "x".repeat(500);
        const bigUrl = `https://example.com/${"a".repeat(2020)}`;
        expect(
            buildFrankedReportPayload({
                includeFrankedPayload: true,
                body: "a",
                embedUrl: bigUrl,
                embedTitle: maxTitle,
            })?.body,
        ).toBe("a");

        // When non-body fields already fill the 8 KB budget, body trims down to deletion
        const longUrlNoBodyRoom = `https://example.com/${"a".repeat(2000)}`;
        const tinyPayload = buildFrankedReportPayload({
            includeFrankedPayload: true,
            body: "abc",
            embedUrl: longUrlNoBodyRoom,
        });
        expect(tinyPayload?.body).toBe("abc");

        // Cover body deletion branch when UTF-8 overhead leaves 0 bytes for body
        const encodeSpy = vi
            .spyOn(TextEncoder.prototype, "encode")
            .mockImplementation((text?: string) => {
                if (!text) return new Uint8Array(0);
                // Force any candidate containing "body" to exceed 8192 bytes
                return new Uint8Array(text.includes('"body"') ? 9000 : 100);
            });
        const strippedBody = buildFrankedReportPayload({
            includeFrankedPayload: true,
            body: "text",
            embedTitle: "Title",
        });
        expect(strippedBody).toEqual({ embedTitle: "Title" });
        encodeSpy.mockRestore();
    });

    it("syncs m.ignored_user_list best-effort without throwing", async () => {
        expect(await syncIgnoredUserList(null, ["@bob:other.example"])).toEqual({
            ok: false,
        });
        expect(
            await syncIgnoredUserList({ userId: null } as unknown as MatrixSession, [
                "@bob:other.example",
            ]),
        ).toEqual({ ok: false });

        const session = { userId: "@alice:home.example" } as unknown as MatrixSession;
        const spy = vi
            .spyOn(api, "setIgnoredUsers")
            .mockResolvedValueOnce(matrixOk(null));
        const controller = new AbortController();
        const many = Array.from({ length: 1005 }, (_, i) => `@u${i}:other.example`);
        const res = await syncIgnoredUserList(
            session,
            ["bad-id", "@bob:other.example", "@bob:other.example", ...many],
            controller.signal,
        );
        expect(res).toEqual({ ok: true });
        expect(spy).toHaveBeenCalledWith(
            session,
            expect.arrayContaining(["@bob:other.example"]),
            { signal: controller.signal },
        );
        expect(spy.mock.calls[0]?.[1]).toHaveLength(1000);

        spy.mockResolvedValueOnce(matrixFailure("server-error", true));
        expect(await syncIgnoredUserList(session, [])).toEqual({ ok: false });

        spy.mockRejectedValueOnce(new Error("boom"));
        expect(await syncIgnoredUserList(session, [])).toEqual({ ok: false });
    });

    it("formats non-leaking visible room notices for context sharing", () => {
        expect(formatContextShareRoomNotice("message")).toBe(
            "Shared a message from this room to their private assistant.",
        );
        expect(formatContextShareRoomNotice("embed")).toBe(
            "Shared an artifact link from this room to their private assistant.",
        );
        expect(formatContextShareRoomNotice("context")).toBe(
            "Shared context from this room to their private assistant.",
        );
        expect(formatContextShareRoomNotice()).toBe(
            "Shared a message from this room to their private assistant.",
        );
    });

    it("persists and toggles muted rooms safely even when storage fails or holds bad JSON", () => {
        const userId = "@alice:home.example";
        const room1 = "!r1:home.example";
        const room2 = "!r2:home.example";

        expect([...readMutedRooms("")]).toEqual([]);
        expect([...readMutedRooms(userId)]).toEqual([]);

        // Ignore invalid room IDs
        expect([...toggleMutedRoom(userId, "not-a-room")]).toEqual([]);

        expect([...toggleMutedRoom(userId, room1)]).toEqual([room1]);
        expect([...readMutedRooms(userId)]).toEqual([room1]);
        expect([...toggleMutedRoom(userId, room2)]).toEqual([room1, room2]);
        expect([...toggleMutedRoom(userId, room1)]).toEqual([room2]);

        // Corrupt storage entries are ignored safely
        window.localStorage.setItem(`chat:muted-rooms:${userId}`, "not-json");
        expect([...readMutedRooms(userId)]).toEqual([]);
        window.localStorage.setItem(`chat:muted-rooms:${userId}`, JSON.stringify({ bad: true }));
        expect([...readMutedRooms(userId)]).toEqual([]);

        // Storage throwing on getItem/setItem does not throw
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
            throw new Error("denied");
        });
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("quota");
        });
        expect([...readMutedRooms(userId)]).toEqual([]);
        expect([...toggleMutedRoom(userId, room1)]).toEqual([room1]);

        // Unavailable localStorage branch (e.g. SSR or restricted context)
        vi.stubGlobal("localStorage", undefined);
        expect([...readMutedRooms(userId)]).toEqual([]);
        expect([...toggleMutedRoom(userId, room1)]).toEqual([room1]);

        const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
        Object.defineProperty(globalThis, "localStorage", {
            configurable: true,
            get() {
                throw new Error("blocked");
            },
        });
        try {
            expect([...readMutedRooms(userId)]).toEqual([]);
        } finally {
            if (originalDesc) {
                Object.defineProperty(globalThis, "localStorage", originalDesc);
            }
        }
    });

    it("maps safety errors without leaking 5xx server details", () => {
        expect(
            mapSafetyError(
                new MikeApiError({ status: 400, code: "invalid", message: "Invalid target" }),
                "Fallback",
            ),
        ).toBe("Invalid target");
        expect(
            mapSafetyError(new Error("INTERNAL_STACK_LEAK"), "Could not complete request."),
        ).toBe("Could not complete request.");
    });
});
