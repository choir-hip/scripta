// @vitest-environment node
// Tests that wait on something that could hang read it with `outcome()`,
// so a regression fails at once instead of at the test timeout.
import { afterAll, describe, expect, it, vi } from "vitest";
import {
    assertFileInvariants,
    BASE,
    DEVICE,
    FakeClock,
    FakeHomeserver,
    flush,
    HANG,
    LOGIN_TOKEN,
    outcome,
    PENDING,
    USER,
} from "@/__tests__/support/matrixFakeHomeserver";
import type { LogEntry } from "./result";
import { MatrixSession, type BridgeSession, type MatrixBridge } from "./session";

afterAll(assertFileInvariants);

const DEVICES = "/_matrix/client/v3/devices";
const LOGIN = "/_matrix/client/v3/login";
const REFRESH = "/_matrix/client/v3/refresh";
const LOGOUT = "/_matrix/client/v3/logout";

function bridgeOf(answer: () => Partial<BridgeSession> = () => ({})) {
    const calls: AbortSignal[] = [];
    const bridge: MatrixBridge = {
        session: async (signal) => {
            calls.push(signal);
            return { homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN, ...answer() };
        },
    };
    return { bridge, calls };
}

function setup(options: { deviceId?: string | null; bridge?: MatrixBridge; deadlineMs?: number } = {}) {
    const hs = new FakeHomeserver();
    const clock = new FakeClock();
    const log: LogEntry[] = [];
    const b = bridgeOf();
    const session = new MatrixSession({
        bridge: options.bridge ?? b.bridge,
        fetch: hs.fetch,
        clock,
        deviceId: options.deviceId,
        log: (e) => log.push(e),
        deadlineMs: options.deadlineMs,
    });
    hs.on("GET", DEVICES, () => ({ json: { devices: [] } }));
    hs.on("POST", LOGOUT, () => ({ json: {} }));
    return { hs, clock, log, session, bridgeCalls: b.calls };
}

async function started(options: Parameters<typeof setup>[0] = {}) {
    const s = setup(options);
    expect((await s.session.start()).ok).toBe(true);
    return s;
}

