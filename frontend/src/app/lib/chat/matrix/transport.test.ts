// @vitest-environment node
import { afterAll, describe, expect, it } from "vitest";
import {
    assertFileInvariants,
    BASE,
    everyRequest,
    FakeClock,
    FakeHomeserver,
    flush,
    HANG,
    LOGIN_TOKEN,
    USER,
} from "@/__tests__/support/matrixFakeHomeserver";
import type { OutgoingRequest, RequestKind } from "./cryptoTransportTypes";
import { MatrixSession } from "./session";
import { createCryptoTransport, MAX_REQUEST_BODY } from "./transport";

afterAll(() => {
    assertFileInvariants();
    // No request in this file ever carried interactive auth, whatever the server asked.
    expect(everyRequest().some((r) => r.body?.includes('"auth"'))).toBe(false);
});

// Bodies as a machine might write them, with odd spacing and escapes that a
// parse and re-serialise would change.
const BODY = '{ "one_time_keys" : {"signed_curve25519:AAAA": {"key":"k\\u00e9"}} ,"n":1.0 }';

/** One request of every kind, the exact method and path each must be sent to. */
const CASES: readonly (readonly [OutgoingRequest, string, string])[] = [
    [{ kind: "keys-upload", id: "r1", body: BODY }, "POST", "/_matrix/client/v3/keys/upload"],
    [{ kind: "keys-query", id: "r2", body: BODY }, "POST", "/_matrix/client/v3/keys/query"],
    [{ kind: "keys-claim", id: "r3", body: BODY }, "POST", "/_matrix/client/v3/keys/claim"],
    [
        { kind: "to-device", id: "r4", eventType: "m.room.encrypted", txnId: "txn/4?#", body: BODY },
        "PUT",
        "/_matrix/client/v3/sendToDevice/m.room.encrypted/txn%2F4%3F%23",
    ],
    [{ kind: "signature-upload", id: null, body: BODY }, "POST", "/_matrix/client/v3/keys/signatures/upload"],
    [{ kind: "signing-keys-upload", id: null, body: BODY }, "POST", "/_matrix/client/v3/keys/device_signing/upload"],
    [
        { kind: "room-message", id: "r7", roomId: "!room:hs.example", eventType: "m.key.verification.ready", txnId: "t7", body: BODY },
        "PUT",
        "/_matrix/client/v3/rooms/!room%3Ahs.example/send/m.key.verification.ready/t7",
    ],
];

const KINDS = CASES.map(([r]) => r.kind);

async function setup(options: { deadlineMs?: number } = {}) {
    const hs = new FakeHomeserver();
    const clock = new FakeClock();
    const session = new MatrixSession({
        bridge: { session: async () => ({ homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN }) },
        fetch: hs.fetch,
        clock,
        deadlineMs: options.deadlineMs,
    });
    expect((await session.start()).ok).toBe(true);
    const transport = createCryptoTransport(session);
    return { hs, clock, session, transport };
}

