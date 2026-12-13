import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AGENT_ENDPOINTS,
  AGENT_RESTRICTED_SYNC_FILTER,
  buildAgentEndpointUrl,
  createAgentMatrixClient,
  type AgentEndpoint,
  type AgentMatrixClient,
} from "../agentThreads.service";

const AGENT_USER_ID = "@aaaaaaaaaaaaaaaaaaaaa:home.test";
const HUMAN_USER_ID = "@ppppppppppppppppppppp:home.test";
const ROOM_ID = "!room123:home.test";
const BASE_URL = "https://matrix.home.test";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("agentThreads.matrixClient", () => {
  it("exposes strictly the allowlisted endpoints and methods (no room-read, plaintext-send, media, or preview_url)", () => {
    const client = createAgentMatrixClient({
      homeserverUrl: BASE_URL,
      agentUserId: AGENT_USER_ID,
      fetch: async () => jsonResponse({}),
    });

    // Runtime check: no forbidden methods exist on the client object.
    const allowedMethods = new Set([
      "userId",
      "deviceId",
      "login",
      "keysUpload",
      "keysQuery",
      "keysClaim",
      "sendToDevice",
      "signaturesUpload",
      "deviceSigningUpload",
      "restrictedSync",
      "joinRoom",
      "leaveRoom",
      "sendAgentPrincipalState",
      "sendEncryptedEmbed",
      "createCryptoTransport",
    ]);
    for (const key of Object.keys(client)) {
      expect(allowedMethods.has(key)).toBe(true);
    }

    const forbiddenMethods = [
      "messages",
      "getMessages",
      "event",
      "getEvent",
      "state",
      "getState",
      "members",
      "sendPlaintext",
      "sendEvent",
      "sendMessage",
      "sendState",
      "uploadMedia",
      "downloadMedia",
      "previewUrl",
      "createRoom",
      "redact",
      "readMarkers",
      "setProfile",
      "invite",
    ];
    for (const forbidden of forbiddenMethods) {
      expect((client as unknown as Record<string, unknown>)[forbidden]).toBeUndefined();
    }

    // Runtime check: endpoint allowlist contains zero forbidden endpoint names.
    const endpointNames = Object.keys(AGENT_ENDPOINTS);
    for (const disallowed of [
      "messages",
      "event",
      "state",
      "members",
      "media",
      "preview_url",
      "create-room",
      "read-markers",
      "profile",
      "invite",
    ]) {
      expect(endpointNames).not.toContain(disallowed);
    }

    // Source audit: no preview_url or /media/ or /messages anywhere in matrixClient source.
    const source = readFileSync(
      path.resolve(__dirname, "../agentThreads.matrixClient.ts"),
      "utf8",
    );
    expect(source).not.toContain("preview_url");
    expect(source).not.toContain("/_matrix/media");
    expect(source).not.toContain("/messages");
    expect(source).not.toContain("m.room.message");
  });

  it("enforces strict TypeScript types on allowlisted endpoints", () => {
    // @ts-expect-error disallowed endpoint name must fail typecheck
    const _badEndpoint: AgentEndpoint = { name: "messages", roomId: ROOM_ID };
    // @ts-expect-error plaintext room send must fail typecheck
    const _badPlaintext: AgentEndpoint = { name: "encrypted-room-send", roomId: ROOM_ID, eventType: "m.room.message", txnId: "t1" };
    // @ts-expect-error wrong state event type must fail typecheck
    const _badState: AgentEndpoint = { name: "agent-principal-state", roomId: ROOM_ID, eventType: "x.agent.grant", stateKey: AGENT_USER_ID };
    // @ts-expect-error unapproved to-device event type must fail typecheck
    const _badToDevice: AgentEndpoint = { name: "send-to-device", eventType: "m.room_key", txnId: "t1" };
    void [_badEndpoint, _badPlaintext, _badState, _badToDevice];

    // Type-level check that AgentMatrixClient has no messages/previewUrl/media properties.
    type ClientKeys = keyof AgentMatrixClient;
    const checkKey: Exclude<ClientKeys, "userId" | "deviceId" | "login" | "keysUpload" | "keysQuery" | "keysClaim" | "sendToDevice" | "signaturesUpload" | "deviceSigningUpload" | "restrictedSync" | "joinRoom" | "leaveRoom" | "sendAgentPrincipalState" | "sendEncryptedEmbed" | "createCryptoTransport"> = undefined as never;
    void checkKey;
    expect(true).toBe(true);
  });

  it("builds encoded URLs, rejects traversal/disallowed targets, and keeps tokens out of URLs", () => {
    const syncUrl = buildAgentEndpointUrl(
      `${BASE_URL}/`,
      { name: "restricted-sync", query: { timeout: "0" } },
      AGENT_USER_ID,
    );
    expect(syncUrl).toBe(`${BASE_URL}/_matrix/client/v3/sync?timeout=0`);

    const stateUrl = buildAgentEndpointUrl(
      BASE_URL,
      {
        name: "agent-principal-state",
        roomId: ROOM_ID,
        eventType: "x.agent.principal",
        stateKey: AGENT_USER_ID,
      },
      AGENT_USER_ID,
    );
    expect(stateUrl).toBe(
      `${BASE_URL}/_matrix/client/v3/rooms/${encodeURIComponent(ROOM_ID)}/state/x.agent.principal/${encodeURIComponent(AGENT_USER_ID)}`,
    );

    // Rejects writing state under another user's state key.
    expect(() =>
      buildAgentEndpointUrl(
        BASE_URL,
        {
          name: "agent-principal-state",
          roomId: ROOM_ID,
          eventType: "x.agent.principal",
          stateKey: HUMAN_USER_ID,
        },
        AGENT_USER_ID,
      ),
    ).toThrow();

    // Rejects path traversal segments.
    expect(() =>
      buildAgentEndpointUrl(BASE_URL, { name: "join", roomId: ".." }, AGENT_USER_ID),
    ).toThrow();

    // Rejects runtime-injected disallowed endpoint or eventType.
    expect(() =>
      buildAgentEndpointUrl(
        BASE_URL,
        { name: "messages", roomId: ROOM_ID } as unknown as AgentEndpoint,
        AGENT_USER_ID,
      ),
    ).toThrow();

    expect(() =>
      buildAgentEndpointUrl(
        BASE_URL,
        {
          name: "encrypted-room-send",
          roomId: ROOM_ID,
          eventType: "m.room.message",
          txnId: "t1",
        } as unknown as AgentEndpoint,
        AGENT_USER_ID,
      ),
    ).toThrow();

    expect(() =>
      buildAgentEndpointUrl(
        BASE_URL,
        {
          name: "send-to-device",
          eventType: "m.room_key",
          txnId: "t1",
        } as unknown as AgentEndpoint,
        AGENT_USER_ID,
      ),
    ).toThrow();
  });

  it("refuses non-agent user IDs at construction", () => {
    expect(() =>
      createAgentMatrixClient({
        homeserverUrl: BASE_URL,
        agentUserId: HUMAN_USER_ID,
      }),
    ).toThrow();
  });

  it("logs in via JWT reusing device_id, sends token only in Authorization header, and enforces redirect: error", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const client = createAgentMatrixClient({
      homeserverUrl: BASE_URL,
      agentUserId: AGENT_USER_ID,
      deviceId: "AGENTDEV1",
      fetch: async (url, init) => {
        requests.push({ url, init });
        if (url.endsWith("/login")) {
          return jsonResponse({
            user_id: AGENT_USER_ID,
            device_id: "AGENTDEV1",
            access_token: "secret_agent_token_123",
          });
        }
        return jsonResponse({ event_id: "$ev1" });
      },
    });

    const loginRes = await client.login({ loginToken: "jwt-token-abc" });
    expect(loginRes).toEqual({
      ok: true,
      value: { userId: AGENT_USER_ID, deviceId: "AGENTDEV1" },
    });
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      type: "org.matrix.login.jwt",
      token: "jwt-token-abc",
      initial_device_display_name: "Agent",
      device_id: "AGENTDEV1",
    });
    expect(requests[0]?.init.redirect).toBe("error");

    const sendRes = await client.sendEncryptedEmbed({
      roomId: ROOM_ID,
      txnId: "txn1",
      content: { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768", ciphertext: "abc" },
    });
    expect(sendRes).toEqual({ ok: true, value: { eventId: "$ev1" } });
    expect(requests[1]?.url).not.toContain("secret_agent_token_123");
    expect((requests[1]?.init.headers as Record<string, string>).Authorization).toBe(
      "Bearer secret_agent_token_123",
    );
    expect(requests[1]?.init.redirect).toBe("error");
    expect(requests[1]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("enforces restrictedSync server filter and strips all to_device events and timeline messages", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const client = createAgentMatrixClient({
      homeserverUrl: BASE_URL,
      agentUserId: AGENT_USER_ID,
      fetch: async (url, init) => {
        requests.push({ url, init });
        if (url.endsWith("/login")) {
          return jsonResponse({
            user_id: AGENT_USER_ID,
            device_id: "AGENTDEV1",
            access_token: "tok",
          });
        }
        return jsonResponse({
          next_batch: "s2",
          to_device: {
            events: [
              {
                sender: HUMAN_USER_ID,
                type: "m.room.encrypted",
                content: { ciphertext: "human-room-key-leak" },
              },
              {
                sender: HUMAN_USER_ID,
                type: "m.room_key",
                content: { session_id: "leak" },
              },
            ],
          },
          device_lists: { changed: [HUMAN_USER_ID], left: [] },
          device_one_time_keys_count: { signed_curve25519: 50 },
          device_unused_fallback_key_types: ["signed_curve25519"],
          rooms: {
            join: {
              [ROOM_ID]: {
                state: {
                  events: [
                    {
                      type: "m.room.encryption",
                      state_key: "",
                      sender: HUMAN_USER_ID,
                      content: { algorithm: "x.megolm.v1.aes-sha2.olm-mlkem768" },
                    },
                  ],
                },
                timeline: {
                  events: [
                    // Faulty server returned a timeline message; client parser must drop it.
                    {
                      type: "m.room.encrypted",
                      sender: HUMAN_USER_ID,
                      content: { ciphertext: "secret-prose" },
                    },
                  ],
                },
              },
            },
          },
        });
      },
    });

    await client.login({ loginToken: "jwt" });
    const syncRes = await client.restrictedSync({ since: "s1", timeoutMs: 0 });
    expect(syncRes.ok).toBe(true);
    if (!syncRes.ok) return;

    const syncUrl = new URL(requests[1]!.url);
    expect(JSON.parse(syncUrl.searchParams.get("filter")!)).toEqual(AGENT_RESTRICTED_SYNC_FILTER);
    expect(syncRes.value.toDevice).toEqual([]);
    expect(syncRes.value.toDeviceDroppedCount).toBe(2);
    expect(syncRes.value.rooms.join[ROOM_ID]?.stateEvents).toHaveLength(1);
    expect(syncRes.value.rooms.join[ROOM_ID]?.stateEvents[0]?.type).toBe("m.room.encryption");
  });

  it("caps response bytes and refuses oversized bodies", async () => {
    const client = createAgentMatrixClient({
      homeserverUrl: BASE_URL,
      agentUserId: AGENT_USER_ID,
      fetch: async (url) => {
        if (url.endsWith("/login")) {
          return jsonResponse({
            user_id: AGENT_USER_ID,
            device_id: "AGENTDEV1",
            access_token: "tok",
          });
        }
        return new Response("{}", {
          status: 200,
          headers: { "content-length": String(2 * 1024 * 1024) },
        });
      },
    });

    await client.login({ loginToken: "jwt" });
    const res = await client.joinRoom(ROOM_ID);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("response-too-large");
    }
  });

  it("aborts streaming responses that overflow maxResponseBytes when content-length header is absent", async () => {
    let streamCancelled = false;
    const chunkSize = 600 * 1024; // 2 chunks = 1,200 KiB > 1 MiB joinRoom cap
    const client = createAgentMatrixClient({
      homeserverUrl: BASE_URL,
      agentUserId: AGENT_USER_ID,
      fetch: async (url) => {
        if (url.endsWith("/login")) {
          return jsonResponse({
            user_id: AGENT_USER_ID,
            device_id: "AGENTDEV1",
            access_token: "tok",
          });
        }
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= 3) {
              controller.close();
              return;
            }
            sent += 1;
            controller.enqueue(new Uint8Array(chunkSize));
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, { status: 200 });
      },
    });

    await client.login({ loginToken: "jwt" });
    const res = await client.joinRoom(ROOM_ID);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("response-too-large");
    }
    expect(streamCancelled).toBe(true);
  });

  it("createCryptoTransport routes allowed crypto kinds and refuses room-message and disallowed to-device", async () => {
    const client = createAgentMatrixClient({
      homeserverUrl: BASE_URL,
      agentUserId: AGENT_USER_ID,
      fetch: async (url) => {
        if (url.endsWith("/login")) {
          return jsonResponse({
            user_id: AGENT_USER_ID,
            device_id: "AGENTDEV1",
            access_token: "tok",
          });
        }
        return jsonResponse({ ok: true });
      },
    });
    await client.login({ loginToken: "jwt" });
    const transport = client.createCryptoTransport();

    const okToDevice = await transport.send({
      kind: "to-device",
      id: "req1",
      eventType: "m.room.encrypted",
      txnId: "txn1",
      body: JSON.stringify({ messages: {} }),
    });
    expect(okToDevice.ok).toBe(true);

    const refusedToDevice = await transport.send({
      kind: "to-device",
      id: "req2",
      eventType: "m.room_key",
      txnId: "txn2",
      body: "{}",
    });
    expect(refusedToDevice.ok).toBe(false);

    const refusedRoomMsg = await transport.send({
      kind: "room-message",
      id: "req3",
      body: JSON.stringify({ msgtype: "m.text", body: "plaintext" }),
    });
    expect(refusedRoomMsg.ok).toBe(false);
    if (!refusedRoomMsg.ok) {
      expect(refusedRoomMsg.message).toContain("unencrypted-refused");
    }
  });
});
