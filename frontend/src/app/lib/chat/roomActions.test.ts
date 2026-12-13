// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
    assertFileInvariants,
    BASE,
    FakeClock,
    FakeHomeserver,
    LOGIN_TOKEN,
    USER,
} from "@/__tests__/support/matrixFakeHomeserver";
import { failure } from "./matrix/result";
import { MatrixSession } from "./matrix/session";
import type { RoomSummary } from "./model";
import { emptyRoomAgentState } from "./roomState";
import {
    acceptRoomInvite,
    createDirectMessage,
    createGroupRoom,
    createRoomActions,
    declineRoomInvite,
    directRoomsFromClient,
    FEDERATION_UNREACHABLE_MESSAGE,
    HYBRID_ROOM_ALGORITHM,
    inviteToRoom,
    isFederatedId,
    leaveChatRoom,
    lookupUserProfile,
    mapRoomActionFailure,
    mergeDirectRooms,
    serverOfId,
    type RoomActionsClient,
} from "./roomActions";

afterAll(assertFileInvariants);

const C = "/_matrix/client";
const OWN_USER = USER; // "@alice:hs.example"
const LOCAL_BOB = "@bob:hs.example";
const REMOTE_CAROL = "@carol:other.example";
const REMOTE_DAVE = "@dave:blocked.example";
const ROOM = "!room1:hs.example";
const ROOM_2 = "!room2:hs.example";
const REMOTE_ROOM = "!remote:blocked.example";

async function setup() {
    const hs = new FakeHomeserver();
    const clock = new FakeClock();
    const session = new MatrixSession({
        bridge: {
            session: async () => ({
                homeserver_base_url: BASE,
                user_id: OWN_USER,
                login_token: LOGIN_TOKEN,
            }),
        },
        fetch: hs.fetch,
        clock,
    });
    expect((await session.start()).ok).toBe(true);
    return { hs, clock, session };
}

function notSignedInSession() {
    return new MatrixSession({
        bridge: {
            session: async () => ({
                homeserver_base_url: BASE,
                user_id: OWN_USER,
                login_token: LOGIN_TOKEN,
            }),
        },
        fetch: new FakeHomeserver().fetch,
    });
}

function makeFakeClient(
    rooms: RoomSummary[],
    direct?: Record<string, string[]>,
): RoomActionsClient {
    return {
        rooms: () => rooms,
        room: (id) => rooms.find((r) => r.roomId === id) ?? null,
        ...(direct !== undefined ? { directRooms: () => ({ ...direct }) } : {}),
    };
}

function summary(overrides: Partial<RoomSummary> = {}): RoomSummary {
    return {
        roomId: ROOM,
        membership: "join",
        encryption: { status: "hybrid" },
        name: null,
        topic: null,
        directWith: null,
        heroes: [],
        joinedCount: 2,
        invitedCount: 0,
        invite: null,
        unread: { serverHint: null, serverHighlightHint: null, local: 0 },
        lastActivityTs: null,
        historyVisibility: "joined",
        agents: emptyRoomAgentState(),
        ...overrides,
    };
}

