// @vitest-environment node
import { afterAll, describe, expect, it } from "vitest";
import {
    assertFileInvariants,
    BASE,
    FakeClock,
    FakeHomeserver,
    flush,
    HANG,
    LOGIN_TOKEN,
    outcome,
    shifting,
    USER,
    type Handler,
} from "@/__tests__/support/matrixFakeHomeserver";
import * as api from "./api";
import { MatrixSession } from "./session";

afterAll(assertFileInvariants);

const C = "/_matrix/client";
const ROOM = "!room:hs.example";
const ROOM_PATH = "!room%3Ahs.example";
const BOB = "@bob:hs.example";

async function setup(route?: [string, string, Handler]) {
    const hs = new FakeHomeserver();
    const clock = new FakeClock();
    const session = new MatrixSession({
        bridge: { session: async () => ({ homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN }) },
        fetch: hs.fetch,
        clock,
    });
    expect((await session.start()).ok).toBe(true);
    if (route) hs.on(...route);
    const last = () => {
        const s = hs.seen.at(-1)!;
        return { method: s.method, path: s.path, query: Object.fromEntries(s.query), body: s.body === null ? null : JSON.parse(s.body), auth: s.headers.authorization };
    };
    return { hs, clock, session, last };
}

const notSignedIn = () =>
    new MatrixSession({ bridge: { session: async () => ({ homeserver_base_url: BASE, user_id: USER, login_token: LOGIN_TOKEN }) }, fetch: new FakeHomeserver().fetch });

describe("start-up calls", () => {
    it("versions: GET /versions without a token, keeping only short strings", async () => {
        const { session, last } = await setup(["GET", `${C}/versions`, () => ({ json: { versions: ["v1.11", 5, "x".repeat(65)], unstable_features: {} } })]);
        expect(await api.getVersions(session)).toEqual({ ok: true, value: { versions: ["v1.11"] } });
        expect(last()).toEqual({ method: "GET", path: `${C}/versions`, query: {}, body: null, auth: undefined });
    });

    it("versions: a missing list is a bad response", async () => {
        const { session } = await setup(["GET", `${C}/versions`, () => ({ json: { versions: "v1" } })]);
        expect(await api.getVersions(session)).toMatchObject({ ok: false, code: "bad-response" });
    });

    it("capabilities: the default room version, or null", async () => {
        const { session, hs, last } = await setup();
        hs.once("GET", `${C}/v3/capabilities`, () => ({ json: { capabilities: { "m.room_versions": { default: "11", available: {} } } } }));
        expect(await api.getCapabilities(session)).toEqual({ ok: true, value: { defaultRoomVersion: "11" } });
        expect(last()).toMatchObject({ method: "GET", path: `${C}/v3/capabilities`, auth: "Bearer access-1-SECRET" });
        hs.once("GET", `${C}/v3/capabilities`, () => ({ json: { capabilities: {} } }));
        expect(await api.getCapabilities(session)).toEqual({ ok: true, value: { defaultRoomVersion: null } });
        hs.once("GET", `${C}/v3/capabilities`, () => ({ json: { capabilities: { "m.room_versions": null } } }));
        expect(await api.getCapabilities(session)).toEqual({ ok: true, value: { defaultRoomVersion: null } });
        hs.once("GET", `${C}/v3/capabilities`, () => ({ json: { capabilities: [] } }));
        expect(await api.getCapabilities(session)).toMatchObject({ ok: false, code: "bad-response" });
        hs.once("GET", `${C}/v3/capabilities`, () => ({ json: {} }));
        expect(await api.getCapabilities(session)).toMatchObject({ ok: false, code: "bad-response" });
    });
});

