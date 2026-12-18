import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    acceptChatTerms,
    createAgentThreadGrant,
    createMatrixSession,
    createSafetyBlock,
    deleteSafetyBlock,
    deliverToAgentThread,
    getChatTermsStatus,
    getMatrixAccount,
    INTERNAL_ERROR_MESSAGE,
    listAgentThreadGrants,
    listMatrixDevices,
    listSafetyBlocks,
    MikeApiError,
    removeAllMatrixDevices,
    removeMatrixDevice,
    getMatrixChatHandle,
    setMatrixChatHandle,
    searchMatrixContacts,
    revokeAgentThreadGrant,
    submitSafetyReport,
    type AgentThreadGrant,
} from "./mikeApi";

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
const calls = () =>
    (fetchMock.mock.calls as [string, RequestInit | undefined][]).map(
        ([url, init]) => ({
            url: String(url),
            method: init?.method ?? "GET",
            body: init?.body,
            signal: init?.signal,
        }),
    );

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchMock);
});

describe("chat bridge API", () => {
    it("reads the chat account without creating one", async () => {
        fetchMock.mockResolvedValueOnce(json({ enabled: false }));
        await expect(getMatrixAccount()).resolves.toEqual({ enabled: false });
        expect(calls()[0]).toMatchObject({ method: "GET" });
        expect(calls()[0].url).toMatch(/\/api\/matrix\/account$/);
    });

    it("asks for a login token with POST, passing the signal", async () => {
        const session = {
            homeserver_base_url: "https://chat.example",
            server_name: "example",
            user_id: "@a:example",
            login_token: "jwt",
            expires_in: 60,
        };
        fetchMock.mockResolvedValueOnce(json(session));
        const controller = new AbortController();
        await expect(createMatrixSession(controller.signal)).resolves.toEqual(session);
        expect(calls()[0]).toMatchObject({ method: "POST", body: undefined });
        expect(calls()[0].signal).toBe(controller.signal);
        expect(calls()[0].url).toMatch(/\/api\/matrix\/session$/);
    });

    it("lists the caller's chat devices with GET /matrix/devices", async () => {
        const devices = [{ device_id: "DEV1", display_name: "Web browser", last_seen_at: "2026-12-13T00:00:00Z" }];
        fetchMock.mockResolvedValueOnce(json({ devices }));
        const controller = new AbortController();
        await expect(listMatrixDevices(controller.signal)).resolves.toEqual(devices);
        expect(calls()[0]).toMatchObject({ method: "GET", signal: controller.signal });
        expect(calls()[0].url).toMatch(/\/api\/matrix\/devices$/);
    });

    it("removes a single device with DELETE /matrix/devices/:id and URL-encodes the id", async () => {
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
        await expect(removeMatrixDevice("dev/1")).resolves.toBeUndefined();
        expect(calls()[0]).toMatchObject({ method: "DELETE" });
        expect(calls()[0].url).toMatch(/\/api\/matrix\/devices\/dev%2F1$/);
    });

    it("removes all chat devices with POST /matrix/devices/remove-all", async () => {
        fetchMock.mockResolvedValueOnce(json({ removed: 3 }));
        await expect(removeAllMatrixDevices()).resolves.toEqual({ removed: 3 });
        expect(calls()[0]).toMatchObject({ method: "POST", body: undefined });
        expect(calls()[0].url).toMatch(/\/api\/matrix\/devices\/remove-all$/);
    });

    it("surfaces the bridge's refusals (including 403 recent_sign_in_required) as MikeApiError", async () => {
        fetchMock.mockResolvedValueOnce(json({ detail: "off", code: "matrix_identity_disabled" }, 404));
        await expect(createMatrixSession()).rejects.toBeInstanceOf(MikeApiError);

        fetchMock.mockResolvedValueOnce(json({ detail: "Sign in again to continue.", code: "recent_sign_in_required" }, 403));
        await expect(removeMatrixDevice("DEV1")).rejects.toMatchObject({
            status: 403,
            code: "recent_sign_in_required",
        });

        fetchMock.mockResolvedValueOnce(json({ detail: "Not found", code: "chat_device_not_found" }, 404));
        await expect(removeMatrixDevice("DEV1")).rejects.toMatchObject({
            status: 404,
            code: "chat_device_not_found",
        });
    });

    it("reads and saves the caller's own chat handle", async () => {
        fetchMock.mockResolvedValueOnce(json({ handle: null, server_name: "home.example" }));
        await expect(getMatrixChatHandle()).resolves.toEqual({ handle: null, server_name: "home.example" });
        expect(calls()[0]).toMatchObject({ method: "GET" });
        expect(calls()[0].url).toMatch(/\/api\/matrix\/handle$/);

        fetchMock.mockResolvedValueOnce(json({ handle: "yusef", server_name: "home.example" }));
        await expect(setMatrixChatHandle("yusef")).resolves.toEqual({ handle: "yusef", server_name: "home.example" });
        expect(calls()[1]).toMatchObject({
            method: "PUT",
            body: JSON.stringify({ handle: "yusef" }),
        });
        expect(calls()[1].url).toMatch(/\/api\/matrix\/handle$/);
    });

    it("searches the local chat directory with query, limit, and signal", async () => {
        const response = {
            contacts: [{ handle: "bob", display_name: "Bob", user_id: "@pbob:home.example" }],
        };
        fetchMock.mockResolvedValueOnce(json(response));
        const controller = new AbortController();
        const req = { query: "bob", limit: 20 };
        await expect(searchMatrixContacts(req, controller.signal)).resolves.toEqual(response);
        expect(calls()[0]).toMatchObject({
            method: "POST",
            body: JSON.stringify(req),
            signal: controller.signal,
        });
        expect(calls()[0].url).toMatch(/\/api\/matrix\/contacts\/search$/);
    });

    it("delivers an owner-approved embed with POST /agent-threads/grants/:grantId/deliver", async () => {
        const delivery = {
            deliveryId: "del-1",
            state: "queued",
            eventId: null,
            refusalCode: null,
            duplicate: false,
        };
        fetchMock.mockResolvedValueOnce(json(delivery, 202));
        const controller = new AbortController();
        const payload = {
            txnId: "txn-1",
            kind: "external" as const,
            url: "https://example.org/brief.pdf",
            title: "Brief",
        };
        await expect(deliverToAgentThread("grant/1", payload, controller.signal)).resolves.toEqual(delivery);
        expect(calls()[0]).toMatchObject({
            method: "POST",
            body: JSON.stringify(payload),
            signal: controller.signal,
        });
        expect(calls()[0].url).toMatch(/\/api\/agent-threads\/grants\/grant%2F1\/deliver$/);

        fetchMock.mockResolvedValueOnce(json({ detail: "Grant revoked", code: "grant_revoked" }, 403));
        await expect(deliverToAgentThread("grant-1", payload)).rejects.toMatchObject({
            status: 403,
            code: "grant_revoked",
        });
    });
});

