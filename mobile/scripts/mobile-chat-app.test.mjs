import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ARTIFACT_EMBED_EVENT_TYPE,
  HYBRID_ROOM_ALGORITHM,
  MobileChatClient,
  buildEventIdOnlyPusher,
  classifyRoomEvent,
  isAgentUserId,
  isPersonUserId,
  validateArtifactEmbed,
} from "../www/mobile-chat-core.mjs";

const SELF_ID = "@paaaaaaaaaaaaaaaaaaaa:org.example";
const PEER_ID = "@pbbbbbbbbbbbbbbbbbbbb:org.example";
const FED_ID = "@pcccccccccccccccccccc:client.example";
const AGENT_ID = "@aaaaaaaaaaaaaaaaaaaaa:org.example";

function makeMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };
}

function makeMockCryptoPlugin() {
  const calls = [];
  let pendingOutgoing = [
    { id: "req-upload-1", kind: "keys-upload", body: { device_keys: {} } },
  ];
  const plugin = {
    calls,
    async open(args) {
      calls.push(["open", args]);
      return { ok: true };
    },
    async bootstrapCrossSigning(args) {
      calls.push(["bootstrapCrossSigning", args]);
      return { ok: true };
    },
    async outgoingRequests() {
      calls.push(["outgoingRequests"]);
      const out = pendingOutgoing;
      pendingOutgoing = [];
      return out;
    },
    async markRequestAsSent(args) {
      calls.push(["markRequestAsSent", args]);
      return { ok: true };
    },
    async receiveSyncChanges(args) {
      calls.push(["receiveSyncChanges", args]);
      return { ok: true };
    },
    async setRoomEncryption(args) {
      calls.push(["setRoomEncryption", args]);
      return { ok: true };
    },
    async shareRoomKey(args) {
      calls.push(["shareRoomKey", args]);
      pendingOutgoing.push({
        id: "req-todevice-1",
        kind: "to-device",
        eventType: "m.room.encrypted",
        txnId: "td1",
        body: { messages: {} },
      });
      return { ok: true };
    },
    async encryptRoomEvent(args) {
      calls.push(["encryptRoomEvent", args]);
      return {
        algorithm: HYBRID_ROOM_ALGORITHM,
        ciphertext: Buffer.from(
          JSON.stringify({ type: args.type, content: args.content }),
        ).toString("base64"),
      };
    },
    async decryptRoomEvent({ event }) {
      calls.push(["decryptRoomEvent", event.event_id]);
      if (event.content?.simulateError) {
        const err = new Error("identity changed");
        err.code = event.content.simulateError;
        throw err;
      }
      const decoded = JSON.parse(
        Buffer.from(event.content.ciphertext, "base64").toString("utf8"),
      );
      return {
        sender: event.sender,
        type: decoded.type,
        content: decoded.content,
        trust: "verified",
      };
    },
    async close() {
      calls.push(["close"]);
      return { ok: true };
    },
    async destroyStore(args) {
      calls.push(["destroyStore", args]);
      return { ok: true };
    },
  };
  return plugin;
}

function makeMockFetch(handlers) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ method, url, headers: init.headers || {}, body });
    for (const [pattern, handler] of handlers) {
      if (
        (typeof pattern === "string" && url === pattern) ||
        (pattern instanceof RegExp && pattern.test(`${method} ${url}`))
      ) {
        const res = await handler({ method, url, headers: init.headers || {}, body });
        const status = res.status ?? 200;
        return {
          ok: status >= 200 && status < 300,
          status,
          json: async () => res.json ?? null,
        };
      }
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  fetchImpl.requests = requests;
  return fetchImpl;
}