describe("signing in", () => {
    it("logs in with the bridge's token, asks for a refresh token, and keeps the device id", async () => {
        const { hs, session } = await started();
        const [login] = hs.to(LOGIN);
        expect(login.method).toBe("POST");
        expect(JSON.parse(login.body!)).toEqual({
            type: "org.matrix.login.jwt",
            token: LOGIN_TOKEN,
            refresh_token: true,
            initial_device_display_name: "Web browser",
        });
        expect(login.headers.authorization).toBeUndefined();
        expect(session.userId).toBe(USER);
        expect(session.deviceId).toBe(DEVICE);
        expect(session.homeserver).toBe(BASE);
        expect(session.signedIn).toBe(true);
    });

    it("signs in again as the same device when it has an id", async () => {
        const { hs } = await started({ deviceId: "KEPT" });
        expect(JSON.parse(hs.to(LOGIN)[0].body!).device_id).toBe("KEPT");
    });

    it.each([
        ["another device id", { deviceId: "KEPT" }, { user_id: USER, device_id: "OTHER" }],
        ["another user id", {}, { user_id: "@mallory:hs.example", device_id: DEVICE }],
    ])("refuses a login answer with %s, and signs out the device it made", async (_, options, json) => {
        const s = setup(options);
        s.hs.once("POST", LOGIN, () => ({ json: { ...json, access_token: "access-new-SECRET" } }));
        expect(await s.session.start()).toMatchObject({ ok: false, code: "session-mismatch", retryable: false });
        expect(s.session.signedIn).toBe(false);
        const logouts = s.hs.to(LOGOUT);
        expect(logouts).toHaveLength(1);
        expect(logouts[0].headers.authorization).toBe("Bearer access-new-SECRET");
    });

    it("bounds that sign-out by the deadline", async () => {
        const s = setup({ deviceId: "KEPT" });
        s.hs.once("POST", LOGIN, () => ({ json: { user_id: USER, device_id: "OTHER", access_token: "access-new-SECRET" } }));
        s.hs.once("POST", LOGOUT, HANG);
        const pending = s.session.start();
        expect(await outcome(pending)).toBe(PENDING);
        s.clock.advance(120_000);
        expect(await outcome(pending)).toMatchObject({ ok: false, code: "session-mismatch" });
    });

    it.each([
        ["no access token", { user_id: USER, device_id: DEVICE }],
        ["a token with a newline", { user_id: USER, device_id: DEVICE, access_token: "a\nb" }],
        ["a non-string refresh token", { user_id: USER, device_id: DEVICE, access_token: "t", refresh_token: 5 }],
        ["a device id with a control character", { user_id: USER, device_id: "A\u0000", access_token: "t" }],
        ["a lone surrogate in the device id", { user_id: USER, device_id: "\uDC00", access_token: "t" }],
        ["an access token over 8,192 characters", { user_id: USER, device_id: DEVICE, access_token: "a".repeat(8193) }],
    ])("refuses a login answer with %s", async (_, json) => {
        const s = setup();
        s.hs.once("POST", LOGIN, () => ({ json }));
        expect(await s.session.start()).toMatchObject({ ok: false, code: "bad-response", retryable: false });
    });

    it("accepts an access token of exactly 8,192 characters", async () => {
        const s = setup();
        const token = "a".repeat(8192);
        s.hs.once("POST", LOGIN, () => ({ json: { user_id: USER, device_id: DEVICE, access_token: token } }));
        s.hs.valid.add(token);
        expect((await s.session.start()).ok).toBe(true);
        expect((await s.session.request({ name: "devices" }, null)).ok).toBe(true);
        expect(s.hs.to(DEVICES)[0].headers.authorization).toBe(`Bearer ${token}`);
    });

    it("works without refresh tokens: an expired token signs in again as this device", async () => {
        const s = setup();
        s.hs.issueRefreshTokens = false;
        expect((await s.session.start()).ok).toBe(true);
        s.hs.expireTokens();
        expect((await s.session.request({ name: "devices" }, null)).ok).toBe(true);
        expect(s.hs.to(REFRESH)).toHaveLength(0);
        expect(s.hs.to(LOGIN).map((r) => JSON.parse(r.body!).device_id)).toEqual([undefined, DEVICE]);
    });

    it.each([
        ["an http address", { homeserver_base_url: "http://hs.example" }, "invalid-homeserver"],
        ["an address with credentials", { homeserver_base_url: "https://u:p@hs.example" }, "invalid-homeserver"],
        ["a malformed user id", { user_id: "alice" }, "bridge-failed"],
        ["an empty login token", { login_token: "" }, "bridge-failed"],
        ["a login token over 8,192 characters", { login_token: "j".repeat(8193) }, "bridge-failed"],
    ])("refuses a bridge answer with %s, sending nothing", async (_, answer, code) => {
        const s = setup({ bridge: bridgeOf(() => answer).bridge });
        expect(await s.session.start()).toMatchObject({ ok: false, code, retryable: false });
        expect(s.hs.seen).toHaveLength(0);
    });

    it("refuses a null bridge answer", async () => {
        const s = setup({ bridge: { session: async () => null as unknown as BridgeSession } });
        expect(await s.session.start()).toMatchObject({ ok: false, code: "invalid-homeserver" });
    });

    it.each([
        [{ status: 403, message: "secret detail https://x/?access_token=SECRET" }, 403, false],
        [{ status: 429 }, 429, true],
        [{ status: 503 }, 503, true],
        [new TypeError("Failed to fetch https://host/path?access_token=SECRET"), null, true],
        [{ status: "500" }, null, true],
        [null, null, true],
    ])("maps a bridge rejection to bridge-failed with only its status (%#)", async (error, status, retryable) => {
        const s = setup({
            bridge: {
                session: async () => {
                    throw error;
                },
            },
        });
        const r = await s.session.start();
        expect(r).toEqual({ ok: false, code: "bridge-failed", retryable, status, errcode: null, retryAfterMs: null, argument: null });
        expect(JSON.stringify([r, s.log])).not.toMatch(/SECRET|https?:/);
    });

    it("answers a caller that gives up at once; the sign-in itself ends with the session's abort", async () => {
        const s = setup({
            bridge: {
                session: (signal) =>
                    new Promise((_, reject) => {
                        signal.addEventListener("abort", () => reject(new Error("aborted")));
                    }),
            },
        });
        const controller = new AbortController();
        const pending = s.session.start(controller.signal);
        controller.abort();
        expect(await outcome(pending)).toMatchObject({ ok: false, code: "aborted", retryable: true });
        const again = s.session.start();
        expect(await outcome(again)).toBe(PENDING);
        s.session.abortAll();
        expect(await outcome(again)).toMatchObject({ ok: false, code: "aborted" });
    });

    it("answers aborted when the bridge answers after the session was aborted", async () => {
        const hs = new FakeHomeserver();
        const session: MatrixSession = new MatrixSession({
            bridge: {
                session: async () => {
                    session.abortAll();
                    return { homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN };
                },
            },
            fetch: hs.fetch,
            clock: new FakeClock(),
        });
        expect(await outcome(session.start())).toMatchObject({ ok: false, code: "aborted" });
        expect(hs.seen).toHaveLength(0);
    });

    it("shares one sign-in between concurrent starts: one device", async () => {
        const s = setup();
        const [a, b] = await Promise.all([s.session.start(), s.session.start()]);
        expect(a).toEqual({ ok: true, value: { userId: USER, deviceId: DEVICE } });
        expect(b).toEqual(a);
        expect(s.bridgeCalls).toHaveLength(1);
        expect(s.hs.to(LOGIN)).toHaveLength(1);
    });

    it("answers a start when already signed in without sending anything", async () => {
        const s = await started();
        const before = s.hs.seen.length;
        expect(await s.session.start()).toEqual({ ok: true, value: { userId: USER, deviceId: DEVICE } });
        expect(s.hs.seen).toHaveLength(before);
        expect(s.bridgeCalls).toHaveLength(1);
    });

    it("answers aborted for a start whose signal is already aborted, sending nothing", async () => {
        const s = setup();
        expect(await s.session.start(AbortSignal.abort())).toMatchObject({ ok: false, code: "aborted" });
        expect(s.bridgeCalls).toHaveLength(0);
    });

    it("answers not-signed-in for any request before the first sign-in, /versions included", async () => {
        const s = setup();
        expect(await s.session.request({ name: "versions" }, null)).toMatchObject({ ok: false, code: "not-signed-in", retryable: false });
        expect(await s.session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "not-signed-in" });
        expect(await s.session.logout()).toMatchObject({ ok: false, code: "not-signed-in" });
        expect(s.hs.seen).toHaveLength(0);
    });

    it("refuses to move to another homeserver or user on a later sign-in", async () => {
        let answer: Partial<BridgeSession> = {};
        const s = setup({ bridge: bridgeOf(() => answer).bridge });
        s.hs.issueRefreshTokens = false;
        expect((await s.session.start()).ok).toBe(true);
        for (const next of [{ homeserver_base_url: "https://evil.example" }, { user_id: "@bob:hs.example" }]) {
            answer = next;
            s.hs.expireTokens();
            expect(await s.session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "session-mismatch", retryable: false });
        }
        expect(s.hs.seen.every((r) => r.url.startsWith(BASE))).toBe(true);
        expect(s.hs.to(LOGIN)).toHaveLength(1);
    });
});

