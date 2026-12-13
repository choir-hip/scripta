// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    BASE,
    FakeClock,
    FakeHomeserver,
    LOGIN_TOKEN,
    USER,
} from "@/__tests__/support/matrixFakeHomeserver";
import { MikeApiError, INTERNAL_ERROR_MESSAGE, SCHEMA_OUT_OF_DATE_CODE, SCHEMA_OUT_OF_DATE_MESSAGE, type AgentThreadGrant } from "@/app/lib/mikeApi";
import * as api from "./matrix/api";
import { failure } from "./matrix/result";
import { MatrixSession } from "./matrix/session";
import { deriveRoomAgentState, emptyRoomAgentState } from "./roomState";
import {
    addOwnAgentToRoom,
    agentMemberEventMessage,
    buildAgentRoomSummary,
    buildAgentSystemNotices,
    formatThreadAddress,
    mapBackendGrantError,
    removeOwnAgentFromRoom,
} from "./agentActions";

const OWNER = USER; // "@alice:hs.example"
const BOB = "@bob:hs.example";
const AGENT_1 = "@a0123456789abcdefghij:hs.example";
const AGENT_2 = "@a0123456789abcdefghik:hs.example";
const ROOM = "!room1:hs.example";
const PRINCIPAL_ID = "11111111-1111-4111-8111-111111111111";

