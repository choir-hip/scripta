// @vitest-environment node
// Tests that wait on something that could hang read it with `outcome()`,
// so a regression fails at once instead of at the test timeout.
import { readFileSync } from "node:fs";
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
    shifting,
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
        // The mismatch ends the session: the caller answers at once, the sign-out goes on.
        expect(await outcome(s.session.start())).toMatchObject({ ok: false, code: "session-mismatch" });
        expect(s.hs.to(LOGOUT)[0].aborted).toBe(false);
        s.clock.advance(119_999);
        await flush();
        expect(s.hs.to(LOGOUT)[0].aborted).toBe(false);
        s.clock.advance(1);
        await flush();
        expect(s.hs.to(LOGOUT)[0].aborted).toBe(true);
        expect(s.clock.pending).toBe(0);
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
        expect(await outcome(session.request({ name: "devices" }, null))).toMatchObject({ code: "logged-out" });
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
        // Two soft logouts, then a server error: a request that renewed again
        // would end on that error instead of looping (and fail here by name).
        let calls = 0;
        hs.on("GET", DEVICES, () => (++calls <= 2 ? { status: 401, json: { errcode: "M_UNKNOWN_TOKEN", soft_logout: true } } : { status: 500, json: {} }));
        const r = await outcome(session.request({ name: "devices" }, null));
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
        const UPLOAD = "/_matrix/client/v3/keys/device_signing/upload";
        hs.on("POST", UPLOAD, () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN", soft_logout: true, flows: [], session: "S" } }));
        expect(await session.request({ name: "device-signing-upload" }, "{}")).toMatchObject({ ok: false, code: "interactive-auth-required", retryable: false, status: 401 });
        expect(hs.to(UPLOAD)).toHaveLength(1);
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

    it("with an aborted signal: ends the session, sends nothing, answers aborted (not retryable)", async () => {
        const { hs, session } = await started();
        const before = hs.seen.length;
        expect(await session.logout(AbortSignal.abort())).toMatchObject({ ok: false, code: "aborted", retryable: false });
        expect(hs.seen).toHaveLength(before);
        expect(session.signedIn).toBe(false);
        expect(await session.start()).toMatchObject({ ok: false, code: "logged-out" });
    });

    it("answers the failure of the /logout made with a refreshed token", async () => {
        const { hs, session } = await started();
        hs.expireTokens();
        hs.once("POST", LOGOUT, () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN", soft_logout: true } }));
        hs.once("POST", LOGOUT, () => ({ status: 503, json: {} }));
        expect(await session.logout()).toMatchObject({ ok: false, code: "server-error", retryable: false, status: 503 });
        expect(hs.to(LOGOUT).map((r) => r.headers.authorization)).toEqual(["Bearer access-1-SECRET", "Bearer access-2-SECRET"]);
    });

    it("answers ok when /logout finds the device gone already (hard 401)", async () => {
        const { hs, session } = await started();
        hs.once("POST", LOGOUT, () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN" } }));
        expect(await session.logout()).toEqual({ ok: true, value: null });
        expect(hs.to(REFRESH)).toHaveLength(0);
    });

    it("forgets the tokens even when /logout fails", async () => {
        const { hs, session } = await started();
        hs.on("POST", LOGOUT, () => ({ status: 503, json: {} }));
        expect(await session.logout()).toMatchObject({ ok: false, code: "server-error" });
        expect(session.signedIn).toBe(false);
    });

    it("aborts every other request in flight first; they answer logged-out", async () => {
        const { hs, session } = await started();
        hs.once("GET", DEVICES, HANG);
        const other = session.request({ name: "devices" }, null);
        await flush();
        expect((await session.logout()).ok).toBe(true);
        expect(await outcome(other)).toMatchObject({ ok: false, code: "logged-out", retryable: false });
        expect(hs.to(DEVICES)[0].aborted).toBe(true);
    });

    it("is not reported aborted when a renewal was in flight: it signs out on its own", async () => {
        const { hs, session, clock } = await started();
        // The aborted renewal takes a while to let go, so the sign-out's own 401 arrives first.
        hs.abortLatency = { clock, ms: 10_000 };
        hs.expireTokens();
        hs.once("POST", REFRESH, HANG);
        const other = session.request({ name: "devices" }, null);
        await flush();
        expect(await outcome(session.logout())).toEqual({ ok: true, value: null });
        clock.advance(10_000);
        expect(await outcome(other)).toMatchObject({ code: "logged-out" });
    });

    it("may refresh an expired token to sign out, but never signs in again", async () => {
        const a = await started();
        a.hs.expireTokens();
        expect((await a.session.logout()).ok).toBe(true);
        expect(a.hs.to(REFRESH)).toHaveLength(1);
        const b = await started();
        b.hs.expireTokens();
        b.hs.expireRefreshTokens();
        // The refresh token is dead too: the sign-out fails, not retryable (the object is spent).
        expect(await b.session.logout()).toMatchObject({ ok: false, code: "token-rejected", retryable: false });
        expect(b.session.signedIn).toBe(false);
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

    it("an in-flight sign-in aborted by the sign-out yields no token, even when its answer arrives: that token is signed out", async () => {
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
        hs.on("POST", LOGOUT, () => ({ json: {} }));
        hs.expireTokens();
        const before = session.request({ name: "devices" }, null);
        await flush();
        const out = session.logout();
        expect(await outcome(before)).toMatchObject({ ok: false, code: "logged-out" });
        // logout() waits for the sign-in that was out, and its clean-up.
        expect(await outcome(out)).toBe(PENDING);
        release();
        expect(await outcome(out)).toEqual({ ok: true, value: null });
        expect(session.signedIn).toBe(false);
        expect(hs.to(LOGOUT).map((r) => r.headers.authorization)).toEqual(["Bearer access-1-SECRET", "Bearer access-2-SECRET"]);
    });
});

function gate() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    return { held, release };
}

type Hold = "the bridge" | "/login" | "/refresh" | "a rate-limit wait" | "the request itself";
const HOLDS: Hold[] = ["the bridge", "/login", "/refresh", "a rate-limit wait", "the request itself"];

/**
 * A signed-in session with one request held at `hold` during its renewal or
 * its own exchange. The bridge here ignores its signal (only `release` lets
 * it answer), as a page forwarding across `postMessage` might; the held
 * /login and /refresh answer with a fresh access token, `late`.
 */
async function holding(hold: Hold) {
    const g = gate();
    let bridgeCalls = 0;
    const bridge: MatrixBridge = {
        session: async () => {
            bridgeCalls += 1;
            if (bridgeCalls > 1 && hold === "the bridge") await g.held;
            return { homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN };
        },
    };
    const s = setup({ bridge });
    expect((await s.session.start()).ok).toBe(true);
    const { hs, clock } = s;
    let late: string | null = null;
    if (hold === "the bridge" || hold === "/login") {
        hs.expireTokens();
        hs.expireRefreshTokens();
    }
    if (hold === "/refresh") hs.expireTokens();
    if (hold === "/login") {
        hs.once("POST", LOGIN, async (r) => {
            await g.held;
            late = hs.issue();
            return { json: { user_id: USER, device_id: JSON.parse(r.body!).device_id, access_token: late, refresh_token: "refresh-late" } };
        });
    }
    if (hold === "/refresh") {
        hs.once("POST", REFRESH, async () => {
            await g.held;
            late = hs.issue();
            return { json: { access_token: late, refresh_token: "refresh-late" } };
        });
    }
    if (hold === "a rate-limit wait") hs.once("GET", DEVICES, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 5_000 } }));
    if (hold === "the request itself") {
        hs.once("GET", DEVICES, async () => {
            await g.held;
            return { json: { devices: [] } };
        });
    }
    const held = s.session.request({ name: "devices" }, null);
    await flush();
    expect(await outcome(held)).toBe(PENDING);
    // The hold was reached.
    const reached: Record<Hold, () => boolean> = {
        "the bridge": () => bridgeCalls === 2 && hs.to(LOGIN).length === 1,
        "/login": () => hs.to(LOGIN).length === 2,
        "/refresh": () => hs.to(REFRESH).length === 1,
        "a rate-limit wait": () => hs.to(DEVICES).length === 1,
        "the request itself": () => hs.to(DEVICES).length === 1,
    };
    expect(reached[hold]()).toBe(true);
    const release = () => (hold === "a rate-limit wait" ? clock.advance(5_000) : g.release());
    return { ...s, held, release, late: () => late, bridgeCalls: () => bridgeCalls, out: null as Promise<unknown> | null };
}