describe("the platform fetch", () => {
    it("is used when none is injected", async () => {
        const hs = new FakeHomeserver();
        vi.stubGlobal("fetch", hs.fetch);
        const session = new MatrixSession({ bridge: bridgeOf().bridge, clock: new FakeClock() });
        expect((await session.start()).ok).toBe(true);
        expect(hs.to(LOGIN)).toHaveLength(1);
    });
});

describe("renewing the access token (Synapse's answers)", () => {
    it("refreshes once on a soft logout and repeats the request once", async () => {
        const { hs, session, log } = await started();
        hs.expireTokens();
        expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
        expect(hs.to(REFRESH)).toHaveLength(1);
        expect(hs.to(LOGIN)).toHaveLength(1);
        const tries = hs.to(DEVICES);
        expect(tries).toHaveLength(2);
        expect(tries[0].headers.authorization).not.toBe(tries[1].headers.authorization);
        expect(JSON.parse(hs.to(REFRESH)[0].body!)).toEqual({ refresh_token: "refresh-1" });
        expect(hs.to(REFRESH)[0].headers.authorization).toBeUndefined();
        expect(log.map((e) => e.event)).toEqual(["token-renewed"]);
    });

    it("keeps the rotated refresh token: the next refresh sends the new one", async () => {
        const { hs, session, bridgeCalls } = await started();
        for (let i = 0; i < 2; i += 1) {
            hs.expireTokens();
            expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
        }
        expect(hs.to(REFRESH).map((r) => JSON.parse(r.body!).refresh_token)).toEqual(["refresh-1", "refresh-2"]);
        expect(bridgeCalls).toHaveLength(1);
        expect(hs.to(LOGIN)).toHaveLength(1);
    });

    it.each([
        ["403 M_FORBIDDEN (Synapse)", "synapse" as const],
        ["401 with soft logout (another server)", "soft-logout" as const],
    ])("signs in again through the bridge as this device, exactly once, when the refresh token is dead: %s", async (_, mode) => {
        const { hs, session, bridgeCalls } = await started();
        hs.deadRefresh = mode;
        hs.expireTokens();
        hs.expireRefreshTokens();
        expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
        expect(hs.to(REFRESH)).toHaveLength(1);
        expect(bridgeCalls).toHaveLength(2);
        const logins = hs.to(LOGIN);
        expect(logins).toHaveLength(2);
        expect(JSON.parse(logins[1].body!).device_id).toBe(DEVICE);
        expect(session.deviceId).toBe(DEVICE);
        expect(hs.to(DEVICES)).toHaveLength(2);
        // The new sign-in's refresh token is the one used next.
        hs.expireTokens();
        expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
        expect(JSON.parse(hs.to(REFRESH)[1].body!).refresh_token).toBe("refresh-2");
    });

    it("keeps the refresh token it has when a refresh answer carries none", async () => {
        const { hs, session } = await started();
        hs.expireTokens();
        hs.once("POST", REFRESH, () => ({ json: { access_token: hs.issue() } }));
        expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
        hs.expireTokens();
        expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
        expect(hs.to(REFRESH).map((r) => JSON.parse(r.body!).refresh_token)).toEqual(["refresh-1", "refresh-1"]);
    });

    it("never signs in again once another request found the device removed", async () => {
        const { hs, session, bridgeCalls } = await started();
        hs.expireTokens();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        hs.once("POST", REFRESH, async () => {
            await gate;
            return { status: 403, json: { errcode: "M_FORBIDDEN" } };
        });
        const renewing = session.request({ name: "devices" }, null);
        await flush();
        hs.once("GET", DEVICES, () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN" } }));
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ code: "logged-out" });
        release();
        expect(await outcome(renewing)).toMatchObject({ ok: false, code: "logged-out" });
        expect(bridgeCalls).toHaveLength(1);
        expect(hs.to(LOGIN)).toHaveLength(1);
    });

    it("ends the session when the refresh token is unknown (401 without soft logout: the device was removed)", async () => {
        const { hs, session, bridgeCalls } = await started();
        hs.expireTokens();
        hs.forgetRefreshTokens();
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "logged-out", retryable: false });
        expect(bridgeCalls).toHaveLength(1);
        expect(hs.to(LOGIN)).toHaveLength(1);
        expect(session.signedIn).toBe(false);
        expect(await session.start()).toMatchObject({ ok: false, code: "logged-out" });
    });

    it("answers token-rejected (retryable) when the renewed token is refused too, without renewing again", async () => {
        const { hs, session } = await started();
        hs.on("GET", DEVICES, () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN", soft_logout: true } }));
        const r = await session.request({ name: "devices" }, null);
        expect(r).toMatchObject({ ok: false, code: "token-rejected", retryable: true, status: 401, errcode: "M_UNKNOWN_TOKEN" });
        expect(hs.to(REFRESH)).toHaveLength(1);
        expect(hs.to(DEVICES)).toHaveLength(2);
    });

    it("shares one renewal between requests that failed with the same token", async () => {
        const { hs, session } = await started();
        hs.expireTokens();
        const results = await Promise.all([session.request({ name: "devices" }, null), session.request({ name: "devices" }, null)]);
        expect(results.every((r) => r.ok)).toBe(true);
        expect(hs.to(REFRESH)).toHaveLength(1);
    });

    it("does not renew again for a request that failed with a token already replaced", async () => {
        const { hs, session } = await started();
        hs.expireTokens();
        let release!: () => void;
        hs.once("GET", DEVICES, () => new Promise((resolve) => (release = () => resolve({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN", soft_logout: true } }))));
        const slow = session.request({ name: "devices" }, null);
        await flush();
        expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
        release();
        expect(await outcome(slow)).toMatchObject({ ok: true });
        expect(hs.to(REFRESH)).toHaveLength(1);
    });

    it("treats a hard logout of a request as the end: no refresh, no sign-in over a removed device", async () => {
        const { hs, session, bridgeCalls } = await started();
        hs.unknownToken = "hard";
        hs.expireTokens();
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "logged-out", retryable: false });
        expect(hs.to(REFRESH)).toHaveLength(0);
        expect(bridgeCalls).toHaveLength(1);
        expect(session.signedIn).toBe(false);
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "logged-out" });
        expect(hs.to(LOGIN)).toHaveLength(1);
    });

    it("never treats a missing token as a logout: token-missing, nothing renewed, the session kept", async () => {
        const { hs, session } = await started();
        hs.once("GET", DEVICES, () => ({ status: 401, json: { errcode: "M_MISSING_TOKEN" } }));
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "token-missing", retryable: true, errcode: "M_MISSING_TOKEN" });
        expect(hs.to(REFRESH)).toHaveLength(0);
        expect(session.signedIn).toBe(true);
        expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
    });

    it.each([
        ["a server error", { status: 502, json: {} }, true, 502],
        ["a malformed answer", { json: { access_token: 7 } }, false, 200],
        ["a bad refresh token in the answer", { json: { access_token: "ok", refresh_token: "" } }, false, 200],
        ["interactive auth", { status: 401, json: { flows: [{ stages: ["m.login.password"] }], session: "S" } }, false, 401],
        ["a refusal that is not about the token", { status: 400, json: { errcode: "M_BAD_JSON" } }, false, 400],
    ])("reports a refresh that fails with %s as renewal-failed, never as the request's own failure", async (_, reply, retryable, status) => {
        const { hs, session, log, bridgeCalls } = await started();
        hs.expireTokens();
        hs.once("POST", REFRESH, () => reply);
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "renewal-failed", retryable, status });
        expect(log.filter((e) => e.event === "renew-failed")).toHaveLength(1);
        expect(hs.to(DEVICES)).toHaveLength(1);
        expect(bridgeCalls).toHaveLength(1);
    });

    it("reports a sign-in again that fails as renewal-failed with its status", async () => {
        const { hs, session } = await started();
        hs.expireTokens();
        hs.expireRefreshTokens();
        hs.once("POST", LOGIN, () => ({ status: 403, json: { errcode: "M_FORBIDDEN", error: "nope" } }));
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "renewal-failed", retryable: false, status: 403, errcode: "M_FORBIDDEN" });
    });

    it("reports a bridge that fails during renewal as renewal-failed, keeping its retryability", async () => {
        let fail = false;
        const s = setup({
            bridge: {
                session: async () => {
                    if (fail) throw { status: 503 };
                    return { homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN };
                },
            },
        });
        expect((await s.session.start()).ok).toBe(true);
        fail = true;
        s.hs.expireTokens();
        s.hs.expireRefreshTokens();
        expect(await s.session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "renewal-failed", retryable: true, status: 503 });
    });

    it("lets a caller that aborts stop waiting for a shared renewal at once", async () => {
        const { hs, session } = await started();
        hs.expireTokens();
        hs.once("POST", REFRESH, HANG);
        const controller = new AbortController();
        const waiting = session.request({ name: "devices" }, null, controller.signal);
        await flush();
        controller.abort();
        expect(await outcome(waiting)).toMatchObject({ ok: false, code: "aborted", retryable: true });
    });

    it("a request after abortAll renews on its own instead of waiting on the aborted renewal", async () => {
        const { hs, session } = await started();
        hs.expireTokens();
        hs.once("POST", REFRESH, HANG);
        const first = session.request({ name: "devices" }, null);
        await flush();
        session.abortAll();
        expect(await outcome(first)).toMatchObject({ code: "aborted" });
        expect(await outcome(session.request({ name: "devices" }, null))).toMatchObject({ ok: true });
        expect(hs.to(REFRESH)).toHaveLength(2);
    });
});