function makeGrant(overrides: Partial<AgentThreadGrant> = {}): AgentThreadGrant {
    return {
        id: "grant-1",
        principal_id: PRINCIPAL_ID,
        owner_user_id: "owner-uuid-1",
        room_id: ROOM,
        label: "Team room",
        kinds: ["document", "image", "video", "audio", "interactive_code", "external"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-03-13T00:00:00.000Z",
        state: "pending",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: null,
        revoked_at: null,
        ...overrides,
    };
}

async function setupSession() {
    const hs = new FakeHomeserver();
    const clock = new FakeClock();
    const session = new MatrixSession({
        bridge: {
            session: async () => ({
                homeserver_base_url: BASE,
                user_id: OWNER,
                login_token: LOGIN_TOKEN,
            }),
        },
        fetch: hs.fetch,
        clock,
    });
    expect((await session.start()).ok).toBe(true);
    return { hs, session };
}

function signedOutSession() {
    return new MatrixSession({
        bridge: {
            session: async () => ({
                homeserver_base_url: BASE,
                user_id: OWNER,
                login_token: LOGIN_TOKEN,
            }),
        },
        fetch: new FakeHomeserver().fetch,
    });
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("formatThreadAddress (§B.1)", () => {
    it("formats matrix:roomid/<id> without '!' and validates optional ?via=<server>", () => {
        expect(formatThreadAddress("!abc123:home.example")).toBe(
            "matrix:roomid/abc123:home.example",
        );
        expect(formatThreadAddress(" !abc123:home.example ", "home.example")).toBe(
            "matrix:roomid/abc123:home.example?via=home.example",
        );
        expect(formatThreadAddress("!abc123:home.example", "  ")).toBe(
            "matrix:roomid/abc123:home.example",
        );
        expect(formatThreadAddress("!abc123:home.example", "bad server!")).toBe(
            "matrix:roomid/abc123:home.example",
        );
        expect(formatThreadAddress("!abc123:home.example", null)).toBe(
            "matrix:roomid/abc123:home.example",
        );
        expect(formatThreadAddress("not-a-room")).toBeNull();
        expect(formatThreadAddress("!abc123:home.example?via=evil")).toBeNull();
        expect(formatThreadAddress("!abc123:home.example#frag")).toBeNull();
        expect(formatThreadAddress("!abc123/sub:home.example")).toBeNull();
    });
});

describe("mapBackendGrantError", () => {
    it("maps known backend codes, statuses, and non-Error unknowns without leaking raw text", () => {
        const leak = "SECRET_SQL_STACK_TRACE";
        expect(
            mapBackendGrantError(
                new MikeApiError({
                    status: 503,
                    code: SCHEMA_OUT_OF_DATE_CODE,
                    message: SCHEMA_OUT_OF_DATE_MESSAGE,
                }),
            ),
        ).toEqual({ ok: false, code: "unavailable", message: SCHEMA_OUT_OF_DATE_MESSAGE });

        const codeCases: Array<[string, number, string]> = [
            ["agent_threads_unavailable", 404, "unavailable"],
            ["chat_identity_unavailable", 503, "unavailable"],
            ["agent_principal_not_found", 404, "not-found"],
            ["agent_grant_not_found", 404, "not-found"],
            ["agent_principal_inactive", 409, "conflict"],
            ["agent_grant_exists", 409, "conflict"],
            ["room_membership_required", 403, "forbidden"],
            ["chat_account_not_active", 403, "forbidden"],
            ["mfa_verification_required", 403, "forbidden"],
        ];
        for (const [apiCode, status, expectedCode] of codeCases) {
            const mapped = mapBackendGrantError(
                new MikeApiError({ status, code: apiCode, message: leak }),
            );
            expect(mapped.ok).toBe(false);
            expect(mapped.code).toBe(expectedCode);
            expect(mapped.message).not.toContain(leak);
        }

        expect(
            mapBackendGrantError(
                new MikeApiError({ status: 429, code: null, message: leak }),
            ),
        ).toMatchObject({ ok: false, code: "rate-limited" });
        expect(
            mapBackendGrantError(
                new MikeApiError({ status: 401, code: null, message: leak }),
            ),
        ).toMatchObject({ ok: false, code: "session-ended" });
        expect(
            mapBackendGrantError(
                new MikeApiError({ status: 403, code: "other", message: leak }),
            ),
        ).toMatchObject({ ok: false, code: "forbidden" });
        expect(
            mapBackendGrantError(
                new MikeApiError({ status: 400, code: "bad", message: leak }),
            ),
        ).toMatchObject({ ok: false, code: "invalid-input" });
        expect(
            mapBackendGrantError(
                new MikeApiError({ status: 500, code: "internal", message: INTERNAL_ERROR_MESSAGE }),
            ),
        ).toMatchObject({ ok: false, code: "failed" });
        expect(mapBackendGrantError(new Error(leak)).message).not.toContain(leak);
    });
});

describe("addOwnAgentToRoom (§C.6 order)", () => {
    it("executes strictly in order: backend pending grant -> x.agent.grant state -> Matrix invite", async () => {
        const { session } = await setupSession();
        const callOrder: string[] = [];
        const grant = makeGrant();

        const createGrant = vi.fn(async () => {
            callOrder.push("createGrant");
            return grant;
        });
        const setGrantSpy = vi
            .spyOn(api, "setAgentGrant")
            .mockImplementationOnce(async (_s, args) => {
                callOrder.push(`setAgentGrant:${args.agents.join(",")}`);
                return { ok: true, value: { eventId: "$state1" } };
            });
        const inviteSpy = vi
            .spyOn(api, "invite")
            .mockImplementationOnce(async (_s, args) => {
                callOrder.push(`invite:${args.userId}`);
                return { ok: true, value: null };
            });

        const res = await addOwnAgentToRoom(
            {
                session,
                roomId: ROOM,
                principalId: PRINCIPAL_ID,
                agentUserId: AGENT_1,
                label: "Working group",
                existingAgents: ["bad-id", AGENT_2, AGENT_2],
                standing: false,
            },
            { createGrant },
        );

        expect(res).toEqual({
            ok: true,
            grant,
            agents: [AGENT_2, AGENT_1],
        });
        expect(callOrder).toEqual([
            "createGrant",
            `setAgentGrant:${AGENT_2},${AGENT_1}`,
            `invite:${AGENT_1}`,
        ]);
        expect(setGrantSpy).toHaveBeenCalledTimes(1);
        expect(inviteSpy).toHaveBeenCalledTimes(1);

        // Also handles re-adding when already in existingAgents (no duplicate ID)
        const setGrantSpy2 = vi
            .spyOn(api, "setAgentGrant")
            .mockResolvedValueOnce({ ok: true, value: { eventId: "$state2" } });
        vi.spyOn(api, "invite").mockResolvedValueOnce({ ok: true, value: null });
        const resDup = await addOwnAgentToRoom(
            {
                session,
                roomId: ROOM,
                principalId: PRINCIPAL_ID,
                agentUserId: AGENT_1,
                label: "Working group",
                existingAgents: [AGENT_1],
            },
            { createGrant },
        );
        expect(resDup.ok).toBe(true);
        expect(setGrantSpy2).toHaveBeenCalledWith(
            session,
            { roomId: ROOM, agents: [AGENT_1] },
            { signal: undefined },
        );

        vi.restoreAllMocks();
    });

    it("validates inputs, session state, and the 8-agent cap before making requests", async () => {
        const { session } = await setupSession();
        const createGrant = vi.fn();

        expect(
            await addOwnAgentToRoom(
                { session, roomId: "bad", principalId: PRINCIPAL_ID, agentUserId: AGENT_1, label: "Room" },
                { createGrant },
            ),
        ).toMatchObject({ ok: false, code: "invalid-input" });

        expect(
            await addOwnAgentToRoom(
                { session, roomId: ROOM, principalId: PRINCIPAL_ID, agentUserId: "bad", label: "Room" },
                { createGrant },
            ),
        ).toMatchObject({ ok: false, code: "invalid-input" });

        expect(
            await addOwnAgentToRoom(
                { session, roomId: ROOM, principalId: " ", agentUserId: AGENT_1, label: "Room" },
                { createGrant },
            ),
        ).toMatchObject({ ok: false, code: "invalid-input" });

        expect(
            await addOwnAgentToRoom(
                { session, roomId: ROOM, principalId: PRINCIPAL_ID, agentUserId: AGENT_1, label: "" },
                { createGrant },
            ),
        ).toMatchObject({ ok: false, code: "invalid-input" });

        expect(
            await addOwnAgentToRoom(
                { session, roomId: ROOM, principalId: PRINCIPAL_ID, agentUserId: AGENT_1, label: "a\u0007b" },
                { createGrant },
            ),
        ).toMatchObject({ ok: false, code: "invalid-input" });

        expect(
            await addOwnAgentToRoom(
                {
                    session: signedOutSession(),
                    roomId: ROOM,
                    principalId: PRINCIPAL_ID,
                    agentUserId: AGENT_1,
                    label: "Room",
                },
                { createGrant },
            ),
        ).toMatchObject({ ok: false, code: "session-ended" });

        const eightAgents = Array.from(
            { length: 8 },
            (_, idx) => `@a0000000000000000000${idx}:hs.example`,
        );
        expect(
            await addOwnAgentToRoom(
                {
                    session,
                    roomId: ROOM,
                    principalId: PRINCIPAL_ID,
                    agentUserId: AGENT_1,
                    label: "Room",
                    existingAgents: eightAgents,
                },
                { createGrant },
            ),
        ).toMatchObject({ ok: false, code: "grant-limit" });

        expect(createGrant).not.toHaveBeenCalled();
    });

    it("maps backend errors, Matrix 403 power-level refusals (group vs pre-P1 1:1), and rolls back on failure", async () => {
        const { session } = await setupSession();
        const grant = makeGrant();

        // Step 1 failure
        const res1 = await addOwnAgentToRoom(
            { session, roomId: ROOM, principalId: PRINCIPAL_ID, agentUserId: AGENT_1, label: "Room" },
            {
                createGrant: async () => {
                    throw new MikeApiError({
                        status: 403,
                        code: "room_membership_required",
                        message: "RAW_BACKEND_DETAIL",
                    });
                },
            },
        );
        expect(res1).toMatchObject({ ok: false, code: "forbidden" });

        // Step 2 failure (403 M_FORBIDDEN in group room) -> rolls back pending grant (even if revoke rejects)
        const revokeGrant = vi.fn(async () => {
            throw new Error("revoke rollback failed");
        });
        vi.spyOn(api, "setAgentGrant").mockResolvedValueOnce(
            failure("forbidden", false, { status: 403, errcode: "M_FORBIDDEN" }),
        );
        const resGroup403 = await addOwnAgentToRoom(
            { session, roomId: ROOM, principalId: PRINCIPAL_ID, agentUserId: AGENT_1, label: "Room" },
            { createGrant: async () => grant, revokeGrant },
        );
        expect(resGroup403).toEqual({
            ok: false,
            code: "forbidden",
            message: "Only room moderators and admins can add an agent here.",
        });
        expect(revokeGrant).toHaveBeenCalledWith(grant.id);

        // Step 2 failure in 1:1 room (pre-P1 §J #9 note) without revokeGrant injected
        vi.spyOn(api, "setAgentGrant").mockResolvedValueOnce(
            failure("forbidden", false, { status: 403, errcode: "M_FORBIDDEN" }),
        );
        const resDm403 = await addOwnAgentToRoom(
            {
                session,
                roomId: ROOM,
                principalId: PRINCIPAL_ID,
                agentUserId: AGENT_1,
                label: "DM",
                isDirect: true,
            },
            { createGrant: async () => grant },
        );
        expect(resDm403.ok).toBe(false);
        if (!resDm403.ok) {
            expect(resDm403.message).toContain("Older 1:1 rooms");
        }

        // Step 3 failure (invite fails) -> rolls back x.agent.grant AND revokes pending grant (even if rollback throws)
        const setGrantSpy = vi.spyOn(api, "setAgentGrant");
        setGrantSpy.mockClear();
        setGrantSpy
            .mockResolvedValueOnce({ ok: true, value: { eventId: "$s1" } })
            .mockRejectedValueOnce(new Error("state rollback rejected"));
        vi.spyOn(api, "invite").mockResolvedValueOnce(
            failure("not-found", false, { status: 404, errcode: "M_NOT_FOUND" }),
        );
        const revokeGrant2 = vi.fn(async () => {
            throw new Error("rollback failed");
        });
        const resInviteFail = await addOwnAgentToRoom(
            {
                session,
                roomId: ROOM,
                principalId: PRINCIPAL_ID,
                agentUserId: AGENT_1,
                label: "Room",
                existingAgents: [AGENT_2],
            },
            { createGrant: async () => grant, revokeGrant: revokeGrant2 },
        );
        expect(resInviteFail).toMatchObject({ ok: false, code: "not-found" });
        expect(setGrantSpy).toHaveBeenNthCalledWith(2, session, {
            roomId: ROOM,
            agents: [AGENT_2],
        });
        expect(revokeGrant2).toHaveBeenCalledWith(grant.id);

        // Step 3 failure when agent was already in existingAgents -> skips state rollback
        const setGrantSpyAlready = vi.spyOn(api, "setAgentGrant");
        setGrantSpyAlready.mockClear();
        setGrantSpyAlready.mockResolvedValueOnce({ ok: true, value: { eventId: "$s3" } });
        vi.spyOn(api, "invite").mockResolvedValueOnce(
            failure("rate-limited", true, { status: 429, errcode: "M_LIMIT_EXCEEDED" }),
        );
        const resAlready = await addOwnAgentToRoom(
            {
                session,
                roomId: ROOM,
                principalId: PRINCIPAL_ID,
                agentUserId: AGENT_1,
                label: "Room",
                existingAgents: [AGENT_1],
            },
            { createGrant: async () => grant },
        );
        expect(resAlready).toMatchObject({ ok: false, code: "rate-limited" });
        expect(setGrantSpyAlready).toHaveBeenCalledTimes(1);

        vi.restoreAllMocks();
    });

    it("uses default mikeApi create/revoke paths and maps all remaining Matrix failures", async () => {
        const { session } = await setupSession();
        const grant = makeGrant();
        const fetchMock = vi.fn().mockResolvedValueOnce(
            new Response(JSON.stringify({ grant }), {
                status: 201,
                headers: { "Content-Type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(api, "setAgentGrant").mockResolvedValueOnce({
            ok: true,
            value: { eventId: "$s1" },
        });
        vi.spyOn(api, "invite").mockResolvedValueOnce({ ok: true, value: null });

        const okDefault = await addOwnAgentToRoom({
            session,
            roomId: ROOM,
            principalId: PRINCIPAL_ID,
            agentUserId: AGENT_1,
            label: "Default API",
        });
        expect(okDefault).toEqual({ ok: true, grant, agents: [AGENT_1] });

        // Also cover default revokeGrant rollback path on step 2 failure
        fetchMock
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ grant }), {
                    status: 201,
                    headers: { "Content-Type": "application/json" },
                }),
            )
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ grant: { ...grant, state: "revoked" } }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                }),
            );
        vi.spyOn(api, "setAgentGrant").mockResolvedValueOnce(
            failure("network", true),
        );
        const failStep2 = await addOwnAgentToRoom({
            session,
            roomId: ROOM,
            principalId: PRINCIPAL_ID,
            agentUserId: AGENT_1,
            label: "Default rollback",
        });
        expect(failStep2).toMatchObject({ ok: false, code: "network" });
        expect(fetchMock).toHaveBeenCalledTimes(3);

        // Remaining Matrix failure codes
        const failureCases: Array<[ReturnType<typeof failure>, string]> = [
            [failure("logged-out", false, { status: 401, errcode: "M_UNKNOWN_TOKEN" }), "session-ended"],
            [failure("invalid-argument", false), "invalid-input"],
            [failure("bad-response", false, { status: 500 }), "failed"],
        ];
        for (const [matrixErr, expectedCode] of failureCases) {
            vi.spyOn(api, "setAgentGrant").mockResolvedValueOnce(matrixErr);
            const r = await addOwnAgentToRoom(
                { session, roomId: ROOM, principalId: PRINCIPAL_ID, agentUserId: AGENT_1, label: "Room" },
                { createGrant: async () => grant },
            );
            expect(r).toMatchObject({ ok: false, code: expectedCode });
        }

        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("does not pass caller abort signal into rollback revokeGrant or rollback setAgentGrant (Nit #1)", async () => {
        const { session } = await setupSession();
        const grant = makeGrant();

        // 1) Step 2 aborted -> rollback revokeGrant runs without caller signal
        const ac1 = new AbortController();
        const revokeStep2 = vi.fn(async (_id: string, signal?: AbortSignal) => {
            expect(signal).toBeUndefined();
            return grant;
        });
        const setGrantStep2 = vi.fn(async () => {
            ac1.abort();
            return failure("aborted", false);
        });
        const resStep2 = await addOwnAgentToRoom(
            {
                session,
                roomId: ROOM,
                principalId: PRINCIPAL_ID,
                agentUserId: AGENT_1,
                label: "Room",
            },
            {
                createGrant: async () => grant,
                revokeGrant: revokeStep2,
                setAgentGrant: setGrantStep2,
                signal: ac1.signal,
            },
        );
        expect(resStep2).toMatchObject({ ok: false, code: "network" });
        expect(revokeStep2).toHaveBeenCalledTimes(1);
        expect(revokeStep2).toHaveBeenCalledWith(grant.id);

        // 2) Step 3 aborted -> rollback setAgentGrant & revokeGrant both run without caller signal
        const ac2 = new AbortController();
        const revokeStep3 = vi.fn(async (_id: string, signal?: AbortSignal) => {
            expect(signal).toBeUndefined();
            return grant;
        });
        const setGrantStep3 = vi
            .fn()
            .mockResolvedValueOnce({ ok: true, value: { eventId: "$ok" } })
            .mockImplementationOnce(async (_s, _a, opts?: { signal?: AbortSignal }) => {
                expect(opts?.signal).toBeUndefined();
                return { ok: true, value: { eventId: "$rb" } };
            });
        const inviteStep3 = vi.fn(async () => {
            ac2.abort();
            return failure("aborted", false);
        });
        const resStep3 = await addOwnAgentToRoom(
            {
                session,
                roomId: ROOM,
                principalId: PRINCIPAL_ID,
                agentUserId: AGENT_1,
                label: "Room",
                existingAgents: [AGENT_2],
            },
            {
                createGrant: async () => grant,
                revokeGrant: revokeStep3,
                setAgentGrant: setGrantStep3,
                invite: inviteStep3,
                signal: ac2.signal,
            },
        );
        expect(resStep3).toMatchObject({ ok: false, code: "network" });
        expect(setGrantStep3).toHaveBeenNthCalledWith(2, session, {
            roomId: ROOM,
            agents: [AGENT_2],
        });
        expect(revokeStep3).toHaveBeenCalledTimes(1);
        expect(revokeStep3).toHaveBeenCalledWith(grant.id);
    });
});

