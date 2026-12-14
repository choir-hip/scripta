// @vitest-environment node
import { describe, expect, it } from "vitest";
import { checkHomeserverBase, type HomeserverBase } from "./baseUrl";
import { ENDPOINTS, endpointUrl, snapshotEndpoint, type Endpoint, type EndpointName } from "./endpoints";

const base = checkHomeserverBase("https://hs.example/m") as HomeserverBase;

/** One example of every endpoint the layer can build. */
const EXAMPLES: { readonly [N in EndpointName]: Extract<Endpoint, { name: N }> } = {
    versions: { name: "versions" },
    capabilities: { name: "capabilities" },
    login: { name: "login" },
    refresh: { name: "refresh" },
    logout: { name: "logout" },
    "keys-upload": { name: "keys-upload" },
    "keys-query": { name: "keys-query" },
    "keys-claim": { name: "keys-claim" },
    "send-to-device": { name: "send-to-device", eventType: "m.room.encrypted", txnId: "t1" },
    "signatures-upload": { name: "signatures-upload" },
    "device-signing-upload": { name: "device-signing-upload" },
    "room-send": { name: "room-send", roomId: "!r:hs.example", eventType: "m.room.encrypted", txnId: "t1" },
    sync: { name: "sync", query: { since: "s1" } },
    "filter-upload": { name: "filter-upload", userId: "@a:hs.example" },
    "create-room": { name: "create-room" },
    invite: { name: "invite", roomId: "!r:hs.example" },
    join: { name: "join", roomId: "!r:hs.example" },
    leave: { name: "leave", roomId: "!r:hs.example" },
    forget: { name: "forget", roomId: "!r:hs.example" },
    messages: { name: "messages", roomId: "!r:hs.example", query: { dir: "b" } },
    members: { name: "members", roomId: "!r:hs.example", query: {} },
    "room-encryption-state": { name: "room-encryption-state", roomId: "!r:hs.example" },
    "agent-grant-state": { name: "agent-grant-state", roomId: "!r:hs.example", stateKey: "@a:hs.example" },
    "read-markers": { name: "read-markers", roomId: "!r:hs.example" },
    "account-data-put": { name: "account-data-put", userId: "@a:hs.example", dataType: "m.direct" },
    profile: { name: "profile", userId: "@a:hs.example" },
    devices: { name: "devices" },
};

/** The allowlist: every URL this layer can request, method first. */
const ALLOWED = [
    "GET /m/_matrix/client/versions",
    "GET /m/_matrix/client/v3/capabilities",
    "POST /m/_matrix/client/v3/login",
    "POST /m/_matrix/client/v3/refresh",
    "POST /m/_matrix/client/v3/logout",
    "POST /m/_matrix/client/v3/keys/upload",
    "POST /m/_matrix/client/v3/keys/query",
    "POST /m/_matrix/client/v3/keys/claim",
    "PUT /m/_matrix/client/v3/sendToDevice/m.room.encrypted/t1",
    "POST /m/_matrix/client/v3/keys/signatures/upload",
    "POST /m/_matrix/client/v3/keys/device_signing/upload",
    "PUT /m/_matrix/client/v3/rooms/!r%3Ahs.example/send/m.room.encrypted/t1",
    "GET /m/_matrix/client/v3/sync?since=s1",
    "POST /m/_matrix/client/v3/user/%40a%3Ahs.example/filter",
    "POST /m/_matrix/client/v3/createRoom",
    "POST /m/_matrix/client/v3/rooms/!r%3Ahs.example/invite",
    "POST /m/_matrix/client/v3/join/!r%3Ahs.example",
    "POST /m/_matrix/client/v3/rooms/!r%3Ahs.example/leave",
    "POST /m/_matrix/client/v3/rooms/!r%3Ahs.example/forget",
    "GET /m/_matrix/client/v3/rooms/!r%3Ahs.example/messages?dir=b",
    "GET /m/_matrix/client/v3/rooms/!r%3Ahs.example/members",
    "GET /m/_matrix/client/v3/rooms/!r%3Ahs.example/state/m.room.encryption",
    "PUT /m/_matrix/client/v3/rooms/!r%3Ahs.example/state/x.agent.grant/%40a%3Ahs.example",
    "POST /m/_matrix/client/v3/rooms/!r%3Ahs.example/read_markers",
    "PUT /m/_matrix/client/v3/user/%40a%3Ahs.example/account_data/m.direct",
    "GET /m/_matrix/client/v3/profile/%40a%3Ahs.example",
    "GET /m/_matrix/client/v3/devices",
];