describe("interactive auth", () => {
    it("is a non-retryable failure; the request is not repeated and the token is not renewed", async () => {
        const { hs, session } = await started();
        hs.on("POST", LOGOUT, () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN", soft_logout: true, flows: [], session: "S" } }));
        expect(await session.request({ name: "logout" }, "{}")).toMatchObject({ ok: false, code: "interactive-auth-required", retryable: false, status: 401 });
        expect(hs.to(LOGOUT)).toHaveLength(1);
        expect(hs.to(REFRESH)).toHaveLength(0);
    });

    it("on an unauthenticated endpoint too", async () => {
        const s = setup();
        s.hs.once("POST", LOGIN, () => ({ status: 401, json: { session: "S" } }));
        expect(await s.session.start()).toMatchObject({ ok: false, code: "interactive-auth-required" });
    });
});

describe("rate limits", () => {
    it("waits retry_after_ms, then repeats the request; the log names the endpoint only", async () => {
        const { hs, session, clock, log } = await started();
        const path = "/_matrix/client/v3/rooms/!hiddenroom%3Ahs.example/send/m.room.encrypted/t1";
        hs.once("PUT", path, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 2_000 } }));
        hs.on("PUT", path, () => ({ json: { event_id: "$e" } }));
        const pending = session.request({ name: "room-send", roomId: "!hiddenroom:hs.example", eventType: "m.room.encrypted", txnId: "t1" }, "{}");
        await flush();
        expect(hs.to(path)).toHaveLength(1);
        clock.advance(1_999);
        expect(await outcome(pending)).toBe(PENDING);
        expect(hs.to(path)).toHaveLength(1);
        clock.advance(1);
        expect(await outcome(pending)).toMatchObject({ ok: true });
        expect(hs.to(path)).toHaveLength(2);
        expect(log).toEqual([{ event: "rate-limited-wait", endpoint: "room-send", code: null, status: 429, errcode: "M_LIMIT_EXCEEDED" }]);
        expect(JSON.stringify(log)).not.toMatch(/hiddenroom|t1/);
    });

    it("reads Retry-After in seconds when the body has no wait, and defaults to one second", async () => {
        const { hs, session, clock } = await started();
        hs.once("GET", DEVICES, () => ({ status: 429, json: {}, headers: { "Retry-After": "3" } }));
        hs.once("GET", DEVICES, () => ({ status: 429, text: "busy" }));
        const pending = session.request({ name: "devices" }, null);
        await flush();
        clock.advance(2_999);
        await flush();
        expect(hs.to(DEVICES)).toHaveLength(1);
        clock.advance(1);
        await flush();
        expect(hs.to(DEVICES)).toHaveLength(2);
        clock.advance(999);
        expect(await outcome(pending)).toBe(PENDING);
        clock.advance(1);
        expect(await outcome(pending)).toMatchObject({ ok: true });
    });

    it("stops after its bounded number of waits and answers rate-limited", async () => {
        const { hs, session, clock } = await started();
        hs.on("GET", DEVICES, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 10 } }));
        const pending = session.request({ name: "devices" }, null);
        for (let i = 0; i < 5; i += 1) {
            await flush();
            clock.advance(10);
        }
        expect(await outcome(pending)).toMatchObject({ ok: false, code: "rate-limited", retryable: true, retryAfterMs: 10 });
        expect(hs.to(DEVICES)).toHaveLength(3);
    });

    it.each([
        ["longer than the bound", 30_001, undefined],
        ["past the deadline", 10_000, 10_000],
        ["absurd (bounded to a day)", 1e300, undefined],
    ])("does not wait a rate limit %s", async (_, wait, deadlineMs) => {
        const { hs, session } = await started({ deadlineMs });
        hs.once("GET", DEVICES, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: wait } }));
        expect(await outcome(session.request({ name: "devices" }, null))).toMatchObject({ ok: false, code: "rate-limited", retryable: true });
        expect(hs.to(DEVICES)).toHaveLength(1);
    });

    it("waits a rate limit of exactly the bound", async () => {
        const { hs, session, clock } = await started();
        hs.once("GET", DEVICES, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 30_000 } }));
        const pending = session.request({ name: "devices" }, null);
        await flush();
        clock.advance(30_000);
        expect(await outcome(pending)).toMatchObject({ ok: true });
    });

    it("stops waiting when the caller aborts", async () => {
        const { hs, session } = await started();
        hs.once("GET", DEVICES, () => ({ status: 429, json: { retry_after_ms: 5_000 } }));
        const controller = new AbortController();
        const pending = session.request({ name: "devices" }, null, controller.signal);
        await flush();
        controller.abort();
        expect(await outcome(pending)).toMatchObject({ ok: false, code: "aborted" });
        expect(hs.to(DEVICES)).toHaveLength(1);
    });
});

