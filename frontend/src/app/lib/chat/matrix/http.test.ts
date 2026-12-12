// @vitest-environment node
import { afterAll, describe, expect, it, vi } from "vitest";
import {
    assertFileInvariants,
    BASE,
    FakeClock,
    FakeHomeserver,
    flush,
    lazyBody,
    outcome,
    respond,
    streamOf,
    type Reply,
} from "@/__tests__/support/matrixFakeHomeserver";
import { checkHomeserverBase, type HomeserverBase } from "./baseUrl";
import type { Endpoint } from "./endpoints";
import { ENDPOINTS, type EndpointName } from "./endpoints";
import { exchange, parseObject, sleep, systemClock, type FetchLike } from "./http";

afterAll(assertFileInvariants);

const base = checkHomeserverBase(BASE) as HomeserverBase;

/** A bare response object over a stream, without the platform's own buffering between it and the reader. */
function raw(stream: ReadableStream<Uint8Array> | null, init: { status?: number; headers?: Record<string, string> } = {}): FetchLike {
    return async () =>
        ({ status: init.status ?? 200, headers: new Headers(init.headers), body: stream, type: "basic", redirected: false }) as unknown as Response;
}

const run = (fetch: FetchLike, signal = new AbortController().signal) =>
    exchange({ fetch, base, endpoint: DEVICES, body: null, token: null, signal });
const DEVICES: Endpoint = { name: "devices" };
const MiB = 1_048_576;

async function answer(reply: Reply | (() => Reply), endpoint: Endpoint = DEVICES) {
    const hs = new FakeHomeserver();
    hs.on("GET", "/_matrix/client/v3/devices", typeof reply === "function" ? reply : () => reply);
    hs.on("POST", "/_matrix/client/v3/keys/claim", typeof reply === "function" ? reply : () => reply);
    hs.valid.add("T");
    const r = await exchange({ fetch: hs.fetch, base, endpoint, body: endpoint.name === "keys-claim" ? "{}" : null, token: "T", signal: new AbortController().signal });
    return { r, hs };
}

describe("parseObject", () => {
    it("accepts only JSON objects", () => {
        expect(parseObject('{"a":1}')).toEqual({ a: 1 });
        for (const text of ["", "null", "[]", '"x"', "1", "true", "{", "{'a':1}", "﻿{}x"]) expect(parseObject(text)).toBeNull();
    });

    it("drops __proto__ keys at every depth, so nothing reaches a prototype", () => {
        const parsed = parseObject('{"__proto__":{"polluted":1},"a":{"__proto__":{"polluted":2}},"constructor":{"prototype":{"polluted":3}}}');
        expect(parsed).not.toBeNull();
        expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(false);
        const copy: Record<string, unknown> = {};
        Object.assign(copy, parsed);
        Object.assign(copy, (parsed as { a: object }).a);
        expect(({} as { polluted?: number }).polluted).toBeUndefined();
        expect((copy as { polluted?: number }).polluted).toBeUndefined();
    });

    it("answers null for nesting deep enough to exhaust the parser", () => {
        const deep = `${'{"a":'.repeat(200_000)}1${"}".repeat(200_000)}`;
        expect(() => parseObject(deep)).not.toThrow();
    });
});

