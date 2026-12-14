// @vitest-environment node
// The send path: refusals, recipients, prepareRoom → encryptRoomEvent →
// sendEncrypted, one transaction id per message kept across retries and
// reloads, the local echo, the per-room order, every blocking error, and no
// plaintext in any request body or in the store.

import { afterAll, describe, expect, it } from "vitest";
import { portError, PortDouble } from "@/__tests__/support/chatPortDouble";
import {
    BOB,
    encrypted,
    encryptionEvent,
    harness,
    initialRoom,
    joined,
    memberEvent,
    ROOM,
    ROOM2,
    roomPath,
    started,
    syncBody,
    USER,
    type Harness,
    installPlaintextScan,
    InspectableIdbStore,
} from "@/__tests__/support/chatHarness";
import { assertFileInvariants, everyRequest } from "@/__tests__/support/matrixFakeHomeserver";
import type { EncryptInput } from "./cryptoPortTypes";
import type { EventState } from "./model";
import type { OutboxRecord } from "./store";
import { MAX_TEXT_BYTES } from "./client";

const SECRETS: string[] = [];
afterAll(() => {
    assertFileInvariants();
    // No request any test in this file made carried a message's text.
    for (const r of everyRequest()) for (const s of SECRETS) expect(r.body ?? "").not.toContain(s);
});
// And after every test: no message text in any request, store or log (the harness's scan).
installPlaintextScan();

const secret = (s: string) => {
    SECRETS.push(s);
    return s;
};

const sendPath = (roomId = ROOM) => `${roomPath(roomId)}/send/m.room.encrypted/`;
const sends = (h: Harness) => h.hs.seen.filter((s) => s.method === "PUT");
const own = (h: Harness, roomId = ROOM): EventState[] => (h.client.timeline(roomId)?.entries ?? []).filter((e) => e.key.startsWith("local:")).map((e) => e.state);
const txnOf = (path: string) => decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
const sentState = (text: string | null): EventState => ({ s: "sent", text });

async function send(h: Harness, text: string, roomId = ROOM): Promise<string> {
    const r = h.client.sendText(roomId, text);
    if (!r.ok) throw new Error(`refused: ${r.code}`);
    return r.key;
}

describe("refusals", () => {
    it("every refusal is typed, and nothing is sent", async () => {
        const h = await harness();
        expect(h.client.sendText(ROOM, "x")).toEqual({ ok: false, code: "not-running" });
        await started(h, syncBody("s1", {
            join: {
                [ROOM]: joined({ state: [encryptionEvent()] }),
                [ROOM2]: joined({ state: [] }),
            },
            leave: { "!gone:hs.example": joined({ state: [encryptionEvent()] }) },
        }));
        expect(h.client.sendText("!nope:hs.example", "x")).toEqual({ ok: false, code: "unknown-room" });
        // A room we left is pruned with the sync that says so.
        expect(h.client.sendText("!gone:hs.example", "x")).toEqual({ ok: false, code: "unknown-room" });
        expect(h.client.sendText(ROOM2, "x")).toEqual({ ok: false, code: "room-not-encrypted" });
        expect(h.client.sendText(ROOM, "  \n ")).toEqual({ ok: false, code: "empty" });
        expect(h.client.sendText(ROOM, 7 as unknown as string)).toEqual({ ok: false, code: "empty" });
        expect(h.client.sendText(ROOM, "a\uD800b")).toEqual({ ok: false, code: "invalid-text" });
        expect(h.client.sendText(ROOM, "é".repeat(MAX_TEXT_BYTES / 2 + 1))).toEqual({ ok: false, code: "too-long" });
        expect(h.client.sendText(ROOM, "é".repeat(MAX_TEXT_BYTES / 2)).ok).toBe(true);
        await h.client.stop();
    });
});