describe("the crypto transport", () => {
    it("covers every request kind", () => {
        expect([...KINDS].sort()).toEqual<RequestKind[]>(
            ["keys-claim", "keys-query", "keys-upload", "room-message", "signature-upload", "signing-keys-upload", "to-device"],
        );
    });

    it.each(CASES)("sends %j as %s %s, the body byte for byte, the token only in the header", async (request, method, path) => {
        const { hs, transport } = await setup();
        const answer = '{"one_time_key_counts": {"signed_curve25519": 50} }';
        hs.on(method, path, () => ({ text: answer }));
        const r = await transport.send(request);
        const sent = hs.seen.at(-1)!;
        expect(new URL(sent.url).pathname).toBe(path);
        expect(new URL(sent.url).search).toBe("");
        expect(sent.method).toBe(method);
        expect(sent.body).toBe(BODY);
        expect(sent.headers.authorization).toBe("Bearer access-1-SECRET");
        expect(sent.headers["content-type"]).toBe("application/json");
        expect(r).toEqual({ ok: true, body: answer });
    });

    it.each(CASES)("answers a 401 with interactive-auth flows on %j as a non-retryable failure, sending nothing more", async (request, method) => {
        const { hs, transport } = await setup();
        const challenge = () => ({
            status: 401,
            json: { flows: [{ stages: ["m.login.password"] }, { stages: ["org.matrix.login.jwt"] }], params: {}, session: "IA-SESSION" },
        });
        for (const [, m, p] of CASES) if (m === method) hs.on(m, p, challenge);
        const before = hs.seen.length;
        const r = await transport.send(request);
        expect(r).toEqual({ ok: false, retryable: false, message: `${request.kind} failed: interactive-auth-required 401` });
        expect(hs.seen.length - before).toBe(1);
        expect(hs.seen.some((s) => s.body?.includes("IA-SESSION"))).toBe(false);
    });

    it("hands the machine's to-device body on unchanged, and sends nothing of its own", async () => {
        const { hs, transport } = await setup();
        const body = '{"messages":{"@b:hs.example":{"DEV":{"ciphertext":"x","org.example.unique":"u1"}}}}';
        hs.on("PUT", "/_matrix/client/v3/sendToDevice/m.room.encrypted/t1", () => ({ json: {} }));
        const before = hs.seen.length;
        await transport.send({ kind: "to-device", id: "1", eventType: "m.room.encrypted", txnId: "t1", body });
        expect(hs.seen.slice(before).map((s) => s.body)).toEqual([body]);
    });

    it("sends a retried request with the same transaction id (the homeserver makes it one event)", async () => {
        const { hs, transport } = await setup();
        const path = "/_matrix/client/v3/rooms/!r%3Ahs.example/send/m.room.encrypted/t9";
        hs.once("PUT", path, () => ({ status: 502, json: {} }));
        hs.on("PUT", path, () => ({ json: { event_id: "$e" } }));
        const request: OutgoingRequest = { kind: "room-message", id: "9", roomId: "!r:hs.example", eventType: "m.room.encrypted", txnId: "t9", body: "{}" };
        expect(await transport.send(request)).toEqual({ ok: false, retryable: true, message: "room-message failed: server-error 502" });
        expect(await transport.send(request)).toEqual({ ok: true, body: '{"event_id":"$e"}' });
        expect(hs.to(path)).toHaveLength(2);
    });

    it.each([
        [404, "not-found 404", false],
        [400, "refused 400", false],
        [403, "forbidden 403", false],
        [500, "server-error 500", true],
        [503, "server-error 503", true],
    ])("maps %i to a fixed message", async (status, text, retryable) => {
        const { hs, transport } = await setup();
        hs.on("POST", "/_matrix/client/v3/keys/claim", () => ({ status, json: { errcode: "M_UNKNOWN", error: "SECRET server text https://x" } }));
        expect(await transport.send({ kind: "keys-claim", id: "1", body: "{}" })).toEqual({ ok: false, retryable, message: `keys-claim failed: ${text}` });
    });

    it.each([
        ["not JSON", { text: "<html>" }],
        ["an array", { text: "[1]" }],
    ])("answers a success that is %s as a non-retryable failure", async (_, reply) => {
        const { hs, transport } = await setup();
        hs.on("POST", "/_matrix/client/v3/keys/query", () => reply);
        expect(await transport.send({ kind: "keys-query", id: "1", body: "{}" })).toEqual({ ok: false, retryable: false, message: "keys-query failed: bad-response 200" });
    });

    it("answers a network failure as retryable, with no URL or token in the message", async () => {
        const { hs, transport } = await setup();
        hs.on("POST", "/_matrix/client/v3/keys/upload", () => {
            throw new TypeError("Failed to fetch https://host/path?access_token=SECRET");
        });
        expect(await transport.send({ kind: "keys-upload", id: "1", body: "{}" })).toEqual({ ok: false, retryable: true, message: "keys-upload failed: network" });
    });

    it("waits out a rate limit, then sends again", async () => {
        const { hs, transport, clock } = await setup();
        hs.once("POST", "/_matrix/client/v3/keys/claim", () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 500 } }));
        hs.on("POST", "/_matrix/client/v3/keys/claim", () => ({ json: {} }));
        const pending = transport.send({ kind: "keys-claim", id: "1", body: "{}" });
        await flush();
        clock.advance(500);
        expect(await pending).toEqual({ ok: true, body: "{}" });
    });

    it("renews a soft-logged-out token once and sends again", async () => {
        const { hs, transport } = await setup();
        hs.on("POST", "/_matrix/client/v3/keys/query", () => ({ json: { device_keys: {} } }));
        hs.expireTokens();
        expect(await transport.send({ kind: "keys-query", id: "1", body: "{}" })).toEqual({ ok: true, body: '{"device_keys":{}}' });
        expect(hs.to("/_matrix/client/v3/refresh")).toHaveLength(1);
        expect(hs.to("/_matrix/client/v3/keys/query")).toHaveLength(2);
    });

    it("stops the HTTP request when the port's signal aborts, and answers once it has stopped", async () => {
        const { hs, transport } = await setup();
        hs.on("POST", "/_matrix/client/v3/keys/upload", HANG);
        const controller = new AbortController();
        const pending = transport.send({ kind: "keys-upload", id: "1", body: "{}" }, { signal: controller.signal });
        await flush();
        controller.abort();
        expect(await pending).toEqual({ ok: false, retryable: true, message: "keys-upload failed: aborted" });
        expect(hs.to("/_matrix/client/v3/keys/upload")[0].aborted).toBe(true);
    });

    it("sends nothing for a request already aborted", async () => {
        const { hs, transport } = await setup();
        const before = hs.seen.length;
        expect(await transport.send({ kind: "keys-upload", id: "1", body: "{}" }, { signal: AbortSignal.abort() })).toMatchObject({ ok: false, retryable: true });
        expect(hs.seen).toHaveLength(before);
    });

    it("gives up at the 120 s deadline", async () => {
        const { hs, transport, clock } = await setup();
        hs.on("POST", "/_matrix/client/v3/keys/claim", HANG);
        const pending = transport.send({ kind: "keys-claim", id: "1", body: "{}" });
        await flush();
        clock.advance(120_000);
        expect(await pending).toEqual({ ok: false, retryable: true, message: "keys-claim failed: deadline" });
        expect(hs.to("/_matrix/client/v3/keys/claim")[0].aborted).toBe(true);
    });

    it.each([
        ["a room id that is not one", { kind: "room-message", id: "1", roomId: "room", eventType: "m.x", txnId: "t", body: "{}" }, "room-message"],
        ["a dot-dot transaction id", { kind: "to-device", id: "1", eventType: "m.x", txnId: "..", body: "{}" }, "to-device"],
        ["an event type with a lone surrogate", { kind: "to-device", id: "1", eventType: "m.\uD800", txnId: "t", body: "{}" }, "to-device"],
        ["a body that is not a string", { kind: "keys-query", id: "1", body: { a: 1 } }, "keys-query"],
        ["an unknown kind", { kind: "room-keys", id: "1", body: "{}" }, "request"],
        ["a __proto__ kind", { kind: "__proto__", id: "1", body: "{}" }, "request"],
        ["no request at all", null, "request"],
    ])("refuses %s without sending anything", async (_, request, kind) => {
        const { hs, transport } = await setup();
        const before = hs.seen.length;
        expect(await transport.send(request as unknown as OutgoingRequest)).toEqual({ ok: false, retryable: false, message: `${kind} failed: invalid-argument` });
        expect(hs.seen).toHaveLength(before);
    });

    it("refuses a body past the bound without sending it", async () => {
        const { hs, transport } = await setup();
        const before = hs.seen.length;
        const body = "x".repeat(MAX_REQUEST_BODY + 1);
        expect(await transport.send({ kind: "keys-upload", id: "1", body })).toMatchObject({ ok: false, retryable: false });
        expect(hs.seen).toHaveLength(before);
    });

    it("answers not-signed-in after the session was signed out", async () => {
        const { hs, transport, session } = await setup();
        hs.on("POST", "/_matrix/client/v3/logout", () => ({ json: {} }));
        await session.logout();
        expect(await transport.send({ kind: "keys-query", id: "1", body: "{}" })).toEqual({ ok: false, retryable: false, message: "keys-query failed: logged-out" });
    });
});