describe("roomActions invariants & helpers", () => {
    it("matches upstream HYBRID_ROOM_ALGORITHM", () => {
        const driverSource = readFileSync(
            resolve(__dirname, "../../../../../packages/chat-crypto/src/driver.ts"),
            "utf8",
        );
        const match = /export const HYBRID_ROOM_ALGORITHM = "([^"]+)";/.exec(
            driverSource,
        );
        expect(match?.[1]).toBe(HYBRID_ROOM_ALGORITHM);
    });

    it("parses server names and federation checks", () => {
        expect(serverOfId("@alice:hs.example")).toBe("hs.example");
        expect(serverOfId("@a:other:8448")).toBe("other:8448");
        expect(serverOfId("bad")).toBeNull();
        expect(isFederatedId(null, REMOTE_CAROL)).toBe(false);
        expect(isFederatedId("bad", REMOTE_CAROL)).toBe(false);
        expect(isFederatedId(OWN_USER, "bad")).toBe(false);
        expect(isFederatedId(OWN_USER, LOCAL_BOB)).toBe(false);
        expect(isFederatedId(OWN_USER, REMOTE_CAROL)).toBe(true);
    });

    it("reads m.direct from directRooms() or falls back to rooms()", () => {
        const withDirect = makeFakeClient(
            [summary({ roomId: ROOM, directWith: LOCAL_BOB })],
            { [REMOTE_CAROL]: [ROOM_2] },
        );
        expect(directRoomsFromClient(withDirect)).toEqual({
            [REMOTE_CAROL]: [ROOM_2],
        });

        const fallback = makeFakeClient([
            summary({ roomId: ROOM, directWith: LOCAL_BOB }),
            summary({ roomId: ROOM_2, directWith: null }),
            summary({ roomId: "!r3:hs.example", directWith: LOCAL_BOB }),
        ]);
        expect(directRoomsFromClient(fallback)).toEqual({
            [LOCAL_BOB]: [ROOM, "!r3:hs.example"],
        });
    });

    it("merges m.direct cleanly without clobbering existing entries or duplicates", () => {
        const existing = {
            [LOCAL_BOB]: [ROOM, ROOM, "not-a-room"],
            "not-a-user": [ROOM],
            [REMOTE_CAROL]: "not-an-array" as unknown as string[],
        };
        expect(mergeDirectRooms(existing, REMOTE_CAROL, ROOM_2)).toEqual({
            [LOCAL_BOB]: [ROOM],
            [REMOTE_CAROL]: [ROOM_2],
        });
        expect(
            mergeDirectRooms({ [LOCAL_BOB]: [ROOM] }, LOCAL_BOB, ROOM),
        ).toEqual({ [LOCAL_BOB]: [ROOM] });
        expect(
            mergeDirectRooms({ [LOCAL_BOB]: [ROOM] }, "invalid", ROOM_2),
        ).toEqual({ [LOCAL_BOB]: [ROOM] });
    });

    it("maps failures without leaking raw server error text", () => {
        expect(
            mapRoomActionFailure(failure("server-error", true, { status: 502 }), {
                action: "invite",
            }),
        ).toEqual({
            ok: false,
            code: "federation-unreachable",
            message: FEDERATION_UNREACHABLE_MESSAGE,
        });
        expect(
            mapRoomActionFailure(failure("server-error", true, { status: 504 }), {
                action: "join",
            }),
        ).toEqual({
            ok: false,
            code: "federation-unreachable",
            message: FEDERATION_UNREACHABLE_MESSAGE,
        });
        expect(
            mapRoomActionFailure(failure("forbidden", false, { status: 403 }), {
                action: "invite",
                federated: true,
            }),
        ).toEqual({
            ok: false,
            code: "federation-unreachable",
            message: FEDERATION_UNREACHABLE_MESSAGE,
        });
        expect(
            mapRoomActionFailure(failure("forbidden", false, { status: 403 }), {
                action: "invite",
                federated: false,
            }),
        ).toEqual({
            ok: false,
            code: "forbidden",
            message: "You don't have permission to invite people to this room.",
        });
        expect(
            mapRoomActionFailure(failure("not-found", false, { status: 404 }), {
                action: "profile",
            }).code,
        ).toBe("not-found");
        expect(
            mapRoomActionFailure(failure("logged-out", false), {
                action: "leave",
            }).code,
        ).toBe("session-ended");
        expect(
            mapRoomActionFailure(failure("rate-limited", true), {
                action: "invite",
            }).code,
        ).toBe("rate-limited");
        expect(
            mapRoomActionFailure(failure("invalid-argument", false), {
                action: "invite",
            }).code,
        ).toBe("invalid-input");
        expect(
            mapRoomActionFailure(failure("network", true), {
                action: "join",
            }).code,
        ).toBe("network");
        expect(
            mapRoomActionFailure(failure("server-error", true, { status: 500 }), {
                action: "create-room",
            }),
        ).toEqual({
            ok: false,
            code: "failed",
            message: "Something went wrong. Please try again.",
        });
    });
});