describe("one message", () => {
    it("members → prepareRoom → encryptRoomEvent → sendEncrypted, then the echo replaces the local entry", async () => {
        const h = await harness();
        await started(h);
        const text = secret("hello @bob:hs.example SECRET-1");
        const key = await send(h, text);
        expect(own(h)[0]).toEqual({ s: "pending", phase: "encrypting", text });
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(own(h)).toEqual([sentState(text)]);
        const order = h.port.calls.map((c) => c.method).filter((m) => m === "prepareRoom" || m === "encryptRoomEvent");
        expect(order).toEqual(["prepareRoom", "encryptRoomEvent"]);
        const membersAt = h.hs.seen.findIndex((s) => s.path === `${roomPath(ROOM)}/members`);
        const putAt = h.hs.seen.findIndex((s) => s.method === "PUT");
        expect(membersAt).toBeGreaterThan(-1);
        expect(putAt).toBeGreaterThan(membersAt);
        // A mention stays plain text: no mention API, and an empty m.mentions.
        const input = h.port.callsOf("encryptRoomEvent")[0][0] as EncryptInput;
        // Joined members only: Carol (invited) gets no key until she joins.
        expect(input).toEqual({ roomId: ROOM, members: [USER, BOB], type: "m.room.message", content: { msgtype: "m.text", body: text, "m.mentions": {} } });
        expect(h.port.callsOf("prepareRoom")[0]).toEqual([ROOM, [USER, BOB]]);
        const put = sends(h)[0];
        expect(put.path.startsWith(sendPath())).toBe(true);
        expect(JSON.parse(put.body as string)).toMatchObject({ algorithm: expect.any(String), ciphertext: expect.stringMatching(/^opaque-/) });
        expect(h.store.outbox.size).toBe(0);
        // The server's copy comes back with our transaction id: one entry.
        const txnId = txnOf(put.path);
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [{ type: "m.room.encrypted", event_id: "$sent1:hs.example", sender: USER, origin_server_ts: 9, content: JSON.parse(put.body as string), unsigned: { transaction_id: txnId } }] }) } }));
        await h.until(() => own(h).length === 0, "the echo reconciled");
        const entries = h.client.timeline(ROOM)?.entries ?? [];
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ eventId: "$sent1:hs.example", state: { s: "decrypted", content: { kind: "text", body: text } } });
        expect(key).toBe(`local:${txnId}`);
        expect(h.store.dump()).not.toContain("SECRET-1");
        await h.client.stop();
    });

    it("an echo matched by event id only (no transaction id) also reconciles", async () => {
        const h = await harness();
        await started(h);
        await send(h, "x");
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [encrypted(h.port, { sender: USER, eventId: "$sent1:hs.example", body: "x" })] }) } }));
        await h.until(() => own(h).length === 0, "reconciled");
        await h.client.stop();
    });

    it("the echo arriving before the PUT answers: one entry, never a second", async () => {
        const h = await harness();
        await started(h);
        let answer: () => void = () => undefined;
        h.sends.push(() => new Promise((r) => (answer = () => r({ json: { event_id: "$e:hs.example" } }))));
        await send(h, "x");
        await h.until(() => sends(h).length === 1, "PUT in flight");
        const txnId = txnOf(sends(h)[0].path);
        h.syncs.push(syncBody("s2", { join: { [ROOM]: joined({ timeline: [encrypted(h.port, { sender: USER, eventId: "$e:hs.example", body: "x", txnId })] }) } }));
        await h.until(() => h.client.status().phase === "live" && (h.client.timeline(ROOM)?.entries.length ?? 0) === 1 && own(h).length === 0, "echo shown");
        const before = h.events.length;
        answer();
        await h.until(() => h.events.length > before, "the PUT answer handled");
        expect(h.store.outbox.size).toBe(0);
        expect(h.client.timeline(ROOM)?.entries.map((e) => e.eventId)).toEqual(["$e:hs.example"]);
        await h.client.stop();
    });

    it.each<[string, unknown]>([
        ["unset", undefined],
        ["joined", "joined"],
        ["invited", "invited"],
        ["shared", "shared"],
        ["world_readable", "world_readable"],
        ["an unknown value", "weird"],
    ])("history visibility %s: keys go to joined members only, never to an invited one; the room shows its visibility", async (_name, v) => {
        const state = [encryptionEvent(), ...(v === undefined ? [] : [{ type: "m.room.history_visibility", state_key: "", sender: BOB, content: { history_visibility: v } }])];
        const h = await harness();
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state }) } }));
        expect(h.client.room(ROOM)?.historyVisibility).toBe(typeof v === "string" ? v : null);
        await send(h, "x");
        await h.until(() => h.port.callsOf("encryptRoomEvent").length === 1, "encrypted");
        expect(h.port.callsOf("prepareRoom")[0][1]).toEqual([USER, BOB]);
        expect((h.port.callsOf("encryptRoomEvent")[0][0] as EncryptInput).members).toEqual([USER, BOB]);
        await h.client.stop();
    });

    it("the filterRecipients seam can narrow the recipients", async () => {
        const h = await harness({ client: { filterRecipients: (_room, users) => users.filter((u) => u !== BOB) } });
        await started(h);
        await send(h, "x");
        await h.until(() => h.port.callsOf("prepareRoom").length === 1, "prepared");
        expect(h.port.callsOf("prepareRoom")[0][1]).toEqual([USER]);
        await h.client.stop();
    });

    it("always drops agents (namespace, x.agent.principal, x.agent.grant) from prepareRoom and encryptRoomEvent even without filterRecipients or with a permissive filter", async () => {
        const NS_AGENT = "@aaaaaaaaaaaaaaaaaaaaa:hs.example";
        const FOREIGN_NS_AGENT = "@a234567abcdef234567ab:foreign.example";
        const PRINCIPAL_AGENT = "@principal-bot:hs.example";
        const GRANT_AGENT = "@grant-bot:hs.example";
        const membersReply = {
            json: {
                chunk: [
                    memberEvent(USER, "join"),
                    memberEvent(BOB, "join"),
                    memberEvent(NS_AGENT, "join"),
                    memberEvent(FOREIGN_NS_AGENT, "join"),
                    memberEvent(PRINCIPAL_AGENT, "join"),
                    memberEvent(GRANT_AGENT, "join"),
                ],
            },
        };

        // Case 1: default options (no filterRecipients passed)
        const h1 = await harness({ members: () => membersReply });
        await started(h1, syncBody("s1", {
            join: {
                [ROOM]: joined({
                    state: [
                        encryptionEvent(),
                        memberEvent(USER, "join"),
                        memberEvent(BOB, "join"),
                        memberEvent(NS_AGENT, "join"),
                        memberEvent(FOREIGN_NS_AGENT, "join"),
                        memberEvent(PRINCIPAL_AGENT, "join"),
                        memberEvent(GRANT_AGENT, "join"),
                        { type: "x.agent.principal", state_key: PRINCIPAL_AGENT, sender: PRINCIPAL_AGENT, event_id: "$p1:hs.example", content: { v: 1, owner: BOB, runtime: "private-agent" } },
                        { type: "x.agent.grant", state_key: BOB, sender: BOB, event_id: "$g1:hs.example", content: { v: 1, agents: [GRANT_AGENT] } },
                    ],
                }),
            },
        }));
        await send(h1, "human secret for humans only");
        await h1.until(() => own(h1)[0]?.s === "sent", "sent");
        expect(h1.port.callsOf("prepareRoom")[0][1]).toEqual([USER, BOB]);
        expect((h1.port.callsOf("encryptRoomEvent")[0][0] as EncryptInput).members).toEqual([USER, BOB]);
        expect(h1.port.holdersOf(JSON.parse(sends(h1)[0].body as string))).toEqual([USER, BOB]);
        await h1.client.stop();

        // Case 2: custom filterRecipients that tries to keep everyone, re-inject an agent, or inject unjoined/malformed ids cannot bypass exclusion
        const h2 = await harness({
            members: () => membersReply,
            client: {
                filterRecipients: (_room, users) => [
                    ...users,
                    "@abbbbbbbbbbbbbbbbbbbb:hs.example",
                    "@carol-unjoined:hs.example",
                    "not-a-user",
                ],
            },
        });
        await started(h2, syncBody("s1", {
            join: {
                [ROOM]: joined({
                    state: [
                        encryptionEvent(),
                        memberEvent(USER, "join"),
                        memberEvent(BOB, "join"),
                        memberEvent(NS_AGENT, "join"),
                        memberEvent(FOREIGN_NS_AGENT, "join"),
                        memberEvent(PRINCIPAL_AGENT, "join"),
                        memberEvent(GRANT_AGENT, "join"),
                        { type: "x.agent.principal", state_key: PRINCIPAL_AGENT, sender: PRINCIPAL_AGENT, event_id: "$p2:hs.example", content: { v: 1, owner: BOB, runtime: "computer" } },
                        { type: "x.agent.grant", state_key: BOB, sender: BOB, event_id: "$g2:hs.example", content: { v: 1, agents: [GRANT_AGENT] } },
                    ],
                }),
            },
        }));
        await send(h2, "cannot bypass");
        await h2.until(() => own(h2)[0]?.s === "sent", "sent");
        expect(h2.port.callsOf("prepareRoom")[0][1]).toEqual([USER, BOB]);
        expect((h2.port.callsOf("encryptRoomEvent")[0][0] as EncryptInput).members).toEqual([USER, BOB]);
        await h2.client.stop();
    });
});