describe("sync", () => {
    it("sends since, filter, timeout and presence offline as query parameters, with no body", async () => {
        const { session, last } = await setup(["GET", `${C}/v3/sync`, () => ({ json: { next_batch: "s2", rooms: {} } })]);
        const r = await api.sync(session, { since: "s1", filterId: "f1", timeoutMs: 30_000, fullState: true });
        expect(r).toEqual({ ok: true, value: { nextBatch: "s2", response: { next_batch: "s2", rooms: {} } } });
        expect(last()).toEqual({
            method: "GET",
            path: `${C}/v3/sync`,
            query: { timeout: "30000", set_presence: "offline", since: "s1", filter: "f1", full_state: "true" },
            body: null,
            auth: "Bearer access-1-SECRET",
        });
    });

    it("an initial sync has no since and no filter", async () => {
        const { session, last } = await setup(["GET", `${C}/v3/sync`, () => ({ json: { next_batch: "s1" } })]);
        expect((await api.sync(session, { since: null, filterId: null, timeoutMs: 0 })).ok).toBe(true);
        expect(last().query).toEqual({ timeout: "0", set_presence: "offline" });
    });

    it.each([
        ["since", { since: "a\u0000b", filterId: null, timeoutMs: 0 }],
        ["since", { since: "", filterId: null, timeoutMs: 0 }],
        ["filterId", { since: null, filterId: "\uD800", timeoutMs: 0 }],
        ["timeoutMs", { since: null, filterId: null, timeoutMs: 60_001 }],
        ["timeoutMs", { since: null, filterId: null, timeoutMs: -1 }],
        ["timeoutMs", { since: null, filterId: null, timeoutMs: 1.5 }],
    ])("refuses a bad %s before any request", async (argument, args) => {
        const { session, hs } = await setup();
        const before = hs.seen.length;
        expect(await api.sync(session, args)).toMatchObject({ ok: false, code: "invalid-argument", argument });
        expect(hs.seen).toHaveLength(before);
    });

    it("a response without a usable next_batch is a bad response", async () => {
        const { session, hs } = await setup();
        for (const json of [{}, { next_batch: 5 }, { next_batch: "" }]) {
            hs.once("GET", `${C}/v3/sync`, () => ({ json }));
            expect(await api.sync(session, { since: null, filterId: null, timeoutMs: 0 })).toMatchObject({ ok: false, code: "bad-response" });
        }
    });

    it.each(["M_UNKNOWN", "M_UNKNOWN_POS"] as const)("a 400 %s on a sync with a since is since-refused (M_UNKNOWN: Synapse's answer to a malformed since)", async (errcode) => {
        const { session } = await setup(["GET", `${C}/v3/sync`, () => ({ status: 400, json: { errcode, error: "Invalid stream token" } })]);
        expect(await api.sync(session, { since: "bogus", filterId: null, timeoutMs: 0 })).toEqual({
            ok: false,
            code: "since-refused",
            retryable: false,
            status: 400,
            errcode,
            retryAfterMs: null,
            argument: null,
        });
    });

    it.each([
        ["M_BAD_JSON", { errcode: "M_BAD_JSON" }],
        ["M_INVALID_PARAM", { errcode: "M_INVALID_PARAM" }],
        ["an unknown errcode", { errcode: "M_SOMETHING" }],
        ["no errcode", {}],
    ])("a 400 with %s on a sync with a since stays refused: starting over may not fix it (the filter, say)", async (_, json) => {
        const { session } = await setup(["GET", `${C}/v3/sync`, () => ({ status: 400, json })]);
        expect(await api.sync(session, { since: "s", filterId: "f", timeoutMs: 0 })).toMatchObject({ ok: false, code: "refused", status: 400 });
    });

    it("a 400 on an initial sync stays refused; other failures of a sync with a since are unchanged", async () => {
        const { session, hs } = await setup();
        hs.once("GET", `${C}/v3/sync`, () => ({ status: 400, json: { errcode: "M_BAD_JSON" } }));
        expect(await api.sync(session, { since: null, filterId: "f", timeoutMs: 0 })).toMatchObject({ code: "refused", status: 400 });
        hs.once("GET", `${C}/v3/sync`, () => ({ status: 403, json: { errcode: "M_FORBIDDEN" } }));
        expect(await api.sync(session, { since: "s", filterId: null, timeoutMs: 0 })).toMatchObject({ code: "forbidden" });
        hs.once("GET", `${C}/v3/sync`, () => ({ status: 503, json: {} }));
        expect(await api.sync(session, { since: "s", filterId: null, timeoutMs: 0 })).toMatchObject({ code: "server-error", retryable: true });
    });

    it("an unknown since answered with a full initial sync (Tuwunel) reads as an ordinary answer", async () => {
        const { session } = await setup(["GET", `${C}/v3/sync`, () => ({ json: { next_batch: "1", rooms: { join: {} } } })]);
        expect(await api.sync(session, { since: "99999", filterId: null, timeoutMs: 0 })).toMatchObject({ ok: true, value: { nextBatch: "1" } });
    });

    it("encodes since and filter so a token cannot add or change a parameter", async () => {
        const { session, hs } = await setup(["GET", `${C}/v3/sync`, () => ({ json: { next_batch: "n" } })]);
        const since = "s1&set_presence=online#x+y=%";
        const filterId = "f&timeout=99999";
        expect((await api.sync(session, { since, filterId, timeoutMs: 0 })).ok).toBe(true);
        const sent = hs.seen.at(-1)!;
        expect([...sent.query.entries()]).toEqual([
            ["timeout", "0"],
            ["set_presence", "offline"],
            ["since", since],
            ["filter", filterId],
        ]);
        expect(new URL(sent.url).hash).toBe("");
    });

    it("accepts a Synapse-shaped token and one of exactly 4,096 characters; refuses whitespace and longer", async () => {
        const { session, hs } = await setup(["GET", `${C}/v3/sync`, () => ({ json: { next_batch: "n" } })]);
        expect((await api.sync(session, { since: "s99999999_1_2_3_4_5_6_7_8", filterId: null, timeoutMs: 0 })).ok).toBe(true);
        expect((await api.sync(session, { since: "s".repeat(4096), filterId: null, timeoutMs: 0 })).ok).toBe(true);
        const before = hs.seen.length;
        expect(await api.sync(session, { since: "s".repeat(4097), filterId: null, timeoutMs: 0 })).toMatchObject({ code: "invalid-argument", argument: "since" });
        expect(await api.sync(session, { since: "a b", filterId: null, timeoutMs: 0 })).toMatchObject({ code: "invalid-argument", argument: "since" });
        expect(await api.sync(session, { since: "a\tb", filterId: null, timeoutMs: 0 })).toMatchObject({ code: "invalid-argument", argument: "since" });
        expect(await api.sync(session, { since: "é", filterId: null, timeoutMs: 0 })).toMatchObject({ code: "invalid-argument", argument: "since" });
        expect(hs.seen).toHaveLength(before);
    });

    it("the long poll stops when the caller aborts", async () => {
        const { session, hs } = await setup(["GET", `${C}/v3/sync`, HANG]);
        const controller = new AbortController();
        const pending = api.sync(session, { since: null, filterId: null, timeoutMs: 30_000 }, { signal: controller.signal });
        await flush();
        controller.abort();
        expect(await outcome(pending)).toMatchObject({ ok: false, code: "aborted" });
        expect(hs.to(`${C}/v3/sync`)[0].aborted).toBe(true);
    });

    it("hostile JSON: __proto__ is dropped, huge numbers and deep nesting do not throw", async () => {
        const { session, hs } = await setup();
        hs.once("GET", `${C}/v3/sync`, () => ({ text: '{"next_batch":"s","__proto__":{"polluted":true},"n":1e999,"rooms":{"__proto__":{"x":1}}}' }));
        const r = await api.sync(session, { since: null, filterId: null, timeoutMs: 0 });
        expect(r.ok).toBe(true);
        expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
        if (r.ok) {
            expect(Object.keys(r.value.response)).toEqual(["next_batch", "n", "rooms"]);
            expect(Object.assign({}, r.value.response.rooms)).toEqual({});
        }
        hs.once("GET", `${C}/v3/sync`, () => ({ text: `${'{"a":'.repeat(100_000)}1${"}".repeat(100_000)}` }));
        await expect(api.sync(session, { since: null, filterId: null, timeoutMs: 0 })).resolves.toBeDefined();
    });

    it("filter upload goes to the session's own user id", async () => {
        const { session, last } = await setup(["POST", `${C}/v3/user/%40alice%3Ahs.example/filter`, () => ({ json: { filter_id: "7" } })]);
        const filter = { presence: { not_types: ["*"] }, room: { timeline: { limit: 20, lazy_load_members: true } } };
        expect(await api.uploadFilter(session, filter)).toEqual({ ok: true, value: { filterId: "7" } });
        expect(last()).toMatchObject({ method: "POST", path: `${C}/v3/user/%40alice%3Ahs.example/filter`, body: filter });
    });

    it("filter upload refuses a filter that is not an object or too large, a bad answer, and a session not signed in", async () => {
        const { session, hs } = await setup();
        expect(await api.uploadFilter(session, [] as never)).toMatchObject({ code: "invalid-argument", argument: "filter" });
        expect(await api.uploadFilter(session, { pad: "x".repeat(20_000) })).toMatchObject({ code: "invalid-argument" });
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        expect(await api.uploadFilter(session, cyclic)).toMatchObject({ code: "invalid-argument" });
        hs.once("POST", `${C}/v3/user/%40alice%3Ahs.example/filter`, () => ({ json: { filter_id: "x".repeat(300) } }));
        expect(await api.uploadFilter(session, {})).toMatchObject({ code: "bad-response" });
        expect(await api.uploadFilter(notSignedIn(), {})).toMatchObject({ code: "not-signed-in" });
    });
});