const ENDERS = {
    "another request finds the device removed (hard 401)": async (s: Awaited<ReturnType<typeof holding>>) => {
        s.hs.once("GET", DEVICES, () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN" } }));
        expect(await outcome(s.session.request({ name: "devices" }, null))).toMatchObject({ ok: false, code: "logged-out", retryable: false });
    },
    "logout() runs": async (s: Awaited<ReturnType<typeof holding>>) => {
        // It answers once the sign-in that was out (if any) is cleaned up: checked after the release.
        s.out = s.session.logout();
        await flush();
    },
};

describe("the end of the session (one transition: nothing is sent or stored after it)", () => {
    describe.each(HOLDS)("while a request is held at %s", (hold) => {
        it.each(Object.keys(ENDERS) as Array<keyof typeof ENDERS>)("and %s: no /login after the end, no token kept, every waiter answers logged-out", async (ender) => {
            const s = await holding(hold);
            const mark = s.hs.seen.length;
            await ENDERS[ender](s);
            // The held request answers at once, without waiting for the release.
            expect(await outcome(s.held)).toMatchObject({ ok: false, code: "logged-out", retryable: false });
            expect(s.session.signedIn).toBe(false);
            s.release();
            await flush();
            if (s.out) expect(await outcome(s.out)).not.toBe(PENDING);
            expect(await outcome(s.session.leftovers())).toEqual({ ok: true, value: [] });
            const after = s.hs.seen.slice(mark);
            expect(after.filter((r) => r.path === LOGIN)).toHaveLength(0);
            expect(after.filter((r) => r.path === REFRESH && r.body?.includes("refresh-late"))).toHaveLength(0);
            expect(s.session.signedIn).toBe(false);
            const late = s.late();
            if (hold === "/login") {
                // The /login was read to its end: the device it brought back is signed out again.
                expect(late).not.toBeNull();
                expect(after.filter((r) => r.path === LOGOUT).map((r) => r.headers.authorization)).toContain(`Bearer ${late}`);
                expect(after.filter((r) => r.path !== LOGOUT && r.headers.authorization === `Bearer ${late}`)).toHaveLength(0);
            } else {
                expect(after.filter((r) => late !== null && r.headers.authorization === `Bearer ${late}`)).toHaveLength(0);
            }
            if (hold === "the bridge") expect(s.bridgeCalls()).toBe(2);
            if (hold === "a rate-limit wait" || hold === "the request itself") expect(s.hs.to(DEVICES).filter((r) => !r.aborted).length).toBeLessThanOrEqual(2);
            const before = s.hs.seen.length;
            expect(await s.session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "logged-out" });
            expect(await s.session.start()).toMatchObject({ ok: false, code: "logged-out" });
            expect(s.hs.seen).toHaveLength(before);
        });

        it("control: without an end, the held request completes and the session goes on", async () => {
            const s = await holding(hold);
            s.release();
            expect(await outcome(s.held)).toMatchObject({ ok: true });
            expect(s.session.signedIn).toBe(true);
            if (hold === "/login") expect(JSON.parse(s.hs.to(LOGIN)[1].body!).device_id).toBe(DEVICE);
            if (hold === "/login" || hold === "/refresh") expect(s.hs.to(DEVICES).at(-1)!.headers.authorization).toBe(`Bearer ${s.late()}`);
        });
    });

    it("takes no token from a /refresh answer read just before the end, whatever the gap the end lands in", async () => {
        // The end lands N microtasks after fetch answers /refresh, for each N:
        // some land after the body was read and before the renewal goes on.
        const seen = new Set<string>();
        for (let n = 0; n < 60; n += 1) {
            const hs = new FakeHomeserver();
            hs.on("POST", LOGOUT, () => ({ json: {} }));
            hs.on("GET", DEVICES, () => ({ json: { devices: [] } }));
            const ref: { session?: MatrixSession } = {};
            const fetch: typeof hs.fetch = async (input, init) => {
                const response = await hs.fetch(input, init);
                // The renewal's /refresh only (the sign-out may refresh too).
                if (!input.endsWith("/refresh") || hs.to(REFRESH).length > 1) return response;
                // A body read in microtasks only, so the sweep below can place the end in every gap.
                const bytes = new TextEncoder().encode(await response.text());
                let read = false;
                const reader = {
                    read: async () => (read ? { done: true, value: undefined } : ((read = true), { done: false, value: bytes })),
                    cancel: async () => undefined,
                };
                let left = n;
                const tick = () => (left-- > 0 ? queueMicrotask(tick) : void ref.session!.logout());
                queueMicrotask(tick);
                return { status: response.status, type: "basic", redirected: false, headers: response.headers, body: { getReader: () => reader, cancel: async () => undefined } } as unknown as Response;
            };
            const session = new MatrixSession({ bridge: bridgeOf().bridge, fetch, clock: new FakeClock() });
            ref.session = session;
            expect((await session.start()).ok).toBe(true);
            hs.expireTokens();
            const r = await outcome(session.request({ name: "devices" }, null));
            await flush();
            expect(session.signedIn).toBe(false);
            // Either answer is right, by where the end landed; a token taken after it is not.
            if (r === PENDING || !r.ok) expect(r).toMatchObject({ ok: false, code: "logged-out" });
            seen.add(hs.to(DEVICES).length === 1 ? "ended before the token was used" : "ended after");
        }
        // The sweep covers both sides of the window.
        expect(seen.size).toBe(2);
    });

    it("a caller that aborts as the session ends answers aborted, its own abort", async () => {
        const s = await holding("/refresh");
        const controller = new AbortController();
        const mine = s.session.request({ name: "devices" }, null, controller.signal);
        await flush();
        void s.session.logout();
        controller.abort();
        expect(await outcome(mine)).toMatchObject({ ok: false, code: "aborted" });
        expect(await outcome(s.held)).toMatchObject({ ok: false, code: "logged-out" });
    });

    it("sends nothing again when the session ends just as a rate-limit wait is over", async () => {
        const { hs, session, clock } = await started();
        hs.once("GET", DEVICES, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 1_000 } }));
        const held = session.request({ name: "devices" }, null);
        await flush();
        // Due at the same moment as the wait's own timer, and run after it.
        clock.setTimeout(() => void session.logout(), 1_000);
        clock.advance(1_000);
        expect(await outcome(held)).toMatchObject({ ok: false, code: "logged-out" });
        expect(hs.to(DEVICES)).toHaveLength(1);
    });

    it("a bridge answer that names another homeserver ends the session: session-mismatch to every later call", async () => {
        let answer: Partial<BridgeSession> = {};
        const s = setup({ bridge: bridgeOf(() => answer).bridge });
        s.hs.issueRefreshTokens = false;
        expect((await s.session.start()).ok).toBe(true);
        answer = { homeserver_base_url: "https://other.example" };
        s.hs.expireTokens();
        expect(await s.session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "session-mismatch" });
        expect(s.session.signedIn).toBe(false);
        expect(await s.session.start()).toMatchObject({ ok: false, code: "session-mismatch" });
        // The first end's code stays.
        expect((await s.session.logout()).ok).toBe(true);
        expect(await s.session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "session-mismatch" });
    });
});