describe("order and retries", () => {
    it("messages in a room go one at a time, in order; another room's queue is independent", async () => {
        const h = await harness();
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent()] }), [ROOM2]: joined({ state: [encryptionEvent()] }) } }));
        const release = h.port.hold("prepareRoom");
        await send(h, "one");
        await send(h, "two");
        await send(h, "other", ROOM2);
        await h.until(() => sends(h).length === 1, "the other room sent");
        expect(sends(h)[0].path.startsWith(sendPath(ROOM2))).toBe(true);
        expect(own(h).map((s) => s.s)).toEqual(["pending", "pending"]);
        release();
        await h.until(() => sends(h).length === 3, "all sent");
        const texts = h.port.callsOf("encryptRoomEvent").map((c) => ((c[0] as EncryptInput).content as { body: string }).body);
        expect(texts).toEqual(["other", "one", "two"]);
        expect(sends(h).slice(1).every((s) => s.path.startsWith(sendPath()))).toBe(true);
        await h.client.stop();
    });

    it("a retryable failure retries with the same transaction id and the same ciphertext, with backoff", async () => {
        const h = await harness();
        await started(h);
        h.sends.push({ status: 502, json: {} }, { status: 500, json: {} });
        await send(h, "retry me");
        await h.until(() => sends(h).length === 1 && own(h)[0]?.s === "pending" && (own(h)[0] as { phase: string }).phase === "waiting", "waiting");
        expect(h.store.outbox.size).toBe(1);
        h.clock.advance(1_000);
        await h.until(() => sends(h).length === 2, "second try");
        h.clock.advance(2_000);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        const tries = sends(h);
        expect(tries).toHaveLength(3);
        expect(new Set(tries.map((t) => t.path)).size).toBe(1);
        expect(new Set(tries.map((t) => t.body)).size).toBe(1);
        expect(h.port.callsOf("encryptRoomEvent")).toHaveLength(1);
        await h.client.stop();
    });

    it("a rate limit longer than the session waits for is honoured", async () => {
        const h = await harness();
        await started(h);
        h.sends.push({ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 600_000 } });
        await send(h, "x");
        await h.until(() => (own(h)[0] as { phase?: string }).phase === "waiting", "waiting");
        h.clock.advance(599_999);
        await h.idle();
        expect(sends(h)).toHaveLength(1);
        h.clock.advance(1);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        await h.client.stop();
    });

    it("after the retries run out the message fails; later ones wait; retrySend and discardSend", async () => {
        const h = await harness({ tuning: { sendRetries: 1 } });
        await started(h);
        h.sends.push({ status: 500, json: {} }, { status: 500, json: {} });
        const first = await send(h, "first");
        const second = await send(h, "second");
        await h.until(() => sends(h).length === 1, "first try");
        h.clock.advance(1_000);
        await h.until(() => own(h)[0]?.s === "failed", "failed");
        expect(own(h)).toEqual([{ s: "failed", failure: { code: "not-sent", retryable: true }, text: "first" }, { s: "pending", phase: "queued", text: "second" }]);
        expect(h.client.retrySend(ROOM, second)).toBe(false);
        expect(h.client.discardSend(ROOM, second)).toBe(false);
        expect(h.client.retrySend(ROOM2, first)).toBe(false);
        expect(h.client.discardSend(ROOM2, first)).toBe(false);
        expect(h.client.retrySend(ROOM, first)).toBe(true);
        await h.until(() => own(h).every((s) => s.s === "sent"), "both sent");
        expect(txnOf(sends(h)[2].path)).toBe(txnOf(sends(h)[0].path));

        h.sends.push({ status: 403, json: { errcode: "M_FORBIDDEN" } });
        const third = await send(h, "third");
        const fourth = await send(h, "fourth");
        await h.until(() => own(h).some((s) => s.s === "failed"), "refused");
        expect(own(h).find((s) => s.s === "failed")).toEqual({ s: "failed", failure: { code: "not-sent", retryable: false }, text: "third" });
        expect(h.store.outbox.size).toBe(2 - 1);
        expect(h.client.discardSend(ROOM, third)).toBe(true);
        await h.until(() => own(h).filter((s) => s.s === "sent").length === 3, "fourth sent");
        expect(h.store.outbox.size).toBe(0);
        expect(fourth.startsWith("local:")).toBe(true);
        await h.client.stop();
    });

    it("ciphertext over the content limit is refused as too long, not retried", async () => {
        class Bulky extends PortDouble {
            override async encryptRoomEvent(input: EncryptInput) {
                const r = await super.encryptRoomEvent(input);
                return r.ok ? { ok: true as const, value: { ...r.value, content: { ...r.value.content, padding: "x".repeat(70_000) } } } : r;
            }
        }
        const h = await harness({ port: new Bulky() });
        await started(h);
        await send(h, "x");
        await h.until(() => own(h)[0]?.s === "failed", "failed");
        expect(own(h)[0]).toMatchObject({ failure: { code: "too-long" } });
        expect(sends(h)).toHaveLength(0);
        await h.client.stop();
    });

    it("the member list failing: retried when the failure is retryable", async () => {
        const h = await harness({ tuning: { sendRetries: 1 } });
        await started(h);
        h.hs.once("GET", `${roomPath(ROOM)}/members`, () => ({ status: 500, json: {} }));
        await send(h, "x");
        await h.until(() => (own(h)[0] as { phase?: string }).phase === "waiting", "waiting");
        h.clock.advance(1_000);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        await h.client.stop();
    });
});

