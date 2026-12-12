// @vitest-environment node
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
    USER,
} from "@/__tests__/support/matrixFakeHomeserver";
import type { LogEntry } from "./result";
import { MatrixSession, type BridgeSession, type MatrixBridge } from "./session";

afterAll(assertFileInvariants);

const DEVICES = "/_matrix/client/v3/devices";
const LOGIN = "/_matrix/client/v3/login";
const REFRESH = "/_matrix/client/v3/refresh";

function bridgeOf(answer: Partial<BridgeSession> = {}) {
    const calls: AbortSignal[] = [];
    const bridge: MatrixBridge = {
        session: async (signal) => {
            calls.push(signal);
            return { homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN, ...answer };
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
    return { hs, clock, log, session, bridgeCalls: b.calls };
}

async function started(options: Parameters<typeof setup>[0] = {}) {
    const s = setup(options);
    const r = await s.session.start();
    expect(r.ok).toBe(true);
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

    it("refuses a homeserver that gives another device id or user id", async () => {
        const a = setup({ deviceId: "KEPT" });
        a.hs.once("POST", LOGIN, () => ({ json: { user_id: USER, device_id: "OTHER", access_token: "access-x-SECRET" } }));
        expect(await a.session.start()).toMatchObject({ ok: false, code: "session-mismatch" });
        expect(a.session.signedIn).toBe(false);
        const b = setup();
        b.hs.once("POST", LOGIN, () => ({ json: { user_id: "@mallory:hs.example", device_id: DEVICE, access_token: "access-x-SECRET" } }));
        expect(await b.session.start()).toMatchObject({ ok: false, code: "session-mismatch" });
    });

    it.each([
        ["no access token", { user_id: USER, device_id: DEVICE }],
        ["a token with a newline", { user_id: USER, device_id: DEVICE, access_token: "a\nb" }],
        ["a non-string refresh token", { user_id: USER, device_id: DEVICE, access_token: "t", refresh_token: 5 }],
        ["a device id with a control character", { user_id: USER, device_id: "A\u0000", access_token: "t" }],
        ["a lone surrogate in the device id", { user_id: USER, device_id: "\uDC00", access_token: "t" }],
    ])("refuses a login answer with %s", async (_, json) => {
        const s = setup();
        s.hs.once("POST", LOGIN, () => ({ json }));
        expect(await s.session.start()).toMatchObject({ ok: false, code: "bad-response", retryable: false });
    });

    it("works without refresh tokens", async () => {
        const s = setup();
        s.hs.issueRefreshTokens = false;
        expect((await s.session.start()).ok).toBe(true);
        s.hs.expireTokens();
        expect((await s.session.request({ name: "devices" }, null)).ok).toBe(true);
        expect(s.hs.to(REFRESH)).toHaveLength(0);
        expect(s.hs.to(LOGIN)).toHaveLength(2);
    });

    it.each([
        ["an http address", { homeserver_base_url: "http://hs.example" }, "invalid-homeserver"],
        ["an address with credentials", { homeserver_base_url: "https://u:p@hs.example" }, "invalid-homeserver"],
        ["a malformed user id", { user_id: "alice" }, "bridge-failed"],
        ["an empty login token", { login_token: "" }, "bridge-failed"],
    ])("refuses a bridge answer with %s, sending nothing", async (_, answer, code) => {
        const s = setup({ bridge: bridgeOf(answer).bridge });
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

    it("answers aborted when the caller gives up while the bridge is asked", async () => {
        const controller = new AbortController();
        const s = setup({
            bridge: {
                session: (signal) =>
                    new Promise((_, reject) => {
                        signal.addEventListener("abort", () => reject(new Error("aborted")));
                    }),
            },
        });
        const pending = s.session.start(controller.signal);
        controller.abort();
        expect(await pending).toMatchObject({ ok: false, code: "aborted", retryable: true });
    });

    it("answers aborted when the caller gave up just as the bridge answered", async () => {
        const controller = new AbortController();
        const s = setup({
            bridge: {
                session: async () => {
                    controller.abort();
                    return { homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN };
                },
            },
        });
        expect(await s.session.start(controller.signal)).toMatchObject({ ok: false, code: "aborted" });
        expect(s.hs.seen).toHaveLength(0);
    });

    it("refuses to move to another homeserver or user on a later sign-in", async () => {
        let answer: Partial<BridgeSession> = {};
        const bridge: MatrixBridge = { session: async () => ({ homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN, ...answer }) };
        const s = setup({ bridge });
        expect((await s.session.start()).ok).toBe(true);
        answer = { homeserver_base_url: "https://evil.example" };
        expect(await s.session.start()).toMatchObject({ ok: false, code: "session-mismatch" });
        answer = { user_id: "@bob:hs.example" };
        expect(await s.session.start()).toMatchObject({ ok: false, code: "session-mismatch" });
        expect(s.hs.seen.every((r) => r.url.startsWith(BASE))).toBe(true);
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

describe("renewing the access token", () => {
    it("refreshes once on a soft logout and repeats the request once", async () => {
        const { hs, session, log } = await started();
        hs.expireTokens();
        const r = await session.request({ name: "devices" }, null);
        expect(r.ok).toBe(true);
        expect(hs.to(REFRESH)).toHaveLength(1);
        expect(hs.to(LOGIN)).toHaveLength(1);
        const tries = hs.to(DEVICES);
        expect(tries).toHaveLength(2);
        expect(tries[0].headers.authorization).not.toBe(tries[1].headers.authorization);
        expect(JSON.parse(hs.to(REFRESH)[0].body!)).toEqual({ refresh_token: "refresh-1" });
        expect(hs.to(REFRESH)[0].headers.authorization).toBeUndefined();
        expect(log.map((e) => e.event)).toEqual(["token-renewed"]);
    });

    it("signs in again through the bridge, as the same device, exactly once, when the refresh token is dead", async () => {
        const { hs, session, bridgeCalls } = await started();
        hs.expireTokens();
        hs.refreshTokens.clear();
        const r = await session.request({ name: "devices" }, null);
        expect(r.ok).toBe(true);
        expect(bridgeCalls).toHaveLength(2);
        const logins = hs.to(LOGIN);
        expect(logins).toHaveLength(2);
        expect(JSON.parse(logins[1].body!).device_id).toBe(DEVICE);
        expect(session.deviceId).toBe(DEVICE);
        expect(hs.to(DEVICES)).toHaveLength(2);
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
        expect((await slow).ok).toBe(true);
        expect(hs.to(REFRESH)).toHaveLength(1);
    });

    it("treats a hard logout as the end: no re-login over a removed device", async () => {
        const { hs, session, bridgeCalls } = await started();
        hs.unknownToken = "hard";
        hs.expireTokens();
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "logged-out", retryable: false });
        expect(hs.to(REFRESH)).toHaveLength(0);
        expect(bridgeCalls).toHaveLength(1);
        expect(session.signedIn).toBe(false);
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "logged-out" });
        expect(await session.start()).toMatchObject({ ok: false, code: "logged-out" });
        expect(hs.to(LOGIN)).toHaveLength(1);
    });

    it("treats a refresh refused without soft logout as the end too", async () => {
        const { hs, session, bridgeCalls } = await started();
        hs.expireTokens();
        hs.once("POST", REFRESH, () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN" } }));
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "logged-out" });
        expect(bridgeCalls).toHaveLength(1);
    });

    it.each([
        ["a server error", { status: 502, json: {} }, "server-error", true],
        ["a malformed answer", { json: { access_token: 7 } }, "bad-response", false],
        ["a bad refresh token in the answer", { json: { access_token: "ok", refresh_token: "" } }, "bad-response", false],
        ["interactive auth", { status: 401, json: { flows: [{ stages: ["m.login.password"] }], session: "S" } }, "interactive-auth-required", false],
    ])("reports a refresh that fails with %s, and keeps the old token", async (_, reply, code, retryable) => {
        const { hs, session, log } = await started();
        hs.expireTokens();
        hs.once("POST", REFRESH, () => reply);
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code, retryable });
        expect(log.some((e) => e.event === "renew-failed" && e.code === code)).toBe(true);
        expect(hs.to(DEVICES)).toHaveLength(1);
    });

    it("keeps the old refresh token when the refresh answer has none", async () => {
        const { hs, session } = await started();
        hs.expireTokens();
        hs.once("POST", REFRESH, () => ({ json: { access_token: hs.issue() } }));
        expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
        hs.expireTokens();
        expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
        expect(JSON.parse(hs.to(REFRESH)[1].body!)).toEqual({ refresh_token: "refresh-1" });
    });

    it("reports a re-login that fails", async () => {
        const { hs, session } = await started();
        hs.expireTokens();
        hs.refreshTokens.clear();
        hs.once("POST", LOGIN, () => ({ status: 403, json: { errcode: "M_FORBIDDEN", error: "nope" } }));
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "forbidden" });
    });

    it("lets a caller that aborts stop waiting for a shared renewal at once", async () => {
        const { hs, session } = await started();
        hs.expireTokens();
        hs.once("POST", REFRESH, HANG);
        const controller = new AbortController();
        const waiting = session.request({ name: "devices" }, null, controller.signal);
        await flush();
        controller.abort();
        expect(await waiting).toMatchObject({ ok: false, code: "aborted", retryable: true });
    });
});