describe("rooms", () => {
    const ALG = "org.example.hybrid.v1";
    const STATE = [
        { type: "m.room.encryption", state_key: "", content: { algorithm: ALG } },
        { type: "m.room.history_visibility", state_key: "", content: { history_visibility: "joined" } },
        { type: "m.room.guest_access", state_key: "", content: { guest_access: "forbidden" } },
        { type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
    ];

    it("creates a DM: private, invite-only, encrypted from the start, unnamed", async () => {
        const { session, last } = await setup(["POST", `${C}/v3/createRoom`, () => ({ json: { room_id: ROOM } })]);
        expect(await api.createRoom(session, { kind: "direct", invite: BOB, algorithm: ALG })).toEqual({ ok: true, value: { roomId: ROOM } });
        expect(last()).toMatchObject({
            method: "POST",
            path: `${C}/v3/createRoom`,
        });
        expect(last().body).toEqual({
            preset: "private_chat",
            visibility: "private",
            is_direct: true,
            invite: [BOB],
            initial_state: STATE,
            power_level_content_override: {
                events: {
                    "m.room.name": 50,
                    "m.room.power_levels": 100,
                    "m.room.history_visibility": 100,
                    "m.room.canonical_alias": 50,
                    "m.room.avatar": 50,
                    "m.room.tombstone": 100,
                    "m.room.server_acl": 100,
                    "m.room.encryption": 100,
                    "x.agent.grant": 0,
                    "x.agent.principal": 0,
                },
            },
        });
        expect(last().body).not.toHaveProperty("name");
    });

    it("creates a named group with moderator power level for x.agent.grant", async () => {
        const { session, last } = await setup(["POST", `${C}/v3/createRoom`, () => ({ json: { room_id: ROOM } })]);
        expect((await api.createRoom(session, { kind: "group", invite: [BOB, "@carol:other.example"], name: "Plans", algorithm: ALG })).ok).toBe(true);
        expect(last().body).toEqual({
            preset: "private_chat",
            visibility: "private",
            is_direct: false,
            invite: [BOB, "@carol:other.example"],
            name: "Plans",
            initial_state: STATE,
            power_level_content_override: {
                events: {
                    "m.room.name": 50,
                    "m.room.power_levels": 100,
                    "m.room.history_visibility": 100,
                    "m.room.canonical_alias": 50,
                    "m.room.avatar": 50,
                    "m.room.tombstone": 100,
                    "m.room.server_acl": 100,
                    "m.room.encryption": 100,
                    "x.agent.grant": 50,
                    "x.agent.principal": 0,
                },
            },
        });
        expect((await api.createRoom(session, { kind: "group", invite: [], name: null, algorithm: ALG })).ok).toBe(true);
        expect(last().body).not.toHaveProperty("name");
        expect(last().body).toMatchObject({
            is_direct: false,
            power_level_content_override: {
                events: {
                    "m.room.name": 50,
                    "m.room.power_levels": 100,
                    "m.room.history_visibility": 100,
                    "m.room.canonical_alias": 50,
                    "m.room.avatar": 50,
                    "m.room.tombstone": 100,
                    "m.room.server_acl": 100,
                    "m.room.encryption": 100,
                    "x.agent.grant": 50,
                    "x.agent.principal": 0,
                },
            },
        });
    });

    it.each([
        ["algorithm", { kind: "direct", invite: BOB, algorithm: "" }],
        ["invite", { kind: "direct", invite: "bob", algorithm: ALG }],
        ["invite", { kind: "group", invite: [BOB, BOB], name: null, algorithm: ALG }],
        ["invite", { kind: "group", invite: Array.from({ length: 101 }, (_, i) => `@u${i}:hs.example`), name: null, algorithm: ALG }],
        ["name", { kind: "group", invite: [], name: "a\nb", algorithm: ALG }],
        ["name", { kind: "group", invite: [], name: "x".repeat(256), algorithm: ALG }],
    ])("refuses a bad %s before any request", async (argument, args) => {
        const { session, hs } = await setup();
        const before = hs.seen.length;
        expect(await api.createRoom(session, args as api.CreateRoomArgs)).toMatchObject({ code: "invalid-argument", argument });
        expect(hs.seen).toHaveLength(before);
    });

    it("an answer without a room id is a bad response", async () => {
        const { session } = await setup(["POST", `${C}/v3/createRoom`, () => ({ json: { room_id: "nope" } })]);
        expect(await api.createRoom(session, { kind: "direct", invite: BOB, algorithm: ALG })).toMatchObject({ code: "bad-response" });
    });

    it("invites, leaves and forgets", async () => {
        const { session, hs, last } = await setup();
        hs.on("POST", `${C}/v3/rooms/${ROOM_PATH}/invite`, () => ({ json: {} }));
        hs.on("POST", `${C}/v3/rooms/${ROOM_PATH}/leave`, () => ({ json: {} }));
        hs.on("POST", `${C}/v3/rooms/${ROOM_PATH}/forget`, () => ({ json: {} }));
        expect(await api.invite(session, { roomId: ROOM, userId: BOB })).toEqual({ ok: true, value: null });
        expect(last()).toMatchObject({ method: "POST", path: `${C}/v3/rooms/${ROOM_PATH}/invite`, body: { user_id: BOB } });
        expect(await api.leave(session, { roomId: ROOM })).toEqual({ ok: true, value: null });
        expect(last()).toMatchObject({ method: "POST", path: `${C}/v3/rooms/${ROOM_PATH}/leave`, body: {} });
        expect(await api.forget(session, { roomId: ROOM })).toEqual({ ok: true, value: null });
        expect(last()).toMatchObject({ method: "POST", path: `${C}/v3/rooms/${ROOM_PATH}/forget`, body: {} });
    });

    it("refuses bad room and user ids, and passes refusals on", async () => {
        const { session, hs } = await setup();
        const before = hs.seen.length;
        expect(await api.invite(session, { roomId: ROOM, userId: "@bob" })).toMatchObject({ argument: "userId" });
        expect(await api.invite(session, { roomId: "#alias:hs", userId: BOB })).toMatchObject({ argument: "roomId" });
        expect(await api.leave(session, { roomId: "" })).toMatchObject({ argument: "roomId" });
        expect(await api.join(session, { roomId: "#alias:hs.example" })).toMatchObject({ argument: "roomId" });
        expect(hs.seen).toHaveLength(before);
        hs.on("POST", `${C}/v3/rooms/${ROOM_PATH}/leave`, () => ({ status: 403, json: { errcode: "M_FORBIDDEN" } }));
        expect(await api.leave(session, { roomId: ROOM })).toMatchObject({ ok: false, code: "forbidden" });
    });

    it("joins by room id only, and checks the answer names that room", async () => {
        const { session, hs, last } = await setup();
        hs.once("POST", `${C}/v3/join/${ROOM_PATH}`, () => ({ json: { room_id: ROOM } }));
        expect(await api.join(session, { roomId: ROOM })).toEqual({ ok: true, value: { roomId: ROOM } });
        expect(last()).toMatchObject({ method: "POST", path: `${C}/v3/join/${ROOM_PATH}`, body: {} });
        hs.once("POST", `${C}/v3/join/${ROOM_PATH}`, () => ({ json: { room_id: "!other:hs.example" } }));
        expect(await api.join(session, { roomId: ROOM })).toMatchObject({ code: "bad-response" });
    });

    it("sends only encrypted events, with the caller's transaction id, idempotently", async () => {
        const path = `${C}/v3/rooms/${ROOM_PATH}/send/m.room.encrypted/m0001`;
        const { session, hs, last } = await setup();
        hs.once("PUT", path, () => ({ status: 503, json: {} }));
        hs.on("PUT", path, () => ({ json: { event_id: "$ev" } }));
        const content = { algorithm: "org.example.hybrid.v1", ciphertext: "abc", session_id: "s" };
        expect(await api.sendEncrypted(session, { roomId: ROOM, txnId: "m0001", content })).toMatchObject({ ok: false, code: "server-error", retryable: true });
        expect(await api.sendEncrypted(session, { roomId: ROOM, txnId: "m0001", content })).toEqual({ ok: true, value: { eventId: "$ev" } });
        expect(hs.to(path).map((s) => s.body)).toEqual([JSON.stringify(content), JSON.stringify(content)]);
        expect(last()).toMatchObject({ method: "PUT", body: content });
    });

    it("repeats an encrypted send with the same transaction id after a renewal", async () => {
        const path = `${C}/v3/rooms/${ROOM_PATH}/send/m.room.encrypted/m0002`;
        const { session, hs } = await setup(["PUT", path, () => ({ json: { event_id: "$ev" } })]);
        hs.expireTokens();
        expect(await api.sendEncrypted(session, { roomId: ROOM, txnId: "m0002", content: { ciphertext: "c" } })).toEqual({ ok: true, value: { eventId: "$ev" } });
        const sends = hs.to(path);
        expect(sends).toHaveLength(2);
        expect(sends[1].url).toBe(sends[0].url);
        expect(sends[1].body).toBe(sends[0].body);
    });

    it("repeats an encrypted send with the same transaction id after a rate-limit wait", async () => {
        const path = `${C}/v3/rooms/${ROOM_PATH}/send/m.room.encrypted/m0003`;
        const { session, hs, clock } = await setup();
        hs.once("PUT", path, () => ({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 50 } }));
        hs.on("PUT", path, () => ({ json: { event_id: "$ev" } }));
        const pending = api.sendEncrypted(session, { roomId: ROOM, txnId: "m0003", content: { ciphertext: "c" } });
        await flush();
        clock.advance(50);
        expect(await outcome(pending)).toEqual({ ok: true, value: { eventId: "$ev" } });
        expect(hs.to(path).map((s) => s.url)).toEqual([hs.to(path)[0].url, hs.to(path)[0].url]);
    });

    it("refuses bad send arguments and a bad answer", async () => {
        const { session, hs } = await setup();
        expect(await api.sendEncrypted(session, { roomId: "r", txnId: "t", content: {} })).toMatchObject({ argument: "roomId" });
        expect(await api.sendEncrypted(session, { roomId: ROOM, txnId: "a b", content: {} })).toMatchObject({ argument: "txnId" });
        expect(await api.sendEncrypted(session, { roomId: ROOM, txnId: "t", content: { pad: "x".repeat(60_001) } })).toMatchObject({ argument: "content" });
        hs.on("PUT", `${C}/v3/rooms/${ROOM_PATH}/send/m.room.encrypted/t`, () => ({ json: { event_id: "nope" } }));
        expect(await api.sendEncrypted(session, { roomId: ROOM, txnId: "t", content: {} })).toMatchObject({ code: "bad-response" });
    });

    it("makes distinct, well-formed transaction ids", () => {
        const a = api.newTxnId();
        expect(a).toMatch(/^m[0-9a-f]{32}$/);
        expect(api.newTxnId()).not.toBe(a);
    });

    it("pages messages backwards", async () => {
        const path = `${C}/v3/rooms/${ROOM_PATH}/messages`;
        const { session, hs, last } = await setup();
        hs.once("GET", path, () => ({ json: { chunk: [{ type: "m.room.encrypted" }, 5, null, []], start: "t1", end: "t0", state: [{ type: "m.room.member" }] } }));
        expect(await api.messages(session, { roomId: ROOM, from: "t1", dir: "b", limit: 20 })).toEqual({
            ok: true,
            value: { chunk: [{ type: "m.room.encrypted" }], start: "t1", end: "t0", state: [{ type: "m.room.member" }] },
        });
        expect(last()).toMatchObject({ method: "GET", path, query: { dir: "b", limit: "20", from: "t1" }, body: null });
        hs.once("GET", path, () => ({ json: { chunk: [], start: "t1" } }));
        expect(await api.messages(session, { roomId: ROOM, from: null, dir: "f", limit: 1 })).toEqual({ ok: true, value: { chunk: [], start: "t1", end: null, state: [] } });
        expect(last().query).toEqual({ dir: "f", limit: "1" });
        hs.once("GET", path, () => ({ json: { chunk: {}, start: "t1" } }));
        expect(await api.messages(session, { roomId: ROOM, from: null, dir: "b", limit: 1 })).toMatchObject({ code: "bad-response" });
        hs.once("GET", path, () => ({ json: { chunk: [], start: "t1", end: 3 } }));
        expect(await api.messages(session, { roomId: ROOM, from: null, dir: "b", limit: 1 })).toMatchObject({ code: "bad-response" });
    });

    it.each([
        ["roomId", { roomId: "x", from: null, dir: "b", limit: 1 }],
        ["from", { roomId: ROOM, from: "\u0001", dir: "b", limit: 1 }],
        ["dir", { roomId: ROOM, from: null, dir: "up", limit: 1 }],
        ["limit", { roomId: ROOM, from: null, dir: "b", limit: 0 }],
        ["limit", { roomId: ROOM, from: null, dir: "b", limit: 101 }],
    ])("messages refuses a bad %s", async (argument, args) => {
        const { session } = await setup();
        expect(await api.messages(session, args as api.MessagesArgs)).toMatchObject({ code: "invalid-argument", argument });
    });

    it("lists joined members from member events, skipping malformed ones", async () => {
        const path = `${C}/v3/rooms/${ROOM_PATH}/members`;
        const member = (userId: unknown, membership: unknown, extra: object = {}) => ({ type: "m.room.member", state_key: userId, content: { membership, ...extra } });
        const { session, hs, last } = await setup();
        hs.once("GET", path, () => ({
            json: {
                chunk: [
                    member(USER, "join", { displayname: "Alice" }),
                    member(BOB, "join", { displayname: 7 }),
                    member(BOB, "join"),
                    member("@\uD800:hs.example", "join"),
                    member("@carol:hs.example", "invite"),
                    member("@dave:hs.example", "admin"),
                    { type: "m.room.name", state_key: "@erin:hs.example", content: { membership: "join" } },
                    { type: "m.room.member", state_key: "@frank:hs.example", content: [] },
                    { type: "m.room.member", state_key: "@gina:hs.example" },
                ],
            },
        }));
        expect(await api.members(session, { roomId: ROOM, membership: "join" })).toEqual({
            ok: true,
            value: {
                members: [
                    { userId: USER, membership: "join", displayName: "Alice" },
                    { userId: BOB, membership: "join", displayName: null },
                ],
            },
        });
        expect(last()).toMatchObject({ method: "GET", path, query: { membership: "join" }, body: null });
        hs.once("GET", path, () => ({ json: { chunk: [member("@carol:hs.example", "invite")] } }));
        expect(await api.members(session, { roomId: ROOM, notMembership: "leave" })).toMatchObject({ ok: true, value: { members: [{ membership: "invite" }] } });
        expect(last().query).toEqual({ not_membership: "leave" });
        hs.once("GET", path, () => ({ json: { chunk: [] } }));
        expect(await api.members(session, { roomId: ROOM, at: "s_72" })).toEqual({ ok: true, value: { members: [] } });
        expect(last().query).toEqual({ at: "s_72" });
        hs.once("GET", path, () => ({ json: {} }));
        expect(await api.members(session, { roomId: ROOM })).toMatchObject({ code: "bad-response" });
    });

    it("members refuses bad arguments", async () => {
        const { session } = await setup();
        expect(await api.members(session, { roomId: "x" })).toMatchObject({ argument: "roomId" });
        expect(await api.members(session, { roomId: ROOM, membership: "all" as never })).toMatchObject({ argument: "membership" });
        expect(await api.members(session, { roomId: ROOM, notMembership: "x" as never })).toMatchObject({ argument: "notMembership" });
        expect(await api.members(session, { roomId: ROOM, at: "" })).toMatchObject({ argument: "at" });
        expect(await api.members(session, { roomId: ROOM, at: 5 as never })).toMatchObject({ argument: "at" });
    });

    it("reads the room's encryption state", async () => {
        const path = `${C}/v3/rooms/${ROOM_PATH}/state/m.room.encryption`;
        const { session, hs, last } = await setup();
        hs.once("GET", path, () => ({ json: { algorithm: "org.example.hybrid.v1", rotation_period_ms: 604800000, rotation_period_msgs: 100, extra: 1 } }));
        expect(await api.roomEncryption(session, { roomId: ROOM })).toEqual({
            ok: true,
            value: { algorithm: "org.example.hybrid.v1", rotation_period_ms: 604800000, rotation_period_msgs: 100 },
        });
        expect(last()).toMatchObject({ method: "GET", path, body: null });
        hs.once("GET", path, () => ({ json: { algorithm: "a", rotation_period_ms: 1e999, rotation_period_msgs: -1 } }));
        expect(await api.roomEncryption(session, { roomId: ROOM })).toEqual({ ok: true, value: { algorithm: "a" } });
        hs.once("GET", path, () => ({ json: {} }));
        expect(await api.roomEncryption(session, { roomId: ROOM })).toMatchObject({ code: "bad-response" });
        hs.once("GET", path, () => ({ status: 404, json: { errcode: "M_NOT_FOUND" } }));
        expect(await api.roomEncryption(session, { roomId: ROOM })).toMatchObject({ code: "not-found" });
        expect(await api.roomEncryption(session, { roomId: "x" })).toMatchObject({ argument: "roomId" });
    });

    it("writes x.agent.grant only under the session's own user id, up to 8 agents", async () => {
        const path = `${C}/v3/rooms/${ROOM_PATH}/state/x.agent.grant/${encodeURIComponent(USER)}`;
        const agent1 = "@a00000000000000000001:hs.example";
        const agent2 = "@a00000000000000000002:hs.example";
        const { session, hs, last } = await setup(["PUT", path, () => ({ json: { event_id: "$grant1" } })]);

        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: [agent1, agent2] })).toEqual({ ok: true, value: { eventId: "$grant1" } });
        expect(last()).toMatchObject({ method: "PUT", path, body: { v: 1, agents: [agent1, agent2] } });

        const eight = Array.from({ length: api.MAX_AGENT_GRANT_AGENTS }, (_, i) => `@a0000000000000000000${i}:hs.example`);
        expect((await api.setAgentGrant(session, { roomId: ROOM, agents: eight })).ok).toBe(true);
        expect(last().body).toEqual({ v: 1, agents: eight });

        expect((await api.setAgentGrant(session, { roomId: ROOM, agents: [] })).ok).toBe(true);
        expect(last().body).toEqual({ v: 1, agents: [] });

        hs.once("PUT", path, () => ({ json: { event_id: "bad" } }));
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: [agent1] })).toMatchObject({ code: "bad-response" });

        hs.once("PUT", path, () => ({ json: {} }));
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: [agent1] })).toMatchObject({ code: "bad-response" });

        const ac = new AbortController();
        ac.abort();
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: [agent1] }, { signal: ac.signal })).toMatchObject({ code: "aborted" });

        hs.once("PUT", path, () => ({ status: 403, json: { errcode: "M_FORBIDDEN" } }));
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: [agent1] })).toMatchObject({ code: "forbidden" });
    });

    it("setAgentGrant refuses bad rooms, invalid/duplicate/>8 agents, unsigned sessions, and never completes interactive auth", async () => {
        const path = `${C}/v3/rooms/${ROOM_PATH}/state/x.agent.grant/${encodeURIComponent(USER)}`;
        const { session, hs } = await setup();
        const before = hs.seen.length;
        const nine = Array.from({ length: 9 }, (_, i) => `@a0000000000000000000${i}:hs.example`);

        expect(await api.setAgentGrant(session, { roomId: "#alias:hs.example", agents: [] })).toMatchObject({ code: "invalid-argument", argument: "roomId" });
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: "not-array" as never })).toMatchObject({ code: "invalid-argument", argument: "agents" });
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: nine })).toMatchObject({ code: "invalid-argument", argument: "agents" });
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: ["@a1:hs.example", "@a1:hs.example"] })).toMatchObject({
            code: "invalid-argument",
            argument: "agents",
        });
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: ["agent"] })).toMatchObject({ code: "invalid-argument", argument: "agents" });
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: ["@agent"] })).toMatchObject({ code: "invalid-argument", argument: "agents" });
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: ["!room:hs.example"] })).toMatchObject({ code: "invalid-argument", argument: "agents" });
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: ["@a:hs.example/../x"] })).toMatchObject({ code: "invalid-argument", argument: "agents" });
        const throwingAgents = new Proxy(["@a1:hs.example"], {
            get(target, key, receiver) {
                if (key === "0") throw new Error("boom");
                return Reflect.get(target, key, receiver);
            },
        });
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: throwingAgents })).toMatchObject({ code: "invalid-argument", argument: "agents" });
        const lyingLength = new Proxy(["@a1:hs.example"], {
            get(target, key, receiver) {
                if (key === Symbol.iterator) {
                    return function* () {
                        for (let i = 0; i < 9; i++) yield `@a${i}:hs.example`;
                    };
                }
                return Reflect.get(target, key, receiver);
            },
        });
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: lyingLength })).toMatchObject({ code: "invalid-argument", argument: "agents" });
        expect(hs.seen).toHaveLength(before);

        expect(await api.setAgentGrant(notSignedIn(), { roomId: ROOM, agents: [] })).toMatchObject({ code: "not-signed-in" });

        hs.once("PUT", path, () => ({ status: 401, json: { flows: [{ stages: ["m.login.password"] }], session: "s1" } }));
        expect(await api.setAgentGrant(session, { roomId: ROOM, agents: [] })).toMatchObject({
            ok: false,
            code: "interactive-auth-required",
            retryable: false,
            status: 401,
        });
        expect(hs.to(path)).toHaveLength(1);
    });
});