describe("lookupUserProfile", () => {
    it("validates exact Matrix IDs locally without making network calls", async () => {
        const { hs, session } = await setup();
        const before = hs.seen.length;
        const bad = await lookupUserProfile(session, "alice");
        expect(bad).toEqual({
            ok: false,
            code: "invalid-input",
            message: "Enter a full chat address, like @name:their-server.",
        });
        expect(hs.seen.length).toBe(before);
    });

    it("looks up /profile and never calls /user_directory/search", async () => {
        const { hs, session } = await setup();
        hs.once("GET", `${C}/v3/profile/${encodeURIComponent(REMOTE_CAROL)}`, () => ({
            json: { displayname: "Carol Counsel" },
        }));
        const res = await lookupUserProfile(session, `  ${REMOTE_CAROL}  `);
        expect(res).toEqual({
            ok: true,
            userId: REMOTE_CAROL,
            displayName: "Carol Counsel",
        });
        expect(
            hs.seen.some((r) => r.path.includes("user_directory")),
        ).toBe(false);
    });

    it("maps 502 and 403 federation refusals to exact §D.9 wording without raw error text", async () => {
        const { hs, session } = await setup();
        hs.once("GET", `${C}/v3/profile/${encodeURIComponent(REMOTE_DAVE)}`, () => ({
            status: 502,
            json: { errcode: "M_UNKNOWN", error: "upstream synapse secret detail" },
        }));
        const r502 = await lookupUserProfile(session, REMOTE_DAVE);
        expect(r502).toEqual({
            ok: false,
            code: "federation-unreachable",
            message: FEDERATION_UNREACHABLE_MESSAGE,
        });
        expect(JSON.stringify(r502)).not.toContain("upstream synapse secret detail");

        hs.once("GET", `${C}/v3/profile/${encodeURIComponent(REMOTE_DAVE)}`, () => ({
            status: 403,
            json: { errcode: "M_FORBIDDEN", error: "federation_domain_whitelist" },
        }));
        const r403 = await lookupUserProfile(session, REMOTE_DAVE);
        expect(r403).toEqual({
            ok: false,
            code: "federation-unreachable",
            message: FEDERATION_UNREACHABLE_MESSAGE,
        });

        hs.once("GET", `${C}/v3/profile/${encodeURIComponent(REMOTE_DAVE)}`, () => ({
            status: 404,
            json: { errcode: "M_NOT_FOUND", error: "User not found" },
        }));
        expect(await lookupUserProfile(session, REMOTE_DAVE)).toEqual({
            ok: false,
            code: "not-found",
            message: "No chat account was found for that address.",
        });
    });
});

describe("createDirectMessage & createGroupRoom", () => {
    it("creates an unnamed hybrid DM and merges m.direct without clobbering", async () => {
        const { hs, session } = await setup();
        hs.once("POST", `${C}/v3/createRoom`, () => ({
            json: { room_id: ROOM },
        }));
        hs.once(
            "PUT",
            `${C}/v3/user/${encodeURIComponent(OWN_USER)}/account_data/m.direct`,
            () => ({ json: {} }),
        );

        const res = await createDirectMessage(session, {
            userId: ` ${REMOTE_CAROL} `,
            existingDirect: { [LOCAL_BOB]: ["!existing:hs.example"] },
        });
        expect(res).toEqual({ ok: true, roomId: ROOM, directUpdated: true });

        const createBody = JSON.parse(
            hs.seen.find((r) => r.path.endsWith("/createRoom"))!.body!,
        );
        expect(createBody.is_direct).toBe(true);
        expect(createBody.name).toBeUndefined();
        expect(createBody.invite).toEqual([REMOTE_CAROL]);
        expect(createBody.initial_state).toContainEqual({
            type: "m.room.encryption",
            state_key: "",
            content: { algorithm: HYBRID_ROOM_ALGORITHM },
        });
        expect(createBody.power_level_content_override.events["x.agent.grant"]).toBe(0);

        const directBody = JSON.parse(
            hs.seen.find((r) => r.path.includes("/account_data/m.direct"))!.body!,
        );
        expect(directBody).toEqual({
            [LOCAL_BOB]: ["!existing:hs.example"],
            [REMOTE_CAROL]: [ROOM],
        });
    });

    it("rejects invalid or self DM targets and reports directUpdated=false when setDirectRooms fails", async () => {
        const { hs, session } = await setup();
        expect(
            await createDirectMessage(session, {
                userId: "bad",
                existingDirect: {},
            }),
        ).toMatchObject({ ok: false, code: "invalid-input" });
        expect(
            await createDirectMessage(session, {
                userId: OWN_USER,
                existingDirect: {},
            }),
        ).toMatchObject({ ok: false, code: "invalid-input" });

        hs.once("POST", `${C}/v3/createRoom`, () => ({
            status: 502,
            json: { errcode: "M_UNKNOWN", error: "hidden" },
        }));
        expect(
            await createDirectMessage(session, {
                userId: REMOTE_DAVE,
                existingDirect: {},
            }),
        ).toEqual({
            ok: false,
            code: "federation-unreachable",
            message: FEDERATION_UNREACHABLE_MESSAGE,
        });

        hs.once("POST", `${C}/v3/createRoom`, () => ({
            json: { room_id: ROOM },
        }));
        hs.once(
            "PUT",
            `${C}/v3/user/${encodeURIComponent(OWN_USER)}/account_data/m.direct`,
            () => ({ status: 500, json: { error: "db down" } }),
        );
        expect(
            await createDirectMessage(session, {
                userId: REMOTE_CAROL,
                existingDirect: {},
            }),
        ).toEqual({ ok: true, roomId: ROOM, directUpdated: false });
    });

    it("creates group rooms with optional name and x.agent.grant: 50", async () => {
        const { hs, session } = await setup();
        hs.once("POST", `${C}/v3/createRoom`, () => ({
            json: { room_id: ROOM_2 },
        }));
        const res = await createGroupRoom(session, {
            inviteUserIds: [OWN_USER, LOCAL_BOB, REMOTE_CAROL, LOCAL_BOB],
            name: "  Deal Team  ",
        });
        expect(res).toEqual({
            ok: true,
            roomId: ROOM_2,
            directUpdated: false,
        });
        const createBody = JSON.parse(
            hs.seen.find((r) => r.path.endsWith("/createRoom"))!.body!,
        );
        expect(createBody.is_direct).toBe(false);
        expect(createBody.name).toBe("Deal Team");
        expect(createBody.invite).toEqual([LOCAL_BOB, REMOTE_CAROL]);
        expect(createBody.power_level_content_override.events["x.agent.grant"]).toBe(50);

        // Blank name normalizes to null (unnamed group)
        hs.once("POST", `${C}/v3/createRoom`, () => ({
            json: { room_id: ROOM },
        }));
        expect(
            await createGroupRoom(session, {
                inviteUserIds: [LOCAL_BOB],
                name: "   ",
            }),
        ).toMatchObject({ ok: true, roomId: ROOM });
        const secondBody = JSON.parse(hs.seen.at(-1)!.body!);
        expect(secondBody.name).toBeUndefined();
    });

    it("validates group inputs and maps group creation failures", async () => {
        const { hs, session } = await setup();
        expect(
            await createGroupRoom(session, {
                inviteUserIds: ["not-a-user"],
                name: null,
            }),
        ).toMatchObject({ ok: false, code: "invalid-input" });
        expect(
            await createGroupRoom(session, {
                inviteUserIds: [LOCAL_BOB],
                name: "bad\nname",
            }),
        ).toMatchObject({ ok: false, code: "invalid-input" });

        hs.once("POST", `${C}/v3/createRoom`, () => ({
            status: 403,
            json: { errcode: "M_FORBIDDEN", error: "blocked server" },
        }));
        expect(
            await createGroupRoom(session, {
                inviteUserIds: [REMOTE_DAVE],
                name: null,
            }),
        ).toEqual({
            ok: false,
            code: "federation-unreachable",
            message: FEDERATION_UNREACHABLE_MESSAGE,
        });
    });
});