test("person vs agent Matrix ID detection and closed-schema artifact embed validation", () => {
  assert.equal(isPersonUserId(SELF_ID), true);
  assert.equal(isAgentUserId(SELF_ID), false);
  assert.equal(isAgentUserId(AGENT_ID), true);
  assert.equal(isPersonUserId(AGENT_ID), false);

  const validEmbed = {
    v: 1,
    kind: "document",
    url: "https://artifacts.partner.example/brief-v2.pdf",
    title: "Closing Checklist",
    mime_type: "application/pdf",
    version: { n: 2, living: false },
    access: "gated",
    size_bytes: 12345,
    agent_attribution: {
      principal: AGENT_ID,
      on_behalf_of: PEER_ID,
      runtime: "private-agent",
    },
  };
  assert.equal(
    validateArtifactEmbed(validEmbed, { sender: AGENT_ID, ownOrigin: "https://org.example" }).ok,
    true,
  );
  // Rejects own-origin URL
  assert.deepEqual(
    validateArtifactEmbed(
      { ...validEmbed, url: "https://org.example/brief.pdf" },
      { sender: AGENT_ID, ownOrigin: "https://org.example" },
    ),
    { ok: false, reason: "own-origin-url" },
  );
  // Rejects principal mismatch
  assert.deepEqual(
    validateArtifactEmbed(validEmbed, { sender: "@a22222222222222222222:org.example" }),
    { ok: false, reason: "principal-mismatch" },
  );

  // Agent chat prose MUST fail closed with zero body leaked
  const refusedProse = classifyRoomEvent({
    sender: AGENT_ID,
    type: "m.room.message",
    content: { msgtype: "m.text", body: "secret agent prose" },
    trust: "verified",
  });
  assert.deepEqual(refusedProse, { kind: "agent-refused", reason: "wrong-type" });
  assert.equal(JSON.stringify(refusedProse).includes("secret agent prose"), false);

  // Human claiming agent attribution MUST fail closed
  assert.deepEqual(
    classifyRoomEvent({
      sender: PEER_ID,
      type: "m.room.message",
      content: { msgtype: "m.notice", body: "fake agent" },
      trust: "verified",
    }),
    { kind: "agent-refused", reason: "claims-agent" },
  );
});

