import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AuditEventInput } from "../../../lib/audit";
import type { Db } from "../../../lib/db";
import {
  ARTIFACT_EMBED_EVENT_TYPE,
  HYBRID_ROOM_ALGORITHM,
  SESSION_IDLE_DISCARD_MS,
  acknowledgeHumanIdentityForAgent,
  createAgentGateway,
  createAgentRoomStateStore,
  createAgentSessionTracker,
  deliverEncryptedEmbed,
  runAgentSyncPass,
  type AgentCryptoPort,
  type AgentMatrixClient,
  type AgentPrincipalRow,
  type AgentThreadGrantRow,
  type LeaseConnection,
  type LeasePool,
  type RestrictedSyncResponse,
} from "../agentThreads.service";

const OWNER_USER_ID = "11111111-1111-4111-8111-111111111111";
const PRINCIPAL_ID = "22222222-2222-4222-8222-222222222222";
const MATRIX_ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";
const GRANT_ID = "44444444-4444-4444-8444-444444444444";

const OWNER_MATRIX_ID = "@ppppppppppppppppppppp:home.test";
const HUMAN_BOB_ID = "@pbbbbbbbbbbbbbbbbbbbb:home.test";
const AGENT_USER_ID = "@aaaaaaaaaaaaaaaaaaaaa:home.test";
const OTHER_AGENT_ID = "@acccccccccccccccccccc:home.test";
const ROOM_ID = "!thread1:home.test";
const OTHER_ROOM_ID = "!thread2:home.test";

const VALID_ENV: NodeJS.ProcessEnv = {
  CHAT_AGENTS_ENABLED: "true",
  MATRIX_IDENTITY_ENABLED: "true",
  AGENT_DEVICE_SEAL_SECRET: "a".repeat(32),
};

type Row = Record<string, unknown>;