/**
 * Every await in session.ts, and what happens there when the session ends
 * (by a hard 401, `logout()` or a mismatch) while it is pending. The test
 * below fails when session.ts gains an await that is not in this table.
 */
const AWAITS: Record<string, string> = {
    "start-login": "the sign-in's #login answers the end's code (it re-checks after each of its own awaits); start() has already answered",
    "start-wait": "start() stops waiting at once (the lifetime aborts) and answers the end's code; a caller's own abort answers aborted",
    "request-exchange": "the exchange is aborted; the request answers the end's code (no token is read from it)",
    "request-renewal": "the race's `stopped` side settles at once: the request answers the end's code without waiting for the renewal",
    "logout-run": "logout() itself ended the session before this await; a second end changes nothing",
    run: "the work is aborted; #settled turns its failure into the end's code (a caller's own abort stays aborted)",
    work: "as `run`: the work's signal aborts and its failure settles as the end",
    "limited-exchange": "aborted (for /login: read to its end, see `login`)",
    "limited-sleep": "the wait stops at once; and a wait that is over as the end comes sends nothing again (checked after the wait)",
    "signout-logout": "runs after the end on purpose, under the caller's signal and its own deadline",
    "signout-refresh": "after the end on purpose; the refreshed token is used for the /logout only and stored nowhere",
    "signout-logout-again": "after the end on purpose, with the token refreshed for it",
    "renew-now": "the renewal answers the end's code; its callers have already answered",
    refresh: "aborted; an answer that arrives anyway is not taken (#ended checked before anything is stored)",
    "renew-login": "the sign-in answers the end's code; nothing was stored",
    bridge: "re-checked after the bridge answers: no /login is sent (the bridge may ignore its signal)",
    login: "a sent /login is read to its end under the sign-in's one deadline (bridge and /login together); its token is never stored and is signed out again (`discard`)",
    discard: "runs after the end on purpose: it signs out the token of a /login that completed",
    "discard-exchange": "under its own deadline (the lifetime is over by then); a failure is logged (discard-failed) and the device id kept for leftovers()",
    "leftovers-wait": "waits for every sign-in still out, its clean-up included (each bounded by its deadline), looping while new ones start; the caller's signal stops the wait, not the clean-up",
    "logout-leftovers": "logout() waits for the clean-up of a sign-in that was out when it ended the session, and answers device-left-over if it failed",
};