describe("blocking errors from the port", () => {
    const failing = async (method: "prepareRoom" | "encryptRoomEvent", error: ReturnType<typeof portError>) => {
        const h = await harness();
        await started(h);
        h.port.errors[method] = [error];
        const key = await send(h, secret("blocked SECRET-2"));
        await h.until(() => own(h)[0]?.s === "failed", "failed");
        return { h, key, failure: (own(h)[0] as { failure: unknown }).failure };
    };

    it("identity needing acknowledgement names the users; own identity not ready gives its reason", async () => {
        const a = await failing("prepareRoom", portError({ code: "identity-needs-acknowledgement", users: [BOB] }));
        expect(a.failure).toEqual({ code: "identity-needs-acknowledgement", users: [BOB] });
        expect(sends(a.h)).toHaveLength(0);
        expect(a.h.client.retrySend(ROOM, a.key)).toBe(true);
        await a.h.until(() => own(a.h)[0]?.s === "sent", "sent after acknowledgement");
        await a.h.client.stop();
        const b = await failing("encryptRoomEvent", portError({ code: "own-identity-not-ready", reason: "device-not-verified" }));
        expect(b.failure).toEqual({ code: "own-identity-not-ready", reason: "device-not-verified" });
        await b.h.client.stop();
    });

    it("devices that could not be reached; a refused transport; internal errors", async () => {
        for (const [error, expected] of [
            [portError({ code: "room-key-not-shared" }), { code: "could-not-reach-devices" }],
            [portError({ code: "claims-did-not-settle" }), { code: "could-not-reach-devices" }],
            [portError({ code: "transport-failed", retryable: false, request: null }), { code: "not-sent", retryable: false }],
            [portError({ code: "internal" }), { code: "internal" }],
            [portError({ code: "invalid-argument", argument: "content" }), { code: "internal" }],
        ] as const) {
            const r = await failing("prepareRoom", error);
            expect(r.failure).toEqual(expected);
            await r.h.client.stop();
        }
    });

    it("a room the port calls unsupported becomes unsupported", async () => {
        const r = await failing("encryptRoomEvent", portError({ code: "room-unsupported", algorithm: "m.megolm.v1.aes-sha2" }));
        expect(r.failure).toEqual({ code: "room-unsupported" });
        expect(r.h.client.room(ROOM)?.encryption.status).toBe("unsupported");
        expect(r.h.client.retrySend(ROOM, r.key)).toBe(true);
        await r.h.until(() => own(r.h)[0]?.s === "failed", "failed again");
        expect(r.h.port.callsOf("prepareRoom")).toHaveLength(1);
        await r.h.client.stop();
    });

    it("a retryable transport failure inside the port is retried", async () => {
        const h = await harness();
        await started(h);
        h.port.errors.prepareRoom = [portError({ code: "transport-failed", retryable: true, request: null })];
        await send(h, "x");
        await h.until(() => (own(h)[0] as { phase?: string }).phase === "waiting", "waiting");
        h.clock.advance(1_000);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        await h.client.stop();
    });

    it("the port not knowing the room's encryption: fed again once, then the message goes; twice fails", async () => {
        const h = await harness();
        await started(h);
        h.port.errors.prepareRoom = [portError({ code: "room-not-encrypted" })];
        await send(h, "x");
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(h.port.callsOf("setRoomEncryption")).toHaveLength(2);
        h.port.errors.prepareRoom = [portError({ code: "room-not-encrypted" }), portError({ code: "room-not-encrypted" })];
        await send(h, "y");
        await h.until(() => own(h)[1]?.s === "failed", "failed");
        expect(own(h)[1]).toMatchObject({ failure: { code: "room-not-encrypted" } });

        // A failed message holds the ones after it until it is retried or discarded.
        h.port.errors.prepareRoom = [portError({ code: "room-not-encrypted" })];
        h.port.errors.setRoomEncryption = [portError({ code: "storage-failed" })];
        const z = await send(h, "z");
        expect(own(h)[2]).toMatchObject({ s: "pending", phase: "queued" });
        expect(h.client.discardSend(ROOM, (h.client.timeline(ROOM)?.entries ?? []).filter((e) => e.key.startsWith("local:"))[1].key)).toBe(true);
        await h.until(() => own(h)[1]?.s === "failed", "z failed");
        expect(own(h)[1]).toMatchObject({ failure: { code: "room-not-encrypted" }, text: "z" });
        expect(z.startsWith("local:")).toBe(true);
        await h.client.stop();
    });

    it("feeding the encryption again answering unsupported marks the room", async () => {
        const h = await harness();
        await started(h);
        h.port.errors.prepareRoom = [portError({ code: "room-not-encrypted" })];
        h.port.rooms.set(ROOM, "unsupported");
        await send(h, "x");
        await h.until(() => own(h)[0]?.s === "failed", "failed");
        expect(own(h)[0]).toMatchObject({ failure: { code: "room-unsupported" } });
        expect(h.client.room(ROOM)?.encryption.status).toBe("unsupported");
        await h.client.stop();
    });

    it("the port's storage full pauses sending until a sync is stored", async () => {
        const h = await harness();
        await started(h);
        h.port.errors.encryptRoomEvent = [portError({ code: "storage-failed" })];
        await send(h, "x");
        await h.until(() => h.client.status().phase === "storage-full", "storage full");
        expect(own(h)[0]).toEqual({ s: "pending", phase: "waiting", text: "x" });
        expect(h.client.sendText(ROOM, "y")).toEqual({ ok: false, code: "storage-full" });
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        await h.client.stop();
    });

    it("a stop of the module while sending hands over and keeps the message waiting", async () => {
        const h = await harness();
        await started(h);
        h.port.errors.prepareRoom = [portError({ code: "module-stopped", restartRealm: true })];
        await send(h, "x");
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect(h.events.at(-1)).toMatchObject({ type: "session", signal: { kind: "crypto-unavailable", code: "module-stopped" } });
    });

    it("the session ending during a send hands over", async () => {
        const h = await harness();
        await started(h);
        h.sends.push({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN" } });
        await send(h, "x");
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect(h.events.some((e) => e.type === "session" && e.signal.kind === "session-ended")).toBe(true);
        expect(h.store.outbox.size).toBe(1);
    });
});

describe("the outbox", () => {
    it("a reload resends the stored ciphertext under the same transaction id, without encrypting again", async () => {
        const store = new InspectableIdbStore();
        const h = await harness({ store });
        await started(h);
        h.sends.push(() => new Promise(() => undefined));
        await send(h, secret("survives SECRET-3"));
        await h.until(() => sends(h).length === 1, "in flight");
        const first = sends(h)[0];
        await h.client.stop();
        expect(h.store.outbox.size).toBe(1);
        expect(h.store.dump()).not.toContain("SECRET-3");

        // The same crypto store (the port) and client store, a new client.
        const port = h.port;
        const encrypts = port.callsOf("encryptRoomEvent").length;
        const h2 = await harness({ store, port });
        await started(h2, syncBody("s2", {}), [1000]);
        await h2.until(() => own(h2)[0]?.s === "sent", "resent");
        expect(own(h2)[0]).toEqual(sentState(null));
        expect(sends(h2)[0].path).toBe(first.path);
        expect(sends(h2)[0].body).toBe(first.body);
        expect(port.callsOf("encryptRoomEvent")).toHaveLength(encrypts);
        expect(store.outbox.size).toBe(0);
        await h2.client.stop();
    });

    it("a stored message whose echo is already in the room is dropped on reload, never sent twice", async () => {
        const store = new InspectableIdbStore();
        const h = await harness({ store });
        await started(h);
        h.sends.push(() => new Promise(() => undefined));
        await send(h, "x");
        await h.until(() => sends(h).length === 1, "in flight");
        const txnId = txnOf(sends(h)[0].path);
        await h.client.stop();

        const h2 = await harness({ store, port: h.port });
        await started(h2, syncBody("s2", { join: { [ROOM]: joined({ timeline: [encrypted(h2.port, { sender: USER, txnId, body: "x" })] }) } }));
        await h2.until(() => store.outbox.size === 0, "dropped");
        expect(sends(h2)).toHaveLength(0);
        expect(own(h2)).toEqual([]);
        await h2.client.stop();
    });

    it("the echo of a stored message arriving later removes it from the queue", async () => {
        const store = new InspectableIdbStore();
        const h = await harness({ store });
        await started(h);
        h.sends.push(() => new Promise(() => undefined));
        await send(h, "x");
        await h.until(() => sends(h).length === 1, "in flight");
        const txnId = txnOf(sends(h)[0].path);
        await h.client.stop();

        const h2 = await harness({ store, port: h.port });
        h2.hs.once("GET", `${roomPath(ROOM)}/members`, () => new Promise(() => undefined));
        // The restored message is queued; hold its first send so the echo lands first.
        h2.sends.push(() => new Promise(() => undefined));
        await started(h2, syncBody("s2", {}), [1000]);
        await h2.until(() => sends(h2).length === 1, "resending");
        h2.syncs.push(syncBody("s3", { join: { [ROOM]: joined({ timeline: [encrypted(h2.port, { sender: USER, txnId, body: "x" })] }) } }));
        await h2.until(() => own(h2).length === 0 && store.outbox.size === 0, "echoed");
        await h2.client.stop();
    });

    it("a full disk when storing the ciphertext pauses the queue; a closed store hands over", async () => {
        class Full extends InspectableIdbStore {
            failures: Array<"quota" | "closed"> = [];
            override async putOutbox(r: OutboxRecord) {
                const f = this.failures.shift();
                return f ? { ok: false as const, code: f } : super.putOutbox(r);
            }
        }
        const store = new Full();
        const h = await harness({ store });
        await started(h);
        store.failures.push("quota");
        await send(h, "x");
        await h.until(() => h.client.status().phase === "storage-full", "storage full");
        expect(sends(h)).toHaveLength(0);
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => own(h)[0]?.s === "sent", "sent once space came back");
        store.failures.push("closed");
        await send(h, "y");
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect(h.events.at(-1)).toMatchObject({ type: "session", signal: { kind: "client-store-unavailable", code: "closed" } });
    });

    it("stop() at each await of a send applies nothing afterwards", async () => {
        for (const method of ["prepareRoom", "encryptRoomEvent"] as const) {
            const h = await harness();
            await started(h);
            const release = h.port.hold(method);
            await send(h, "x");
            await h.until(() => h.port.callsOf(method).length === 1, "held");
            const stopping = h.client.stop();
            release();
            await stopping;
            expect(sends(h)).toHaveLength(0);
            expect(h.store.outbox.size).toBe(0);
        }
        for (const hang of ["members", "put"] as const) {
            const h = await harness(hang === "members" ? { members: () => new Promise(() => undefined) } : {});
            await started(h);
            if (hang === "put") h.sends.push(() => new Promise(() => undefined));
            await send(h, "x");
            await h.until(() => (hang === "members" ? h.hs.to(`${roomPath(ROOM)}/members`).length === 1 : sends(h).length === 1), "in flight");
            const before = own(h);
            await h.client.stop();
            expect(own(h)).toEqual(before);
        }
    });
});

describe("no plaintext leaves memory", () => {
    it("member events used for display names never echo text; the store has ciphertext only", async () => {
        const h = await harness();
        await started(h, initialRoom("s1", [memberEvent(BOB, "join", { displayname: "Bob" })]));
        const text = secret("TOP SECRET-4 plan");
        await send(h, text);
        await h.until(() => own(h)[0]?.s === "sent", "sent");
        for (const s of h.hs.seen) expect(s.body ?? "").not.toContain("SECRET-4");
        expect(h.store.dump()).not.toContain("SECRET-4");
        await h.client.stop();
    });
});

describe("version-pinned replies to artifact embeds (S6 F4)", () => {
    it("refuses malformed replyTo references before queuing anything", async () => {
        const h = await harness();
        await started(h);
        expect(
            h.client.sendText(ROOM, "hi", { replyTo: { eventId: "not-an-event", pinnedVersion: 7 } }),
        ).toEqual({ ok: false, code: "invalid-reply" });
        expect(
            h.client.sendText(ROOM, "hi", { replyTo: { eventId: "$embed1:hs.example", pinnedVersion: 0 } }),
        ).toEqual({ ok: false, code: "invalid-reply" });
        expect(
            h.client.sendText(ROOM, "hi", { replyTo: { eventId: "$embed1:hs.example", pinnedVersion: 1.5 } }),
        ).toEqual({ ok: false, code: "invalid-reply" });
        expect(own(h)).toHaveLength(0);
        await h.client.stop();
    });

    it("encrypts pinned reply with m.relates_to + x.artifact.pin, excludes agents, preserves replyTo on echo", async () => {
        const AGENT = "@aaaaaaaaaaaaaaaaaaaaa:hs.example";
        const h = await harness({
            members: () => ({
                json: {
                    chunk: [
                        memberEvent(USER, "join"),
                        memberEvent(BOB, "join"),
                        memberEvent(AGENT, "join"),
                    ],
                },
            }),
        });
        await started(h, initialRoom("s1", [
            memberEvent(USER, "join"),
            memberEvent(BOB, "join"),
            memberEvent(AGENT, "join"),
        ]));

        const body = secret("Looks solid on v7 SECRET-REPLY-PIN");
        const sent = h.client.sendText(ROOM, body, {
            replyTo: { eventId: "$embed1:hs.example", pinnedVersion: 7 },
        });
        expect(sent.ok).toBe(true);
        expect(own(h)[0]).toEqual({
            s: "pending",
            phase: "encrypting",
            text: body,
            replyTo: { eventId: "$embed1:hs.example", pinnedVersion: 7 },
        });

        await h.until(() => own(h)[0]?.s === "sent", "sent");
        expect(own(h)[0]).toEqual({
            s: "sent",
            text: body,
            replyTo: { eventId: "$embed1:hs.example", pinnedVersion: 7 },
        });

        const input = h.port.callsOf("encryptRoomEvent")[0][0] as EncryptInput;
        expect(input).toEqual({
            roomId: ROOM,
            members: [USER, BOB],
            type: "m.room.message",
            content: {
                msgtype: "m.text",
                body,
                "m.mentions": {},
                "m.relates_to": {
                    "m.in_reply_to": { event_id: "$embed1:hs.example" },
                    "x.artifact.pin": { n: 7 },
                },
            },
        });
        expect(h.port.callsOf("prepareRoom")[0]).toEqual([ROOM, [USER, BOB]]);

        const put = sends(h)[0];
        const txnId = txnOf(put.path);
        h.syncs.push(syncBody("s2", {
            join: {
                [ROOM]: joined({
                    timeline: [{
                        type: "m.room.encrypted",
                        event_id: "$reply1:hs.example",
                        sender: USER,
                        origin_server_ts: 12,
                        content: JSON.parse(put.body as string),
                        unsigned: { transaction_id: txnId },
                    }],
                }),
            },
        }));
        await h.until(() => own(h).length === 0, "echo reconciled");
        expect(h.client.timeline(ROOM)?.entries.at(-1)).toMatchObject({
            eventId: "$reply1:hs.example",
            state: {
                s: "decrypted",
                senderKind: "human",
                content: {
                    kind: "text",
                    body,
                    replyTo: { eventId: "$embed1:hs.example", pinnedVersion: 7 },
                },
            },
        });
        await h.client.stop();
    });

    it("omits x.artifact.pin completely when pinnedVersion is null (external URL embed)", async () => {
        const h = await harness();
        await started(h);
        const body = "Checking the external link";
        const sent = h.client.sendText(ROOM, body, {
            replyTo: { eventId: "$ext1:hs.example", pinnedVersion: null },
        });
        expect(sent.ok).toBe(true);
        await h.until(() => own(h)[0]?.s === "sent", "sent");

        const input = h.port.callsOf("encryptRoomEvent")[0][0] as EncryptInput;
        expect(input.content).toEqual({
            msgtype: "m.text",
            body,
            "m.mentions": {},
            "m.relates_to": {
                "m.in_reply_to": { event_id: "$ext1:hs.example" },
            },
        });
        expect("x.artifact.pin" in (input.content["m.relates_to"] as Record<string, unknown>)).toBe(false);
        await h.client.stop();
    });

    it("preserves replyTo and pin across outbox persistence and restart", async () => {
        const store = new InspectableIdbStore();
        const h = await harness({ store });
        await started(h);
        h.sends.push(() => new Promise(() => undefined));
        h.client.sendText(ROOM, "Will survive reload", {
            replyTo: { eventId: "$embed7:hs.example", pinnedVersion: 7 },
        });
        await h.until(() => sends(h).length === 1, "PUT in flight");
        const txnId = txnOf(sends(h)[0].path);
        const rawBody = sends(h)[0].body as string;
        await h.client.stop();

        // Outbox holds replyTo metadata without any message text.
        expect(store.dump()).not.toContain("Will survive reload");
        const snap = await store.load();
        expect(snap.ok && snap.value.outbox[0]?.replyTo).toEqual({
            eventId: "$embed7:hs.example",
            pinnedVersion: 7,
        });

        // Restart client from the same store; pending restored entry keeps replyTo and resends the same ciphertext.
        const h2 = await harness({ store, port: h.port });
        h2.sends.push(() => new Promise(() => undefined));
        await started(h2, syncBody("s2", {}), [1000]);
        expect(own(h2)).toEqual([
            {
                s: "pending",
                phase: "sending",
                text: null,
                replyTo: { eventId: "$embed7:hs.example", pinnedVersion: 7 },
            },
        ]);
        await h2.until(() => sends(h2).length === 1, "resent");
        expect(txnOf(sends(h2)[0].path)).toBe(txnId);
        expect(sends(h2)[0].body).toBe(rawBody);
        await h2.client.stop();
    });
});