describe("interactive auth", () => {
    it("is a non-retryable failure; the request is not repeated and the token is not renewed", async () => {
        const { hs, session } = await started();
        hs.on("POST", "/_matrix/client/v3/logout", () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN", soft_logout: true, flows: [], session: "S" } }));
        expect(await session.request({ name: "logout" }, "{}")).toMatchObject({ ok: false, code: "interactive-auth-required", retryable: false, status: 401 });
        expect(hs.to("/_matrix/client/v3/logout")).toHaveLength(1);
        expect(hs.to(REFRESH)).toHaveLength(0);
    });

    it("on an unauthenticated endpoint too", async () => {
        const s = setup();
        s.hs.once("POST", LOGIN, () => ({ status: 401, json: { session: "S" } }));
        expect(await s.session.start()).toMatchObject({ ok: false, code: "interactive-auth-required" });
    });
});

describe("rate limits", () => {
    it("waits retry_after_ms, then repeats the request", async () => {
        const { hs, session, clock, log } = await started();
        hs.once("GET", DEVICES, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 2_000 } }));
        const pending = session.request({ name: "devices" }, null);
        await flush();
        expect(hs.to(DEVICES)).toHaveLength(1);
        clock.advance(1_999);
        await flush();
        expect(hs.to(DEVICES)).toHaveLength(1);
        clock.advance(1);
        expect((await pending).ok).toBe(true);
        expect(hs.to(DEVICES)).toHaveLength(2);
        expect(log.map((e) => e.event)).toEqual(["rate-limited-wait"]);
    });

    it("reads Retry-After in seconds when the body has no wait, and defaults to one second", async () => {
        const { hs, session, clock } = await started();
        hs.once("GET", DEVICES, () => ({ status: 429, json: {}, headers: { "Retry-After": "3" } }));
        hs.once("GET", DEVICES, () => ({ status: 429, text: "busy" }));
        const pending = session.request({ name: "devices" }, null);
        await flush();
        clock.advance(3_000);
        await flush();
        expect(hs.to(DEVICES)).toHaveLength(2);
        clock.advance(1_000);
        expect((await pending).ok).toBe(true);
    });

    it("stops after its bounded number of waits and answers rate-limited", async () => {
        const { hs, session, clock } = await started();
        hs.on("GET", DEVICES, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 10 } }));
        const pending = session.request({ name: "devices" }, null);
        for (let i = 0; i < 5; i += 1) {
            await flush();
            clock.advance(10);
        }
        expect(await pending).toMatchObject({ ok: false, code: "rate-limited", retryable: true, retryAfterMs: 10 });
        expect(hs.to(DEVICES)).toHaveLength(3);
    });

    it.each([
        ["longer than the bound", 31_000, undefined],
        ["past the deadline", 10_000, 10_000],
        ["absurd (bounded to a day)", 1e300, undefined],
    ])("does not wait a rate limit %s", async (_, wait, deadlineMs) => {
        const { hs, session } = await started({ deadlineMs });
        hs.once("GET", DEVICES, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: wait } }));
        hs.once("GET", DEVICES, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: wait } }));
        const r = await session.request({ name: "devices" }, null);
        expect(r).toMatchObject({ ok: false, code: "rate-limited", retryable: true });
        expect(hs.to(DEVICES)).toHaveLength(1);
    });

    it("stops waiting when the caller aborts", async () => {
        const { hs, session } = await started();
        hs.once("GET", DEVICES, () => ({ status: 429, json: { retry_after_ms: 5_000 } }));
        const controller = new AbortController();
        const pending = session.request({ name: "devices" }, null, controller.signal);
        await flush();
        controller.abort();
        expect(await pending).toMatchObject({ ok: false, code: "aborted" });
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

    it("aborts the request in flight and settles once fetch has let go", async () => {
        const { hs, session, clock } = await started();
        hs.once("GET", DEVICES, HANG);
        const controller = new AbortController();
        const pending = session.request({ name: "devices" }, null, controller.signal);
        await flush();
        controller.abort();
        expect(await pending).toMatchObject({ ok: false, code: "aborted", retryable: true });
        expect(hs.to(DEVICES)[0].aborted).toBe(true);
        expect(clock.pending).toBe(0);
    });

    it("aborts at its own deadline and answers deadline", async () => {
        const { hs, session, clock } = await started();
        hs.once("GET", DEVICES, HANG);
        const pending = session.request({ name: "devices" }, null);
        await flush();
        clock.advance(119_999);
        await flush();
        expect(hs.to(DEVICES)[0].aborted).toBe(false);
        clock.advance(1);
        expect(await pending).toMatchObject({ ok: false, code: "deadline", retryable: true });
        expect(hs.to(DEVICES)[0].aborted).toBe(true);
    });

    it("never sets a deadline longer than 120 s", async () => {
        const { hs, session, clock } = await started({ deadlineMs: 600_000 });
        hs.once("GET", DEVICES, HANG);
        const pending = session.request({ name: "devices" }, null);
        await flush();
        clock.advance(120_000);
        expect(await pending).toMatchObject({ ok: false, code: "deadline" });
    });

    it("abortAll stops every request in flight and leaves the session usable", async () => {
        const { hs, session } = await started();
        hs.once("GET", DEVICES, HANG);
        hs.once("GET", DEVICES, HANG);
        const a = session.request({ name: "devices" }, null);
        const b = session.request({ name: "devices" }, null);
        await flush();
        session.abortAll();
        expect(await a).toMatchObject({ code: "aborted" });
        expect(await b).toMatchObject({ code: "aborted" });
        expect((await session.request({ name: "devices" }, null)).ok).toBe(true);
    });
});