type Breakage = "network" | "5xx" | "deadline";
const BREAKAGES: Array<[Breakage, string, number | null]> = [
    ["network", "network", null],
    ["5xx", "server-error", 503],
    ["deadline", "deadline", null],
];

/** Makes every /logout with a valid token fail in `how` (a /logout with a dead token still answers 401). */
function breakLogout(hs: FakeHomeserver, how: Breakage) {
    hs.on("POST", LOGOUT, () => {
        if (how === "network") throw new TypeError("Failed to fetch");
        if (how === "5xx") return { status: 503, json: {} };
        return new Promise<never>(() => undefined);
    });
}

describe("a clean-up /logout that fails leaves a device: reported, never silent", () => {
    describe.each(BREAKAGES)("the clean-up fails by %s", (how, code, status) => {
        const settle = async (clock: FakeClock) => {
            await flush();
            if (how === "deadline") clock.advance(120_000);
            await flush();
        };
        const expectReported = (log: LogEntry[], deviceId: string) => {
            expect(log.filter((e) => e.event === "discard-failed")).toEqual([{ event: "discard-failed", endpoint: "logout", code, status, errcode: null }]);
            expect(JSON.stringify(log)).not.toContain(deviceId);
        };

        it("after an end by a hard 401 during a re-sign-in: leftovers() names the device", async () => {
            const s = await holding("/login");
            breakLogout(s.hs, how);
            await ENDERS["another request finds the device removed (hard 401)"](s);
            s.release();
            await settle(s.clock);
            expect(await outcome(s.session.leftovers())).toEqual({ ok: true, value: [DEVICE] });
            expectReported(s.log, DEVICE);
            // One try, never a sign-in again.
            expect(s.hs.to(LOGIN)).toHaveLength(2);
        });

        it("after logout() during a re-sign-in: logout() answers device-left-over with the device id", async () => {
            const s = await holding("/login");
            breakLogout(s.hs, how);
            const out = s.session.logout();
            await flush();
            expect(await outcome(out)).toBe(PENDING);
            s.release();
            await settle(s.clock);
            expect(await outcome(out)).toEqual({
                ok: false,
                code: "device-left-over",
                retryable: false,
                status: null,
                errcode: null,
                retryAfterMs: null,
                argument: null,
                deviceIds: [DEVICE],
            });
            expect(await outcome(s.session.leftovers())).toEqual({ ok: true, value: [DEVICE] });
            expectReported(s.log, DEVICE);
        });

        it("after a mismatch (the login answer names another device): the start answers session-mismatch, leftovers() names that device", async () => {
            const s = setup({ deviceId: "KEPT" });
            breakLogout(s.hs, how);
            s.hs.once("POST", LOGIN, () => ({ json: { user_id: USER, device_id: "OTHER", access_token: s.hs.issue() } }));
            expect(await outcome(s.session.start())).toMatchObject({ ok: false, code: "session-mismatch" });
            await settle(s.clock);
            expect(await outcome(s.session.leftovers())).toEqual({ ok: true, value: ["OTHER"] });
            expectReported(s.log, "OTHER");
        });

        it("after logout() during the first start(): logout() answers device-left-over", async () => {
            const g = gate();
            const s = setup();
            breakLogout(s.hs, how);
            s.hs.once("POST", LOGIN, async () => {
                await g.held;
                return { json: { user_id: USER, device_id: "FIRSTDEVICE", access_token: s.hs.issue() } };
            });
            const starting = s.session.start();
            await flush();
            const out = s.session.logout();
            expect(await outcome(starting)).toMatchObject({ code: "logged-out" });
            g.release();
            await settle(s.clock);
            expect(await outcome(out)).toMatchObject({ ok: false, code: "device-left-over", deviceIds: ["FIRSTDEVICE"] });
            expectReported(s.log, "FIRSTDEVICE");
            // The device id was never this session's: only the leftover report names it.
            expect(s.session.deviceId).toBeNull();
        });
    });

    it("a clean-up that succeeds, or finds the device gone already (hard 401), reports nothing", async () => {
        for (const reply of [{ json: {} }, { status: 401, json: { errcode: "M_UNKNOWN_TOKEN" } }]) {
            const s = setup({ deviceId: "KEPT" });
            s.hs.once("POST", LOGIN, () => ({ json: { user_id: USER, device_id: "OTHER", access_token: "access-other-SECRET" } }));
            s.hs.once("POST", LOGOUT, () => reply);
            expect(await outcome(s.session.start())).toMatchObject({ code: "session-mismatch" });
            expect(await outcome(s.session.leftovers())).toEqual({ ok: true, value: [] });
            expect(await outcome(s.session.logout())).toEqual({ ok: true, value: null });
            expect(s.log.filter((e) => e.event === "discard-failed")).toEqual([]);
        }
    });

    it("leftovers() answers at once when no sign-in is out", async () => {
        const s = await started();
        expect(await outcome(s.session.leftovers())).toEqual({ ok: true, value: [] });
    });
});