describe("invite, accept, decline, and leave", () => {
    it("invites members and distinguishes federation refusal from local permission error", async () => {
        const { hs, session } = await setup();
        expect(
            await inviteToRoom(session, { roomId: "bad", userId: LOCAL_BOB }),
        ).toMatchObject({ ok: false, code: "invalid-input" });
        expect(
            await inviteToRoom(session, { roomId: ROOM, userId: "bad" }),
        ).toMatchObject({ ok: false, code: "invalid-input" });
        expect(
            await inviteToRoom(session, { roomId: ROOM, userId: OWN_USER }),
        ).toMatchObject({ ok: false, code: "invalid-input" });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/invite`, () => ({
            json: {},
        }));
        expect(
            await inviteToRoom(session, { roomId: ROOM, userId: REMOTE_CAROL }),
        ).toEqual({ ok: true, roomId: ROOM });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/invite`, () => ({
            status: 403,
            json: { errcode: "M_FORBIDDEN" },
        }));
        expect(
            await inviteToRoom(session, { roomId: ROOM, userId: REMOTE_DAVE }),
        ).toEqual({
            ok: false,
            code: "federation-unreachable",
            message: FEDERATION_UNREACHABLE_MESSAGE,
        });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/invite`, () => ({
            status: 403,
            json: { errcode: "M_FORBIDDEN" },
        }));
        expect(
            await inviteToRoom(session, { roomId: ROOM, userId: LOCAL_BOB }),
        ).toEqual({
            ok: false,
            code: "forbidden",
            message: "You don't have permission to invite people to this room.",
        });
    });

    it("accepts DM and group invites explicitly and updates m.direct only for DMs", async () => {
        const { hs, session } = await setup();
        expect(
            await acceptRoomInvite(session, {
                roomId: "bad",
                isDirect: true,
                inviterUserId: LOCAL_BOB,
                existingDirect: {},
            }),
        ).toMatchObject({ ok: false, code: "invalid-input" });

        // DM invite: joins and merges m.direct
        hs.once("POST", `${C}/v3/join/${encodeURIComponent(ROOM)}`, () => ({
            json: { room_id: ROOM },
        }));
        hs.once(
            "PUT",
            `${C}/v3/user/${encodeURIComponent(OWN_USER)}/account_data/m.direct`,
            () => ({ json: {} }),
        );
        expect(
            await acceptRoomInvite(session, {
                roomId: ROOM,
                isDirect: true,
                inviterUserId: REMOTE_CAROL,
                existingDirect: { [LOCAL_BOB]: [ROOM_2] },
            }),
        ).toEqual({ ok: true, roomId: ROOM, directUpdated: true });
        const directBody = JSON.parse(hs.seen.at(-1)!.body!);
        expect(directBody).toEqual({
            [LOCAL_BOB]: [ROOM_2],
            [REMOTE_CAROL]: [ROOM],
        });

        // Group invite: joins without touching m.direct
        const seenBefore = hs.seen.length;
        hs.once("POST", `${C}/v3/join/${encodeURIComponent(ROOM_2)}`, () => ({
            json: { room_id: ROOM_2 },
        }));
        expect(
            await acceptRoomInvite(session, {
                roomId: ROOM_2,
                isDirect: false,
                inviterUserId: REMOTE_CAROL,
                existingDirect: {},
            }),
        ).toEqual({ ok: true, roomId: ROOM_2, directUpdated: false });
        expect(
            hs.seen.slice(seenBefore).some((r) => r.path.includes("m.direct")),
        ).toBe(false);

        // Refused federated join -> §D.9 wording (remote room server OR local room id with federated inviter)
        hs.once(
            "POST",
            `${C}/v3/join/${encodeURIComponent(REMOTE_ROOM)}`,
            () => ({ status: 403, json: { errcode: "M_FORBIDDEN" } }),
        );
        expect(
            await acceptRoomInvite(session, {
                roomId: REMOTE_ROOM,
                isDirect: false,
                inviterUserId: REMOTE_DAVE,
                existingDirect: {},
            }),
        ).toEqual({
            ok: false,
            code: "federation-unreachable",
            message: FEDERATION_UNREACHABLE_MESSAGE,
        });

        hs.once("POST", `${C}/v3/join/${encodeURIComponent(ROOM)}`, () => ({
            status: 403,
            json: { errcode: "M_FORBIDDEN" },
        }));
        expect(
            await acceptRoomInvite(session, {
                roomId: ROOM,
                isDirect: false,
                inviterUserId: REMOTE_DAVE,
                existingDirect: {},
            }),
        ).toEqual({
            ok: false,
            code: "federation-unreachable",
            message: FEDERATION_UNREACHABLE_MESSAGE,
        });

        hs.once("POST", `${C}/v3/join/${encodeURIComponent(ROOM)}`, () => ({
            status: 403,
            json: { errcode: "M_FORBIDDEN" },
        }));
        expect(
            await acceptRoomInvite(session, {
                roomId: ROOM,
                isDirect: false,
                inviterUserId: null,
                existingDirect: {},
            }),
        ).toEqual({
            ok: false,
            code: "forbidden",
            message: "You can't join this room. The invite may have been withdrawn.",
        });
    });

    it("declines invites via leave then best-effort forget", async () => {
        const { hs, session } = await setup();
        expect(await declineRoomInvite(session, "bad")).toMatchObject({
            ok: false,
            code: "invalid-input",
        });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/leave`, () => ({
            status: 500,
            json: { error: "boom" },
        }));
        expect(await declineRoomInvite(session, ROOM)).toMatchObject({
            ok: false,
            code: "failed",
        });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/leave`, () => ({
            json: {},
        }));
        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/forget`, () => ({
            status: 500,
            json: {},
        }));
        expect(await declineRoomInvite(session, ROOM)).toEqual({
            ok: true,
            roomId: ROOM,
            forgot: false,
        });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/leave`, () => ({
            json: {},
        }));
        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/forget`, () => ({
            json: {},
        }));
        expect(await declineRoomInvite(session, ROOM)).toEqual({
            ok: true,
            roomId: ROOM,
            forgot: true,
        });
    });

    it("leaves rooms cleanly with optional forget and safe error mapping", async () => {
        const { hs, session } = await setup();
        expect(
            await leaveChatRoom(session, { roomId: "bad" }),
        ).toMatchObject({ ok: false, code: "invalid-input" });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/leave`, () => ({
            status: 404,
            json: { errcode: "M_NOT_FOUND" },
        }));
        expect(await leaveChatRoom(session, { roomId: ROOM })).toEqual({
            ok: false,
            code: "not-found",
            message: "This room could not be found.",
        });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/leave`, () => ({
            json: {},
        }));
        expect(await leaveChatRoom(session, { roomId: ROOM })).toEqual({
            ok: true,
            roomId: ROOM,
            forgot: false,
        });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/leave`, () => ({
            json: {},
        }));
        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/forget`, () => ({
            json: {},
        }));
        expect(
            await leaveChatRoom(session, { roomId: ROOM, forget: true }),
        ).toEqual({ ok: true, roomId: ROOM, forgot: true });
    });

    it("handles unsigned-in sessions cleanly", async () => {
        const session = notSignedInSession();
        expect(await lookupUserProfile(session, REMOTE_CAROL)).toMatchObject({
            ok: false,
            code: "session-ended",
        });
    });
});