describe("signing out", () => {
    it("posts /logout with the token, then forgets the tokens", async () => {
        const { hs, session } = await started();
        hs.on("POST", "/_matrix/client/v3/logout", () => ({ json: {} }));
        expect(await session.logout()).toEqual({ ok: true, value: null });
        const [out] = hs.to("/_matrix/client/v3/logout");
        expect(out.headers.authorization).toMatch(/^Bearer access-1-SECRET$/);
        expect(out.body).toBe("{}");
        expect(session.signedIn).toBe(false);
        expect(await session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "logged-out" });
    });

    it("forgets the tokens even when /logout fails", async () => {
        const { hs, session } = await started();
        hs.on("POST", "/_matrix/client/v3/logout", () => ({ status: 503, json: {} }));
        expect(await session.logout()).toMatchObject({ ok: false, code: "server-error" });
        expect(session.signedIn).toBe(false);
    });

    it("aborts every other request in flight first", async () => {
        const { hs, session } = await started();
        hs.on("POST", "/_matrix/client/v3/logout", () => ({ json: {} }));
        hs.once("GET", DEVICES, HANG);
        const other = session.request({ name: "devices" }, null);
        await flush();
        expect((await session.logout()).ok).toBe(true);
        expect(await other).toMatchObject({ ok: false, code: "aborted" });
        expect(hs.to(DEVICES)[0].aborted).toBe(true);
    });

    it("may refresh an expired token to sign out, but never signs in again", async () => {
        const a = await started();
        a.hs.on("POST", "/_matrix/client/v3/logout", () => ({ json: {} }));
        a.hs.expireTokens();
        expect((await a.session.logout()).ok).toBe(true);
        expect(a.hs.to(REFRESH)).toHaveLength(1);
        const b = await started();
        b.hs.on("POST", "/_matrix/client/v3/logout", () => ({ json: {} }));
        b.hs.expireTokens();
        b.hs.refreshTokens.clear();
        expect(await b.session.logout()).toMatchObject({ ok: false, code: "logged-out" });
        expect(b.bridgeCalls).toHaveLength(1);
        expect(b.hs.to(LOGIN)).toHaveLength(1);
        expect(b.hs.to("/_matrix/client/v3/logout")).toHaveLength(1);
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
        hs.once("POST", "/_matrix/client/v3/logout", () => ({ json: {} }));
        hs.expireTokens();
        const out = session.logout();
        // A request made while the sign-out is on its way, whose token has expired.
        const during = session.request({ name: "devices" }, null);
        expect((await out).ok).toBe(true);
        release();
        expect(await during).toMatchObject({ ok: false, code: "logged-out" });
        expect(session.signedIn).toBe(false);
        expect(hs.to(LOGIN)).toHaveLength(1);
    });

    it("an in-flight renewal aborted by the sign-out yields no token, even when its answer arrives", async () => {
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
        hs.once("POST", "/_matrix/client/v3/logout", () => ({ json: {} }));
        hs.expireTokens();
        const before = session.request({ name: "devices" }, null);
        await flush();
        expect((await session.logout()).ok).toBe(true);
        expect(await before).toMatchObject({ ok: false, code: "aborted" });
        release();
        await flush(50);
        expect(session.signedIn).toBe(false);
    });

    it("answers not-signed-in before any sign-in", async () => {
        const s = setup();
        expect(await s.session.logout()).toMatchObject({ ok: false, code: "not-signed-in" });
        expect(await s.session.request({ name: "devices" }, null)).toMatchObject({ ok: false, code: "not-signed-in" });
        expect(s.hs.seen).toHaveLength(0);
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