describe("request() and the session's own endpoints", () => {
    it.each(["login", "refresh", "logout"])("refuses %s (invalid-argument), sending nothing, signed in or not", async (name) => {
        const s = setup();
        const endpoint = { name } as unknown as Parameters<MatrixSession["request"]>[0];
        expect(await s.session.request(endpoint, "{}")).toMatchObject({ ok: false, code: "invalid-argument", argument: "endpoint" });
        expect((await s.session.start()).ok).toBe(true);
        const before = s.hs.seen.length;
        expect(await s.session.request(endpoint, "{}")).toMatchObject({ ok: false, code: "invalid-argument", argument: "endpoint" });
        await s.session.logout();
        expect(await s.session.request(endpoint, "{}")).toMatchObject({ ok: false, code: "invalid-argument" });
        expect(s.hs.seen.slice(before).filter((r) => r.path === LOGIN || r.path === REFRESH)).toHaveLength(0);
        expect(s.hs.seen.slice(before).filter((r) => r.path === LOGOUT)).toHaveLength(1);
    });

    it("answers the end's code for an unauthenticated endpoint too, sending nothing", async () => {
        const s = await started();
        await s.session.logout();
        const before = s.hs.seen.length;
        expect(await s.session.request({ name: "versions" }, null)).toMatchObject({ ok: false, code: "logged-out" });
        expect(s.hs.seen).toHaveLength(before);
    });

    it("refuses agent-grant-state for any state key other than the signed-in user id", async () => {
        const unauth = setup();
        expect(await unauth.session.request({ name: "agent-grant-state", roomId: "!r:hs.example", stateKey: "@bob:hs.example" }, "{}")).toMatchObject({
            ok: false,
            code: "not-signed-in",
        });
        expect(unauth.hs.seen).toHaveLength(0);

        const s = await started();
        const path = `/_matrix/client/v3/rooms/!r%3Ahs.example/state/x.agent.grant/${encodeURIComponent(USER)}`;
        s.hs.on("PUT", path, () => ({ json: { event_id: "$ev" } }));
        const before = s.hs.seen.length;
        for (const stateKey of ["@bob:hs.example", "", "alice", "!r:hs.example"]) {
            expect(await s.session.request({ name: "agent-grant-state", roomId: "!r:hs.example", stateKey }, "{}")).toMatchObject({
                ok: false,
                code: "invalid-argument",
                argument: "stateKey",
            });
        }
        expect(s.hs.seen).toHaveLength(before);
        expect(await s.session.request({ name: "agent-grant-state", roomId: "!r:hs.example", stateKey: USER }, '{"v":1,"agents":[]}')).toMatchObject({
            ok: true,
        });
        expect(s.hs.seen.at(-1)).toMatchObject({ method: "PUT", path });
    });

    it("refuses account-data-put for another userId or unlisted account data type", async () => {
        const s = await started();
        const path = `/_matrix/client/v3/user/${encodeURIComponent(USER)}/account_data/m.ignored_user_list`;
        s.hs.on("PUT", path, () => ({ json: {} }));
        const before = s.hs.seen.length;
        expect(
            await s.session.request(
                { name: "account-data-put", userId: "@bob:hs.example", dataType: "m.ignored_user_list" },
                "{}",
            ),
        ).toMatchObject({ ok: false, code: "invalid-argument", argument: "userId" });
        expect(
            await s.session.request(
                { name: "account-data-put", userId: USER, dataType: "m.push_rules" as never },
                "{}",
            ),
        ).toMatchObject({ ok: false, code: "invalid-argument", argument: "endpoint" });
        expect(s.hs.seen).toHaveLength(before);
        expect(
            await s.session.request(
                { name: "account-data-put", userId: USER, dataType: "m.ignored_user_list" },
                '{"ignored_users":{}}',
            ),
        ).toMatchObject({ ok: true });
    });
});

describe("one deadline for the whole sign-in (the bridge call and /login together)", () => {
    /** A session whose bridge answers after `bridgeMs` of the injected clock. */
    function slowBridge(bridgeMs: number) {
        const clock = new FakeClock();
        const hs = new FakeHomeserver();
        const session = new MatrixSession({
            bridge: {
                session: () =>
                    new Promise((resolve) => clock.setTimeout(() => resolve({ homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN }), bridgeMs)),
            },
            fetch: hs.fetch,
            clock,
        });
        return { clock, hs, session };
    }

    it("a bridge at 119 s and a /login that hangs: start() answers deadline at 120 s, the /login is cut then, leftovers() answers then too", async () => {
        const { clock, hs, session } = slowBridge(119_000);
        hs.once("POST", LOGIN, HANG);
        const starting = session.start();
        const leftovers = (async () => {
            await flush();
            return session.leftovers();
        })();
        await flush();
        clock.advance(119_000);
        await flush();
        expect(hs.to(LOGIN)).toHaveLength(1);
        clock.advance(999);
        expect(await outcome(starting)).toBe(PENDING);
        expect(await outcome(leftovers)).toBe(PENDING);
        clock.advance(1);
        expect(await outcome(starting)).toMatchObject({ ok: false, code: "deadline", retryable: true });
        expect(hs.to(LOGIN)[0].aborted).toBe(true);
        expect(await outcome(leftovers)).toEqual({ ok: true, value: [] });
        expect(clock.pending).toBe(0);
    });

    it("worst case 240 s: a /login answered at 119.5 s after the end, whose clean-up stalls, is reported at 239.5 s", async () => {
        const { clock, hs, session } = slowBridge(119_000);
        hs.once("POST", LOGIN, () => new Promise((resolve) => clock.setTimeout(() => resolve({ json: { user_id: USER, device_id: DEVICE, access_token: hs.issue() } }), 500)));
        hs.on("POST", LOGOUT, HANG);
        const starting = session.start();
        await flush();
        clock.advance(119_000);
        await flush();
        const out = session.logout();
        expect(await outcome(starting)).toMatchObject({ code: "logged-out" });
        clock.advance(500);
        await flush();
        expect(hs.to(LOGOUT)).toHaveLength(1);
        clock.advance(119_999);
        expect(await outcome(out)).toBe(PENDING);
        clock.advance(1);
        expect(await outcome(out)).toMatchObject({ ok: false, code: "device-left-over", deviceIds: [DEVICE] });
        expect(clock.now()).toBe(239_500);
        expect(clock.pending).toBe(0);
    });

    it("control: a /login answered just within the sign-in's 120 s signs in", async () => {
        const { clock, hs, session } = slowBridge(100_000);
        hs.on("POST", LOGOUT, () => ({ json: {} }));
        let late: string | null = null;
        hs.once("POST", LOGIN, () =>
            new Promise((resolve) =>
                clock.setTimeout(() => {
                    late = hs.issue();
                    resolve({ json: { user_id: USER, device_id: DEVICE, access_token: late } });
                }, 19_999),
            ),
        );
        // The start's own deadline began a moment before the sign-in's: it answers first.
        const starting = session.start();
        await flush();
        clock.advance(100_000);
        await flush();
        clock.advance(19_999);
        await flush();
        expect(await outcome(starting)).toMatchObject({ ok: true });
        expect(session.signedIn).toBe(true);
        expect(late).not.toBeNull();
        expect(clock.pending).toBe(0);
    });
});