describe("read state and account data", () => {
    it("sets the fully-read marker and a private receipt only", async () => {
        const path = `${C}/v3/rooms/${ROOM_PATH}/read_markers`;
        const { session, last } = await setup(["POST", path, () => ({ json: {} })]);
        expect(await api.setReadMarkers(session, { roomId: ROOM, fullyRead: "$a", readPrivate: "$b" })).toEqual({ ok: true, value: null });
        expect(last()).toMatchObject({ method: "POST", path, body: { "m.fully_read": "$a", "m.read.private": "$b" } });
        expect(JSON.stringify(last().body)).not.toMatch(/"m\.read"/);
        expect((await api.setReadMarkers(session, { roomId: ROOM, fullyRead: null, readPrivate: "$b" })).ok).toBe(true);
        expect(last().body).toEqual({ "m.read.private": "$b" });
    });

    it("refuses bad markers", async () => {
        const { session } = await setup();
        expect(await api.setReadMarkers(session, { roomId: ROOM, fullyRead: "a", readPrivate: null })).toMatchObject({ argument: "fullyRead" });
        expect(await api.setReadMarkers(session, { roomId: ROOM, fullyRead: null, readPrivate: "b" })).toMatchObject({ argument: "readPrivate" });
        expect(await api.setReadMarkers(session, { roomId: ROOM, fullyRead: null, readPrivate: null })).toMatchObject({ argument: "markers" });
        expect(await api.setReadMarkers(session, { roomId: "x", fullyRead: "$a", readPrivate: null })).toMatchObject({ argument: "roomId" });
    });

    it("writes m.direct to the session's own account data", async () => {
        const path = `${C}/v3/user/%40alice%3Ahs.example/account_data/m.direct`;
        const { session, hs, last } = await setup(["PUT", path, () => ({ json: {} })]);
        expect(await api.setDirectRooms(session, { [BOB]: [ROOM] })).toEqual({ ok: true, value: null });
        expect(last()).toMatchObject({ method: "PUT", path, body: { [BOB]: [ROOM] } });
        hs.on("PUT", path, () => ({ status: 500, json: {} }));
        expect(await api.setDirectRooms(session, {})).toMatchObject({ code: "server-error" });
    });

    it("refuses malformed m.direct content and a session not signed in", async () => {
        const { session } = await setup();
        expect(await api.setDirectRooms(session, { bob: [ROOM] })).toMatchObject({ argument: "content" });
        expect(await api.setDirectRooms(session, { [BOB]: ["room"] })).toMatchObject({ argument: "content" });
        expect(await api.setDirectRooms(session, { [BOB]: "x" as never })).toMatchObject({ argument: "content" });
        expect(await api.setDirectRooms(session, { [BOB]: Array(101).fill(ROOM) })).toMatchObject({ argument: "content" });
        expect(await api.setDirectRooms(notSignedIn(), {})).toMatchObject({ code: "not-signed-in" });
    });

    it("writes m.ignored_user_list to the session's own account data and refuses invalid inputs", async () => {
        const path = `${C}/v3/user/%40alice%3Ahs.example/account_data/m.ignored_user_list`;
        const { session, hs, last } = await setup(["PUT", path, () => ({ json: {} })]);
        expect(await api.setIgnoredUsers(session, [BOB])).toEqual({ ok: true, value: null });
        expect(last()).toMatchObject({ method: "PUT", path, body: { ignored_users: { [BOB]: {} } } });

        hs.on("PUT", path, () => ({ status: 500, json: {} }));
        expect(await api.setIgnoredUsers(session, [])).toMatchObject({ code: "server-error" });

        expect(await api.setIgnoredUsers(session, ["bob"])).toMatchObject({ argument: "userIds" });
        expect(await api.setIgnoredUsers(session, "bad" as never)).toMatchObject({ argument: "userIds" });
        expect(await api.setIgnoredUsers(session, Array(1001).fill(BOB))).toMatchObject({ argument: "userIds" });
        expect(await api.setIgnoredUsers(notSignedIn(), [])).toMatchObject({ code: "not-signed-in" });

        const throwingList = new Proxy([BOB], {
            get(target, key, receiver) {
                if (key === "0") throw new Error("boom");
                return Reflect.get(target, key, receiver);
            },
        });
        expect(await api.setIgnoredUsers(session, throwingList)).toMatchObject({ argument: "userIds" });
    });
});