describe("one exchange", () => {
    it("sends the token only in the Authorization header, and refuses redirects and cookies", async () => {
        const { r, hs } = await answer({ json: { devices: [] } });
        expect(r.ok).toBe(true);
        const [seen] = hs.seen;
        expect(seen.url).toBe(`${BASE}/_matrix/client/v3/devices`);
        expect(seen.headers).toEqual({ accept: "application/json", authorization: "Bearer T" });
        expect(seen.init).toMatchObject({ method: "GET", body: null, redirect: "manual", credentials: "omit", cache: "no-store", mode: "cors", referrerPolicy: "no-referrer" });
    });

    it("hands back the body text exactly as received", async () => {
        const text = '{ "devices" : [ ], "x": "\\u00e9" }';
        const { r } = await answer({ text });
        expect(r).toMatchObject({ ok: true, status: 200, text });
    });

    it.each([
        ["not JSON", { text: "<html>hi</html>" }],
        ["an array", { text: "[]" }],
        ["a string", { text: '"x"' }],
        ["null", { text: "null" }],
        ["empty", { text: "" }],
        ["invalid UTF-8", { stream: new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array([0x7b, 0xff, 0x7d])), c.close()) }) }],
    ])("answers bad-response (not retryable) for a success that is %s", async (_, reply) => {
        const { r } = await answer(reply);
        expect(r).toMatchObject({ ok: false, failure: { code: "bad-response", retryable: false, status: 200 } });
    });

    it("refuses a body the server declares too large without reading it", async () => {
        let pulled = 0;
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>(
            { pull: (c) => (pulled++, c.enqueue(new Uint8Array(10))), cancel: () => void (cancelled = true) },
            { highWaterMark: 0 },
        );
        const r = await run(raw(stream, { headers: { "Content-Length": String(4 * MiB + 1) } }));
        expect(r).toMatchObject({ ok: false, failure: { code: "response-too-large", retryable: false } });
        expect(pulled).toBe(0);
        expect(cancelled).toBe(true);
    });

    it("stops reading a body as soon as it passes the bound, while it streams", async () => {
        let pulled = 0;
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>(
            {
                pull: (c) => {
                    pulled += 1;
                    c.enqueue(new Uint8Array(256 * 1024));
                },
                cancel: () => {
                    cancelled = true;
                },
            },
            { highWaterMark: 0 },
        );
        const r = await run(raw(stream));
        expect(r).toMatchObject({ ok: false, failure: { code: "response-too-large" } });
        expect(pulled).toBe(17); // the bound on /devices is 4 MiB: 16 chunks fit, the 17th passes it
        expect(cancelled).toBe(true);
    });

    it("refuses a redirect with no body, and ignores a cancel that fails", async () => {
        expect(await run(raw(null, { status: 307 }))).toMatchObject({ ok: false, failure: { code: "redirect" } });
        const stream = new ReadableStream<Uint8Array>(
            {
                pull: (c) => c.enqueue(new Uint8Array(5 * MiB)),
                cancel: () => {
                    throw new Error("cancel failed");
                },
            },
            { highWaterMark: 0 },
        );
        expect(await run(raw(stream))).toMatchObject({ ok: false, failure: { code: "response-too-large" } });
        await flush();
    });

    it("answers bad-response for a success with no body", async () => {
        expect(await run(raw(null))).toMatchObject({ ok: false, failure: { code: "bad-response" } });
    });

    it("maps a status outside 2xx-5xx to server-error", async () => {
        expect(await run(raw(null, { status: 199 }))).toMatchObject({ ok: false, failure: { code: "server-error", retryable: true, status: 199 } });
    });

    it("allows the crypto requests' answers up to 64 MiB", async () => {
        const big = `{"one_time_keys":{},"pad":"${"x".repeat(5 * MiB)}"}`;
        const { r } = await answer({ text: big }, { name: "keys-claim" });
        expect(r.ok).toBe(true);
        const { r: devices } = await answer({ text: big });
        expect(devices).toMatchObject({ ok: false, failure: { code: "response-too-large" } });
    });

    it("answers network (retryable) for a body cut off mid-way", async () => {
        const { r } = await answer({ stream: streamOf(['{"devices":'], "error") });
        expect(r).toEqual({ ok: false, softLogout: false, failure: expect.objectContaining({ code: "network", retryable: true, status: 200 }) });
        expect(JSON.stringify(r)).not.toMatch(/SECRET|https/);
    });

    it("reads a body that arrives in pieces", async () => {
        const { r } = await answer({ stream: streamOf(['{"devi', 'ces":[]}']) });
        expect(r).toMatchObject({ ok: true, json: { devices: [] } });
    });

    it.each([
        ["a 3xx", { status: 302, headers: { Location: "https://evil.example/" }, json: {} }],
        ["a followed redirect", { redirected: true, json: {} }],
        ["an opaque redirect", { type: "opaqueredirect" as ResponseType, json: {} }],
    ])("refuses %s", async (_, reply) => {
        const { r } = await answer(reply);
        expect(r).toMatchObject({ ok: false, failure: { code: "redirect", retryable: false } });
    });

    it.each([
        [500, {}, "server-error", true],
        [502, { errcode: "M_UNKNOWN" }, "server-error", true],
        [400, { errcode: "M_BAD_JSON" }, "refused", false],
        // What Synapse answers a sync with a malformed `since` (there is no M_UNKNOWN_POS on real servers).
        [400, { errcode: "M_UNKNOWN", error: "Invalid stream token" }, "refused", false],
        [401, {}, "refused", false],
        [401, { errcode: "M_UNKNOWN_TOKEN" }, "token-rejected", true],
        [401, { errcode: "M_MISSING_TOKEN" }, "token-missing", true],
        [401, { errcode: "M_MISSING_TOKEN", soft_logout: true }, "token-missing", true],
        [401, { flows: [{ stages: ["m.login.password"] }], params: {}, session: "S" }, "interactive-auth-required", false],
        [401, { errcode: "M_UNKNOWN_TOKEN", flows: [] }, "interactive-auth-required", false],
        [401, { session: "S" }, "interactive-auth-required", false],
        [403, { errcode: "M_FORBIDDEN" }, "forbidden", false],
        [404, { errcode: "M_NOT_FOUND" }, "not-found", false],
        [405, {}, "refused", false],
        [413, { errcode: "M_TOO_LARGE" }, "refused", false],
        [429, { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 1500.2 }, "rate-limited", true],
        [400, { errcode: "M_LIMIT_EXCEEDED" }, "rate-limited", true],
    ])("maps %i %j to %s", async (status, json, code, retryable) => {
        const { r } = await answer({ status, json });
        expect(r).toMatchObject({ ok: false, failure: { code, retryable, status } });
    });

    it("reads only known error codes, the soft-logout flag and the wait from an error body", async () => {
        const { r } = await answer({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN", soft_logout: true } });
        expect(r).toMatchObject({ ok: false, softLogout: true, failure: { errcode: "M_UNKNOWN_TOKEN" } });
        const { r: odd } = await answer({ status: 400, json: { errcode: "X_<script>SECRET" } });
        expect(odd).toMatchObject({ ok: false, failure: { errcode: "other" } });
        const { r: wait } = await answer({ status: 429, json: { retry_after_ms: 1500.2 } });
        expect(wait).toMatchObject({ ok: false, failure: { retryAfterMs: 1501 } });
        const { r: infinite } = await answer({ status: 429, text: '{"retry_after_ms":1e999}' });
        expect(infinite).toMatchObject({ ok: false, failure: { retryAfterMs: null } });
        const { r: negative } = await answer({ status: 429, json: { retry_after_ms: -5 }, headers: { "Retry-After": "Wed, 21 Oct 2015" } });
        expect(negative).toMatchObject({ ok: false, failure: { retryAfterMs: null } });
    });

    it("still classifies an error whose body is too large or unreadable", async () => {
        const { r } = await answer({ status: 503, text: "x".repeat(70_000) });
        expect(r).toMatchObject({ ok: false, failure: { code: "server-error", status: 503 } });
        const { r: big } = await answer({ status: 429, headers: { "Content-Length": "999999999", "Retry-After": "2" }, text: "{}" });
        expect(big).toMatchObject({ ok: false, failure: { code: "rate-limited", retryAfterMs: 2000 } });
    });

    it("answers a 204 with no body as a bad response", async () => {
        const { r } = await answer({ status: 204 });
        expect(r).toMatchObject({ ok: false, failure: { code: "bad-response", status: 204 } });
    });

    it("never reads a thrown fetch error (its message can hold a URL with a token)", async () => {
        const fetch: FetchLike = async () => {
            throw new TypeError("Failed to fetch https://host/path?access_token=SECRET");
        };
        const r = await exchange({ fetch, base, endpoint: DEVICES, body: null, token: "T", signal: new AbortController().signal });
        expect(r).toEqual({ ok: false, softLogout: false, failure: { ok: false, code: "network", retryable: true, status: null, errcode: null, retryAfterMs: null, argument: null } });
    });

    it("answers invalid-argument for a path that cannot be built, before any request", async () => {
        let called = false;
        const fetch: FetchLike = async () => {
            called = true;
            return respond({});
        };
        const r = await exchange({ fetch, base, endpoint: { name: "profile", userId: ".." }, body: null, token: null, signal: new AbortController().signal });
        expect(r).toMatchObject({ ok: false, failure: { code: "invalid-argument", argument: "path" } });
        expect(called).toBe(false);
    });

    it("stops reading the body when the request is aborted mid-way", async () => {
        const controller = new AbortController();
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>(
            {
                pull: (c) => {
                    c.enqueue(new TextEncoder().encode("{"));
                    controller.abort();
                },
                cancel: () => {
                    cancelled = true;
                },
            },
            { highWaterMark: 0 },
        );
        const r = await run(raw(stream), controller.signal);
        expect(r).toMatchObject({ ok: false, failure: { code: "aborted", retryable: true } });
        expect(cancelled).toBe(true);
    });

    it("answers aborted when the stream fails after an abort", async () => {
        const controller = new AbortController();
        const stream = new ReadableStream<Uint8Array>({
            pull: (c) => {
                controller.abort();
                c.error(new Error("cut"));
            },
        });
        const fetch: FetchLike = async () => respond({ stream });
        const r = await exchange({ fetch, base, endpoint: DEVICES, body: null, token: null, signal: controller.signal });
        expect(r).toMatchObject({ ok: false, failure: { code: "aborted" } });
    });
});

