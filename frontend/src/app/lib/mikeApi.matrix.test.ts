import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    createMatrixSession,
    deliverToAgentThread,
    getMatrixAccount,
    listMatrixDevices,
    MikeApiError,
    removeAllMatrixDevices,
    removeMatrixDevice,
    resolveMatrixContacts,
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

    it("resolves colleagues for one organisation with optional query, cursor, limit, and signal", async () => {
        const response = {
            contacts: [{ display_name: "Bob", user_id: "@pbob:home.example" }],
            next_cursor: "user-2",
        };
        fetchMock.mockResolvedValueOnce(json(response));
        const controller = new AbortController();
        const req = {
            org_id: "00000000-0000-4000-8000-000000000001",
            query: "bob",
            cursor: "user-1",
            limit: 25,
        };
        await expect(resolveMatrixContacts(req, controller.signal)).resolves.toEqual(response);
        expect(calls()[0]).toMatchObject({
            method: "POST",
            body: JSON.stringify(req),
            signal: controller.signal,
        });
        expect(calls()[0].url).toMatch(/\/api\/matrix\/contacts\/resolve$/);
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