describe("people and devices", () => {
    it("looks up a profile by exact user id", async () => {
        const path = `${C}/v3/profile/%40bob%3Aother.example`;
        const { session, hs, last } = await setup();
        hs.once("GET", path, () => ({ json: { displayname: "Bob", avatar_url: "mxc://x/y" } }));
        expect(await api.profile(session, { userId: "@bob:other.example" })).toEqual({ ok: true, value: { displayName: "Bob" } });
        expect(last()).toMatchObject({ method: "GET", path, body: null });
        hs.once("GET", path, () => ({ json: { displayname: "\u0007bell" } }));
        expect(await api.profile(session, { userId: "@bob:other.example" })).toEqual({ ok: true, value: { displayName: null } });
        hs.once("GET", path, () => ({ status: 404, json: { errcode: "M_NOT_FOUND" } }));
        expect(await api.profile(session, { userId: "@bob:other.example" })).toMatchObject({ code: "not-found" });
        expect(await api.profile(session, { userId: "@bob:bad host" })).toMatchObject({ argument: "userId" });
        expect(await api.profile(session, { userId: "@bob:host:99999" })).toMatchObject({ argument: "userId" });
    });

    it("lists the account's devices, skipping malformed entries", async () => {
        const path = `${C}/v3/devices`;
        const { session, hs, last } = await setup();
        hs.once("GET", path, () => ({
            json: {
                devices: [
                    { device_id: "A", display_name: "Web browser", last_seen_ts: 1700000000000, last_seen_ip: "1.2.3.4" },
                    { device_id: "B", display_name: null, last_seen_ts: 1e999 },
                    { device_id: "C\u0000" },
                    { display_name: "no id" },
                    "junk",
                ],
            },
        }));
        expect(await api.devices(session)).toEqual({
            ok: true,
            value: {
                devices: [
                    { deviceId: "A", displayName: "Web browser", lastSeenTs: 1700000000000 },
                    { deviceId: "B", displayName: null, lastSeenTs: null },
                ],
            },
        });
        expect(last()).toMatchObject({ method: "GET", path, body: null });
        hs.once("GET", path, () => ({ json: { devices: null } }));
        expect(await api.devices(session)).toMatchObject({ code: "bad-response" });
    });
});