describe("the response-size bound of each class, counted while streaming", () => {
    /** One endpoint of each class, and the bound the class has. */
    const CLASSES: readonly (readonly [string, Endpoint, number])[] = [
        ["sync", { name: "sync", query: {} }, 64 * MiB],
        ["the crypto requests", { name: "keys-claim" }, 64 * MiB],
        ["messages", { name: "messages", roomId: "!r:hs.example", query: {} }, 16 * MiB],
        ["members", { name: "members", roomId: "!r:hs.example", query: {} }, 16 * MiB],
        ["devices", DEVICES, 4 * MiB],
        ["the default class", { name: "profile", userId: "@a:hs.example" }, MiB],
    ];

    it("lists every endpoint in one of the tested classes", () => {
        const tested = new Set(CLASSES.map(([, , bound]) => bound));
        for (const name of Object.keys(ENDPOINTS) as EndpointName[]) expect(tested.has(ENDPOINTS[name].maxResponse)).toBe(true);
    });

    it.each(CLASSES)("%s: a body one byte over the bound is refused, and reading stops there", async (_, endpoint, bound) => {
        // 1 MiB chunks: the bound is passed in the chunk after `bound / 1 MiB` full ones.
        const body = lazyBody(bound + 1);
        const r = await outcome(exchange({ fetch: raw(body.stream), base, endpoint, body: null, token: null, signal: new AbortController().signal }));
        expect(r).toMatchObject({ ok: false, failure: { code: "response-too-large", retryable: false } });
        expect(body.pulls()).toBe(bound / MiB + 1);
        expect(body.cancelled()).toBe(true);
    });

    it.each(CLASSES)("%s: a declared length one byte over the bound is refused before reading", async (_, endpoint, bound) => {
        const body = lazyBody(bound + 1);
        const r = await outcome(
            exchange({ fetch: raw(body.stream, { headers: { "Content-Length": String(bound + 1) } }), base, endpoint, body: null, token: null, signal: new AbortController().signal }),
        );
        expect(r).toMatchObject({ ok: false, failure: { code: "response-too-large" } });
        expect(body.pulls()).toBe(0);
    });

    it("the default class: a body of exactly the bound is read", async () => {
        const body = lazyBody(MiB, '{"displayname":"a","pad":"', 4096);
        // Close the JSON in the last bytes: replace the filler's tail by reading through a transform.
        const closing = new TextEncoder().encode('"}');
        let seen = 0;
        const stream = body.stream.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, controller) {
                    seen += chunk.byteLength;
                    if (seen < MiB) return controller.enqueue(chunk);
                    const copy = chunk.slice();
                    copy.set(closing, copy.byteLength - closing.byteLength);
                    controller.enqueue(copy);
                },
            }),
        );
        const r = await outcome(exchange({ fetch: raw(stream), base, endpoint: { name: "profile", userId: "@a:hs.example" }, body: null, token: null, signal: new AbortController().signal }));
        expect(r).toMatchObject({ ok: true, json: { displayname: "a" } });
    });

    it("error bodies: read up to 64 KiB, and not parsed past it", async () => {
        const answer429 = (size: number) => {
            const head = '{"errcode":"M_LIMIT_EXCEEDED","retry_after_ms":7,"pad":"';
            const text = `${head}${"x".repeat(size - head.length - 2)}"}`;
            expect(text.length).toBe(size);
            return outcome(exchange({ fetch: raw(new Response(text).body, { status: 429 }), base, endpoint: DEVICES, body: null, token: null, signal: new AbortController().signal }));
        };
        expect(await answer429(65_536)).toMatchObject({ ok: false, failure: { code: "rate-limited", retryAfterMs: 7, errcode: "M_LIMIT_EXCEEDED" } });
        expect(await answer429(65_537)).toMatchObject({ ok: false, failure: { code: "rate-limited", retryAfterMs: null, errcode: null } });
    });
});

describe("timing helpers", () => {
    it("sleep resolves false at once for an aborted signal and on abort", async () => {
        const clock = new FakeClock();
        expect(await sleep(clock, 10, AbortSignal.abort())).toBe(false);
        const controller = new AbortController();
        const pending = sleep(clock, 10, controller.signal);
        controller.abort();
        expect(await pending).toBe(false);
        expect(clock.pending).toBe(0);
        const done = sleep(clock, 10, new AbortController().signal);
        clock.advance(10);
        expect(await done).toBe(true);
    });

    it("the system clock wraps the platform timers (no timer is left to fire)", () => {
        vi.useFakeTimers({ now: 1_000 });
        expect(systemClock.now()).toBe(1_000);
        const callback = vi.fn();
        const handle = systemClock.setTimeout(callback, 10);
        systemClock.clearTimeout(handle);
        vi.advanceTimersByTime(20);
        expect(callback).not.toHaveBeenCalled();
        vi.useRealTimers();
    });
});