describe("waiting for leftovers", () => {
    /** A session whose first sign-in is held at /login until `release`; the clean-up /logout fails. */
    async function heldSignIn() {
        const g = gate();
        const s = setup();
        breakLogout(s.hs, "5xx");
        s.hs.once("POST", LOGIN, async () => {
            await g.held;
            return { json: { user_id: USER, device_id: DEVICE, access_token: s.hs.issue() } };
        });
        const starting = s.session.start();
        await flush();
        return { ...s, starting, release: g.release };
    }

    it("leftovers(signal) answers aborted when the caller aborts; the clean-up goes on and a later call answers it", async () => {
        const s = await heldSignIn();
        void s.session.logout();
        const controller = new AbortController();
        const waiting = s.session.leftovers(controller.signal);
        expect(await outcome(waiting)).toBe(PENDING);
        controller.abort();
        expect(await outcome(waiting)).toMatchObject({ ok: false, code: "aborted" });
        expect(await outcome(s.session.leftovers(AbortSignal.abort()))).toMatchObject({ ok: false, code: "aborted" });
        s.release();
        expect(await outcome(s.session.leftovers())).toEqual({ ok: true, value: [DEVICE] });
    });

    it("logout(signal) stops waiting for the clean-up when the caller aborts: aborted, not retryable", async () => {
        const s = await heldSignIn();
        const controller = new AbortController();
        const out = s.session.logout(controller.signal);
        expect(await outcome(out)).toBe(PENDING);
        controller.abort();
        expect(await outcome(out)).toMatchObject({ ok: false, code: "aborted", retryable: false });
        s.release();
        expect(await outcome(s.session.leftovers())).toEqual({ ok: true, value: [DEVICE] });
    });

    it("waits for a sign-in that starts while it waits (it loops, not one round)", async () => {
        const first = gate();
        const second = gate();
        let calls = 0;
        const s = setup({
            bridge: {
                session: async () => {
                    calls += 1;
                    await (calls === 1 ? first.held : second.held);
                    return { homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN };
                },
            },
        });
        void s.session.start();
        await flush();
        const waiting = s.session.leftovers();
        s.session.abortAll();
        const again = s.session.start();
        expect(calls).toBe(2);
        first.release();
        // The first sign-in has settled (aborted); the second is still out.
        expect(await outcome(waiting)).toBe(PENDING);
        second.release();
        expect(await outcome(again)).toMatchObject({ ok: true });
        expect(await outcome(waiting)).toEqual({ ok: true, value: [] });
    });

    it("the clean-up's deadline timer is cleared once it has answered", async () => {
        const s = setup({ deviceId: "KEPT" });
        s.hs.once("POST", LOGIN, () => ({ json: { user_id: USER, device_id: "OTHER", access_token: s.hs.issue() } }));
        expect(await outcome(s.session.start())).toMatchObject({ code: "session-mismatch" });
        expect(await outcome(s.session.leftovers())).toEqual({ ok: true, value: [] });
        expect(s.hs.to(LOGOUT)).toHaveLength(1);
        expect(s.clock.pending).toBe(0);
    });
});

describe("caller objects are read once (a getter that changes between reads changes nothing)", () => {
    it("request(): a name that reads versions, then logout, sends only GET /versions", async () => {
        const s = await started();
        const { object, reads } = shifting<{ name: string }>({ name: ["versions", "logout"] });
        const before = s.hs.seen.length;
        await s.session.request(object as never, null);
        expect(s.hs.seen.slice(before).map((r) => `${r.method} ${r.path}`)).toEqual(["GET /_matrix/client/versions"]);
        expect(reads.name).toBe(1);
    });

    it("request(): every field of a room send is read once; the path is the first reads'", async () => {
        const s = await started();
        const path = "/_matrix/client/v3/rooms/!room%3Ahs.example/send/m.room.encrypted/t1";
        s.hs.on("PUT", path, () => ({ json: { event_id: "$e" } }));
        const { object, reads } = shifting({
            name: ["room-send", "logout"],
            roomId: ["!room:hs.example", "!other:hs.example"],
            eventType: ["m.room.encrypted", "m.room.message"],
            txnId: ["t1", "t2"],
        });
        expect((await s.session.request(object as never, "{}")).ok).toBe(true);
        expect(s.hs.to(path)).toHaveLength(1);
        expect(reads).toEqual({ name: 1, roomId: 1, eventType: 1, txnId: 1 });
    });

    it("request(): a query read once, each value once", async () => {
        const s = await started();
        s.hs.on("GET", "/_matrix/client/v3/sync", () => ({ json: { next_batch: "n" } }));
        const query = shifting({ timeout: ["0", "99999"], since: ["s1", "s2"] });
        const { object, reads } = shifting({ name: ["sync"], query: [query.object, { timeout: "1" }] });
        expect((await s.session.request(object as never, null)).ok).toBe(true);
        expect([...s.hs.to("/_matrix/client/v3/sync")[0].query.entries()]).toEqual([
            ["timeout", "0"],
            ["since", "s1"],
        ]);
        expect(reads.query).toBe(1);
        expect(query.reads).toEqual({ timeout: 1, since: 1 });
    });

    it.each([
        ["an unknown name", { name: "Login" }],
        ["no name", {}],
        ["null", null],
        ["a field of the wrong type", { name: "invite", roomId: 5 }],
        ["a query value that is not text", { name: "sync", query: { timeout: 1 } }],
        ["a query that is not an object", { name: "sync", query: "timeout=1" }],
        ["a getter that throws", Object.defineProperty({}, "name", { get: () => { throw new Error("boom"); } })],
    ])("request() with %s answers invalid-argument, sending nothing", async (_, endpoint) => {
        const s = await started();
        const before = s.hs.seen.length;
        expect(await s.session.request(endpoint as never, null)).toMatchObject({ ok: false, code: "invalid-argument", argument: "endpoint" });
        expect(s.hs.seen).toHaveLength(before);
    });
});