describe("aborts and the deadline", () => {
    it("sends nothing when the signal is already aborted", async () => {
        const { hs, session, log } = await started();
        const before = hs.seen.length;
        expect(await session.request({ name: "devices" }, null, AbortSignal.abort())).toMatchObject({ ok: false, code: "aborted", retryable: true });
        expect(hs.seen).toHaveLength(before);
        expect(log.at(-1)).toEqual({ event: "request-failed", endpoint: "devices", code: "aborted", status: null, errcode: null });
    });

    it("aborts the request in flight and answers only once fetch has let go", async () => {
        const { hs, session, clock } = await started();
        hs.abortLatency = { clock, ms: 500 };
        hs.once("GET", DEVICES, HANG);
        const controller = new AbortController();
        const pending = session.request({ name: "devices" }, null, controller.signal);
        await flush();
        controller.abort();
        expect(hs.to(DEVICES)[0].aborted).toBe(true);
        expect(await outcome(pending)).toBe(PENDING);
        clock.advance(499);
        expect(await outcome(pending)).toBe(PENDING);
        clock.advance(1);
        expect(await outcome(pending)).toMatchObject({ ok: false, code: "aborted", retryable: true });
        expect(clock.pending).toBe(0);
    });

    it("aborts at its own deadline, and answers deadline once fetch has let go", async () => {
        const { hs, session, clock } = await started();
        hs.abortLatency = { clock, ms: 500 };
        hs.once("GET", DEVICES, HANG);
        const pending = session.request({ name: "devices" }, null);
        await flush();
        clock.advance(119_999);
        expect(await outcome(pending)).toBe(PENDING);
        expect(hs.to(DEVICES)[0].aborted).toBe(false);
        clock.advance(1);
        expect(hs.to(DEVICES)[0].aborted).toBe(true);
        expect(await outcome(pending)).toBe(PENDING);
        clock.advance(500);
        expect(await outcome(pending)).toMatchObject({ ok: false, code: "deadline", retryable: true });
    });

    it("never sets a deadline longer than 120 s", async () => {
        const { hs, session, clock } = await started({ deadlineMs: 600_000 });
        hs.once("GET", DEVICES, HANG);
        const pending = session.request({ name: "devices" }, null);
        await flush();
        clock.advance(120_000);
        expect(await outcome(pending)).toMatchObject({ ok: false, code: "deadline" });
    });

    it("abortAll stops every request in flight and leaves the session usable", async () => {
        const { hs, session } = await started();
        hs.once("GET", DEVICES, HANG);
        hs.once("GET", DEVICES, HANG);
        const a = session.request({ name: "devices" }, null);
        const b = session.request({ name: "devices" }, null);
        await flush();
        session.abortAll();
        expect(await outcome(a)).toMatchObject({ code: "aborted" });
        expect(await outcome(b)).toMatchObject({ code: "aborted" });
        expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
    });
});