const FORBIDDEN = [
    /\/_matrix\/media\//,
    /\/v1\/media\//,
    /room_keys/,
    /dehydrated_device/,
    /publicRooms|directory/,
    /user_directory/,
    /\/register/,
    /\/password/,
    /3pid/,
    /presence/,
    /typing/,
    /keys\/changes/,
    /preview_url/,
    /\/receipt\//,
    /account_data\/(?!(?:m\.direct|m\.ignored_user_list)$)/,
    /\/state\/(?!m\.room\.encryption$|x\.agent\.grant\/%40[^/]+$)/,
    /\/_synapse\//,
    /\/admin/,
];

describe("the endpoint allowlist", () => {
    it("builds exactly the listed URLs and nothing outside them", () => {
        const built = Object.values(EXAMPLES).map((e) => {
            const url = new URL(endpointUrl(base, e));
            return `${ENDPOINTS[e.name].method} ${url.pathname}${url.search}`;
        });
        expect(built).toEqual(ALLOWED);
        for (const line of built) for (const pattern of FORBIDDEN) expect(line).not.toMatch(pattern);
        expect(Object.keys(ENDPOINTS).sort()).toEqual(Object.keys(EXAMPLES).sort());
    });

    it("cannot build an unlisted endpoint: a type error, and a throw at run time", () => {
        // @ts-expect-error -- key backup is not an endpoint
        const backup: Endpoint = { name: "room-keys" };
        expect(() => endpointUrl(base, backup)).toThrow(TypeError);
        expect(() => endpointUrl(base, { name: "media-upload" } as unknown as Endpoint)).toThrow(TypeError);
    });

    it("percent-encodes identifiers so they stay one segment", () => {
        const url = endpointUrl(base, { name: "room-send", roomId: "!a/../b?c#d:hs", eventType: "m.room.encrypted", txnId: "t%2F" });
        expect(new URL(url).pathname).toBe("/m/_matrix/client/v3/rooms/!a%2F..%2Fb%3Fc%23d%3Ahs/send/m.room.encrypted/t%252F");
        expect(new URL(url).search).toBe("");
    });

    it("builds room sends for encrypted events only: a type error, and a throw at run time", () => {
        // @ts-expect-error -- a plaintext room event cannot be named
        const plaintext: Endpoint = { name: "room-send", roomId: "!r:hs.example", eventType: "m.room.message", txnId: "t" };
        expect(() => endpointUrl(base, plaintext)).toThrow(TypeError);
    });

    it("pins agent-grant-state to x.agent.grant and strips extra fields", () => {
        const smuggled = { name: "agent-grant-state", roomId: "!r:hs.example", stateKey: "@a:hs.example", eventType: "m.room.power_levels" } as unknown as Endpoint;
        expect(new URL(endpointUrl(base, smuggled)).pathname).toBe("/m/_matrix/client/v3/rooms/!r%3Ahs.example/state/x.agent.grant/%40a%3Ahs.example");
        expect(snapshotEndpoint(smuggled)).toEqual({ name: "agent-grant-state", roomId: "!r:hs.example", stateKey: "@a:hs.example" });
    });

    it("percent-encodes agent-grant-state roomId and stateKey so neither traverses segments", () => {
        const url = new URL(endpointUrl(base, { name: "agent-grant-state", roomId: "!r/../state/m.room.power_levels:hs", stateKey: "@a/../b?c#d:hs" }));
        expect(url.pathname).toBe("/m/_matrix/client/v3/rooms/!r%2F..%2Fstate%2Fm.room.power_levels%3Ahs/state/x.agent.grant/%40a%2F..%2Fb%3Fc%23d%3Ahs");
        expect(url.search).toBe("");
        expect(url.hash).toBe("");
    });

    it.each(["", ".", "..", "alice", "@alice", "!r:hs.example", "$ev:hs.example", "@a:bad host", "@a:hs.example/../other", "@a:hs.example?x=1", "@a:hs.example#frag"])(
        "refuses invalid or non-user-ID agent-grant-state key %j",
        (stateKey) => {
            expect(() => endpointUrl(base, { name: "agent-grant-state", roomId: "!r:hs.example", stateKey })).toThrow(TypeError);
        },
    );

    it("enforces matching senderUserId and ALLOWED_ACCOUNT_DATA_TYPES on account-data-put", () => {
        const direct: Endpoint = { name: "account-data-put", userId: "@a:hs.example", dataType: "m.direct" };
        const ignored: Endpoint = { name: "account-data-put", userId: "@a:hs.example", dataType: "m.ignored_user_list" };
        expect(new URL(endpointUrl(base, direct, "@a:hs.example")).pathname).toBe(
            "/m/_matrix/client/v3/user/%40a%3Ahs.example/account_data/m.direct",
        );
        expect(new URL(endpointUrl(base, ignored, "@a:hs.example")).pathname).toBe(
            "/m/_matrix/client/v3/user/%40a%3Ahs.example/account_data/m.ignored_user_list",
        );
        expect(() => endpointUrl(base, direct, "@bob:hs.example")).toThrow(TypeError);
        expect(() => endpointUrl(base, { name: "account-data-put", userId: "@a:hs.example", dataType: "m.push_rules" as never })).toThrow(TypeError);
        expect(snapshotEndpoint({ name: "account-data-put", userId: "@a:hs.example", dataType: "m.push_rules" })).toBeNull();
        expect(snapshotEndpoint(ignored)).toEqual(ignored);
    });

    it("enforces matching senderUserId when provided for agent-grant-state", () => {
        const endpoint: Endpoint = { name: "agent-grant-state", roomId: "!r:hs.example", stateKey: "@a:hs.example" };
        expect(new URL(endpointUrl(base, endpoint, "@a:hs.example")).pathname).toBe(
            "/m/_matrix/client/v3/rooms/!r%3Ahs.example/state/x.agent.grant/%40a%3Ahs.example",
        );
        expect(() => endpointUrl(base, endpoint, "@bob:hs.example")).toThrow(TypeError);
        expect(() => endpointUrl(base, endpoint, "")).toThrow(TypeError);
    });

    it("encodes query values so a token cannot add or change a parameter", () => {
        const since = "s1&filter=evil#x+y z=%";
        const url = new URL(endpointUrl(base, { name: "sync", query: { since, timeout: "0" } }));
        expect([...url.searchParams.keys()]).toEqual(["since", "timeout"]);
        expect(url.searchParams.get("since")).toBe(since);
        expect(url.hash).toBe("");
    });

    it.each(["", ".", ".."])("refuses %j as a path segment", (segment) => {
        expect(() => endpointUrl(base, { name: "send-to-device", eventType: segment, txnId: "t" })).toThrow(TypeError);
    });

    it("refuses an identifier with a lone surrogate", () => {
        expect(() => endpointUrl(base, { name: "profile", userId: "@\uD800:hs" })).toThrow();
    });

    it("refuses a URL the parser would rewrite", () => {
        // Only reachable with a base that skipped the check.
        expect(() => endpointUrl("https://HS.example" as HomeserverBase, { name: "devices" })).toThrow(TypeError);
    });
});