describe("removeOwnAgentFromRoom", () => {
    it("revokes backend grant when present and removes agent from x.agent.grant (empty [] if last)", async () => {
        const { session } = await setupSession();
        const revoked = makeGrant({ state: "revoked", revoke_reason: "owner" });
        const revokeGrant = vi.fn(async () => revoked);
        const setGrantSpy = vi
            .spyOn(api, "setAgentGrant")
            .mockResolvedValue({ ok: true, value: { eventId: "$del1" } });

        const res = await removeOwnAgentFromRoom(
            {
                session,
                roomId: ROOM,
                agentUserId: AGENT_1,
                grantId: "grant-1",
                existingAgents: [AGENT_1],
            },
            { revokeGrant },
        );
        expect(res).toEqual({ ok: true, grant: revoked, agents: [] });
        expect(revokeGrant).toHaveBeenCalledWith("grant-1", undefined);
        expect(setGrantSpy).toHaveBeenCalledWith(
            session,
            { roomId: ROOM, agents: [] },
            { signal: undefined },
        );

        // Default mikeApi revokeAgentThreadGrant path when deps.revokeGrant is omitted
        const fetchMock = vi.fn().mockResolvedValueOnce(
            new Response(JSON.stringify({ grant: revoked }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", fetchMock);
        const resDefaultRevoke = await removeOwnAgentFromRoom({
            session,
            roomId: ROOM,
            agentUserId: AGENT_1,
            grantId: "grant-1",
            existingAgents: [AGENT_1],
        });
        expect(resDefaultRevoke).toEqual({ ok: true, grant: revoked, agents: [] });

        const resNoGrant = await removeOwnAgentFromRoom(
            {
                session,
                roomId: ROOM,
                agentUserId: AGENT_1,
                existingAgents: [AGENT_1, AGENT_2],
            },
            {
                setAgentGrant: async (_s, args) => {
                    expect(args.agents).toEqual([AGENT_2]);
                    return { ok: true, value: { eventId: "$del2" } };
                },
            },
        );
        expect(resNoGrant).toEqual({ ok: true, grant: null, agents: [AGENT_2] });

        vi.restoreAllMocks();
    });

    it("validates inputs and handles backend & Matrix errors cleanly", async () => {
        const { session } = await setupSession();

        expect(
            await removeOwnAgentFromRoom({ session, roomId: "bad", agentUserId: AGENT_1 }),
        ).toMatchObject({ ok: false, code: "invalid-input" });
        expect(
            await removeOwnAgentFromRoom({ session, roomId: ROOM, agentUserId: "bad" }),
        ).toMatchObject({ ok: false, code: "invalid-input" });
        expect(
            await removeOwnAgentFromRoom({
                session: signedOutSession(),
                roomId: ROOM,
                agentUserId: AGENT_1,
            }),
        ).toMatchObject({ ok: false, code: "session-ended" });

        // Revoke grant error
        const resRevokeFail = await removeOwnAgentFromRoom(
            { session, roomId: ROOM, agentUserId: AGENT_1, grantId: "grant-1" },
            {
                revokeGrant: async () => {
                    throw new MikeApiError({
                        status: 404,
                        code: "agent_grant_not_found",
                        message: "RAW",
                    });
                },
            },
        );
        expect(resRevokeFail).toMatchObject({ ok: false, code: "not-found" });

        // Matrix 403 on remove
        vi.spyOn(api, "setAgentGrant").mockResolvedValueOnce(
            failure("forbidden", false, { status: 403, errcode: "M_FORBIDDEN" }),
        );
        const resForbidden = await removeOwnAgentFromRoom({
            session,
            roomId: ROOM,
            agentUserId: AGENT_1,
            existingAgents: [AGENT_1],
        });
        expect(resForbidden).toEqual({
            ok: false,
            code: "forbidden",
            message: "Only room moderators and admins can change agent permissions here.",
        });

        vi.restoreAllMocks();
    });
});

describe("buildAgentRoomSummary, buildAgentSystemNotices, and agentMemberEventMessage", () => {
    it("produces deterministic plain-text summaries for confirmed, unconfirmed, computer, and changed-identity agents", () => {
        const agentsState = deriveRoomAgentState(
            {
                [OWNER]: [AGENT_1],
                [BOB]: [AGENT_2],
            },
            {
                [AGENT_1]: { owner: OWNER, runtime: "private-agent" },
                // AGENT_2 has principal claiming BOB, while BOB is not joined -> ownerConfirmed false!
                [AGENT_2]: { owner: BOB, runtime: "computer" },
                // Ghost agent in grant only, no principal
            },
            {
                [OWNER]: { m: "join", n: "Alice" },
                [BOB]: { m: "leave", n: "Bob" },
            },
        );
        // Also add an unconfirmed agent with no principal at all
        const withPending = deriveRoomAgentState(
            {
                [OWNER]: [AGENT_1, "@a00000000000000000003:hs.example"],
                [BOB]: [AGENT_2],
            },
            agentsState.principals,
            {
                [OWNER]: { m: "join", n: "Alice" },
                [BOB]: { m: "leave", n: "Bob" },
            },
        );

        const summary = buildAgentRoomSummary(
            { roomId: ROOM, agents: withPending },
            OWNER,
            { [OWNER]: "Alice", [BOB]: "Bob" },
            {
                [AGENT_1]: "verified", // O14: still renders "Not verified", never "Verified"
                [AGENT_2]: "changed",
            },
        );
        // Verify reverse-order sort branch (non-own before own in knownAgents)
        const reverseSummary = buildAgentRoomSummary(
            {
                roomId: ROOM,
                agents: {
                    ...withPending,
                    knownAgents: [AGENT_2, AGENT_1],
                },
            },
            OWNER,
            { [OWNER]: "  " },
        );
        expect(reverseSummary.agents[0]?.agentUserId).toBe(AGENT_1);
        expect(reverseSummary.agents[0]?.ownerLabel).toBe(`Agent of ${OWNER}`);

        expect(summary.threadAddress).toBe("matrix:roomid/room1:hs.example");
        expect(summary.ownGrantedAgents).toEqual([
            AGENT_1,
            "@a00000000000000000003:hs.example",
        ]);
        expect(summary.agents).toEqual([
            {
                agentUserId: "@a00000000000000000003:hs.example",
                ownerUserId: null,
                ownerDisplayName: null,
                ownerConfirmed: false,
                ownerLabel: "An agent (owner not confirmed)",
                runtime: null,
                runtimeLabel: null,
                identityState: "unverified",
                identityLabel: "Not verified",
                canRemove: true,
            },
            {
                agentUserId: AGENT_1,
                ownerUserId: OWNER,
                ownerDisplayName: "Alice",
                ownerConfirmed: true,
                ownerLabel: "Agent of Alice",
                runtime: "private-agent",
                runtimeLabel: "Private agent",
                identityState: "unverified",
                identityLabel: "Not verified",
                canRemove: true,
            },
            {
                agentUserId: AGENT_2,
                ownerUserId: BOB,
                ownerDisplayName: null,
                ownerConfirmed: false,
                ownerLabel: "An agent (owner not confirmed)",
                runtime: "computer",
                runtimeLabel: "Computer",
                identityState: "changed",
                identityLabel: "Identity changed",
                canRemove: false,
            },
        ]);
        expect(summary.identityChangedAgents.map((a) => a.agentUserId)).toEqual([
            AGENT_2,
        ]);

        // Defensive fallback when room.agents.agents is missing an entry from knownAgents
        const sparse = buildAgentRoomSummary(
            {
                roomId: ROOM,
                agents: {
                    grants: {},
                    principals: {},
                    knownAgents: [AGENT_1],
                    agents: {},
                },
            },
            OWNER,
            {},
        );
        expect(sparse.agents[0]).toMatchObject({
            ownerLabel: "An agent (owner not confirmed)",
            runtimeLabel: null,
            identityLabel: "Not verified",
            canRemove: false,
        });
    });

    it("produces deterministic system notices for added and removed agents and member timeline events", () => {
        const empty = emptyRoomAgentState();
        const withAgents = deriveRoomAgentState(
            { [OWNER]: [AGENT_1], [BOB]: [AGENT_2] },
            { [AGENT_1]: { owner: OWNER, runtime: "private-agent" } },
            { [OWNER]: { m: "join", n: "Alice" } },
        );

        expect(
            buildAgentSystemNotices(empty, withAgents, { [OWNER]: "Alice" }),
        ).toEqual([
            {
                key: `agent-added:${AGENT_1}`,
                agentUserId: AGENT_1,
                kind: "added",
                text: "Alice added an agent",
            },
            {
                key: `agent-added:${AGENT_2}`,
                agentUserId: AGENT_2,
                kind: "added",
                text: "An agent was added",
            },
        ]);

        // Fallback to userId when owner display name is absent
        expect(buildAgentSystemNotices(empty, withAgents)).toEqual([
            {
                key: `agent-added:${AGENT_1}`,
                agentUserId: AGENT_1,
                kind: "added",
                text: `${OWNER} added an agent`,
            },
            {
                key: `agent-added:${AGENT_2}`,
                agentUserId: AGENT_2,
                kind: "added",
                text: "An agent was added",
            },
        ]);

        // Removal
        expect(buildAgentSystemNotices(withAgents, empty)).toEqual([
            {
                key: `agent-removed:${AGENT_1}`,
                agentUserId: AGENT_1,
                kind: "removed",
                text: "An agent was removed",
            },
            {
                key: `agent-removed:${AGENT_2}`,
                agentUserId: AGENT_2,
                kind: "removed",
                text: "An agent was removed",
            },
        ]);

        // Defensive missing attr in nextAgents
        expect(
            buildAgentSystemNotices(empty, {
                grants: {},
                principals: {},
                knownAgents: [AGENT_1],
                agents: {},
            }),
        ).toEqual([
            {
                key: `agent-added:${AGENT_1}`,
                agentUserId: AGENT_1,
                kind: "added",
                text: "An agent was added",
            },
        ]);

        // Timeline m.room.member formatting for agents
        expect(
            agentMemberEventMessage(AGENT_1, "join", withAgents, { [OWNER]: "Alice" }),
        ).toBe("Alice added an agent");
        expect(
            agentMemberEventMessage(AGENT_2, "join", withAgents, { [OWNER]: "Alice" }),
        ).toBe("An agent was added");
        expect(
            agentMemberEventMessage(AGENT_1, "leave", withAgents, { [OWNER]: "Alice" }),
        ).toBe("An agent was removed");
        expect(
            agentMemberEventMessage(AGENT_1, "ban", withAgents, { [OWNER]: "Alice" }),
        ).toBe("An agent was removed");
        expect(
            agentMemberEventMessage(AGENT_1, "invite", withAgents, { [OWNER]: "Alice" }),
        ).toBe("An agent was invited");
        expect(
            agentMemberEventMessage(AGENT_1, "knock", withAgents, { [OWNER]: "Alice" }),
        ).toBe("An agent requested to join");
        expect(
            agentMemberEventMessage(AGENT_1, "join", undefined, { [OWNER]: "Alice" }),
        ).toBe("An agent was added");
    });
});
