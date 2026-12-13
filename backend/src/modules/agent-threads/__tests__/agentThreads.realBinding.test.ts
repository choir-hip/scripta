import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "../../../lib/db";
import {
  ARTIFACT_EMBED_EVENT_TYPE,
  HYBRID_ROOM_ALGORITHM,
  createAgentGateway,
  createAgentMatrixClient,
  type AgentCryptoPort,
  type AgentPrincipalRow,
  type AgentThreadGrantRow,
  type LeaseConnection,
  type LeasePool,
} from "../agentThreads.service";

const REPO_ROOT = path.resolve(__dirname, "../../../../..");
const BINDING_PATH = path.join(REPO_ROOT, "packages/chat-crypto/release/binding/node.mjs");
const WASM_CRYPTO_PATH = path.join(REPO_ROOT, "packages/chat-crypto/release/js/wasm/index.js");
const HOMESERVER_PATH = path.join(REPO_ROOT, "packages/matrix-crypto/test-support/homeserver.mjs");

const HAS_RELEASE_BINDING =
  existsSync(BINDING_PATH) && existsSync(WASM_CRYPTO_PATH) && existsSync(HOMESERVER_PATH);

const OWNER_USER_ID = "11111111-1111-4111-8111-111111111111";
const PRINCIPAL_ID = "22222222-2222-4222-8222-222222222222";
const MATRIX_ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";
const GRANT_ID = "44444444-4444-4444-8444-444444444444";

const ALICE_ID = "@paaaaaaaaaaaaaaaaaaa2:home.test";
const BOB_ID = "@paaaaaaaaaaaaaaaaaaa3:home.test";
const AGENT_ID = "@aaaaaaaaaaaaaaaaaaaa2:home.test";
const ROOM_ID = "!realbinding1:home.test";

const VALID_ENV: NodeJS.ProcessEnv = {
  CHAT_AGENTS_ENABLED: "true",
  MATRIX_IDENTITY_ENABLED: "true",
  AGENT_DEVICE_SEAL_SECRET: "a".repeat(32),
};

interface FakeHomeserver {
  state: {
    inbox: Record<string, Record<string, Array<{ sender: string; type: string; content: Record<string, unknown> }>>>;
  };
  answer(kind: string, user: string, device: string, body: unknown, eventType?: string): unknown;
  changedSince(user: string, device: string): string[];
  counts(user: string, device: string): Record<string, number>;
  unusedFallbacks(user: string, device: string): string[];
  takeInbox(user: string, device: string): Array<{ sender: string; type: string; content: Record<string, unknown> }>;
}

interface HumanCryptoPort extends AgentCryptoPort {
  decryptRoomEvent(input: {
    roomId: string;
    event: Record<string, unknown>;
  }): Promise<
    | {
        ok: true;
        value:
          | { kind: "decrypted"; sender: string; type: string; content: Record<string, unknown>; trust: string }
          | { kind: "undecryptable"; reason: string }
          | { kind: "replay" };
      }
    | { ok: false; error: { code: string } }
  >;
}

type Row = Record<string, unknown>;

function makeFakeDb(initial: { principals: AgentPrincipalRow[]; grants: AgentThreadGrantRow[] }): Db {
  const tables: Record<string, Row[]> = {
    agent_principals: initial.principals.map((p) => ({ ...p })),
    agent_thread_grants: initial.grants.map((g) => ({ ...g })),
    audit_events: [],
  };

  class Query {
    private op: "select" | "insert" | "update" = "select";
    private insertRows: Row[] = [];
    private patch: Row = {};
    private predicates: Array<(row: Row) => boolean> = [];

    constructor(private readonly table: string) {}
    select() {
      return this;
    }
    insert(rows: Row | Row[]) {
      this.op = "insert";
      this.insertRows = Array.isArray(rows) ? rows : [rows];
      return this;
    }
    update(patch: Row) {
      this.op = "update";
      this.patch = patch;
      return this;
    }
    eq(col: string, val: unknown) {
      this.predicates.push((r) => r[col] === val);
      return this;
    }
    in(col: string, vals: unknown[]) {
      const set = new Set(vals);
      this.predicates.push((r) => set.has(r[col]));
      return this;
    }
    is(col: string, val: unknown) {
      this.predicates.push((r) => r[col] === val);
      return this;
    }
    async maybeSingle() {
      const res = await this.exec();
      return { ...res, data: res.data[0] ?? null };
    }
    then<T1 = unknown, T2 = never>(
      onfulfilled?: ((value: unknown) => T1 | PromiseLike<T1>) | null,
      onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
    ) {
      return this.exec().then(onfulfilled, onrejected);
    }
    private async exec() {
      const list = (tables[this.table] ??= []);
      const matches = (r: Row) => this.predicates.every((p) => p(r));
      if (this.op === "select") {
        return { data: list.filter(matches).map((r) => ({ ...r })), error: null };
      }
      if (this.op === "insert") {
        const inserted: Row[] = [];
        for (const r of this.insertRows) {
          const copy = { ...r };
          list.push(copy);
          inserted.push({ ...copy });
        }
        return { data: inserted, error: null };
      }
      const updated: Row[] = [];
      for (const row of list) {
        if (matches(row)) {
          Object.assign(row, this.patch);
          updated.push({ ...row });
        }
      }
      return { data: updated, error: null };
    }
  }

  return { from: (t: string) => new Query(t) } as unknown as Db;
}