describe("agent-threads grants API", () => {
    const sampleGrant: AgentThreadGrant = {
        id: "11111111-1111-4111-8111-111111111111",
        principal_id: "22222222-2222-4222-8222-222222222222",
        owner_user_id: "33333333-3333-4333-8333-333333333333",
        room_id: "!room1:home.example",
        label: "Team room",
        kinds: ["document", "external"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-03-13T00:00:00.000Z",
        state: "pending",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: null,
        revoked_at: null,
    };

    it("lists agent thread grants with optional roomId, includeRevoked, and signal", async () => {
        fetchMock.mockResolvedValueOnce(json({ grants: [sampleGrant] }));
        await expect(listAgentThreadGrants()).resolves.toEqual([sampleGrant]);
        expect(calls()[0].url).toMatch(/\/api\/agent-threads\/grants$/);
        expect(calls()[0].method).toBe("GET");

        const controller = new AbortController();
        fetchMock.mockResolvedValueOnce(json({ grants: [] }));
        await expect(
            listAgentThreadGrants(
                { roomId: "!room1:home.example", includeRevoked: true },
                controller.signal,
            ),
        ).resolves.toEqual([]);
        expect(calls()[1].signal).toBe(controller.signal);
        expect(calls()[1].url).toMatch(
            /\/api\/agent-threads\/grants\?roomId=%21room1%3Ahome\.example&includeRevoked=true$/,
        );
    });

    it("creates a pending agent thread grant via POST /agent-threads/grants", async () => {
        const controller = new AbortController();
        fetchMock.mockResolvedValueOnce(json({ grant: sampleGrant }, 201));
        const request = {
            principalId: sampleGrant.principal_id,
            roomId: sampleGrant.room_id,
            label: "Team room",
            kinds: ["document", "external"] as const,
            standing: false,
        };
        await expect(
            createAgentThreadGrant(request, controller.signal),
        ).resolves.toEqual(sampleGrant);
        expect(calls()[0]).toMatchObject({
            method: "POST",
            body: JSON.stringify(request),
            signal: controller.signal,
        });
        expect(calls()[0].url).toMatch(/\/api\/agent-threads\/grants$/);
    });

    it("revokes an agent thread grant with URL-encoded id via DELETE", async () => {
        const revoked: AgentThreadGrant = {
            ...sampleGrant,
            state: "revoked",
            revoke_reason: "owner",
            revoked_at: "2026-12-13T01:00:00.000Z",
        };
        const controller = new AbortController();
        fetchMock.mockResolvedValueOnce(json({ grant: revoked }));
        await expect(
            revokeAgentThreadGrant("grant/1", controller.signal),
        ).resolves.toEqual(revoked);
        expect(calls()[0]).toMatchObject({
            method: "DELETE",
            signal: controller.signal,
        });
        expect(calls()[0].url).toMatch(/\/api\/agent-threads\/grants\/grant%2F1$/);
    });

    it("surfaces 4xx grant refusals as MikeApiError and redacts 5xx server errors", async () => {
        fetchMock.mockResolvedValueOnce(
            json(
                {
                    detail: "You must be a joined member of this room to add an agent.",
                    code: "room_membership_required",
                },
                403,
            ),
        );
        await expect(
            createAgentThreadGrant({
                principalId: sampleGrant.principal_id,
                roomId: sampleGrant.room_id,
                label: "Team room",
            }),
        ).rejects.toMatchObject({
            status: 403,
            code: "room_membership_required",
        });

        fetchMock.mockResolvedValueOnce(
            json(
                {
                    detail: "INTERNAL_SECRET_POSTGRES_LEAK",
                    code: "internal_error",
                },
                500,
            ),
        );
        let caught: unknown;
        try {
            await listAgentThreadGrants();
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(MikeApiError);
        expect((caught as MikeApiError).status).toBe(500);
        expect((caught as MikeApiError).message).toBe(INTERNAL_ERROR_MESSAGE);
        expect((caught as MikeApiError).message).not.toContain(
            "INTERNAL_SECRET_POSTGRES_LEAK",
        );
    });
});

describe("safety moderation and terms API (S8b)", () => {
    it("submits safety reports via POST /safety/reports with optional frankedPayload and signal", async () => {
        const controller = new AbortController();
        const report = {
            id: "rep-1",
            targetKind: "message" as const,
            reason: "harassment" as const,
            status: "open" as const,
            reviewQueue: "operator-safety",
            createdAt: "2026-12-13T00:00:00.000Z",
        };
        fetchMock.mockResolvedValueOnce(json({ report }, 201));
        const req = {
            targetKind: "message" as const,
            roomId: "!room1:home.example",
            eventId: "$ev1",
            reportedMatrixUserId: "@bob:other.example",
            reason: "harassment" as const,
            details: "Abusive message",
            frankedPayload: { body: "Abusive text" },
        };
        await expect(submitSafetyReport(req, controller.signal)).resolves.toEqual(
            report,
        );
        expect(calls()[0]).toMatchObject({
            method: "POST",
            body: JSON.stringify(req),
            signal: controller.signal,
        });
        expect(calls()[0].url).toMatch(/\/api\/safety\/reports$/);
    });

    it("lists, creates, and deletes user/server safety blocks", async () => {
        const block = {
            id: "blk-1",
            blockKind: "user" as const,
            target: "@bob:other.example",
            createdAt: "2026-12-13T00:00:00.000Z",
        };
        const controller = new AbortController();
        fetchMock.mockResolvedValueOnce(json({ blocks: [block] }));
        await expect(listSafetyBlocks(controller.signal)).resolves.toEqual([
            block,
        ]);
        expect(calls()[0]).toMatchObject({
            method: "GET",
            signal: controller.signal,
        });
        expect(calls()[0].url).toMatch(/\/api\/safety\/blocks$/);

        fetchMock.mockResolvedValueOnce(json({ block }, 201));
        await expect(
            createSafetyBlock(
                { blockKind: "user", target: "@bob:other.example" },
                controller.signal,
            ),
        ).resolves.toEqual(block);
        expect(calls()[1]).toMatchObject({
            method: "POST",
            body: JSON.stringify({
                blockKind: "user",
                target: "@bob:other.example",
            }),
            signal: controller.signal,
        });
        expect(calls()[1].url).toMatch(/\/api\/safety\/blocks$/);

        fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
        await expect(
            deleteSafetyBlock("blk/1", controller.signal),
        ).resolves.toBeUndefined();
        expect(calls()[2]).toMatchObject({
            method: "DELETE",
            signal: controller.signal,
        });
        expect(calls()[2].url).toMatch(/\/api\/safety\/blocks\/blk%2F1$/);
    });

    it("reads and accepts active chat Terms of Use", async () => {
        const controller = new AbortController();
        const pending = {
            currentVersion: "2026-12-13",
            accepted: false,
            acceptedAt: null,
        };
        fetchMock.mockResolvedValueOnce(json(pending));
        await expect(getChatTermsStatus(controller.signal)).resolves.toEqual(
            pending,
        );
        expect(calls()[0]).toMatchObject({
            method: "GET",
            signal: controller.signal,
        });
        expect(calls()[0].url).toMatch(/\/api\/safety\/terms$/);

        const accepted = {
            currentVersion: "2026-12-13",
            accepted: true,
            acceptedAt: "2026-12-13T01:00:00.000Z",
        };
        fetchMock.mockResolvedValueOnce(json(accepted));
        await expect(
            acceptChatTerms(
                { termsVersion: "2026-12-13" },
                controller.signal,
            ),
        ).resolves.toEqual(accepted);
        expect(calls()[1]).toMatchObject({
            method: "POST",
            body: JSON.stringify({ termsVersion: "2026-12-13" }),
            signal: controller.signal,
        });
        expect(calls()[1].url).toMatch(/\/api\/safety\/terms\/accept$/);
    });

    it("surfaces safety 4xx validation errors and redacts 5xx errors", async () => {
        fetchMock.mockResolvedValueOnce(
            json(
                {
                    detail: "termsVersion must match the current Terms of Use version.",
                    code: "invalid_terms_version",
                },
                400,
            ),
        );
        await expect(
            acceptChatTerms({ termsVersion: "stale" }),
        ).rejects.toMatchObject({
            status: 400,
            code: "invalid_terms_version",
        });

        fetchMock.mockResolvedValueOnce(
            json(
                {
                    detail: "SECRET_DB_DIAGNOSTIC",
                    code: "internal_error",
                },
                500,
            ),
        );
        await expect(listSafetyBlocks()).rejects.toMatchObject({
            status: 500,
            message: INTERNAL_ERROR_MESSAGE,
        });
    });
});