describe("start() never rejects", () => {
    it.each([
        ["a bridge answer whose getter throws", () => Promise.resolve(Object.defineProperty({ homeserver_base_url: BASE, login_token: LOGIN_TOKEN }, "user_id", { get: () => { throw new Error("boom"); } }))],
        ["a bridge that returns a rejected promise", () => Promise.reject(new Error("no"))],
        ["a bridge that throws at once", () => { throw new Error("no"); }],
        ["a rejection whose status getter throws", () => Promise.reject(Object.defineProperty({}, "status", { get: () => { throw new Error("boom"); } }))],
    ])("%s: bridge-failed, nothing sent", async (_, session) => {
        const s = setup({ bridge: { session: session as unknown as MatrixBridge["session"] } });
        expect(await outcome(s.session.start())).toMatchObject({ ok: false, code: "bridge-failed" });
        expect(s.hs.seen).toHaveLength(0);
        expect(await outcome(s.session.leftovers())).toEqual({ ok: true, value: [] });
    });
});

describe("the awaits of session.ts", () => {
    it("each is named in the table of what the end does there", () => {
        const source = readFileSync(new URL("./session.ts", import.meta.url), "utf8");
        const found = source
            .split("\n")
            .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line) && /\bawait\b/.test(line.split("//")[0]))
            .map((line) => /\/\/ await:([a-z-]+)$/.exec(line.trimEnd())?.[1] ?? `unnamed: ${line.trim()}`);
        expect(found.sort()).toEqual(Object.keys(AWAITS).sort());
    });
});

describe("logout() at any time", () => {
    it("before any sign-in: ends the session and sends nothing", async () => {
        const s = setup();
        expect(await s.session.logout()).toEqual({ ok: true, value: null });
        expect(await s.session.start()).toMatchObject({ ok: false, code: "logged-out" });
        expect(s.bridgeCalls).toHaveLength(0);
        expect(s.hs.seen).toHaveLength(0);
    });

    it.each(["the bridge", "/login"] as const)("during the first start(), held at %s: the sign-in stops and keeps nothing", async (at) => {
        const g = gate();
        const s = setup({
            bridge: {
                session: async () => {
                    if (at === "the bridge") await g.held;
                    return { homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN };
                },
            },
        });
        let late: string | null = null;
        if (at === "/login") {
            s.hs.once("POST", LOGIN, async () => {
                await g.held;
                late = s.hs.issue();
                return { json: { user_id: USER, device_id: DEVICE, access_token: late } };
            });
        }
        const starting = s.session.start();
        await flush();
        expect(await outcome(starting)).toBe(PENDING);
        expect(s.hs.to(LOGIN)).toHaveLength(at === "/login" ? 1 : 0);
        const out = s.session.logout();
        expect(await outcome(starting)).toMatchObject({ ok: false, code: "logged-out", retryable: false });
        // Held at a bridge that ignores its signal, logout() still answers at once; held at /login, it waits for the clean-up.
        expect(await outcome(out)).toEqual(at === "the bridge" ? { ok: true, value: null } : PENDING);
        g.release();
        expect(await outcome(out)).toEqual({ ok: true, value: null });
        expect(s.session.signedIn).toBe(false);
        expect(s.session.deviceId).toBeNull();
        if (at === "the bridge") expect(s.hs.seen).toHaveLength(0);
        // A /login that completed anyway is signed out: the device it made does not stay.
        else expect(s.hs.to(LOGOUT).map((r) => r.headers.authorization)).toEqual([`Bearer ${late}`]);
    });

    it("during a renewal's re-sign-in: its own /logout fails (expired token, dead refresh token), the clean-up removes this device: ok", async () => {
        const s = await holding("/login");
        const out = s.session.logout();
        s.release();
        expect(await outcome(out)).toEqual({ ok: true, value: null });
        const logouts = s.hs.to(LOGOUT);
        expect(logouts.map((r) => r.headers.authorization)).toEqual(["Bearer access-1-SECRET", `Bearer ${s.late()}`]);
    });

    it("control: without logout(), that first start() signs in", async () => {
        const g = gate();
        const s = setup();
        s.hs.once("POST", LOGIN, async () => {
            await g.held;
            return { json: { user_id: USER, device_id: DEVICE, access_token: s.hs.issue() } };
        });
        const starting = s.session.start();
        await flush();
        g.release();
        expect(await outcome(starting)).toMatchObject({ ok: true });
    });
});