function makePool(): LeasePool {
  const held = new Set<string>();
  return {
    async connect(): Promise<LeaseConnection> {
      return {
        async query(sql: string, params: unknown[] = []) {
          const key = String(params[0] ?? "");
          if (sql.includes("pg_try_advisory_lock")) {
            if (held.has(key)) return { rows: [{ acquired: false }] };
            held.add(key);
            return { rows: [{ acquired: true }] };
          }
          if (sql.includes("pg_advisory_unlock")) {
            held.delete(key);
            return { rows: [{ released: true }] };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe.skipIf(!HAS_RELEASE_BINDING)("agentThreads real-binding WasmCrypto isolation", () => {
  it("bootstraps agent headlessly, delivers embed to humans, drops faulty to-device room keys, and holds zero human inbound sessions", async () => {
    const bindingMod = (await import(pathToFileURL(BINDING_PATH).href)) as Record<string, unknown>;
    const wasmMod = (await import(pathToFileURL(WASM_CRYPTO_PATH).href)) as {
      WasmCrypto: new (opts: {
        binding: unknown;
        transport: {
          send(req: {
            kind: string;
            body: string;
            eventType?: string;
            txnId?: string;
          }): Promise<{ ok: boolean; body?: string; retryable?: boolean; message?: string }>;
        };
      }) => HumanCryptoPort;
    };
    const hsMod = (await import(pathToFileURL(HOMESERVER_PATH).href)) as {
      Homeserver: new () => FakeHomeserver;
    };

    const hs = new hsMod.Homeserver();
    const roomEncryptedEvents: Array<Record<string, unknown>> = [];
    let syncBatchSeq = 1;
    let stateEventSeq = 1;
    let agentJoined = false;
    let agentInvited = true;

    const makeHumanTransport = (userId: string, deviceId: string) => ({
      async send(req: { kind: string; body: string; eventType?: string; txnId?: string }) {
        try {
          const out = hs.answer(req.kind, userId, deviceId, JSON.parse(req.body), req.eventType);
          return { ok: true, body: JSON.stringify(out) };
        } catch {
          return { ok: false, retryable: false, message: `${req.kind} refused` };
        }
      },
    });

    const alicePort = new wasmMod.WasmCrypto({
      binding: bindingMod,
      transport: makeHumanTransport(ALICE_ID, "ALICE1"),
    });
    const bobPort = new wasmMod.WasmCrypto({
      binding: bindingMod,
      transport: makeHumanTransport(BOB_ID, "BOB1"),
    });

    await alicePort.open({ userId: ALICE_ID, deviceId: "ALICE1", storeName: null, passphrase: null });
    await bobPort.open({ userId: BOB_ID, deviceId: "BOB1", storeName: null, passphrase: null });
    await alicePort.bootstrapCrossSigning();
    await bobPort.bootstrapCrossSigning();

    await alicePort.setRoomEncryption(ROOM_ID, { algorithm: HYBRID_ROOM_ALGORITHM });
    await bobPort.setRoomEncryption(ROOM_ID, { algorithm: HYBRID_ROOM_ALGORITHM });

    let aliceSince: string | null = null;
    let bobSince: string | null = null;
    const syncHuman = async (port: HumanCryptoPort, userId: string, deviceId: string, isAlice: boolean) => {
      const nextBatch = `h_${syncBatchSeq++}`;
      const res = await port.receiveSync({
        since: isAlice ? aliceSince : bobSince,
        nextBatch,
        toDevice: hs.takeInbox(userId, deviceId),
        deviceLists: { changed: hs.changedSince(userId, deviceId), left: [] },
        oneTimeKeyCounts: hs.counts(userId, deviceId),
        unusedFallbackKeyTypes: hs.unusedFallbacks(userId, deviceId),
      });
      if (!res.ok) throw new Error(`human sync failed: ${res.error.code}`);
      if (isAlice) aliceSince = res.value.nextBatch;
      else bobSince = res.value.nextBatch;
      return res.value;
    };

    await syncHuman(alicePort, ALICE_ID, "ALICE1", true);
    await syncHuman(bobPort, BOB_ID, "BOB1", false);

    // Agent Matrix client wired to the same fake homeserver over fetch.
    const agentClient = createAgentMatrixClient({
      homeserverUrl: "https://hs.test",
      agentUserId: AGENT_ID,
      fetch: async (url, init) => {
        const parsedUrl = new URL(url);
        const pathName = parsedUrl.pathname;
        const body = init.body ? JSON.parse(String(init.body)) : {};

        if (pathName === "/_matrix/client/v3/login") {
          return jsonResponse({ user_id: AGENT_ID, device_id: "AGENT1", access_token: "agent_tok" });
        }
        if (pathName === "/_matrix/client/v3/keys/upload") {
          return jsonResponse(hs.answer("keys-upload", AGENT_ID, "AGENT1", body));
        }
        if (pathName === "/_matrix/client/v3/keys/query") {
          return jsonResponse(hs.answer("keys-query", AGENT_ID, "AGENT1", body));
        }
        if (pathName === "/_matrix/client/v3/keys/claim") {
          return jsonResponse(hs.answer("keys-claim", AGENT_ID, "AGENT1", body));
        }
        if (pathName === "/_matrix/client/v3/keys/signatures/upload") {
          return jsonResponse(hs.answer("signature-upload", AGENT_ID, "AGENT1", body));
        }
        if (pathName === "/_matrix/client/v3/keys/device_signing/upload") {
          return jsonResponse(hs.answer("signing-keys-upload", AGENT_ID, "AGENT1", body));
        }
        const toDeviceMatch = /^\/_matrix\/client\/v3\/sendToDevice\/([^/]+)\/([^/]+)$/.exec(pathName);
        if (toDeviceMatch) {
          return jsonResponse(
            hs.answer("to-device", AGENT_ID, "AGENT1", body, decodeURIComponent(toDeviceMatch[1]!)),
          );
        }
        if (pathName === `/_matrix/client/v3/join/${encodeURIComponent(ROOM_ID)}`) {
          agentInvited = false;
          agentJoined = true;
          return jsonResponse({ room_id: ROOM_ID });
        }
        if (pathName.startsWith(`/_matrix/client/v3/rooms/${encodeURIComponent(ROOM_ID)}/state/x.agent.principal/`)) {
          return jsonResponse({ event_id: `$state${stateEventSeq++}` });
        }
        if (pathName.startsWith(`/_matrix/client/v3/rooms/${encodeURIComponent(ROOM_ID)}/send/m.room.encrypted/`)) {
          const eventId = `$agent_embed_${stateEventSeq++}`;
          roomEncryptedEvents.push({
            event_id: eventId,
            sender: AGENT_ID,
            origin_server_ts: Date.now(),
            room_id: ROOM_ID,
            type: "m.room.encrypted",
            content: body,
          });
          return jsonResponse({ event_id: eventId });
        }
        if (pathName === "/_matrix/client/v3/sync") {
          const toDeviceEvents = hs.takeInbox(AGENT_ID, "AGENT1");
          return jsonResponse({
            next_batch: `a_${syncBatchSeq++}`,
            to_device: { events: toDeviceEvents },
            device_lists: { changed: hs.changedSince(AGENT_ID, "AGENT1"), left: [] },
            device_one_time_keys_count: hs.counts(AGENT_ID, "AGENT1"),
            device_unused_fallback_key_types: hs.unusedFallbacks(AGENT_ID, "AGENT1"),
            rooms: {
              invite: agentInvited
                ? {
                    [ROOM_ID]: {
                      invite_state: {
                        events: [
                          {
                            type: "m.room.member",
                            state_key: AGENT_ID,
                            sender: ALICE_ID,
                            content: { membership: "invite" },
                          },
                        ],
                      },
                    },
                  }
                : {},
              join: agentJoined
                ? {
                    [ROOM_ID]: {
                      state: {
                        events: [
                          {
                            type: "m.room.encryption",
                            state_key: "",
                            sender: ALICE_ID,
                            content: { algorithm: HYBRID_ROOM_ALGORITHM },
                          },
                          {
                            type: "m.room.member",
                            state_key: ALICE_ID,
                            sender: ALICE_ID,
                            content: { membership: "join" },
                          },
                          {
                            type: "m.room.member",
                            state_key: BOB_ID,
                            sender: BOB_ID,
                            content: { membership: "join" },
                          },
                          {
                            type: "m.room.member",
                            state_key: AGENT_ID,
                            sender: AGENT_ID,
                            content: { membership: "join" },
                          },
                          {
                            type: "x.agent.grant",
                            state_key: ALICE_ID,
                            sender: ALICE_ID,
                            content: { v: 1, agents: [AGENT_ID] },
                          },
                        ],
                      },
                    },
                  }
                : {},
              leave: {},
            },
          });
        }
        return jsonResponse({ errcode: "M_UNRECOGNIZED" }, 404);
      },
    });

    const agentPort = new wasmMod.WasmCrypto({
      binding: bindingMod,
      transport: agentClient.createCryptoTransport(),
    });

    // Spy on agentPort.receiveSync to prove toDevice is always [] and roomKeys is always [].
    const receiveSyncSpy = vi.spyOn(agentPort, "receiveSync");

    const db = makeFakeDb({
      principals: [
        {
          id: PRINCIPAL_ID,
          matrix_account_id: MATRIX_ACCOUNT_ID,
          owner_user_id: OWNER_USER_ID,
          runtime: "private-agent",
          device_id: "AGENT1",
          state: "active",
          created_at: "2026-12-13T00:00:00.000Z",
          revoked_at: null,
          revoked_reason: null,
        },
      ],
      grants: [
        {
          id: GRANT_ID,
          principal_id: PRINCIPAL_ID,
          owner_user_id: OWNER_USER_ID,
          room_id: ROOM_ID,
          label: "Team Room",
          kinds: ["document"],
          max_per_hour: 10,
          max_per_day: 40,
          standing: true,
          expires_at: "2027-03-01T00:00:00.000Z",
          state: "pending",
          revoke_reason: null,
          created_at: "2026-12-13T00:00:00.000Z",
          activated_at: null,
          revoked_at: null,
        },
      ],
    });

    const gateway = createAgentGateway({
      db,
      principalId: PRINCIPAL_ID,
      agentUserId: AGENT_ID,
      ownerUserId: OWNER_USER_ID,
      ownerMatrixUserId: ALICE_ID,
      runtime: "private-agent",
      client: agentClient,
      port: agentPort,
      pool: makePool(),
      env: VALID_ENV,
      audit: async () => undefined,
    });

    // 1. Headless bootstrap + invite/join activation.
    const bootRes = await gateway.bootstrap({
      loginToken: "agent-jwt-token",
      storeName: null,
      passphrase: null,
    });
    expect(bootRes).toEqual({ ok: true, deviceId: "AGENT1" });

    const sync1 = await gateway.sync();
    expect(sync1.ok).toBe(true);
    if (!sync1.ok) return;
    expect(sync1.summary.activatedRoomIds).toEqual([ROOM_ID]);

    // 2. Agent delivers an encrypted x.artifact.embed.
    const embedPayload = {
      v: 1,
      kind: "document",
      url: "https://content.example.com/p/memo-7",
      title: "Memo 7",
      mime_type: "application/pdf",
      version: { n: 7, living: false },
      access: "open",
      size_bytes: 2048,
      agent_attribution: {
        principal: AGENT_ID,
        on_behalf_of: ALICE_ID,
        runtime: "private-agent",
      },
    };
    const delivery = await gateway.deliverEncryptedEmbed({
      grantId: GRANT_ID,
      txnId: "deliver-1",
      embed: embedPayload,
    });
    expect(delivery.ok).toBe(true);
    if (!delivery.ok) return;
    expect([...delivery.recipients].sort()).toEqual([ALICE_ID, BOB_ID].sort());

    // Alice (who never passed AGENT_ID to prepareRoom) syncs twice (held prekey -> keys-query -> decrypt).
    await syncHuman(alicePort, ALICE_ID, "ALICE1", true);
    await syncHuman(alicePort, ALICE_ID, "ALICE1", true);
    const aliceDecrypt = await alicePort.decryptRoomEvent({
      roomId: ROOM_ID,
      event: roomEncryptedEvents[0]!,
    });
    expect(aliceDecrypt.ok).toBe(true);
    if (aliceDecrypt.ok && aliceDecrypt.value.kind === "decrypted") {
      expect(aliceDecrypt.value.sender).toBe(AGENT_ID);
      expect(aliceDecrypt.value.type).toBe(ARTIFACT_EMBED_EVENT_TYPE);
      expect(aliceDecrypt.value.content).toEqual(embedPayload);
      expect(aliceDecrypt.value.trust).toBe("unverified");
    } else {
      throw new Error(`expected decrypted embed, got ${JSON.stringify(aliceDecrypt)}`);
    }

    // 3. Humans talk (excluding AGENT_ID), AND faulty Bob tries to send a room key to AGENT_ID to-device!
    const aliceMsgEnc = await alicePort.encryptRoomEvent({
      roomId: ROOM_ID,
      members: [ALICE_ID, BOB_ID],
      type: "m.room.message",
      content: { msgtype: "m.text", body: "Human-only secret" },
    });
    expect(aliceMsgEnc.ok).toBe(true);
    if (!aliceMsgEnc.ok) return;

    // Bob sends a faulty room-key share including AGENT_ID!
    const faultyBobEnc = await bobPort.encryptRoomEvent({
      roomId: ROOM_ID,
      members: [ALICE_ID, BOB_ID, AGENT_ID],
      type: "m.room.message",
      content: { msgtype: "m.text", body: "Faulty human message targeting agent" },
    });
    expect(faultyBobEnc.ok).toBe(true);
    if (!faultyBobEnc.ok) return;

    // Homeserver inbox for AGENT_ID actually holds Bob's to-device m.room.encrypted event.
    expect((hs.state.inbox[AGENT_ID]?.AGENT1 ?? []).length).toBeGreaterThanOrEqual(1);

    // Gateway restricted sync MUST drop it before receiveSync ever sees it.
    const sync2 = await gateway.sync();
    expect(sync2.ok).toBe(true);
    if (!sync2.ok) return;
    expect(sync2.summary.toDeviceDroppedCount).toBeGreaterThanOrEqual(1);

    for (const call of receiveSyncSpy.mock.calls) {
      expect(call[0].toDevice).toEqual([]);
    }
    for (const result of receiveSyncSpy.mock.results) {
      const resolved = await result.value;
      if (resolved.ok) {
        expect(resolved.value.roomKeys).toEqual([]);
        expect(resolved.value.toDevice).toEqual([]);
      }
    }

    // Agent CANNOT decrypt Alice's or faulty Bob's human message (zero human inbound sessions).
    const agentTryAlice = await (agentPort as unknown as HumanCryptoPort).decryptRoomEvent({
      roomId: ROOM_ID,
      event: {
        event_id: "$human_alice_1",
        sender: ALICE_ID,
        origin_server_ts: Date.now(),
        room_id: ROOM_ID,
        type: "m.room.encrypted",
        content: aliceMsgEnc.value.content,
      },
    });
    expect(agentTryAlice).toEqual({
      ok: true,
      value: { kind: "undecryptable", eventId: "$human_alice_1", reason: "missing-key", withheldCode: null },
    });

    const agentTryBob = await (agentPort as unknown as HumanCryptoPort).decryptRoomEvent({
      roomId: ROOM_ID,
      event: {
        event_id: "$human_bob_1",
        sender: BOB_ID,
        origin_server_ts: Date.now(),
        room_id: ROOM_ID,
        type: "m.room.encrypted",
        content: faultyBobEnc.value.content,
      },
    });
    expect(agentTryBob).toEqual({
      ok: true,
      value: { kind: "undecryptable", eventId: "$human_bob_1", reason: "missing-key", withheldCode: null },
    });

    await gateway.close();
    await alicePort.close();
    await bobPort.close();
  });
});