function makeFakeDb(initial: {
  principals?: AgentPrincipalRow[];
  grants?: AgentThreadGrantRow[];
}) {
  const tables: Record<string, Row[]> = {
    agent_principals: (initial.principals ?? []).map((p) => ({ ...p })),
    agent_thread_grants: (initial.grants ?? []).map((g) => ({ ...g })),
    audit_events: [],
  };

  class Query {
    private op: "select" | "insert" | "update" = "select";
    private insertRows: Row[] = [];
    private patch: Row = {};
    private predicates: Array<(row: Row) => boolean> = [];

    constructor(private readonly table: string) {}

    select(_cols?: string) {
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
      return {
        ...res,
        data: Array.isArray(res.data) ? (res.data[0] ?? null) : res.data,
      };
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

  const db = {
    from(table: string) {
      return new Query(table);
    },
  } as unknown as Db;

  return { db, tables };
}

function makePool(busy = false): LeasePool {
  const held = new Set<string>();
  return {
    async connect(): Promise<LeaseConnection> {
      return {
        async query(sql: string, params: unknown[] = []) {
          const key = String(params[0] ?? "");
          if (sql.includes("pg_try_advisory_lock")) {
            if (busy || held.has(key)) return { rows: [{ acquired: false }] };
            held.add(key);
            return { rows: [{ acquired: true }] };
          }
          if (sql.includes("pg_advisory_unlock")) {
            held.delete(key);
            return { rows: [{ released: true }] };
          }
          return { rows: [] };
        },
        release() {
          // noop
        },
      };
    },
  };
}

function makePrincipal(overrides: Partial<AgentPrincipalRow> = {}): AgentPrincipalRow {
  return {
    id: PRINCIPAL_ID,
    matrix_account_id: MATRIX_ACCOUNT_ID,
    owner_user_id: OWNER_USER_ID,
    runtime: "private-agent",
    device_id: "AGENTDEV1",
    state: "active",
    created_at: "2026-12-13T00:00:00.000Z",
    revoked_at: null,
    revoked_reason: null,
    ...overrides,
  };
}

function makeGrant(overrides: Partial<AgentThreadGrantRow> = {}): AgentThreadGrantRow {
  return {
    id: GRANT_ID,
    principal_id: PRINCIPAL_ID,
    owner_user_id: OWNER_USER_ID,
    room_id: ROOM_ID,
    label: "Research thread",
    kinds: ["document", "external"],
    max_per_hour: 10,
    max_per_day: 40,
    standing: false,
    expires_at: "2027-03-01T00:00:00.000Z",
    state: "active",
    revoke_reason: null,
    created_at: "2026-12-13T00:00:00.000Z",
    activated_at: "2026-12-13T00:01:00.000Z",
    revoked_at: null,
    ...overrides,
  };
}

function makeValidEmbed(overrides: Record<string, unknown> = {}) {
  return {
    v: 1,
    kind: "document",
    url: "https://content.example.com/p/doc-1",
    title: "Quarterly Memo",
    mime_type: "application/pdf",
    version: { n: 2, living: false },
    access: "open",
    size_bytes: 1024,
    agent_attribution: {
      principal: AGENT_USER_ID,
      on_behalf_of: OWNER_MATRIX_ID,
      runtime: "private-agent",
    },
    ...overrides,
  };
}

function makeMockPort() {
  const receiveSync = vi.fn(async (input: { nextBatch: string }) => ({
    ok: true as const,
    value: { nextBatch: input.nextBatch, toDevice: [], roomKeys: [], undecryptableToDevice: 0 },
  }));
  const setRoomEncryption = vi.fn(async () => ({ ok: true as const, value: { status: "stored" as const } }));
  const roomSupport = vi.fn(async () => ({
    ok: true as const,
    value: { status: "hybrid" as const, settings: {} },
  }));
  const prepareRoom = vi.fn(async () => ({
    ok: true as const,
    value: { claimRounds: 1, sharedWith: 1 },
  }));
  const encryptRoomEvent = vi.fn(async (input: { type: string; content: Record<string, unknown> }) => ({
    ok: true as const,
    value: {
      type: "m.room.encrypted" as const,
      content: {
        algorithm: HYBRID_ROOM_ALGORITHM,
        ciphertext: Buffer.from(JSON.stringify({ type: input.type, content: input.content })).toString("base64"),
      },
    },
  }));
  const acknowledgeIdentityChange = vi.fn(async () => ({
    ok: true as const,
    value: { action: "pinned" as const, syncWithinMs: 60_000 },
  }));
  const identityState = vi.fn(async (userId: string) => ({
    ok: true as const,
    value: { kind: "pinned" as const, userId, masterKey: "mk1" },
  }));
  const discardRoomKey = vi.fn(async () => ({ ok: true as const, value: true }));
  const bootstrapCrossSigning = vi.fn(async () => ({
    ok: true as const,
    value: {
      status: "ready" as const,
      heldIdentity: "accepted" as const,
      hasMaster: true,
      hasSelfSigning: true,
      hasUserSigning: true,
      ownIdentityVerified: true,
      thisDeviceSigned: true,
      thisDeviceTrusted: true,
    },
  }));

  const port: AgentCryptoPort = {
    open: vi.fn(async () => ({
      ok: true as const,
      value: {
        userId: AGENT_USER_ID,
        deviceId: "AGENTDEV1",
        identityKeys: { ed25519: "ed", curve25519: "cv" },
        mode: "full" as const,
      },
    })),
    close: vi.fn(async () => ({ ok: true as const, value: null })),
    receiveSync,
    flushRequests: vi.fn(async () => ({ ok: true as const, value: { sent: 0, failed: 0 } })),
    setRoomEncryption,
    roomSupport,
    prepareRoom,
    encryptRoomEvent,
    identityState,
    acknowledgeIdentityChange,
    crossSigningStatus: vi.fn(async () => ({
      ok: true as const,
      value: {
        status: "needs-bootstrap" as const,
        heldIdentity: "none" as const,
        hasMaster: false,
        hasSelfSigning: false,
        hasUserSigning: false,
        ownIdentityVerified: false,
        thisDeviceSigned: false,
        thisDeviceTrusted: false,
      },
    })),
    bootstrapCrossSigning,
    discardRoomKey,
  };

  return {
    port,
    receiveSync,
    setRoomEncryption,
    roomSupport,
    prepareRoom,
    encryptRoomEvent,
    acknowledgeIdentityChange,
    identityState,
    discardRoomKey,
    bootstrapCrossSigning,
  };
}

function makeMockClient(syncQueue: RestrictedSyncResponse[] = []) {
  let eventCounter = 1;
  const login = vi.fn(async () => ({
    ok: true as const,
    value: { userId: AGENT_USER_ID, deviceId: "AGENTDEV1" },
  }));
  const restrictedSync = vi.fn(async (): Promise<{ ok: true; value: RestrictedSyncResponse }> => {
    const next = syncQueue.shift() ?? {
      nextBatch: `s${eventCounter++}`,
      toDevice: [] as const,
      toDeviceDroppedCount: 0,
      deviceLists: { changed: [], left: [] },
      oneTimeKeyCounts: {},
      unusedFallbackKeyTypes: [],
      rooms: { invite: {}, join: {}, leave: {} },
    };
    return { ok: true, value: next };
  });
  const joinRoom = vi.fn(async (roomId: string) => ({ ok: true as const, value: { roomId } }));
  const leaveRoom = vi.fn(async () => ({ ok: true as const, value: null }));
  const sendAgentPrincipalState = vi.fn(async () => ({
    ok: true as const,
    value: { eventId: `$state${eventCounter++}` },
  }));
  const sendEncryptedEmbed = vi.fn(async () => ({
    ok: true as const,
    value: { eventId: `$embed${eventCounter++}` },
  }));

  const client: AgentMatrixClient = {
    userId: AGENT_USER_ID,
    deviceId: "AGENTDEV1",
    login,
    keysUpload: vi.fn(async () => ({ ok: true as const, value: "{}" })),
    keysQuery: vi.fn(async () => ({ ok: true as const, value: "{}" })),
    keysClaim: vi.fn(async () => ({ ok: true as const, value: "{}" })),
    sendToDevice: vi.fn(async () => ({ ok: true as const, value: "{}" })),
    signaturesUpload: vi.fn(async () => ({ ok: true as const, value: "{}" })),
    deviceSigningUpload: vi.fn(async () => ({ ok: true as const, value: "{}" })),
    restrictedSync,
    joinRoom,
    leaveRoom,
    sendAgentPrincipalState,
    sendEncryptedEmbed,
    createCryptoTransport: () => ({
      send: async () => ({ ok: true, body: "{}" }),
    }),
  };

  return {
    client,
    login,
    restrictedSync,
    joinRoom,
    leaveRoom,
    sendAgentPrincipalState,
    sendEncryptedEmbed,
  };
}

describe("agentThreads.gateway & sync", () => {
  it("stays disabled by default when flags or AGENT_DEVICE_SEAL_SECRET are missing", async () => {
    const { db } = makeFakeDb({ principals: [makePrincipal()], grants: [makeGrant()] });
    const { port } = makeMockPort();
    const { client } = makeMockClient();
    const roomStates = createAgentRoomStateStore();

    const gateway = createAgentGateway({
      db,
      principalId: PRINCIPAL_ID,
      agentUserId: AGENT_USER_ID,
      ownerUserId: OWNER_USER_ID,
      ownerMatrixUserId: OWNER_MATRIX_ID,
      runtime: "private-agent",
      client,
      port,
      pool: makePool(),
      env: {},
    });

    expect(await gateway.bootstrap({ loginToken: "t", storeName: null, passphrase: null })).toEqual({
      ok: false,
      reason: "gateway-disabled",
    });
    expect(await gateway.sync()).toEqual({ ok: false, reason: "gateway-disabled" });
    expect(
      await deliverEncryptedEmbed(
        db,
        { principalId: PRINCIPAL_ID, grantId: GRANT_ID, txnId: "t1", embed: makeValidEmbed() },
        { client, port, roomStates, ownerMatrixUserId: OWNER_MATRIX_ID, pool: makePool(), env: {} },
      ),
    ).toEqual({ ok: false, reason: "gateway-disabled" });
    expect(
      await acknowledgeHumanIdentityForAgent(
        db,
        { principalId: PRINCIPAL_ID, ownerUserId: OWNER_USER_ID, targetUserId: HUMAN_BOB_ID },
        { port, pool: makePool(), env: {} },
      ),
    ).toEqual({ ok: false, reason: "gateway-disabled" });
  });

  it("drops ALL to-device events before port.receiveSync even if sync returned events", async () => {
    const { db } = makeFakeDb({ principals: [makePrincipal()], grants: [] });
    const { port, receiveSync } = makeMockPort();
    const { client } = makeMockClient();
    // Simulate a faulty sync stub returning non-empty toDevice at runtime.
    (client.restrictedSync as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      value: {
        nextBatch: "s1",
        toDevice: [{ sender: HUMAN_BOB_ID, type: "m.room.encrypted", content: { leak: true } }],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [HUMAN_BOB_ID], left: [] },
        oneTimeKeyCounts: { signed_curve25519: 50 },
        unusedFallbackKeyTypes: ["signed_curve25519"],
        rooms: { invite: {}, join: {}, leave: {} },
      },
    });

    const res = await runAgentSyncPass(
      db,
      {
        principalId: PRINCIPAL_ID,
        agentUserId: AGENT_USER_ID,
        ownerUserId: OWNER_USER_ID,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        runtime: "private-agent",
        since: null,
        roomStates: createAgentRoomStateStore(),
      },
      { client, port },
    );

    expect(res.ok).toBe(true);
    expect(receiveSync).toHaveBeenCalledTimes(1);
    const syncArg = receiveSync.mock.calls[0]![0] as unknown as { toDevice: unknown[] };
    expect(syncArg.toDevice).toEqual([]);
  });

  it("declines invites without a pending grant or from a non-owner", async () => {
    const { db } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [makeGrant({ room_id: ROOM_ID, state: "pending" })],
    });
    const { port } = makeMockPort();
    const { client, joinRoom, leaveRoom } = makeMockClient([
      {
        nextBatch: "s1",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: {
          invite: {
            // Valid grant exists for ROOM_ID, but inviter is HUMAN_BOB_ID (not owner)!
            [ROOM_ID]: {
              inviteStateEvents: [
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: HUMAN_BOB_ID,
                  content: { membership: "invite" },
                },
              ],
            },
            // Unsolicited room with no pending grant at all.
            [OTHER_ROOM_ID]: {
              inviteStateEvents: [
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { membership: "invite" },
                },
              ],
            },
          },
          join: {},
          leave: {},
        },
      },
    ]);

    const res = await runAgentSyncPass(
      db,
      {
        principalId: PRINCIPAL_ID,
        agentUserId: AGENT_USER_ID,
        ownerUserId: OWNER_USER_ID,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        runtime: "private-agent",
        since: null,
        roomStates: createAgentRoomStateStore(),
      },
      { client, port },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(joinRoom).not.toHaveBeenCalled();
    expect(leaveRoom).toHaveBeenCalledTimes(2);
    expect(res.summary.declinedInvites).toEqual([
      { roomId: ROOM_ID, reason: "inviter-not-owner" },
      { roomId: OTHER_ROOM_ID, reason: "no-pending-grant" },
    ]);
  });

  it("joins valid owner invite, verifies hybrid encryption and x.agent.grant, publishes x.agent.principal, and activates grant", async () => {
    const audits: AuditEventInput[] = [];
    const { db, tables } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [makeGrant({ state: "pending", activated_at: null })],
    });
    const { port, setRoomEncryption } = makeMockPort();
    const { client, joinRoom, leaveRoom, sendAgentPrincipalState } = makeMockClient([
      // Sync 1: invite from owner
      {
        nextBatch: "s1",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: {
          invite: {
            [ROOM_ID]: {
              inviteStateEvents: [
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { membership: "invite" },
                },
              ],
            },
          },
          join: {},
          leave: {},
        },
      },
      // Sync 2 (settled follow-up): joined room state
      {
        nextBatch: "s2",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: {
          invite: {},
          join: {
            [ROOM_ID]: {
              stateEvents: [
                {
                  type: "m.room.encryption",
                  state_key: "",
                  sender: OWNER_MATRIX_ID,
                  content: { algorithm: HYBRID_ROOM_ALGORITHM },
                },
                {
                  type: "m.room.member",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { membership: "join" },
                },
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: AGENT_USER_ID,
                  content: { membership: "join" },
                },
                {
                  type: "x.agent.grant",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { v: 1, agents: [AGENT_USER_ID] },
                },
              ],
            },
          },
          leave: {},
        },
      },
    ]);

    const gateway = createAgentGateway({
      db,
      principalId: PRINCIPAL_ID,
      agentUserId: AGENT_USER_ID,
      ownerUserId: OWNER_USER_ID,
      ownerMatrixUserId: OWNER_MATRIX_ID,
      runtime: "private-agent",
      client,
      port,
      pool: makePool(),
      env: VALID_ENV,
      audit: async (e) => {
        audits.push(e);
      },
    });

    const syncRes = await gateway.sync();
    expect(syncRes.ok).toBe(true);
    if (!syncRes.ok) return;

    expect(joinRoom).toHaveBeenCalledWith(ROOM_ID);
    expect(leaveRoom).not.toHaveBeenCalled();
    expect(setRoomEncryption).toHaveBeenCalledWith(ROOM_ID, { algorithm: HYBRID_ROOM_ALGORITHM });
    expect(sendAgentPrincipalState).toHaveBeenCalledWith({
      roomId: ROOM_ID,
      content: { v: 1, owner: OWNER_MATRIX_ID, runtime: "private-agent" },
    });
    expect(syncRes.summary.activatedRoomIds).toEqual([ROOM_ID]);
    expect(tables.agent_thread_grants[0]?.state).toBe("active");
    expect(tables.agent_thread_grants[0]?.activated_at).toBeTruthy();
    expect(audits.some((a) => a.action === "agent.grant.activated")).toBe(true);
  });

  it("leaves and fails closed if joined room does not use hybrid encryption", async () => {
    const { db, tables } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [makeGrant({ state: "pending", activated_at: null })],
    });
    const { port } = makeMockPort();
    const { client, leaveRoom, sendAgentPrincipalState } = makeMockClient([
      {
        nextBatch: "s1",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: {
          invite: {},
          join: {
            [ROOM_ID]: {
              stateEvents: [
                {
                  type: "m.room.encryption",
                  state_key: "",
                  sender: OWNER_MATRIX_ID,
                  content: { algorithm: "m.megolm.v1.aes-sha2" },
                },
                {
                  type: "m.room.member",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { membership: "join" },
                },
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: AGENT_USER_ID,
                  content: { membership: "join" },
                },
                {
                  type: "x.agent.grant",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { v: 1, agents: [AGENT_USER_ID] },
                },
              ],
            },
          },
          leave: {},
        },
      },
    ]);

    const res = await runAgentSyncPass(
      db,
      {
        principalId: PRINCIPAL_ID,
        agentUserId: AGENT_USER_ID,
        ownerUserId: OWNER_USER_ID,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        runtime: "private-agent",
        since: null,
        roomStates: createAgentRoomStateStore(),
      },
      { client, port },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(sendAgentPrincipalState).not.toHaveBeenCalled();
    expect(leaveRoom).toHaveBeenCalledWith(ROOM_ID);
    expect(res.summary.rejectedRooms).toEqual([{ roomId: ROOM_ID, reason: "room-unsupported" }]);
    expect(tables.agent_thread_grants[0]?.state).toBe("revoked");
  });

  it("revokes grant (owner-left) and leaves room when owner leaves; revokes (removed) when agent is kicked", async () => {
    const { db, tables } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [
        makeGrant({ id: GRANT_ID, room_id: ROOM_ID, state: "active" }),
        makeGrant({ id: "55555555-5555-4555-8555-555555555555", room_id: OTHER_ROOM_ID, state: "active" }),
      ],
    });
    const { port, discardRoomKey } = makeMockPort();
    const { client, leaveRoom } = makeMockClient([
      {
        nextBatch: "s1",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: {
          invite: {},
          join: {
            [ROOM_ID]: {
              stateEvents: [
                {
                  type: "m.room.member",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { membership: "leave" },
                },
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: AGENT_USER_ID,
                  content: { membership: "join" },
                },
              ],
            },
          },
          leave: {
            [OTHER_ROOM_ID]: {
              stateEvents: [
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: HUMAN_BOB_ID,
                  content: { membership: "leave" },
                },
              ],
            },
          },
        },
      },
    ]);

    const res = await runAgentSyncPass(
      db,
      {
        principalId: PRINCIPAL_ID,
        agentUserId: AGENT_USER_ID,
        ownerUserId: OWNER_USER_ID,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        runtime: "private-agent",
        since: null,
        roomStates: createAgentRoomStateStore(),
      },
      { client, port },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(leaveRoom).toHaveBeenCalledWith(ROOM_ID);
    expect(discardRoomKey).toHaveBeenCalledWith(ROOM_ID);
    expect(tables.agent_thread_grants[0]?.state).toBe("revoked");
    expect(tables.agent_thread_grants[0]?.revoke_reason).toBe("owner-left");
    expect(tables.agent_thread_grants[1]?.state).toBe("revoked");
    expect(tables.agent_thread_grants[1]?.revoke_reason).toBe("removed");
  });

  it("delivers only encrypted x.artifact.embed to joined humans, excluding all agents", async () => {
    const { db } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [makeGrant({ state: "active" })],
    });
    const { port, prepareRoom, encryptRoomEvent } = makeMockPort();
    const { client, sendEncryptedEmbed } = makeMockClient();
    const roomStates = createAgentRoomStateStore();
    roomStates.applyStateEvents(ROOM_ID, [
      {
        type: "m.room.encryption",
        state_key: "",
        sender: OWNER_MATRIX_ID,
        content: { algorithm: HYBRID_ROOM_ALGORITHM },
      },
      {
        type: "m.room.member",
        state_key: OWNER_MATRIX_ID,
        sender: OWNER_MATRIX_ID,
        content: { membership: "join" },
      },
      {
        type: "m.room.member",
        state_key: HUMAN_BOB_ID,
        sender: HUMAN_BOB_ID,
        content: { membership: "join" },
      },
      // Invited human must NOT receive keys (joined only).
      {
        type: "m.room.member",
        state_key: "@ddddddddddddddddddddd:home.test",
        sender: OWNER_MATRIX_ID,
        content: { membership: "invite" },
      },
      // Joined agent accounts (own agent, foreign a..., and p...-named user listed in x.agent.principal)
      {
        type: "m.room.member",
        state_key: AGENT_USER_ID,
        sender: AGENT_USER_ID,
        content: { membership: "join" },
      },
      {
        type: "m.room.member",
        state_key: OTHER_AGENT_ID,
        sender: OTHER_AGENT_ID,
        content: { membership: "join" },
      },
      {
        type: "m.room.member",
        state_key: "@sneakyagent1234567890:foreign.test",
        sender: "@sneakyagent1234567890:foreign.test",
        content: { membership: "join" },
      },
      {
        type: "x.agent.principal",
        state_key: AGENT_USER_ID,
        sender: AGENT_USER_ID,
        content: { v: 1, owner: OWNER_MATRIX_ID, runtime: "private-agent" },
      },
      {
        type: "x.agent.grant",
        state_key: HUMAN_BOB_ID,
        sender: HUMAN_BOB_ID,
        content: { v: 1, agents: ["@sneakyagent1234567890:foreign.test"] },
      },
    ]);

    const res = await deliverEncryptedEmbed(
      db,
      {
        principalId: PRINCIPAL_ID,
        grantId: GRANT_ID,
        txnId: "txn-deliver-1",
        embed: makeValidEmbed(),
      },
      {
        client,
        port,
        roomStates,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        pool: makePool(),
        env: VALID_ENV,
      },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.recipients).toEqual([OWNER_MATRIX_ID, HUMAN_BOB_ID]);
    expect(prepareRoom).toHaveBeenCalledWith(ROOM_ID, [OWNER_MATRIX_ID, HUMAN_BOB_ID]);
    expect(encryptRoomEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: ROOM_ID,
        members: [OWNER_MATRIX_ID, HUMAN_BOB_ID],
        type: ARTIFACT_EMBED_EVENT_TYPE,
      }),
    );
    expect(sendEncryptedEmbed).toHaveBeenCalledTimes(1);
  });

  it("refuses revoked, expired, non-hybrid, and lease-busy deliveries", async () => {
    const roomStates = createAgentRoomStateStore();
    roomStates.applyStateEvents(ROOM_ID, [
      {
        type: "m.room.encryption",
        state_key: "",
        sender: OWNER_MATRIX_ID,
        content: { algorithm: HYBRID_ROOM_ALGORITHM },
      },
      {
        type: "m.room.member",
        state_key: OWNER_MATRIX_ID,
        sender: OWNER_MATRIX_ID,
        content: { membership: "join" },
      },
      {
        type: "m.room.member",
        state_key: AGENT_USER_ID,
        sender: AGENT_USER_ID,
        content: { membership: "join" },
      },
    ]);

    // 1. Revoked grant (read fresh from DB)
    {
      const { db } = makeFakeDb({
        principals: [makePrincipal()],
        grants: [makeGrant({ state: "revoked", revoke_reason: "owner" })],
      });
      const { port } = makeMockPort();
      const { client } = makeMockClient();
      const res = await deliverEncryptedEmbed(
        db,
        { principalId: PRINCIPAL_ID, grantId: GRANT_ID, txnId: "t1", embed: makeValidEmbed() },
        { client, port, roomStates, ownerMatrixUserId: OWNER_MATRIX_ID, pool: makePool(), env: VALID_ENV },
      );
      expect(res).toEqual({ ok: false, reason: "grant-revoked", revokeReason: "owner" });
    }

    // 2. Expired grant
    {
      const { db, tables } = makeFakeDb({
        principals: [makePrincipal()],
        grants: [makeGrant({ state: "active", expires_at: "2026-01-01T00:00:00.000Z" })],
      });
      const { port } = makeMockPort();
      const { client } = makeMockClient();
      const res = await deliverEncryptedEmbed(
        db,
        { principalId: PRINCIPAL_ID, grantId: GRANT_ID, txnId: "t2", embed: makeValidEmbed() },
        {
          client,
          port,
          roomStates,
          ownerMatrixUserId: OWNER_MATRIX_ID,
          pool: makePool(),
          env: VALID_ENV,
          now: () => new Date("2026-12-13T00:00:00.000Z"),
        },
      );
      expect(res).toEqual({ ok: false, reason: "grant-expired" });
      expect(tables.agent_thread_grants[0]?.state).toBe("revoked");
      expect(tables.agent_thread_grants[0]?.revoke_reason).toBe("expired");
    }

    // 3. Non-hybrid room refused
    {
      const { db } = makeFakeDb({
        principals: [makePrincipal()],
        grants: [makeGrant({ state: "active" })],
      });
      const { port } = makeMockPort();
      const { client } = makeMockClient();
      const nonHybridStates = createAgentRoomStateStore();
      nonHybridStates.applyStateEvents(ROOM_ID, [
        {
          type: "m.room.encryption",
          state_key: "",
          sender: OWNER_MATRIX_ID,
          content: { algorithm: "m.megolm.v1.aes-sha2" },
        },
      ]);
      const res = await deliverEncryptedEmbed(
        db,
        { principalId: PRINCIPAL_ID, grantId: GRANT_ID, txnId: "t3", embed: makeValidEmbed() },
        { client, port, roomStates: nonHybridStates, ownerMatrixUserId: OWNER_MATRIX_ID, pool: makePool(), env: VALID_ENV },
      );
      expect(res).toEqual({ ok: false, reason: "room-unsupported" });
    }

    // 4. Busy advisory lease refused
    {
      const { db } = makeFakeDb({
        principals: [makePrincipal()],
        grants: [makeGrant({ state: "active" })],
      });
      const { port } = makeMockPort();
      const { client } = makeMockClient();
      const res = await deliverEncryptedEmbed(
        db,
        { principalId: PRINCIPAL_ID, grantId: GRANT_ID, txnId: "t4", embed: makeValidEmbed() },
        { client, port, roomStates, ownerMatrixUserId: OWNER_MATRIX_ID, pool: makePool(true), env: VALID_ENV },
      );
      expect(res).toEqual({ ok: false, reason: "lease-busy" });
    }
  });

  it("never auto-acknowledges human identity changes; supports explicit audited acknowledgement and session discard", async () => {
    const audits: AuditEventInput[] = [];
    const { db } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [makeGrant({ state: "active" })],
    });
    const { port, prepareRoom, acknowledgeIdentityChange, identityState, discardRoomKey } =
      makeMockPort();
    const { client, sendEncryptedEmbed } = makeMockClient();
    const roomStates = createAgentRoomStateStore();
    roomStates.applyStateEvents(ROOM_ID, [
      {
        type: "m.room.encryption",
        state_key: "",
        sender: OWNER_MATRIX_ID,
        content: { algorithm: HYBRID_ROOM_ALGORITHM },
      },
      {
        type: "m.room.member",
        state_key: OWNER_MATRIX_ID,
        sender: OWNER_MATRIX_ID,
        content: { membership: "join" },
      },
      {
        type: "m.room.member",
        state_key: HUMAN_BOB_ID,
        sender: HUMAN_BOB_ID,
        content: { membership: "join" },
      },
      {
        type: "m.room.member",
        state_key: AGENT_USER_ID,
        sender: AGENT_USER_ID,
        content: { membership: "join" },
      },
    ]);

    prepareRoom.mockResolvedValueOnce({
      ok: false,
      error: {
        code: "identity-needs-acknowledgement",
        message: "identity changed",
        users: [HUMAN_BOB_ID],
      },
    } as never);

    const sessionTracker = createAgentSessionTracker(SESSION_IDLE_DISCARD_MS);
    let nowMs = 1_000_000;

    // Delivery fails with identity-needs-acknowledgement and NEVER calls acknowledgeIdentityChange.
    const failRes = await deliverEncryptedEmbed(
      db,
      { principalId: PRINCIPAL_ID, grantId: GRANT_ID, txnId: "t1", embed: makeValidEmbed() },
      {
        client,
        port,
        roomStates,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        sessionTracker,
        pool: makePool(),
        env: VALID_ENV,
        now: () => new Date(nowMs),
      },
    );
    expect(failRes).toEqual({
      ok: false,
      reason: "identity-needs-acknowledgement",
      users: [HUMAN_BOB_ID],
    });
    expect(acknowledgeIdentityChange).not.toHaveBeenCalled();
    expect(sendEncryptedEmbed).not.toHaveBeenCalled();

    // Explicit audited acknowledgement by owner
    identityState.mockResolvedValueOnce({
      ok: true,
      value: {
        kind: "changed",
        userId: HUMAN_BOB_ID,
        masterKey: "mk-new",
        previousMasterKey: "mk-old",
        was: "pinned",
      },
    } as never);

    const ackRes = await acknowledgeHumanIdentityForAgent(
      db,
      {
        principalId: PRINCIPAL_ID,
        ownerUserId: OWNER_USER_ID,
        targetUserId: HUMAN_BOB_ID,
        roomId: ROOM_ID,
      },
      {
        port,
        sessionTracker,
        pool: makePool(),
        env: VALID_ENV,
        audit: async (e) => {
          audits.push(e);
        },
      },
    );
    expect(ackRes).toEqual({ ok: true, action: "pinned", syncWithinMs: 60_000 });
    expect(acknowledgeIdentityChange).toHaveBeenCalledWith(HUMAN_BOB_ID);
    expect(discardRoomKey).toHaveBeenCalledTimes(1);
    expect(audits.some((a) => a.action === "agent.identity.acknowledged")).toBe(true);

    // Next delivery discards outbound key again (post-ack discard flag) and succeeds.
    const ok1 = await deliverEncryptedEmbed(
      db,
      { principalId: PRINCIPAL_ID, grantId: GRANT_ID, txnId: "t2", embed: makeValidEmbed() },
      {
        client,
        port,
        roomStates,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        sessionTracker,
        pool: makePool(),
        env: VALID_ENV,
        now: () => new Date(nowMs),
      },
    );
    expect(ok1.ok).toBe(true);
    expect(discardRoomKey).toHaveBeenCalledTimes(2);

    // Immediate delivery (within idle window) reuses outbound session (no discard).
    nowMs += 10_000;
    const ok2 = await deliverEncryptedEmbed(
      db,
      { principalId: PRINCIPAL_ID, grantId: GRANT_ID, txnId: "t3", embed: makeValidEmbed() },
      {
        client,
        port,
        roomStates,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        sessionTracker,
        pool: makePool(),
        env: VALID_ENV,
        now: () => new Date(nowMs),
      },
    );
    expect(ok2.ok).toBe(true);
    expect(discardRoomKey).toHaveBeenCalledTimes(2);

    // Idle > SESSION_IDLE_DISCARD_MS triggers discardRoomKey before next delivery.
    nowMs += SESSION_IDLE_DISCARD_MS + 1_000;
    const ok3 = await deliverEncryptedEmbed(
      db,
      { principalId: PRINCIPAL_ID, grantId: GRANT_ID, txnId: "t4", embed: makeValidEmbed() },
      {
        client,
        port,
        roomStates,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        sessionTracker,
        pool: makePool(),
        env: VALID_ENV,
        now: () => new Date(nowMs),
      },
    );
    expect(ok3.ok).toBe(true);
    expect(discardRoomKey).toHaveBeenCalledTimes(3);
  });

  it("refuses acknowledging an agent user ID", async () => {
    const { db } = makeFakeDb({ principals: [makePrincipal()] });
    const { port } = makeMockPort();
    const res = await acknowledgeHumanIdentityForAgent(
      db,
      {
        principalId: PRINCIPAL_ID,
        ownerUserId: OWNER_USER_ID,
        targetUserId: OTHER_AGENT_ID,
      },
      { port, pool: makePool(), env: VALID_ENV },
    );
    expect(res).toEqual({ ok: false, reason: "target-is-agent" });
  });

  it("handles store loss (identity-exists on bootstrapCrossSigning) by revoking grants with identity-changed", async () => {
    const { db, tables } = makeFakeDb({
      principals: [makePrincipal({ device_id: null })],
      grants: [makeGrant({ state: "active" })],
    });
    const { port, bootstrapCrossSigning } = makeMockPort();
    bootstrapCrossSigning.mockResolvedValueOnce({
      ok: false,
      error: { code: "identity-exists", message: "identity exists" },
    } as never);
    const { client } = makeMockClient();

    const gateway = createAgentGateway({
      db,
      principalId: PRINCIPAL_ID,
      agentUserId: AGENT_USER_ID,
      ownerUserId: OWNER_USER_ID,
      ownerMatrixUserId: OWNER_MATRIX_ID,
      runtime: "private-agent",
      client,
      port,
      pool: makePool(),
      env: VALID_ENV,
      audit: async () => undefined,
    });

    const res = await gateway.bootstrap({
      loginToken: crypto.randomUUID(),
      storeName: null,
      passphrase: null,
    });
    expect(res).toEqual({ ok: false, reason: "identity-changed" });
    expect(tables.agent_thread_grants[0]?.state).toBe("revoked");
    expect(tables.agent_thread_grants[0]?.revoke_reason).toBe("identity-changed");
  });

  it("ignores spoofed x.agent.grant (state_key !== sender) and prevents unauthorized grant activation", async () => {
    const { db, tables } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [makeGrant({ state: "pending", activated_at: null })],
    });
    const { port } = makeMockPort();
    const { client, leaveRoom, sendAgentPrincipalState } = makeMockClient([
      {
        nextBatch: "s1",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: {
          invite: {},
          join: {
            [ROOM_ID]: {
              stateEvents: [
                {
                  type: "m.room.encryption",
                  state_key: "",
                  sender: OWNER_MATRIX_ID,
                  content: { algorithm: HYBRID_ROOM_ALGORITHM },
                },
                {
                  type: "m.room.member",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { membership: "join" },
                },
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: AGENT_USER_ID,
                  content: { membership: "join" },
                },
                {
                  type: "x.agent.grant",
                  state_key: OWNER_MATRIX_ID,
                  sender: HUMAN_BOB_ID,
                  content: { v: 1, agents: [AGENT_USER_ID] },
                },
              ],
            },
          },
          leave: {},
        },
      },
    ]);

    const roomStates = createAgentRoomStateStore();
    const res = await runAgentSyncPass(
      db,
      {
        principalId: PRINCIPAL_ID,
        agentUserId: AGENT_USER_ID,
        ownerUserId: OWNER_USER_ID,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        runtime: "private-agent",
        since: null,
        roomStates,
      },
      { client, port },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(sendAgentPrincipalState).not.toHaveBeenCalled();
    expect(leaveRoom).toHaveBeenCalledWith(ROOM_ID);
    expect(res.summary.activatedRoomIds).toEqual([]);
    expect(res.summary.rejectedRooms).toEqual([{ roomId: ROOM_ID, reason: "missing-room-grant-state" }]);
    expect(tables.agent_thread_grants[0]?.state).toBe("revoked");
    expect(tables.agent_thread_grants[0]?.revoke_reason).toBe("removed");
  });

  it("ignores spoofed x.agent.grant clear/empty (state_key !== sender) so an attacker cannot revoke an active grant", async () => {
    const { db, tables } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [makeGrant({ state: "active" })],
    });
    const { port } = makeMockPort();
    const { client, leaveRoom } = makeMockClient([
      {
        nextBatch: "s1",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: {
          invite: {},
          join: {
            [ROOM_ID]: {
              stateEvents: [
                {
                  type: "m.room.encryption",
                  state_key: "",
                  sender: OWNER_MATRIX_ID,
                  content: { algorithm: HYBRID_ROOM_ALGORITHM },
                },
                {
                  type: "m.room.member",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { membership: "join" },
                },
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: AGENT_USER_ID,
                  content: { membership: "join" },
                },
                {
                  type: "x.agent.grant",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { v: 1, agents: [AGENT_USER_ID] },
                },
                // Attacker tries both empty agents array and `{}` under owner's state_key.
                {
                  type: "x.agent.grant",
                  state_key: OWNER_MATRIX_ID,
                  sender: HUMAN_BOB_ID,
                  content: { v: 1, agents: [] },
                },
                {
                  type: "x.agent.grant",
                  state_key: OWNER_MATRIX_ID,
                  sender: HUMAN_BOB_ID,
                  content: {},
                },
              ],
            },
          },
          leave: {},
        },
      },
    ]);

    const roomStates = createAgentRoomStateStore();
    const res = await runAgentSyncPass(
      db,
      {
        principalId: PRINCIPAL_ID,
        agentUserId: AGENT_USER_ID,
        ownerUserId: OWNER_USER_ID,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        runtime: "private-agent",
        since: null,
        roomStates,
      },
      { client, port },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(leaveRoom).not.toHaveBeenCalled();
    expect(res.summary.revokedRooms).toEqual([]);
    expect(tables.agent_thread_grants[0]?.state).toBe("active");
    expect(roomStates.get(ROOM_ID)?.grantsByOwner.get(OWNER_MATRIX_ID)).toEqual({
      v: 1,
      agents: [AGENT_USER_ID],
    });
  });

  it("ignores spoofed x.agent.principal (state_key !== sender) and excludes foreign self-declared agents", () => {
    const roomStates = createAgentRoomStateStore();
    const foreignSelfDeclaredAgent = "@foreignagent123:other.test";

    roomStates.applyStateEvents(ROOM_ID, [
      {
        type: "m.room.member",
        state_key: OWNER_MATRIX_ID,
        sender: OWNER_MATRIX_ID,
        content: { membership: "join" },
      },
      {
        type: "m.room.member",
        state_key: HUMAN_BOB_ID,
        sender: HUMAN_BOB_ID,
        content: { membership: "join" },
      },
      {
        type: "m.room.member",
        state_key: OTHER_AGENT_ID,
        sender: OTHER_AGENT_ID,
        content: { membership: "join" },
      },
      {
        type: "m.room.member",
        state_key: foreignSelfDeclaredAgent,
        sender: foreignSelfDeclaredAgent,
        content: { membership: "join" },
      },
      // Valid self-declared principal for OTHER_AGENT_ID.
      {
        type: "x.agent.principal",
        state_key: OTHER_AGENT_ID,
        sender: OTHER_AGENT_ID,
        content: { v: 1, owner: OWNER_MATRIX_ID, runtime: "private-agent" },
      },
      // Spoofed attempts by attacker to delete OTHER_AGENT_ID or mark HUMAN_BOB_ID as an agent.
      {
        type: "x.agent.principal",
        state_key: OTHER_AGENT_ID,
        sender: HUMAN_BOB_ID,
        content: {},
      },
      {
        type: "x.agent.principal",
        state_key: HUMAN_BOB_ID,
        sender: OWNER_MATRIX_ID,
        content: { v: 1, owner: OWNER_MATRIX_ID, runtime: "private-agent" },
      },
      // Foreign homeserver self-declared agent (state_key === sender, non-@a... localpart).
      {
        type: "x.agent.principal",
        state_key: foreignSelfDeclaredAgent,
        sender: foreignSelfDeclaredAgent,
        content: { v: 1, owner: HUMAN_BOB_ID, runtime: "computer" },
      },
    ]);

    const state = roomStates.get(ROOM_ID);
    expect(state?.principalsByAgent.get(OTHER_AGENT_ID)).toEqual({
      v: 1,
      owner: OWNER_MATRIX_ID,
      runtime: "private-agent",
    });
    expect(state?.principalsByAgent.has(HUMAN_BOB_ID)).toBe(false);
    expect(state?.principalsByAgent.get(foreignSelfDeclaredAgent)).toEqual({
      v: 1,
      owner: HUMAN_BOB_ID,
      runtime: "computer",
    });
    expect(roomStates.listJoinedHumanMembers(ROOM_ID, AGENT_USER_ID)).toEqual([
      OWNER_MATRIX_ID,
      HUMAN_BOB_ID,
    ]);
  });

  it("revokes active grant (reason: owner) and leaves room when genuine owner clears x.agent.grant with {}", async () => {
    const { db, tables } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [makeGrant({ state: "active" })],
    });
    const { port, discardRoomKey } = makeMockPort();
    const { client, leaveRoom } = makeMockClient([
      {
        nextBatch: "s1",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: {
          invite: {},
          join: {
            [ROOM_ID]: {
              stateEvents: [
                {
                  type: "m.room.encryption",
                  state_key: "",
                  sender: OWNER_MATRIX_ID,
                  content: { algorithm: HYBRID_ROOM_ALGORITHM },
                },
                {
                  type: "m.room.member",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { membership: "join" },
                },
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: AGENT_USER_ID,
                  content: { membership: "join" },
                },
                {
                  type: "x.agent.grant",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: {},
                },
              ],
            },
          },
          leave: {},
        },
      },
    ]);

    const roomStates = createAgentRoomStateStore();
    const res = await runAgentSyncPass(
      db,
      {
        principalId: PRINCIPAL_ID,
        agentUserId: AGENT_USER_ID,
        ownerUserId: OWNER_USER_ID,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        runtime: "private-agent",
        since: null,
        roomStates,
      },
      { client, port },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(leaveRoom).toHaveBeenCalledWith(ROOM_ID);
    expect(discardRoomKey).toHaveBeenCalledWith(ROOM_ID);
    expect(res.summary.revokedRooms).toEqual([{ roomId: ROOM_ID, reason: "owner" }]);
    expect(tables.agent_thread_grants[0]?.state).toBe("revoked");
    expect(tables.agent_thread_grants[0]?.revoke_reason).toBe("owner");
  });

  it("fails closed when grant expires_at is unparseable", async () => {
    const { db, tables } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [makeGrant({ state: "active", expires_at: "not-a-valid-timestamp" })],
    });
    const { port } = makeMockPort();
    const { client } = makeMockClient();
    const roomStates = createAgentRoomStateStore();
    roomStates.applyStateEvents(ROOM_ID, [
      {
        type: "m.room.encryption",
        state_key: "",
        sender: OWNER_MATRIX_ID,
        content: { algorithm: HYBRID_ROOM_ALGORITHM },
      },
      {
        type: "m.room.member",
        state_key: OWNER_MATRIX_ID,
        sender: OWNER_MATRIX_ID,
        content: { membership: "join" },
      },
      {
        type: "m.room.member",
        state_key: AGENT_USER_ID,
        sender: AGENT_USER_ID,
        content: { membership: "join" },
      },
    ]);

    const res = await deliverEncryptedEmbed(
      db,
      { principalId: PRINCIPAL_ID, grantId: GRANT_ID, txnId: "t-bad-exp", embed: makeValidEmbed() },
      { client, port, roomStates, ownerMatrixUserId: OWNER_MATRIX_ID, pool: makePool(), env: VALID_ENV },
    );

    expect(res).toEqual({ ok: false, reason: "grant-expired" });
    expect(tables.agent_thread_grants[0]?.state).toBe("revoked");
    expect(tables.agent_thread_grants[0]?.revoke_reason).toBe("expired");
  });

  it("fails cleanly with db-error if persisting device_id fails during bootstrap", async () => {
    const { db } = makeFakeDb({
      principals: [makePrincipal({ device_id: null })],
      grants: [],
    });
    const origFrom = db.from.bind(db);
    const failingDb = {
      from(table: string) {
        const q = origFrom(table) as unknown as {
          update: (patch: Record<string, unknown>) => unknown;
          maybeSingle: () => Promise<unknown>;
        };
        if (table === "agent_principals") {
          const origUpdate = q.update.bind(q);
          q.update = (patch: Record<string, unknown>) => {
            origUpdate(patch);
            q.maybeSingle = async () => ({ data: null, error: { message: "db write failed" } });
            return q;
          };
        }
        return q;
      },
    } as unknown as Db;

    const { port } = makeMockPort();
    const { client } = makeMockClient();
    const gateway = createAgentGateway({
      db: failingDb,
      principalId: PRINCIPAL_ID,
      agentUserId: AGENT_USER_ID,
      ownerUserId: OWNER_USER_ID,
      ownerMatrixUserId: OWNER_MATRIX_ID,
      runtime: "private-agent",
      client,
      port,
      pool: makePool(),
      env: VALID_ENV,
    });

    const res = await gateway.bootstrap({
      loginToken: crypto.randomUUID(),
      storeName: null,
      passphrase: null,
    });
    expect(res).toEqual({ ok: false, reason: "db-error" });
    expect(port.open).not.toHaveBeenCalled();
  });

  it("validates targetUserId upfront in acknowledgeHumanIdentityForAgent before acquiring lease", async () => {
    const { db } = makeFakeDb({ principals: [makePrincipal()] });
    const { port } = makeMockPort();
    const connectSpy = vi.fn(async () => {
      throw new Error("should not acquire lease");
    });
    const pool: LeasePool = { connect: connectSpy };

    const res = await acknowledgeHumanIdentityForAgent(
      db,
      {
        principalId: PRINCIPAL_ID,
        ownerUserId: OWNER_USER_ID,
        targetUserId: "not-a-matrix-user-id",
      },
      { port, pool, env: VALID_ENV },
    );

    expect(res).toEqual({ ok: false, reason: "invalid-target-user" });
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("retries activating a still-pending joined room on later sync passes after a retryable state publish failure", async () => {
    const { db, tables } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [makeGrant({ state: "pending", activated_at: null })],
    });
    const { port } = makeMockPort();
    const { client, sendAgentPrincipalState } = makeMockClient([
      {
        nextBatch: "s1",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: {
          invite: {},
          join: {
            [ROOM_ID]: {
              stateEvents: [
                {
                  type: "m.room.encryption",
                  state_key: "",
                  sender: OWNER_MATRIX_ID,
                  content: { algorithm: HYBRID_ROOM_ALGORITHM },
                },
                {
                  type: "m.room.member",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { membership: "join" },
                },
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: AGENT_USER_ID,
                  content: { membership: "join" },
                },
                {
                  type: "x.agent.grant",
                  state_key: OWNER_MATRIX_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { v: 1, agents: [AGENT_USER_ID] },
                },
              ],
            },
          },
          leave: {},
        },
      },
      {
        nextBatch: "s2",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: { invite: {}, join: {}, leave: {} },
      },
    ]);

    sendAgentPrincipalState.mockResolvedValueOnce({
      ok: false,
      code: "rate-limited",
      status: 429,
      retryable: true,
      retryAfterMs: 1_500,
    } as never);

    const roomStates = createAgentRoomStateStore();
    const first = await runAgentSyncPass(
      db,
      {
        principalId: PRINCIPAL_ID,
        agentUserId: AGENT_USER_ID,
        ownerUserId: OWNER_USER_ID,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        runtime: "private-agent",
        since: null,
        roomStates,
      },
      { client, port },
    );
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.summary.activatedRoomIds).toEqual([]);
    }
    expect(tables.agent_thread_grants[0]?.state).toBe("pending");

    const second = await runAgentSyncPass(
      db,
      {
        principalId: PRINCIPAL_ID,
        agentUserId: AGENT_USER_ID,
        ownerUserId: OWNER_USER_ID,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        runtime: "private-agent",
        since: "s1",
        roomStates,
      },
      { client, port },
    );
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.summary.activatedRoomIds).toEqual([ROOM_ID]);
    }
    expect(tables.agent_thread_grants[0]?.state).toBe("active");
    expect(sendAgentPrincipalState).toHaveBeenCalledTimes(2);
  });

  it("retries joining a verified invite on later sync passes after a retryable join failure", async () => {
    const { db } = makeFakeDb({
      principals: [makePrincipal()],
      grants: [makeGrant({ state: "pending", activated_at: null })],
    });
    const { port } = makeMockPort();
    const { client, joinRoom } = makeMockClient([
      {
        nextBatch: "s1",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: {
          invite: {
            [ROOM_ID]: {
              inviteStateEvents: [
                {
                  type: "m.room.member",
                  state_key: AGENT_USER_ID,
                  sender: OWNER_MATRIX_ID,
                  content: { membership: "invite" },
                },
              ],
            },
          },
          join: {},
          leave: {},
        },
      },
      {
        nextBatch: "s2",
        toDevice: [],
        toDeviceDroppedCount: 0,
        deviceLists: { changed: [], left: [] },
        oneTimeKeyCounts: {},
        unusedFallbackKeyTypes: [],
        rooms: { invite: {}, join: {}, leave: {} },
      },
    ]);

    joinRoom.mockResolvedValueOnce({
      ok: false,
      code: "rate-limited",
      status: 429,
      retryable: true,
      retryAfterMs: 1_500,
    } as never);

    const roomStates = createAgentRoomStateStore();
    const first = await runAgentSyncPass(
      db,
      {
        principalId: PRINCIPAL_ID,
        agentUserId: AGENT_USER_ID,
        ownerUserId: OWNER_USER_ID,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        runtime: "private-agent",
        since: null,
        roomStates,
      },
      { client, port },
    );
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.summary.joinedRoomIds).toEqual([]);
      expect(first.summary.declinedInvites).toEqual([]);
    }

    const second = await runAgentSyncPass(
      db,
      {
        principalId: PRINCIPAL_ID,
        agentUserId: AGENT_USER_ID,
        ownerUserId: OWNER_USER_ID,
        ownerMatrixUserId: OWNER_MATRIX_ID,
        runtime: "private-agent",
        since: "s1",
        roomStates,
      },
      { client, port },
    );
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.summary.joinedRoomIds).toEqual([ROOM_ID]);
    }
    expect(joinRoom).toHaveBeenCalledTimes(2);
  });
});