describe("createRoomActions stateful adapter", () => {
    it("preserves m.direct across back-to-back DM creations before sync catches up", async () => {
        const { hs, session } = await setup();
        const syncedDirect: Record<string, string[]> = {
            [LOCAL_BOB]: ["!old:hs.example"],
        };
        const client: RoomActionsClient = {
            rooms: () => [
                summary({
                    roomId: "!inv:hs.example",
                    membership: "invite",
                    invite: {
                        inviter: "@erin:other.example",
                        inviterDisplayName: "Erin",
                        isDirect: true,
                    },
                }),
            ],
            room: (id) =>
                id === "!inv:hs.example"
                    ? summary({
                          roomId: "!inv:hs.example",
                          membership: "invite",
                          invite: {
                              inviter: "@erin:other.example",
                              inviterDisplayName: "Erin",
                              isDirect: true,
                          },
                      })
                    : null,
            directRooms: () => ({ ...syncedDirect }),
        };
        const actions = createRoomActions({ session, client });

        // 1. Lookup profile
        hs.once("GET", `${C}/v3/profile/${encodeURIComponent(REMOTE_CAROL)}`, () => ({
            json: { displayname: "Carol" },
        }));
        expect(await actions.lookupProfile(REMOTE_CAROL)).toEqual({
            ok: true,
            userId: REMOTE_CAROL,
            displayName: "Carol",
        });

        // 2. First DM creation before sync updates
        hs.once("POST", `${C}/v3/createRoom`, () => ({
            json: { room_id: ROOM },
        }));
        hs.once(
            "PUT",
            `${C}/v3/user/${encodeURIComponent(OWN_USER)}/account_data/m.direct`,
            () => ({ json: {} }),
        );
        await actions.createDirectRoom(REMOTE_CAROL);

        // 3. Accept a DM invite before sync catches up with DM #1
        hs.once("POST", `${C}/v3/join/${encodeURIComponent("!inv:hs.example")}`, () => ({
            json: { room_id: "!inv:hs.example" },
        }));
        hs.once(
            "PUT",
            `${C}/v3/user/${encodeURIComponent(OWN_USER)}/account_data/m.direct`,
            () => ({ json: {} }),
        );
        expect(await actions.acceptInvite("!inv:hs.example")).toEqual({
            ok: true,
            roomId: "!inv:hs.example",
            directUpdated: true,
        });
        const secondDirectBody = JSON.parse(hs.seen.at(-1)!.body!);
        expect(secondDirectBody).toEqual({
            [LOCAL_BOB]: ["!old:hs.example"],
            [REMOTE_CAROL]: [ROOM],
            "@erin:other.example": ["!inv:hs.example"],
        });

        // 4. Now simulate sync catching up for @carol, leaving @erin pending, then both synced
        syncedDirect[REMOTE_CAROL] = [ROOM];
        hs.once("POST", `${C}/v3/createRoom`, () => ({
            json: { room_id: ROOM_2 },
        }));
        hs.once(
            "PUT",
            `${C}/v3/user/${encodeURIComponent(OWN_USER)}/account_data/m.direct`,
            () => ({ json: {} }),
        );
        await actions.createDirectRoom(REMOTE_CAROL);
        const thirdDirectBody = JSON.parse(hs.seen.at(-1)!.body!);
        expect(thirdDirectBody[REMOTE_CAROL]).toEqual([ROOM, ROOM_2]);
        expect(thirdDirectBody["@erin:other.example"]).toEqual([
            "!inv:hs.example",
        ]);

        // Unsynced room still pending alongside another synced room for same user
        expect(await actions.createDirectRoom("bad-user")).toMatchObject({
            ok: false,
            code: "invalid-input",
        });
        expect(await actions.acceptInvite("bad-room")).toMatchObject({
            ok: false,
            code: "invalid-input",
        });

        // 5. Group create, invite, decline, leave, and unknown-invite fallback
        hs.once("POST", `${C}/v3/createRoom`, () => ({
            json: { room_id: "!grp:hs.example" },
        }));
        expect(
            await actions.createGroupRoom({
                inviteUserIds: [LOCAL_BOB],
                name: "Team",
            }),
        ).toEqual({ ok: true, roomId: "!grp:hs.example", directUpdated: false });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/invite`, () => ({
            json: {},
        }));
        expect(await actions.inviteMember(ROOM, LOCAL_BOB)).toEqual({
            ok: true,
            roomId: ROOM,
        });

        hs.once("POST", `${C}/v3/join/${encodeURIComponent(ROOM_2)}`, () => ({
            json: { room_id: ROOM_2 },
        }));
        expect(await actions.acceptInvite(ROOM_2)).toEqual({
            ok: true,
            roomId: ROOM_2,
            directUpdated: false,
        });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/leave`, () => ({
            json: {},
        }));
        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/forget`, () => ({
            json: {},
        }));
        expect(await actions.declineInvite(ROOM)).toEqual({
            ok: true,
            roomId: ROOM,
            forgot: true,
        });

        hs.once("POST", `${C}/v3/rooms/${encodeURIComponent(ROOM)}/leave`, () => ({
            json: {},
        }));
        expect(await actions.leaveRoom(ROOM)).toEqual({
            ok: true,
            roomId: ROOM,
            forgot: false,
        });
    });

    it("serializes concurrent DM acceptInvite m.direct writes so neither clobbers the other", async () => {
        const { hs, session } = await setup();
        const syncedDirect: Record<string, string[]> = {
            [LOCAL_BOB]: ["!old:hs.example"],
        };
        const invites = new Map<string, RoomSummary>([
            [
                "!inv1:hs.example",
                summary({
                    roomId: "!inv1:hs.example",
                    membership: "invite",
                    invite: {
                        inviter: "@erin:other.example",
                        inviterDisplayName: "Erin",
                        isDirect: true,
                    },
                }),
            ],
            [
                "!inv2:hs.example",
                summary({
                    roomId: "!inv2:hs.example",
                    membership: "invite",
                    invite: {
                        inviter: "@frank:other.example",
                        inviterDisplayName: "Frank",
                        isDirect: true,
                    },
                }),
            ],
        ]);
        const client: RoomActionsClient = {
            rooms: () => [...invites.values()],
            room: (id) => invites.get(id) ?? null,
            directRooms: () => ({ ...syncedDirect }),
        };
        const actions = createRoomActions({ session, client });

        let resolveFirstPut!: () => void;
        const firstPutGate = new Promise<void>((resolve) => {
            resolveFirstPut = resolve;
        });
        let firstPutStarted!: () => void;
        const firstPutStartedPromise = new Promise<void>((resolve) => {
            firstPutStarted = resolve;
        });

        hs.once("POST", `${C}/v3/join/${encodeURIComponent("!inv1:hs.example")}`, () => ({
            json: { room_id: "!inv1:hs.example" },
        }));
        hs.once("POST", `${C}/v3/join/${encodeURIComponent("!inv2:hs.example")}`, () => ({
            json: { room_id: "!inv2:hs.example" },
        }));
        hs.once(
            "PUT",
            `${C}/v3/user/${encodeURIComponent(OWN_USER)}/account_data/m.direct`,
            async () => {
                firstPutStarted();
                await firstPutGate;
                return { json: {} };
            },
        );
        hs.once(
            "PUT",
            `${C}/v3/user/${encodeURIComponent(OWN_USER)}/account_data/m.direct`,
            () => ({ json: {} }),
        );

        const p1 = actions.acceptInvite("!inv1:hs.example");
        const p2 = actions.acceptInvite("!inv2:hs.example");

        await firstPutStartedPromise;
        // Second m.direct PUT must NOT have fired while first is still in flight
        const directPutsBefore = hs.seen.filter((r) =>
            r.path.includes("/account_data/m.direct"),
        );
        expect(directPutsBefore).toHaveLength(1);

        resolveFirstPut();
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toEqual({
            ok: true,
            roomId: "!inv1:hs.example",
            directUpdated: true,
        });
        expect(r2).toEqual({
            ok: true,
            roomId: "!inv2:hs.example",
            directUpdated: true,
        });

        const directPuts = hs.seen.filter((r) =>
            r.path.includes("/account_data/m.direct"),
        );
        expect(directPuts).toHaveLength(2);
        const finalBody = JSON.parse(directPuts[1]!.body!);
        expect(finalBody).toEqual({
            [LOCAL_BOB]: ["!old:hs.example"],
            "@erin:other.example": ["!inv1:hs.example"],
            "@frank:other.example": ["!inv2:hs.example"],
        });
    });

    it("preserves /sync m.direct updates arriving while createRoom or join is in flight and survives failed writes", async () => {
        const { hs, session } = await setup();
        const syncedDirect: Record<string, string[]> = {
            [LOCAL_BOB]: ["!old:hs.example"],
        };
        let throwDirectOnce = false;
        const client: RoomActionsClient = {
            rooms: () => [],
            room: (id) =>
                id === "!inv3:hs.example"
                    ? summary({
                          roomId: "!inv3:hs.example",
                          membership: "invite",
                          invite: {
                              inviter: "@grace:other.example",
                              inviterDisplayName: "Grace",
                              isDirect: true,
                          },
                      })
                    : null,
            directRooms: () => {
                if (throwDirectOnce) {
                    throwDirectOnce = false;
                    throw new Error("transient client read error");
                }
                return { ...syncedDirect };
            },
        };
        const actions = createRoomActions({ session, client });

        // Simulate /sync updating m.direct while createRoom is in flight
        hs.once("POST", `${C}/v3/createRoom`, () => {
            syncedDirect["@syncpeer:other.example"] = ["!synced:other.example"];
            return { json: { room_id: ROOM } };
        });
        hs.once(
            "PUT",
            `${C}/v3/user/${encodeURIComponent(OWN_USER)}/account_data/m.direct`,
            () => ({ json: {} }),
        );

        const dmRes = await actions.createDirectRoom(REMOTE_CAROL);
        expect(dmRes).toEqual({ ok: true, roomId: ROOM, directUpdated: true });
        const afterCreateBody = JSON.parse(hs.seen.at(-1)!.body!);
        expect(afterCreateBody).toEqual({
            [LOCAL_BOB]: ["!old:hs.example"],
            "@syncpeer:other.example": ["!synced:other.example"],
            [REMOTE_CAROL]: [ROOM],
        });

        // Failed setDirectRooms (500) returns directUpdated: false and does not stall queue
        hs.once(
            "POST",
            `${C}/v3/join/${encodeURIComponent("!inv3:hs.example")}`,
            () => {
                syncedDirect["@later:other.example"] = ["!later:other.example"];
                return { json: { room_id: "!inv3:hs.example" } };
            },
        );
        hs.once(
            "PUT",
            `${C}/v3/user/${encodeURIComponent(OWN_USER)}/account_data/m.direct`,
            () => ({ status: 500, json: { error: "db error" } }),
        );
        const failedPutRes = await actions.acceptInvite("!inv3:hs.example");
        expect(failedPutRes).toEqual({
            ok: true,
            roomId: "!inv3:hs.example",
            directUpdated: false,
        });

        // Unexpected throw inside queued direct write returns directUpdated: false and queue stays healthy
        throwDirectOnce = true;
        hs.once("POST", `${C}/v3/createRoom`, () => ({
            json: { room_id: "!r-throw:hs.example" },
        }));
        const thrownRes = await actions.createDirectRoom(LOCAL_BOB);
        expect(thrownRes).toEqual({
            ok: true,
            roomId: "!r-throw:hs.example",
            directUpdated: false,
        });

        // Subsequent queued write still succeeds and retains synced updates
        hs.once("POST", `${C}/v3/createRoom`, () => ({
            json: { room_id: ROOM_2 },
        }));
        hs.once(
            "PUT",
            `${C}/v3/user/${encodeURIComponent(OWN_USER)}/account_data/m.direct`,
            () => ({ json: {} }),
        );
        const nextRes = await actions.createDirectRoom(REMOTE_CAROL);
        expect(nextRes).toEqual({
            ok: true,
            roomId: ROOM_2,
            directUpdated: true,
        });
        const finalBody = JSON.parse(hs.seen.at(-1)!.body!);
        expect(finalBody["@later:other.example"]).toEqual(["!later:other.example"]);
        expect(finalBody[REMOTE_CAROL]).toEqual([ROOM, ROOM_2]);
    });
});