describe("signing out", () => {
    it("posts /logout with the token, then forgets the tokens; the session is single-use", async () => {
        const { hs, session } = await started();
        expect(await session.logout()).toEqual({ ok: true, value: null });
        const [out] = hs.to(LOGOUT);
        expect(out.headers.authorization).toBe("Bearer access-1-SECRET");
        expect(out.body).toBe("{}");
        expect(session.signedIn).toBe(false);
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "logged-out" });
        expect(await session.start()).toMatchObject({ ok: false, code: "logged-out" });
        expect(hs.to(LOGIN)).toHaveLength(1);
    });

    it("forgets the tokens even when /logout fails", async () => {
        const { hs, session } = await started();
        hs.on("POST", LOGOUT, () => ({ status: 503, json: {} }));
        expect(await session.logout()).toMatchObject({ ok: false, code: "server-error" });
        expect(session.signedIn).toBe(false);
    });

    it("aborts every other request in flight first", async () => {
        const { hs, session } = await started();
        hs.once("GET", DEVICES, HANG);
        const other = session.request({ name: "devices" }, null);
        await flush();
        expect((await session.logout()).ok).toBe(true);
        expect(await outcome(other)).toMatchObject({ ok: false, code: "aborted" });
        expect(hs.to(DEVICES)[0].aborted).toBe(true);
    });

    it("is not reported aborted when a renewal was in flight: it renews on its own", async () => {
        const { hs, session, clock } = await started();
        // The aborted renewal takes a while to let go, so the sign-out's own 401 arrives first.
        hs.abortLatency = { clock, ms: 10_000 };
        hs.expireTokens();
        hs.once("POST", REFRESH, HANG);
        const other = session.request({ name: "devices" }, null);
        await flush();
        expect(await outcome(session.logout())).toEqual({ ok: true, value: null });
        clock.advance(10_000);
        expect(await outcome(other)).toMatchObject({ code: "aborted" });
    });

    it("may refresh an expired token to sign out, but never signs in again", async () => {
        const a = await started();
        a.hs.expireTokens();
        expect((await a.session.logout()).ok).toBe(true);
        expect(a.hs.to(REFRESH)).toHaveLength(1);
        const b = await started();
        b.hs.expireTokens();
        b.hs.expireRefreshTokens();
        expect(await b.session.logout()).toMatchObject({ ok: false, code: "logged-out" });
        expect(b.bridgeCalls).toHaveLength(1);
        expect(b.hs.to(LOGIN)).toHaveLength(1);
        expect(b.hs.to(LOGOUT)).toHaveLength(1);
    });

    it("takes no token from a refresh that lands after the sign-out", async () => {
        const hs = new FakeHomeserver();
        // A network that does not stop when asked: the answer still arrives.
        const deaf: typeof hs.fetch = (input, init) => hs.fetch(input, { ...init, signal: undefined });
        const session = new MatrixSession({ bridge: bridgeOf().bridge, fetch: deaf, clock: new FakeClock() });
        expect((await session.start()).ok).toBe(true);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        hs.once("POST", REFRESH, async () => {
            await gate;
            return { json: { access_token: hs.issue() } };
        });
        hs.once("POST", LOGOUT, () => ({ json: {} }));
        hs.expireTokens();
        const out = session.logout();
        // A request made while the sign-out is on its way, whose token has expired.
        const during = session.request({ name: "devices" }, null);
        expect(await outcome(out)).toMatchObject({ ok: true });
        release();
        expect(await outcome(during)).toMatchObject({ ok: false, code: "logged-out" });
        expect(session.signedIn).toBe(false);
        expect(hs.to(LOGIN)).toHaveLength(1);
    });

    it("an in-flight sign-in aborted by the sign-out yields no token, even when its answer arrives", async () => {
        const hs = new FakeHomeserver();
        hs.issueRefreshTokens = false;
        const deaf: typeof hs.fetch = (input, init) => hs.fetch(input, { ...init, signal: undefined });
        const session = new MatrixSession({ bridge: bridgeOf().bridge, fetch: deaf, clock: new FakeClock() });
        expect((await session.start()).ok).toBe(true);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        hs.once("POST", LOGIN, async (r) => {
            await gate;
            return { json: { user_id: USER, device_id: JSON.parse(r.body!).device_id, access_token: hs.issue() } };
        });
        hs.once("POST", LOGOUT, () => ({ json: {} }));
        hs.expireTokens();
        const before = session.request({ name: "devices" }, null);
        await flush();
        expect(await outcome(session.logout())).toMatchObject({ ok: true });
        expect(await outcome(before)).toMatchObject({ ok: false, code: "aborted" });
        release();
        await flush();
        expect(session.signedIn).toBe(false);
    });
});