describe("arguments are read once (a getter that changes between reads changes nothing)", () => {
    it("sync: since and filter as first read; a later 400 is judged by the since that was sent", async () => {
        const { session, hs } = await setup(["GET", `${C}/v3/sync`, () => ({ status: 400, json: { errcode: "M_UNKNOWN" } })]);
        const { object, reads } = shifting<api.SyncArgs>({ since: ["s1", null], filterId: ["f1", "f2"], timeoutMs: [0, 99_999], fullState: [false, true] });
        expect(await api.sync(session, object)).toMatchObject({ code: "since-refused" });
        expect(Object.fromEntries(hs.seen.at(-1)!.query)).toEqual({ timeout: "0", set_presence: "offline", since: "s1", filter: "f1" });
        expect(reads).toEqual({ since: 1, filterId: 1, timeoutMs: 1, fullState: 1 });
    });

    it("sendEncrypted: room, transaction id and content as first read", async () => {
        const path = `${C}/v3/rooms/${ROOM_PATH}/send/m.room.encrypted/t1`;
        const { session, hs } = await setup(["PUT", path, () => ({ json: { event_id: "$e" } })]);
        const { object, reads } = shifting<{ roomId: string; txnId: string; content: { ciphertext: string } }>({
            roomId: [ROOM, "!other:hs.example"],
            txnId: ["t1", "t2"],
            content: [{ ciphertext: "a" }, { ciphertext: "b" }],
        });
        expect((await api.sendEncrypted(session, object)).ok).toBe(true);
        expect(hs.seen.at(-1)!.path).toBe(path);
        expect(JSON.parse(hs.seen.at(-1)!.body!)).toEqual({ ciphertext: "a" });
        expect(reads).toEqual({ roomId: 1, txnId: 1, content: 1 });
    });

    it("members: the membership filter as first read, in the query and in the answer's filtering", async () => {
        const { session, hs } = await setup([
            "GET",
            `${C}/v3/rooms/${ROOM_PATH}/members`,
            () => ({
                json: {
                    chunk: [
                        { type: "m.room.member", state_key: BOB, content: { membership: "join" } },
                        { type: "m.room.member", state_key: USER, content: { membership: "invite" } },
                    ],
                },
            }),
        ]);
        const { object, reads } = shifting<{ roomId: string; membership: api.Membership }>({ roomId: [ROOM], membership: ["join", "invite"] });
        expect(await api.members(session, object)).toEqual({ ok: true, value: { members: [{ userId: BOB, membership: "join", displayName: null }] } });
        expect(hs.seen.at(-1)!.query.get("membership")).toBe("join");
        expect(reads.membership).toBe(1);
    });

    it("setDirectRooms: each list of rooms read once", async () => {
        const { session, hs } = await setup(["PUT", `${C}/v3/user/${encodeURIComponent(USER)}/account_data/m.direct`, () => ({ json: {} })]);
        let reads = 0;
        const rooms = new Proxy([ROOM], {
            get(target, key, receiver) {
                if (key === "0") reads += 1;
                return key === "0" && reads > 1 ? "not a room" : Reflect.get(target, key, receiver);
            },
        });
        expect((await api.setDirectRooms(session, { [BOB]: rooms })).ok).toBe(true);
        expect(JSON.parse(hs.seen.at(-1)!.body!)).toEqual({ [BOB]: [ROOM] });
        expect(reads).toBe(1);
    });

    it("setAgentGrant: agents array is read once", async () => {
        const { session, hs } = await setup(["PUT", `${C}/v3/rooms/${ROOM_PATH}/state/x.agent.grant/${encodeURIComponent(USER)}`, () => ({ json: { event_id: "$e" } })]);
        let reads = 0;
        const agents = new Proxy(["@a1:hs.example"], {
            get(target, key, receiver) {
                if (key === "0") reads += 1;
                return key === "0" && reads > 1 ? "not a user" : Reflect.get(target, key, receiver);
            },
        });
        expect((await api.setAgentGrant(session, { roomId: ROOM, agents })).ok).toBe(true);
        expect(JSON.parse(hs.seen.at(-1)!.body!)).toEqual({ v: 1, agents: ["@a1:hs.example"] });
        expect(reads).toBe(1);
    });

    it.each([
        ["sync", (s: MatrixSession, a: never) => api.sync(s, a)],
        ["createRoom", (s: MatrixSession, a: never) => api.createRoom(s, a)],
        ["invite", (s: MatrixSession, a: never) => api.invite(s, a)],
        ["join", (s: MatrixSession, a: never) => api.join(s, a)],
        ["leave", (s: MatrixSession, a: never) => api.leave(s, a)],
        ["forget", (s: MatrixSession, a: never) => api.forget(s, a)],
        ["sendEncrypted", (s: MatrixSession, a: never) => api.sendEncrypted(s, a)],
        ["messages", (s: MatrixSession, a: never) => api.messages(s, a)],
        ["members", (s: MatrixSession, a: never) => api.members(s, a)],
        ["roomEncryption", (s: MatrixSession, a: never) => api.roomEncryption(s, a)],
        ["setAgentGrant", (s: MatrixSession, a: never) => api.setAgentGrant(s, a)],
        ["setReadMarkers", (s: MatrixSession, a: never) => api.setReadMarkers(s, a)],
        ["profile", (s: MatrixSession, a: never) => api.profile(s, a)],
    ])("%s with arguments that cannot be read: invalid-argument, nothing sent", async (_, fn) => {
        const { session, hs } = await setup();
        const before = hs.seen.length;
        const args = Object.defineProperty({}, "x", { enumerable: true, get: () => { throw new Error("boom"); } });
        expect(await fn(session, args as never)).toMatchObject({ ok: false, code: "invalid-argument", argument: "args" });
        expect(hs.seen).toHaveLength(before);
    });

    it("arguments whose getter throws are refused (invalid-argument), nothing sent", async () => {
        const { session, hs } = await setup();
        const before = hs.seen.length;
        const args = Object.defineProperty({}, "roomId", { enumerable: true, get: () => { throw new Error("boom"); } });
        expect(await api.join(session, args as never)).toMatchObject({ ok: false, code: "invalid-argument", argument: "args" });
        const content = Object.defineProperty({}, BOB, { enumerable: true, get: () => { throw new Error("boom"); } });
        expect(await api.setDirectRooms(session, content as never)).toMatchObject({ ok: false, code: "invalid-argument", argument: "content" });
        expect(hs.seen).toHaveLength(before);
    });
});