test("end-to-end mobile chat lifecycle: MFA login, native crypto, discovery, E2EE DM/group, embeds, safety, sign-out", async () => {
  const storage = makeMemoryStorage();
  const plugin = makeMockCryptoPlugin();

  const validEmbed = {
    v: 1,
    kind: "document",
    url: "https://artifacts.partner.example/memo.pdf",
    title: "Draft Memo",
    mime_type: "application/pdf",
    version: { n: 1, living: true },
    access: "open",
    size_bytes: 2048,
    agent_attribution: {
      principal: AGENT_ID,
      on_behalf_of: PEER_ID,
      runtime: "private-agent",
    },
  };

  let syncCount = 0;
  const fetchImpl = makeMockFetch([
    [
      /^POST https:\/\/org\.example\/auth\/mobile\/login$/,
      () => ({
        json: {
          user: { id: "u1", email: "alice@org.example" },
          session: { access_token: "aal1-tok", refresh_token: "ref-1", expires_at: 2000000000 },
          mfa: {
            required: true,
            factors: [{ id: "f-totp-1", friendly_name: "Auth", factor_type: "totp" }],
          },
        },
      }),
    ],
    [
      /^POST https:\/\/org\.example\/auth\/mobile\/mfa\/verify$/,
      ({ headers, body }) => {
        assert.equal(headers.Authorization, "Bearer aal1-tok");
        assert.equal(body.code, "654321");
        return {
          json: {
            user: { id: "u1", email: "alice@org.example" },
            session: { access_token: "aal2-tok", refresh_token: "ref-2", expires_at: 2000003600 },
          },
        };
      },
    ],
    [
      /^GET https:\/\/org\.example\/safety\/terms$/,
      () => ({ json: { accepted: false, currentVersion: "2026-12" } }),
    ],
    [
      /^POST https:\/\/org\.example\/safety\/terms\/accept$/,
      () => ({ json: { accepted: true, currentVersion: "2026-12" } }),
    ],
    [
      /^GET https:\/\/org\.example\/orgs$/,
      () => ({ json: [{ id: "11111111-1111-4111-8111-111111111111", name: "Acme Law" }] }),
    ],
    [
      /^GET https:\/\/org\.example\/safety\/blocks$/,
      () => ({ json: { blocks: [] } }),
    ],
    [
      /^POST https:\/\/org\.example\/matrix\/session$/,
      () => ({
        json: {
          homeserver_base_url: "https://matrix.org.example",
          server_name: "org.example",
          user_id: SELF_ID,
          login_token: "jwt-login-1",
          expires_in: 60,
        },
      }),
    ],
    [
      /^POST https:\/\/matrix\.org\.example\/_matrix\/client\/v3\/login$/,
      ({ body }) => {
        assert.equal(body.type, "org.matrix.login.jwt");
        assert.equal(body.token, "jwt-login-1");
        return {
          json: {
            user_id: SELF_ID,
            device_id: "MOBDEV1",
            access_token: "mx-token-1",
          },
        };
      },
    ],
    [
      /^POST https:\/\/matrix\.org\.example\/_matrix\/client\/v3\/keys\/upload$/,
      () => ({ json: { one_time_key_counts: { signed_curve25519: 50 } } }),
    ],
    [
      /^PUT https:\/\/matrix\.org\.example\/_matrix\/client\/v3\/sendToDevice\//,
      () => ({ json: {} }),
    ],
    [
      /^POST https:\/\/org\.example\/matrix\/contacts\/resolve$/,
      () => ({ json: { contacts: [{ display_name: "Bob", user_id: PEER_ID }], next_cursor: null } }),
    ],
    [
      /^GET https:\/\/matrix\.org\.example\/_matrix\/client\/v3\/profile\//,
      () => ({ json: { displayname: "Carol (Partner)" } }),
    ],
    [
      /^POST https:\/\/matrix\.org\.example\/_matrix\/client\/v3\/createRoom$/,
      ({ body }) => {
        assert.equal(body.initial_state[0].content.algorithm, HYBRID_ROOM_ALGORITHM);
        return { json: { room_id: "!room1:org.example" } };
      },
    ],
    [
      /^PUT https:\/\/matrix\.org\.example\/_matrix\/client\/v3\/rooms\/!room1%3Aorg\.example\/send\/m\.room\.encrypted\//,
      ({ body }) => {
        assert.equal(body.algorithm, HYBRID_ROOM_ALGORITHM);
        return { json: { event_id: "$sent1" } };
      },
    ],
    [
      /^GET https:\/\/matrix\.org\.example\/_matrix\/client\/v3\/sync/,
      () => {
        syncCount += 1;
        if (syncCount === 1) {
          return {
            json: {
              next_batch: "b1",
              rooms: {
                invite: {
                  "!inv1:org.example": {
                    invite_state: {
                      events: [
                        { type: "m.room.name", content: { name: "Deal Room" } },
                        {
                          type: "m.room.member",
                          state_key: SELF_ID,
                          sender: PEER_ID,
                          content: { membership: "invite" },
                        },
                      ],
                    },
                  },
                },
                join: {
                  "!room1:org.example": {
                    state: {
                      events: [
                        { type: "m.room.encryption", content: { algorithm: HYBRID_ROOM_ALGORITHM } },
                        { type: "m.room.member", state_key: SELF_ID, content: { membership: "join" } },
                        { type: "m.room.member", state_key: PEER_ID, content: { membership: "join" } },
                        { type: "m.room.member", state_key: AGENT_ID, content: { membership: "join" } },
                      ],
                    },
                    timeline: {
                      events: [
                        {
                          event_id: "$ev_human",
                          type: "m.room.encrypted",
                          sender: PEER_ID,
                          origin_server_ts: 1700000001,
                          content: {
                            algorithm: HYBRID_ROOM_ALGORITHM,
                            ciphertext: Buffer.from(
                              JSON.stringify({
                                type: "m.room.message",
                                content: { msgtype: "m.text", body: "Hello from Bob" },
                              }),
                            ).toString("base64"),
                          },
                        },
                        {
                          event_id: "$ev_agent_embed",
                          type: "m.room.encrypted",
                          sender: AGENT_ID,
                          origin_server_ts: 1700000002,
                          content: {
                            algorithm: HYBRID_ROOM_ALGORITHM,
                            ciphertext: Buffer.from(
                              JSON.stringify({
                                type: ARTIFACT_EMBED_EVENT_TYPE,
                                content: validEmbed,
                              }),
                            ).toString("base64"),
                          },
                        },
                        {
                          event_id: "$ev_agent_prose",
                          type: "m.room.encrypted",
                          sender: AGENT_ID,
                          origin_server_ts: 1700000003,
                          content: {
                            algorithm: HYBRID_ROOM_ALGORITHM,
                            ciphertext: Buffer.from(
                              JSON.stringify({
                                type: "m.room.message",
                                content: { msgtype: "m.text", body: "forbidden agent chat" },
                              }),
                            ).toString("base64"),
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          };
        }
        return { json: { next_batch: "b2", rooms: { join: {}, invite: {} } } };
      },
    ],
    [
      /^POST https:\/\/matrix\.org\.example\/_matrix\/client\/v3\/join\/!inv1%3Aorg\.example$/,
      () => ({ json: { room_id: "!inv1:org.example" } }),
    ],
    [
      /^POST https:\/\/org\.example\/safety\/reports$/,
      () => ({ status: 201, json: { report: { id: "rep-1" } } }),
    ],
    [
      /^POST https:\/\/org\.example\/safety\/blocks$/,
      () => ({ status: 201, json: { block: { id: "blk-1", block_kind: "user", target: PEER_ID } } }),
    ],
    [
      /^PUT https:\/\/matrix\.org\.example\/_matrix\/client\/v3\/user\/.*\/account_data\/m\.ignored_user_list$/,
      () => ({ json: {} }),
    ],
    [
      /^POST https:\/\/matrix\.org\.example\/_matrix\/client\/v3\/pushers\/set$/,
      ({ body }) => {
        assert.equal(body.data.format, "event_id_only");
        return { json: {} };
      },
    ],
    [
      /^POST https:\/\/matrix\.org\.example\/_matrix\/client\/v3\/logout$/,
      () => ({ json: {} }),
    ],
    [
      /^POST https:\/\/org\.example\/auth\/mobile\/logout$/,
      () => ({ status: 204 }),
    ],
  ]);

  const client = new MobileChatClient({
    fetchImpl,
    storage,
    preferences: null,
    cryptoPlugin: plugin,
  });

  await client.setServerUrl("https://org.example/");
  const loginRes = await client.login("alice@org.example", "correct horse battery");
  assert.equal(loginRes.mfaRequired, true);
  await client.verifyMfa("f-totp-1", "654321");

  const terms = await client.loadTermsStatus();
  assert.equal(terms.accepted, false);
  await client.acceptTerms("2026-12");

  const orgs = await client.loadOrganizations();
  assert.equal(orgs.length, 1);

  await client.connectChat();
  assert.equal(
    plugin.calls.some(([name, args]) => name === "bootstrapCrossSigning" && args.reset === false),
    true,
  );

  // Colleague search + federated lookup (rejecting agent ID)
  const colleagues = await client.searchColleagues(orgs[0].id, "bob");
  assert.equal(colleagues[0].user_id, PEER_ID);
  const fed = await client.lookupFederatedUser(FED_ID);
  assert.equal(fed.display_name, "Carol (Partner)");
  await assert.rejects(() => client.lookupFederatedUser(AGENT_ID), /Agents cannot be invited/);

  // Create encrypted room + sync + verify events
  const roomId = await client.createRoom({ isDirect: false, name: "Matter Alpha", members: [PEER_ID, FED_ID] });
  assert.equal(roomId, "!room1:org.example");

  await client.syncOnce();
  const snap = client.snapshot();
  assert.equal(snap.invites.length, 1);
  assert.equal(snap.invites[0].roomId, "!inv1:org.example");

  const room = snap.rooms.find((r) => r.roomId === "!room1:org.example");
  assert.equal(room.events.length, 3);
  assert.deepEqual(room.events[0].state, { kind: "text", body: "Hello from Bob" });
  assert.equal(room.events[1].state.kind, "embed");
  assert.equal(room.events[1].state.embed.title, "Draft Memo");
  assert.deepEqual(room.events[2].state, { kind: "agent-refused", reason: "wrong-type" });

  // Send message: shareRoomKey MUST exclude AGENT_ID
  await client.sendMessage(roomId, "Hi team");
  const shareCall = plugin.calls.find(([name]) => name === "shareRoomKey");
  assert.ok(shareCall);
  assert.equal(shareCall[1].members.includes(AGENT_ID), false);
  assert.equal(shareCall[1].members.includes(PEER_ID), true);

  // Accept invite
  await client.acceptInvite("!inv1:org.example");
  assert.equal(client.snapshot().invites.length, 0);

  // Safety report & block
  await client.reportMessage({
    roomId,
    eventId: "$ev_human",
    reportedMatrixUserId: PEER_ID,
    reason: "abuse",
  });
  await client.blockUser(PEER_ID);
  // Blocked user's messages are hidden immediately
  assert.equal(
    client.snapshot().rooms.find((r) => r.roomId === roomId).events.some((e) => e.sender === PEER_ID),
    false,
  );

  // Content-free push registration
  const pusher = await client.registerPushPusher({
    gatewayUrl: "https://org.example",
    appId: "news.choir.scripta.ios",
    pushkey: "apns-tok-1",
  });
  assert.equal(pusher.data.format, "event_id_only");
  assert.deepEqual(
    buildEventIdOnlyPusher({
      gatewayUrl: "https://org.example",
      appId: "news.choir.scripta.ios",
      pushkey: "apns-tok-1",
    }),
    pusher,
  );

  // Sign out destroys local crypto store and clears persisted session
  await client.signOut();
  assert.equal(plugin.calls.some(([name]) => name === "destroyStore"), true);
  assert.equal(storage.map.size, 0);
});

test("MobileChatClient fails closed when native ChatCrypto plugin is unavailable", async () => {
  const client = new MobileChatClient({
    globalObj: {},
    storage: makeMemoryStorage(),
    preferences: null,
  });
  await client.setServerUrl("https://org.example");
  await assert.rejects(() => client.connectChat(), /Native chat cryptography is unavailable/);
});