describe("what leaves the layer", () => {
    it("never carries a token, URL or server text in a failure or a log line", async () => {
        const { hs, session, log } = await started();
        const hostile = { errcode: "M_FORBIDDEN https://hs.example/?access_token=SECRET", error: "SECRET https://hs.example/x", flows: undefined };
        hs.once("GET", DEVICES, () => ({ status: 403, json: hostile }));
        hs.once("GET", DEVICES, () => ({ status: 500, text: "<html>SECRET</html>" }));
        hs.once("GET", DEVICES, () => {
            throw new TypeError("Failed to fetch https://host/path?access_token=SECRET");
        });
        const results = [];
        for (let i = 0; i < 3; i += 1) results.push(await session.request({ name: "devices" }, null));
        expect(results.map((r) => !r.ok && [r.code, r.errcode])).toEqual([
            ["forbidden", "other"],
            ["server-error", null],
            ["network", null],
        ]);
        const out = JSON.stringify([results, log]);
        expect(out).not.toMatch(/SECRET|https?:|access_token|html/);
    });

    it("keeps tokens out of reach of the session's callers", async () => {
        const { session } = await started();
        expect(JSON.stringify(session)).not.toMatch(/SECRET|refresh-/);
        expect(Object.keys(session)).toEqual([]);
    });
});