describe("abortAll() and the sign-in in flight", () => {
    it("a start() after abortAll() begins a new sign-in instead of sharing the aborted one", async () => {
        const g = gate();
        let calls = 0;
        const s = setup({
            bridge: {
                session: async () => {
                    calls += 1;
                    if (calls === 1) await g.held;
                    return { homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN };
                },
            },
        });
        const first = s.session.start();
        await flush();
        s.session.abortAll();
        // Called at once, before the aborted sign-in has settled.
        const second = s.session.start();
        expect(await outcome(first)).toMatchObject({ ok: false, code: "aborted" });
        expect(await outcome(second)).toMatchObject({ ok: true });
        expect(calls).toBe(2);
        g.release();
        await flush();
        // The aborted sign-in, released late, sends nothing.
        expect(s.hs.to(LOGIN)).toHaveLength(1);
    });

    it.each([
        ["a new device (no id yet): signed out, not left behind", null, DEVICE, true],
        ["this session's own device: dropped, the device kept", "KEPT", "KEPT", false],
        ["another device than this session's: signed out", "KEPT", "OTHER", true],
    ])("a /login answered after abortAll() stores nothing; %s", async (_, deviceId, answered, signedOut) => {
        const g = gate();
        const s = setup({ deviceId });
        s.hs.once("POST", LOGIN, async () => {
            await g.held;
            return { json: { user_id: USER, device_id: answered, access_token: "access-late-SECRET" } };
        });
        const first = s.session.start();
        await flush();
        s.session.abortAll();
        expect(await outcome(first)).toMatchObject({ ok: false, code: "aborted" });
        g.release();
        await flush();
        expect(s.session.signedIn).toBe(false);
        expect(s.session.deviceId).toBe(deviceId);
        expect(s.hs.to(LOGOUT).map((r) => r.headers.authorization)).toEqual(signedOut ? ["Bearer access-late-SECRET"] : []);
        // The session goes on: a later start signs in.
        expect(await outcome(s.session.start())).toMatchObject({ ok: true });
    });
});

describe("a hard 401 for a token already replaced (another server: revokes old tokens on refresh)", () => {
    /** A request waits out a rate limit holding access-1 while another renews to access-2, revoking access-1. */
    async function staleWait() {
        const s = await started();
        s.hs.revokeOnRefresh = true;
        s.hs.once("GET", DEVICES, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 1_000 } }));
        const waiting = s.session.request({ name: "devices" }, null);
        await flush();
        s.hs.once("GET", DEVICES, () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN", soft_logout: true } }));
        expect(await outcome(s.session.request({ name: "devices" }, null))).toMatchObject({ ok: true });
        expect(s.hs.revoked.has("access-1-SECRET")).toBe(true);
        return { ...s, waiting };
    }

    it("repeats the request once with the current token instead of ending the session", async () => {
        const s = await staleWait();
        s.clock.advance(1_000);
        expect(await outcome(s.waiting)).toMatchObject({ ok: true });
        expect(s.hs.to(DEVICES).slice(-2).map((r) => r.headers.authorization)).toEqual(["Bearer access-1-SECRET", "Bearer access-2-SECRET"]);
        expect(s.session.signedIn).toBe(true);
    });

    it("ends the session when the current token gets a hard 401 too", async () => {
        const s = await staleWait();
        s.hs.unknownToken = "hard";
        s.hs.expireTokens();
        s.clock.advance(1_000);
        expect(await outcome(s.waiting)).toMatchObject({ ok: false, code: "logged-out" });
        expect(s.session.signedIn).toBe(false);
    });

    it("answers token-rejected (retryable) when the repeat's token is replaced again before it answers", async () => {
        const s = await staleWait();
        const g = gate();
        let holdNext = true;
        s.hs.on("GET", DEVICES, async () => {
            if (!holdNext) return { json: { devices: [] } };
            holdNext = false;
            await g.held;
            return { status: 401, json: { errcode: "M_UNKNOWN_TOKEN" } };
        });
        s.clock.advance(1_000);
        await flush();
        // The repeat (with access-2) is held; another request renews to access-3.
        s.hs.once("GET", DEVICES, () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN", soft_logout: true } }));
        expect(await outcome(s.session.request({ name: "devices" }, null))).toMatchObject({ ok: true });
        g.release();
        expect(await outcome(s.waiting)).toMatchObject({ ok: false, code: "token-rejected", retryable: true });
        expect(s.session.signedIn).toBe(true);
    });
});

describe("credentials with whitespace are refused, each kind", () => {
    it.each([
        ["a space in the login answer's access token", { access_token: "a b" }],
        ["a tab in the login answer's access token", { access_token: "a\tb" }],
        ["a space in the login answer's refresh token", { access_token: "a", refresh_token: "r b" }],
    ])("%s", async (_, extra) => {
        const s = setup();
        s.hs.once("POST", LOGIN, () => ({ json: { user_id: USER, device_id: DEVICE, ...extra } }));
        expect(await s.session.start()).toMatchObject({ ok: false, code: "bad-response" });
        expect(s.session.signedIn).toBe(false);
    });

    it.each([
        ["a space in the refresh answer's access token", { access_token: "a b" }],
        ["a space in the refresh answer's refresh token", { access_token: "a", refresh_token: "r b" }],
    ])("%s", async (_, json) => {
        const { hs, session } = await started();
        hs.expireTokens();
        hs.once("POST", REFRESH, () => ({ json }));
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "renewal-failed", status: 200 });
    });

    it.each([" ", "\t", "\n"])("the bridge's login token with %j", async (ws) => {
        const s = setup({ bridge: bridgeOf(() => ({ login_token: `jwt${ws}part` })).bridge });
        expect(await s.session.start()).toMatchObject({ ok: false, code: "bridge-failed" });
        expect(s.hs.seen).toHaveLength(0);
    });
});

describe("a dead refresh token", () => {
    it("is dropped after a 403 and never sent again, even when the sign-in after it fails", async () => {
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
        expect(await s.session.request({ name: "devices" }, null)).toMatchObject({ code: "renewal-failed" });
        expect(await s.session.request({ name: "devices" }, null)).toMatchObject({ code: "renewal-failed" });
        expect(s.hs.to(REFRESH)).toHaveLength(1);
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
