import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMatrixSession, getMatrixAccount, MikeApiError } from "./mikeApi";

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

    it("surfaces the bridge's refusals as API errors", async () => {
        fetchMock.mockResolvedValueOnce(json({ detail: "off", code: "matrix_identity_disabled" }, 404));
        await expect(createMatrixSession()).rejects.toBeInstanceOf(MikeApiError);
    });
});
