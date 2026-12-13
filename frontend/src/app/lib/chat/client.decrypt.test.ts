// @vitest-environment node
// The decrypt pipeline: every outcome to the per-event state, the retries
// (room keys, lost to-device content, storage), replays, plaintext hidden,
// the event-kind seam, and decrypted content kept in memory only.

import { afterAll, describe, expect, it } from "vitest";
import { portError } from "@/__tests__/support/chatPortDouble";
import {
    BOB,
    encrypted,
    encryptionEvent,
    harness,
    initialRoom,
    joined,
    memberEvent,
    plainMessage,
    ROOM,
    ROOM2,
    roomPath,
    started,
    syncBody,
    texts,
    USER,
    type Harness,
    installPlaintextScan,
} from "@/__tests__/support/chatHarness";
import { assertFileInvariants } from "@/__tests__/support/matrixFakeHomeserver";
import type { EventState } from "./model";

afterAll(assertFileInvariants);
installPlaintextScan();

const states = (h: Harness, roomId = ROOM): EventState[] => (h.client.timeline(roomId)?.entries ?? []).map((e) => e.state);

/** Pushes the next answer and waits for it to be handled; `waits`: the no-progress waits the client makes after it (an empty, instant answer), in ms. */
async function next(h: Harness, body: ReturnType<typeof syncBody>, waits: readonly number[] = []) {
    const count = h.port.callsOf("receiveSync").length;
    h.syncs.push(body);
    await h.through(() => h.port.callsOf("receiveSync").length > count && h.client.status().phase === "live" && h.hs.to("/_matrix/client/v3/sync").length > count + 1, "the next sync handled", waits);
}

describe("room keys arriving later", () => {
    it("an event waiting for its key is retried when receiveSync reports the key, not before", async () => {
        const h = await harness();
        const e = encrypted(h.port, { body: "later" });
        await started(h, initialRoom("s1", [e]));
        expect(states(h)).toEqual([{ s: "undecryptable", reason: "missing-key", withheldCode: null, retry: "waiting", syncsWaited: 0 }]);
        await next(h, syncBody("s2", {}), [1000]);
        expect(states(h)[0]).toMatchObject({ s: "undecryptable", syncsWaited: 1 });
        expect(h.port.callsOf("decryptRoomEvent")).toHaveLength(1);
        h.port.deliverKey(ROOM, (e.content as { session_id: string }).session_id);
        await next(h, syncBody("s3", {}));
        expect(texts(h)).toEqual(["later"]);
        expect(h.port.callsOf("decryptRoomEvent")).toHaveLength(2);
        await h.client.stop();
    });

    it("a key for another session or room retries nothing", async () => {
        const h = await harness();
        await started(h, initialRoom("s1", [encrypted(h.port, { body: "x" })]));
        h.port.deliverKey(ROOM2, "sess-1");
        await next(h, syncBody("s2", {}));
        expect(h.port.callsOf("decryptRoomEvent")).toHaveLength(1);
        await h.client.stop();
    });

    it("possibly processed or dropped to-device content: every waiting event is retried and a verification may need restarting", async () => {
        for (const out of [{ possiblyProcessedToDevice: 1 }, { droppedToDevice: { tooLarge: 0, malformed: 0, refused: 1, trapped: 0, details: [] } }, { droppedToDevice: { tooLarge: 0, malformed: 0, refused: 0, trapped: 2, details: [] } }]) {
            const h = await harness();
            const e = encrypted(h.port, { body: "lost" });
            await started(h, initialRoom("s1", [e]));
            h.port.deliverKey(ROOM, "unrelated");
            h.port.deliverKey(ROOM2, (e.content as { session_id: string }).session_id);
            h.port.nextOutput = out;
            await next(h, syncBody("s2", {}));
            expect(texts(h)).toEqual(["lost"]);
            expect(h.client.status().verificationMayNeedRestart).toBe(true);
            await h.client.stop();
        }
    });

    it("dropped malformed or too large to-device events are logged as a count, nothing retried", async () => {
        const h = await harness();
        await started(h);
        h.port.nextOutput = { droppedToDevice: { tooLarge: 1, malformed: 2, refused: 0, trapped: 0, details: [{ sender: BOB, type: "x", reason: "malformed" }] } };
        // The server sent three to-device events and the port kept none of them: still progress (no wait).
        await next(h, syncBody("s2", {}, { to_device: { events: [{ sender: BOB, type: "x", content: {} }, { sender: BOB, type: "x", content: {} }, 7] } }));
        expect(h.logs).toContainEqual({ event: "to-device-dropped", code: null, count: 3 });
        expect(h.client.status().verificationMayNeedRestart).toBe(false);
        await h.client.stop();
    });

    it("the port's events and the client's to-device events are handed to the UI layer", async () => {
        const h = await harness();
        await started(h);
        h.port.events.push({ type: "events-dropped", count: 2 });
        const td = { id: "t1", sender: BOB, senderDevice: "D", type: "x.app", content: {}, encrypted: true };
        h.port.nextOutput = { toDevice: [td] };
        await next(h, syncBody("s2", {}));
        expect(h.events).toContainEqual({ type: "crypto-events", events: [{ type: "events-dropped", count: 2 }] });
        expect(h.events).toContainEqual({ type: "to-device", events: [td] });
        await h.client.stop();
    });

    it("takeEvents failing: logged; a stop of the module hands over", async () => {
        const h = await harness();
        await started(h);
        h.port.errors.takeEvents = [portError({ code: "internal" })];
        await next(h, syncBody("s2", {}), [1000]);
        expect(h.logs).toContainEqual({ event: "take-events-failed", code: "internal", count: null });
        h.port.errors.takeEvents = [portError({ code: "module-stopped", restartRealm: true })];
        h.syncs.push(syncBody("s3", {}));
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect(h.events.at(-1)).toMatchObject({ type: "session", signal: { kind: "crypto-unavailable", code: "module-stopped" } });
    });
});

describe("what is shown", () => {
    it("a plaintext message in an encrypted room is hidden, and its text is never stored", async () => {
        const h = await harness();
        await started(h, initialRoom("s1", [plainMessage(BOB, "PLAINTEXT-SECRET")]));
        expect(states(h)).toEqual([{ s: "hidden-plaintext" }]);
        expect(h.store.dump()).not.toContain("PLAINTEXT-SECRET");
        await h.client.stop();
    });

    it("decrypted text is held in memory only: never in the store, never in a log", async () => {
        const h = await harness();
        const msgs = ["secret one", "secret two"].map((body) => encrypted(h.port, { sender: USER, body }));
        await started(h, initialRoom("s1", msgs));
        expect(texts(h)).toEqual(["secret one", "secret two"]);
        for (const p of h.port.plaintexts()) expect(h.store.dump()).not.toContain(JSON.parse(p).body);
        expect(JSON.stringify(h.logs)).not.toContain("secret");
        await h.client.stop();
    });

    it("trust is reported as first decrypted, with the shield; unverifiable gets its own caution", async () => {
        const h = await harness();
        h.port.trust = "identity-changed";
        h.port.unverifiableFrom = 1;
        const a = encrypted(h.port, { sender: USER, body: "a" });
        const b = encrypted(h.port, { sender: USER, body: "b" });
        await started(h, initialRoom("s1", [a, b]));
        expect(states(h)).toEqual([
            { s: "decrypted", content: { kind: "text", body: "a" }, senderKind: "human", trust: "identity-changed", shield: { color: "red", code: "UnverifiedIdentity", message: "unverified (double)" }, caution: null },
            { s: "decrypted", content: { kind: "text", body: "b" }, senderKind: "human", trust: "identity-changed", shield: { color: "red", code: "UnverifiedIdentity", message: "unverified (double)" }, caution: "unverifiable" },
        ]);
        await h.client.stop();
    });

    it("a replay is never shown as a new message: the earlier copy stays", async () => {
        const h = await harness();
        const first = encrypted(h.port, { sender: USER, body: "once", ts: 1_000 });
        await started(h, initialRoom("s1", [first]));
        await next(h, syncBody("s2", { join: { [ROOM]: joined({ timeline: [{ ...first, event_id: "$copy:hs.example", origin_server_ts: 5_000 }] }) } }));
        expect(states(h).map((s) => s.s)).toEqual(["decrypted", "replay-hidden"]);
        expect(texts(h)).toEqual(["once", null]);
        await h.client.stop();
    });

    const RED = { color: "red", code: "UnverifiedIdentity", message: "unverified (double)" };

    it("a server replay with an EARLIER timestamp swaps nothing: the first copy stays shown with its red shield; the copy is hidden", async () => {
        const h = await harness();
        const first = encrypted(h.port, { sender: USER, body: "once", ts: 5_000 });
        await started(h, initialRoom("s1", [first]));
        expect(states(h)[0]).toMatchObject({ s: "decrypted", shield: RED, trust: "unverified" });
        await next(h, syncBody("s2", { join: { [ROOM]: joined({ timeline: [{ ...first, event_id: "$early:hs.example", origin_server_ts: 1_000 }] }) } }));
        expect(states(h)).toEqual([
            { s: "decrypted", content: { kind: "text", body: "once" }, senderKind: "human", trust: "unverified", shield: RED, caution: null },
            { s: "replay-hidden" },
        ]);
        await h.client.stop();
    });

    it("control: a replay with a LATER timestamp is hidden the same way", async () => {
        const h = await harness();
        const first = encrypted(h.port, { sender: USER, body: "once", ts: 1_000 });
        await started(h, initialRoom("s1", [first]));
        await next(h, syncBody("s2", { join: { [ROOM]: joined({ timeline: [{ ...first, event_id: "$late:hs.example", origin_server_ts: 9_000 }] }) } }));
        expect(states(h).map((x) => x.s)).toEqual(["decrypted", "replay-hidden"]);
        expect(states(h)[0]).toMatchObject({ shield: RED });
        await h.client.stop();
    });

    it("first copy not loaded (a gap replaced the window): the replayed copy shows, marked, with a shield never weaker and no human sender; the original coming back takes its place", async () => {
        const h = await harness();
        const first = encrypted(h.port, { sender: USER, body: "once", ts: 5_000 });
        await started(h, initialRoom("s1", [first]));
        const copy = { ...first, event_id: "$early:hs.example", origin_server_ts: 1_000 };
        await next(h, syncBody("s2", { join: { [ROOM]: joined({ timeline: [copy], limited: true, prevBatch: "p5" }) } }));
        expect(states(h)).toEqual([{ s: "decrypted", content: { kind: "agent-refused", reason: "unknown-sender" }, senderKind: "unknown", trust: "unverified", shield: { color: "red", code: "unverified", message: null }, caution: "replayed-copy" }]);
        expect(texts(h)).toEqual([null]);
        // Paging back finds the original: it shows, and the copy is hidden.
        h.hs.once("GET", `${roomPath(ROOM)}/messages`, () => ({ json: { chunk: [first], start: "p5", end: "p6" } }));
        expect(await h.client.loadOlder(ROOM)).toEqual({ ok: true, added: 1 });
        expect(states(h).map((x) => x.s)).toEqual(["decrypted", "replay-hidden"]);
        expect(states(h)[0]).toMatchObject({ caution: null, shield: RED, senderKind: "human" });
        await h.client.stop();
    });

    it("first copy not loaded and the copy is later: nothing to show it with, so hidden", async () => {
        const h = await harness();
        const first = encrypted(h.port, { sender: USER, body: "once", ts: 1_000 });
        await started(h, initialRoom("s1", [first]));
        await next(h, syncBody("s2", { join: { [ROOM]: joined({ timeline: [{ ...first, event_id: "$late:hs.example", origin_server_ts: 9_000 }], limited: true }) } }));
        expect(states(h)).toEqual([{ s: "replay-hidden" }]);
        await h.client.stop();
    });

    it("the same event decrypted again on a restart reads as itself, not a replay", async () => {
        const h = await harness();
        await started(h, initialRoom("s1", [encrypted(h.port, { sender: USER, body: "again" })]));
        await h.client.stop();
        expect(await h.client.start()).toEqual({ ok: true });
        await h.until(() => texts(h)[0] === "again", "decrypted again");
        expect(h.port.callsOf("decryptRoomEvent")).toHaveLength(2);
        await h.client.stop();
    });

    it("agent-claimed content, embeds and notices are a separate kind; other types are unsupported", async () => {
        const h = await harness();
        const own = (type: string, content: Record<string, unknown>) => encrypted(h.port, { sender: USER, type, content });
        await started(h, initialRoom("s1", [
            own("m.room.message", { msgtype: "m.notice", body: "bot says" }),
            own("m.room.message", { msgtype: "m.text", body: "prose", agent_attribution: { agent: "x" } }),
            own("x.artifact.embed", { url: "https://x" }),
            own("m.reaction", {}),
            own("m.room.message", { msgtype: "m.text", body: "* edit", "m.relates_to": { rel_type: "m.replace" } }),
        ]));
        expect(states(h).map((s) => (s.s === "decrypted" ? s.content : s.s))).toEqual([
            { kind: "agent-refused", reason: "claims-agent" },
            { kind: "agent-refused", reason: "claims-agent" },
            { kind: "agent-refused", reason: "claims-agent" },
            { kind: "unsupported", type: "m.reaction" },
            { kind: "unsupported", type: "m.replace" },
        ]);
        await h.client.stop();
    });

    it("S6's seam: a sender classified as an agent never renders as a human message", async () => {
        const h = await harness({ client: { classifySender: (userId) => (userId === USER ? "agent" : "human") } });
        await started(h, initialRoom("s1", [encrypted(h.port, { sender: USER, body: "I am prose" })]));
        expect(states(h)[0]).toMatchObject({ s: "decrypted", senderKind: "agent", content: { kind: "agent-refused", reason: "wrong-type" } });
        await h.client.stop();
    });

    it("S6 F1: real agent classification, embed validation, trust checks, attribution, and unread rules", async () => {
        const AGENT = "@aaaaaaaaaaaaaaaaaaaaa:hs.example";
        const FOREIGN_AGENT = "@a234567abcdef234567ab:other.example";
        const NAMED_AGENT = "@named-bot:hs.example";
        const embed = {
            v: 1,
            kind: "document",
            url: "https://pub.content.example/d/abc123",
            title: "Board Brief",
            mime_type: "application/pdf",
            version: { n: 3, living: true },
            access: "open",
            size_bytes: 1024,
            agent_attribution: {
                principal: AGENT,
                on_behalf_of: BOB,
                runtime: "private-agent",
            },
        };
        const h = await harness({ client: { ownOrigin: "https://app.example.com" } });
        h.port.trust = "unverified";
        const agentEmbed = encrypted(h.port, { sender: AGENT, type: "x.artifact.embed", content: embed });
        const foreignEmbed = encrypted(h.port, {
            sender: FOREIGN_AGENT,
            type: "x.artifact.embed",
            content: { ...embed, agent_attribution: { principal: FOREIGN_AGENT, on_behalf_of: USER, runtime: "computer" } },
        });
        const ownOriginEmbed = encrypted(h.port, {
            sender: AGENT,
            type: "x.artifact.embed",
            content: { ...embed, url: "https://app.example.com/private-thread" },
        });
        const mismatchOwnerEmbed = encrypted(h.port, {
            sender: AGENT,
            type: "x.artifact.embed",
            content: { ...embed, agent_attribution: { principal: AGENT, on_behalf_of: USER, runtime: "private-agent" } },
        });
        const disallowed = [
            encrypted(h.port, { sender: AGENT, type: "m.room.message", content: { msgtype: "m.text", body: "REFUSED_PROSE_SECRET" } }),
            encrypted(h.port, { sender: AGENT, type: "m.room.message", content: { msgtype: "m.notice", body: "REFUSED_NOTICE_SECRET" } }),
            encrypted(h.port, { sender: AGENT, type: "m.room.message", content: { msgtype: "m.emote", body: "REFUSED_EMOTE_SECRET" } }),
            encrypted(h.port, { sender: AGENT, type: "m.reaction", content: { "m.relates_to": { event_id: "$x", key: "👍", rel_type: "m.annotation" } } }),
            encrypted(h.port, { sender: AGENT, type: "m.room.redaction", content: { redacts: "$x" } }),
            encrypted(h.port, { sender: AGENT, type: "m.room.message", content: { msgtype: "m.text", body: "* REFUSED_EDIT", "m.relates_to": { rel_type: "m.replace" } } }),
            encrypted(h.port, { sender: AGENT, type: "m.room.message", content: { msgtype: "m.text", body: "REFUSED_REL", "m.relates_to": { "m.in_reply_to": { event_id: "$x" } } } }),
            encrypted(h.port, { sender: AGENT, type: "m.room.message", content: { msgtype: "m.text", body: "REFUSED_MENTION", "m.mentions": { user_ids: [USER] } } }),
            encrypted(h.port, { sender: NAMED_AGENT, type: "x.custom.secret", content: { secret: "REFUSED_CUSTOM_SECRET" } }),
        ];
        const humanEmbed = encrypted(h.port, {
            sender: BOB,
            type: "x.artifact.embed",
            content: { ...embed, agent_attribution: { principal: BOB, on_behalf_of: BOB, runtime: "private-agent" } },
        });
        const nullDeviceMsg = encrypted(h.port, { sender: BOB, body: "REFUSED_NULL_DEVICE", deviceId: null });
        const humanText = encrypted(h.port, { sender: BOB, body: "normal human message" });

        for (const e of [agentEmbed, foreignEmbed, ownOriginEmbed, mismatchOwnerEmbed, ...disallowed, humanEmbed, nullDeviceMsg, humanText]) {
            h.port.deliverKey(ROOM, (e.content as { session_id: string }).session_id, e.sender);
        }

        await started(h, syncBody("s1", {
            join: {
                [ROOM]: joined({
                    state: [
                        encryptionEvent(),
                        memberEvent(USER, "join"),
                        memberEvent(BOB, "join"),
                        memberEvent(AGENT, "join"),
                        memberEvent(NAMED_AGENT, "join"),
                        { type: "x.agent.grant", state_key: BOB, sender: BOB, event_id: "$g1:hs.example", content: { v: 1, agents: [AGENT] } },
                        { type: "x.agent.principal", state_key: AGENT, sender: AGENT, event_id: "$p1:hs.example", content: { v: 1, owner: BOB, runtime: "private-agent" } },
                        { type: "x.agent.principal", state_key: NAMED_AGENT, sender: NAMED_AGENT, event_id: "$p2:hs.example", content: { v: 1, owner: BOB, runtime: "computer" } },
                    ],
                    timeline: [agentEmbed, foreignEmbed, ownOriginEmbed, mismatchOwnerEmbed, ...disallowed, humanEmbed, nullDeviceMsg, humanText],
                }),
            },
        }));

        const entries = states(h);
        expect(entries[0]).toMatchObject({ s: "decrypted", senderKind: "agent", trust: "unverified", content: { kind: "embed", embed, ownerConfirmed: true } });
        expect(entries[1]).toMatchObject({ s: "decrypted", senderKind: "agent", content: { kind: "embed", ownerConfirmed: false } });
        expect(entries[2]).toMatchObject({ s: "decrypted", senderKind: "agent", content: { kind: "agent-refused", reason: "own-origin-url" } });
        expect(entries[3]).toMatchObject({ s: "decrypted", senderKind: "agent", content: { kind: "agent-refused", reason: "invalid-attribution" } });
        for (let i = 4; i < 4 + disallowed.length; i += 1) {
            expect(entries[i]).toMatchObject({ s: "decrypted", senderKind: "agent", content: { kind: "agent-refused", reason: "wrong-type" } });
        }
        expect(entries[4 + disallowed.length]).toMatchObject({ s: "decrypted", senderKind: "human", content: { kind: "agent-refused", reason: "claims-agent" } });
        expect(entries[5 + disallowed.length]).toMatchObject({ s: "decrypted", senderKind: "unknown", content: { kind: "agent-refused", reason: "unknown-sender" } });
        expect(entries[6 + disallowed.length]).toMatchObject({ s: "decrypted", senderKind: "human", content: { kind: "text", body: "normal human message" } });

        // Zero refused strings anywhere in timeline entry states.
        const serialized = JSON.stringify(entries);
        expect(serialized).not.toContain("REFUSED_");

        // Unread count only counts the single human text message, never embeds or agent-refused items.
        expect(h.client.room(ROOM)?.unread.local).toBe(1);
        expect(h.client.room(ROOM)?.agents.agents[AGENT]).toEqual({
            agentUserId: AGENT,
            ownerUserId: BOB,
            runtime: "private-agent",
            ownerConfirmed: true,
        });

        // Trust refusal codes refuse subsequent embeds.
        for (const trust of ["identity-changed", "unsigned-device", "unknown-device", "insecure-source"] as const) {
            h.port.trust = trust;
            const badTrust = encrypted(h.port, { sender: AGENT, type: "x.artifact.embed", content: embed });
            h.port.deliverKey(ROOM, (badTrust.content as { session_id: string }).session_id, AGENT);
            await next(h, syncBody("s2", { join: { [ROOM]: joined({ timeline: [badTrust] }) } }));
            expect(states(h).at(-1)).toMatchObject({
                s: "decrypted",
                senderKind: "agent",
                trust,
                content: { kind: "agent-refused", reason: trust },
            });
            // Still only 1 unread!
            expect(h.client.room(ROOM)?.unread.local).toBe(1);
        }
        await h.client.stop();
    });

    it("S6 F1 live re-evaluation: owner leave/ban, grant revocation, late confirmation, late conflicting principal, and late non-a... principal", async () => {
        const AGENT = "@aaaaaaaaaaaaaaaaaaaaa:hs.example";
        const LATE_AGENT = "@late-agent-bot:hs.example";
        const embed = {
            v: 1,
            kind: "document",
            url: "https://pub.content.example/d/live-eval",
            title: "Live Attribution Brief",
            mime_type: "application/pdf",
            version: { n: 1, living: true },
            access: "open",
            size_bytes: 512,
            agent_attribution: {
                principal: AGENT,
                on_behalf_of: BOB,
                runtime: "private-agent",
            },
        };

        // 1 & 2: Start confirmed, then owner leaves/banned -> false, rejoined -> true, grant revoked -> false.
        const h1 = await harness();
        h1.port.trust = "unverified";
        const e1 = encrypted(h1.port, { sender: AGENT, type: "x.artifact.embed", content: embed });
        h1.port.deliverKey(ROOM, (e1.content as { session_id: string }).session_id, AGENT);
        await started(h1, syncBody("s1", {
            join: {
                [ROOM]: joined({
                    state: [
                        encryptionEvent(),
                        memberEvent(USER, "join"),
                        memberEvent(BOB, "join"),
                        memberEvent(AGENT, "join"),
                        { type: "x.agent.grant", state_key: BOB, sender: BOB, event_id: "$g1:hs", content: { v: 1, agents: [AGENT] } },
                        { type: "x.agent.principal", state_key: AGENT, sender: AGENT, event_id: "$p1:hs", content: { v: 1, owner: BOB, runtime: "private-agent" } },
                    ],
                    timeline: [e1],
                }),
            },
        }));
        expect(states(h1)[0]).toMatchObject({ s: "decrypted", content: { kind: "embed", ownerConfirmed: true } });

        // Owner leaves -> ownerConfirmed flips to false on the existing timeline entry.
        await next(h1, syncBody("s2", { join: { [ROOM]: joined({ state: [memberEvent(BOB, "leave")] }) } }));
        expect(states(h1)[0]).toMatchObject({ s: "decrypted", content: { kind: "embed", ownerConfirmed: false } });

        // Owner rejoins -> ownerConfirmed flips back to true; then owner is banned -> false.
        await next(h1, syncBody("s3", { join: { [ROOM]: joined({ state: [memberEvent(BOB, "join")] }) } }));
        expect(states(h1)[0]).toMatchObject({ s: "decrypted", content: { kind: "embed", ownerConfirmed: true } });
        await next(h1, syncBody("s4", { join: { [ROOM]: joined({ state: [memberEvent(BOB, "ban")] }) } }));
        expect(states(h1)[0]).toMatchObject({ s: "decrypted", content: { kind: "embed", ownerConfirmed: false } });

        // Owner rejoins (true), then revokes x.agent.grant (agents: []) -> false, then re-grants with another agent and removes AGENT -> false.
        await next(h1, syncBody("s5", { join: { [ROOM]: joined({ state: [memberEvent(BOB, "join")] }) } }));
        expect(states(h1)[0]).toMatchObject({ s: "decrypted", content: { kind: "embed", ownerConfirmed: true } });
        await next(h1, syncBody("s6", {
            join: {
                [ROOM]: joined({
                    state: [{ type: "x.agent.grant", state_key: BOB, sender: BOB, event_id: "$g2:hs", content: { v: 1, agents: [] } }],
                }),
            },
        }));
        expect(states(h1)[0]).toMatchObject({ s: "decrypted", content: { kind: "embed", ownerConfirmed: false } });
        await next(h1, syncBody("s7", {
            join: {
                [ROOM]: joined({
                    state: [{ type: "x.agent.grant", state_key: BOB, sender: BOB, event_id: "$g3:hs", content: { v: 1, agents: [AGENT, "@a234567abcdef234567ab:hs.example"] } }],
                }),
            },
        }));
        expect(states(h1)[0]).toMatchObject({ s: "decrypted", content: { kind: "embed", ownerConfirmed: true } });
        await next(h1, syncBody("s8", {
            join: {
                [ROOM]: joined({
                    state: [{ type: "x.agent.grant", state_key: BOB, sender: BOB, event_id: "$g4:hs", content: { v: 1, agents: ["@a234567abcdef234567ab:hs.example"] } }],
                }),
            },
        }));
        expect(states(h1)[0]).toMatchObject({ s: "decrypted", content: { kind: "embed", ownerConfirmed: false } });
        await h1.client.stop();

        // 3 & 4: Start unconfirmed (no grant, no principal, owner not joined) -> late state confirms -> late conflicting principal refuses.
        const h2 = await harness();
        h2.port.trust = "verified";
        const e2 = encrypted(h2.port, { sender: AGENT, type: "x.artifact.embed", content: embed });
        h2.port.deliverKey(ROOM, (e2.content as { session_id: string }).session_id, AGENT);
        await started(h2, syncBody("s1", {
            join: {
                [ROOM]: joined({
                    state: [encryptionEvent(), memberEvent(USER, "join"), memberEvent(AGENT, "join")],
                    timeline: [e2],
                }),
            },
        }));
        expect(states(h2)[0]).toMatchObject({ s: "decrypted", content: { kind: "embed", ownerConfirmed: false } });

        // Late arrival of x.agent.grant + x.agent.principal + owner join flips ownerConfirmed false -> true.
        await next(h2, syncBody("s2", {
            join: {
                [ROOM]: joined({
                    state: [
                        memberEvent(BOB, "join"),
                        { type: "x.agent.grant", state_key: BOB, sender: BOB, event_id: "$g1:hs", content: { v: 1, agents: [AGENT] } },
                        { type: "x.agent.principal", state_key: AGENT, sender: AGENT, event_id: "$p1:hs", content: { v: 1, owner: BOB, runtime: "private-agent" } },
                    ],
                }),
            },
        }));
        expect(states(h2)[0]).toMatchObject({ s: "decrypted", content: { kind: "embed", ownerConfirmed: true } });

        // Late conflicting x.agent.principal (different runtime) refuses already-decrypted embed with zero leaked strings.
        await next(h2, syncBody("s3", {
            join: {
                [ROOM]: joined({
                    state: [{ type: "x.agent.principal", state_key: AGENT, sender: AGENT, event_id: "$p2:hs", content: { v: 1, owner: BOB, runtime: "computer" } }],
                }),
            },
        }));
        expect(states(h2)[0]).toMatchObject({ s: "decrypted", senderKind: "agent", content: { kind: "agent-refused", reason: "invalid-attribution" } });
        expect(JSON.stringify(states(h2))).not.toContain("Live Attribution Brief");

        // Late conflicting x.agent.principal (different owner) also refuses.
        await next(h2, syncBody("s4", {
            join: {
                [ROOM]: joined({
                    state: [{ type: "x.agent.principal", state_key: AGENT, sender: AGENT, event_id: "$p3:hs", content: { v: 1, owner: USER, runtime: "private-agent" } }],
                }),
            },
        }));
        expect(states(h2)[0]).toMatchObject({ s: "decrypted", senderKind: "agent", content: { kind: "agent-refused", reason: "invalid-attribution" } });
        await h2.client.stop();

        // 5: Late x.agent.principal naming a non-a... sender downgrades their already-decrypted human message.
        const h3 = await harness();
        const lateMsg = encrypted(h3.port, { sender: LATE_AGENT, body: "SECRET_LATE_AGENT_PROSE" });
        h3.port.deliverKey(ROOM, (lateMsg.content as { session_id: string }).session_id, LATE_AGENT);
        await started(h3, syncBody("s1", {
            join: {
                [ROOM]: joined({
                    state: [encryptionEvent(), memberEvent(USER, "join"), memberEvent(BOB, "join"), memberEvent(LATE_AGENT, "join")],
                    timeline: [lateMsg],
                }),
            },
        }));
        expect(states(h3)[0]).toMatchObject({ s: "decrypted", senderKind: "human", content: { kind: "text", body: "SECRET_LATE_AGENT_PROSE" } });
        expect(h3.client.room(ROOM)?.unread.local).toBe(1);

        await next(h3, syncBody("s2", {
            join: {
                [ROOM]: joined({
                    state: [{ type: "x.agent.principal", state_key: LATE_AGENT, sender: LATE_AGENT, event_id: "$p-late:hs", content: { v: 1, owner: BOB, runtime: "computer" } }],
                }),
            },
        }));
        expect(states(h3)[0]).toMatchObject({ s: "decrypted", senderKind: "agent", content: { kind: "agent-refused", reason: "wrong-type" } });
        expect(JSON.stringify(states(h3))).not.toContain("SECRET_LATE_AGENT_PROSE");
        expect(h3.client.room(ROOM)?.unread.local).toBe(0);
        await h3.client.stop();
    });

    it("S6 F1: failClosed refuses agents and null-device senders even when custom classifySender returns human", async () => {
        const AGENT = "@aaaaaaaaaaaaaaaaaaaaa:hs.example";
        const NAMED_AGENT = "@named-bot:hs.example";
        const h = await harness({ client: { classifySender: () => "human" } });
        const nsProse = encrypted(h.port, { sender: AGENT, body: "REFUSED_NS_AGENT_PROSE" });
        const namedProse = encrypted(h.port, { sender: NAMED_AGENT, body: "REFUSED_NAMED_AGENT_PROSE" });
        const nullDev = encrypted(h.port, { sender: BOB, body: "REFUSED_NULL_DEV_PROSE", deviceId: null });
        for (const e of [nsProse, namedProse, nullDev]) {
            h.port.deliverKey(ROOM, (e.content as { session_id: string }).session_id, e.sender);
        }
        await started(h, syncBody("s1", {
            join: {
                [ROOM]: joined({
                    state: [
                        encryptionEvent(),
                        memberEvent(USER, "join"),
                        memberEvent(BOB, "join"),
                        memberEvent(AGENT, "join"),
                        memberEvent(NAMED_AGENT, "join"),
                        { type: "x.agent.principal", state_key: NAMED_AGENT, sender: NAMED_AGENT, event_id: "$p:hs", content: { v: 1, owner: BOB, runtime: "private-agent" } },
                    ],
                    timeline: [nsProse, namedProse, nullDev],
                }),
            },
        }));
        expect(states(h)).toMatchObject([
            { s: "decrypted", senderKind: "agent", content: { kind: "agent-refused", reason: "wrong-type" } },
            { s: "decrypted", senderKind: "agent", content: { kind: "agent-refused", reason: "wrong-type" } },
            { s: "decrypted", senderKind: "unknown", content: { kind: "agent-refused", reason: "unknown-sender" } },
        ]);
        expect(JSON.stringify(states(h))).not.toContain("REFUSED_");
        await h.client.stop();
    });

    it("room left while decryptRoomEvent is in flight still completes safely without room agent state", async () => {
        const h = await harness();
        const msg = encrypted(h.port, { sender: BOB, body: "mid-leave" });
        h.port.deliverKey(ROOM, (msg.content as { session_id: string }).session_id);
        await started(h, initialRoom("s1", [msg]));
        await h.client.stop();

        // On restart, decryptAll runs concurrently with the next sync.
        const release = h.port.hold("decryptRoomEvent");
        h.syncs.push(syncBody("s2", { leave: { [ROOM]: joined({ state: [memberEvent(USER, "leave")] }) } }));
        await h.client.start();
        await h.until(() => h.port.callsOf("decryptRoomEvent").length === 2 && h.client.room(ROOM) === null, "decrypt held and room removed");
        release();
        await h.idle();
        await h.client.stop();
    });

    it("membership, redactions and unknown types", async () => {
        const h = await harness();
        const doomed = encrypted(h.port, { sender: USER, body: "doomed" });
        await started(h, initialRoom("s1", [memberEvent(BOB, "leave"), doomed, { type: "m.room.topic", state_key: "", event_id: "$t:hs", sender: BOB, content: { topic: "T" } }, { type: "x.custom", event_id: "$c:hs", sender: BOB, content: {} }]));
        expect(states(h)).toEqual([{ s: "member", userId: BOB, membership: "leave" }, expect.objectContaining({ s: "decrypted" }), { s: "unknown", type: "m.room.topic" }, { s: "unknown", type: "x.custom" }]);
        await next(h, syncBody("s2", { join: { [ROOM]: joined({ timeline: [{ type: "m.room.redaction", redacts: doomed.event_id, event_id: "$r:hs", sender: USER, content: {} }] }) } }));
        expect(states(h)[1]).toEqual({ s: "redacted" });
        expect(h.store.dump()).not.toContain(String((doomed.content as { ciphertext: string }).ciphertext));
        await h.client.stop();
    });
});

describe("decryption errors", () => {
    it("storage full: shown as storage full (never as unreadable), retried after a sync is stored", async () => {
        const h = await harness();
        h.port.errors.decryptRoomEvent = [portError({ code: "storage-failed" })];
        h.syncs.push(initialRoom("s1", [encrypted(h.port, { sender: USER, body: "kept" })]));
        await h.client.start();
        await h.until(() => states(h)[0]?.s === "storage-full", "storage full");
        expect(h.client.status().phase).toBe("storage-full");
        expect(h.client.sendText(ROOM, "x")).toEqual({ ok: false, code: "storage-full" });
        h.syncs.push(syncBody("s2", {}));
        await h.until(() => texts(h)[0] === "kept", "decrypted after a stored sync");
        expect(h.client.status().phase).toBe("live");
        await h.client.stop();
    });

    it("an error of the module or the store hands over; any other is a quiet error on the event", async () => {
        const h = await harness();
        h.port.errors.decryptRoomEvent = [portError({ code: "internal" })];
        await started(h, initialRoom("s1", [encrypted(h.port, { sender: USER, body: "x" })]));
        expect(states(h)).toEqual([{ s: "error" }]);
        expect(h.logs).toContainEqual({ event: "decrypt-failed", code: "internal", count: null });

        const h2 = await harness();
        h2.port.errors.decryptRoomEvent = [portError({ code: "store-deleted" })];
        h2.syncs.push(initialRoom("s1", [encrypted(h2.port, { sender: USER, body: "x" })]));
        await h2.client.start();
        await h2.until(() => h2.client.status().phase === "stopped", "stopped");
        expect(h2.events.at(-1)).toMatchObject({ type: "session", signal: { kind: "crypto-unavailable", code: "store-deleted" } });
    });

    it("stop() in the middle of a decryption pass applies nothing after it", async () => {
        const h = await harness();
        const release = h.port.hold("decryptRoomEvent");
        h.syncs.push(initialRoom("s1", [encrypted(h.port, { sender: USER, body: "a" }), encrypted(h.port, { sender: USER, body: "b" })]));
        await h.client.start();
        await h.until(() => h.port.held("decryptRoomEvent") === false && h.port.callsOf("decryptRoomEvent").length === 1, "held");
        const stopping = h.client.stop();
        release();
        await stopping;
        expect(states(h).map((s) => s.s)).toEqual(["encrypted", "encrypted"]);
        expect(h.port.callsOf("decryptRoomEvent")).toHaveLength(1);
    });
});

describe("unread state, invites, rooms", () => {
    it("unread counts: the server's as a hint, a local count of decrypted human messages after the fully-read marker", async () => {
        const h = await harness();
        const a = encrypted(h.port, { sender: USER, body: "mine" });
        const b = { ...encrypted(h.port, { sender: BOB, body: "theirs 1" }) };
        const c = { ...encrypted(h.port, { sender: BOB, body: "theirs 2" }) };
        h.port.deliverKey(ROOM, (b.content as { session_id: string }).session_id);
        await started(h, syncBody("s1", { join: { [ROOM]: joined({ state: [encryptionEvent()], timeline: [a, b, c], extra: { unread_notifications: { notification_count: 7, highlight_count: "x" }, account_data: { events: [{ type: "m.fully_read", content: { event_id: b.event_id } }] } } }) } }));
        expect(h.client.room(ROOM)?.unread).toEqual({ serverHint: 7, serverHighlightHint: null, local: 1 });
        await h.client.stop();
    });

    it("an invite is listed as an invite with the inviter only, and never joined", async () => {
        const h = await harness();
        await started(h, syncBody("s1", { invite: { [ROOM2]: { invite_state: { events: [
            { type: "m.room.member", state_key: USER, sender: BOB, content: { membership: "invite", is_direct: true } },
            { type: "m.room.member", state_key: BOB, sender: BOB, content: { membership: "join", displayname: "Bob" } },
            { type: "m.room.name", state_key: "", sender: BOB, content: { name: "Click me" } },
        ] } } } }));
        expect(h.client.room(ROOM2)).toMatchObject({ membership: "invite", invite: { inviter: BOB, inviterDisplayName: "Bob", isDirect: true }, name: null });
        expect(h.client.sendText(ROOM2, "hi")).toEqual({ ok: false, code: "not-joined" });
        expect(h.hs.seen.some((s) => s.path.includes("/join") || s.path.endsWith("/invite"))).toBe(false);
        await h.client.stop();
    });

    it("a downgrade of a room's encryption makes the room unsupported for good", async () => {
        const h = await harness();
        await started(h);
        expect(h.client.room(ROOM)?.encryption).toEqual({ status: "hybrid" });
        await next(h, syncBody("s2", { join: { [ROOM]: joined({ timeline: [encryptionEvent("m.megolm.v1.aes-sha2")] }) } }));
        expect(h.client.room(ROOM)?.encryption).toEqual({ status: "unsupported", algorithm: "m.megolm.v1.aes-sha2" });
        expect(h.client.sendText(ROOM, "hi")).toEqual({ ok: false, code: "room-unsupported" });
        // Back to the hybrid algorithm: still unsupported.
        await next(h, syncBody("s3", { join: { [ROOM]: joined({ timeline: [encryptionEvent()] }) } }));
        expect(h.client.room(ROOM)?.encryption.status).toBe("unsupported");
        await h.client.stop();
    });

    it("a room whose encryption the port could not take yet stays pending and is fed again next sync", async () => {
        const h = await harness();
        h.port.errors.setRoomEncryption = [portError({ code: "storage-failed" })];
        await started(h);
        expect(h.client.room(ROOM)?.encryption).toEqual({ status: "pending" });
        expect(h.client.sendText(ROOM, "x")).toEqual({ ok: false, code: "room-encryption-pending" });
        await next(h, syncBody("s2", {}));
        expect(h.client.room(ROOM)?.encryption).toEqual({ status: "hybrid" });
        await h.client.stop();
    });

    it("setRoomEncryption failing with a stop of the module hands over before the position is stored", async () => {
        const h = await harness();
        h.port.errors.setRoomEncryption = [portError({ code: "not-open" })];
        h.syncs.push(initialRoom());
        await h.client.start();
        await h.until(() => h.client.status().phase === "stopped", "stopped");
        expect(h.store.meta).toBeNull();
    });

    it("a DM is named by m.direct, a group by its name; rooms sort by last activity; members carry power", async () => {
        const h = await harness();
        await started(h, syncBody("s1", {
            join: {
                [ROOM]: joined({ state: [encryptionEvent(), memberEvent(BOB, "join", { displayname: "Bob" }), { type: "m.room.name", state_key: "", sender: BOB, content: { name: "Ignored for a DM" } }, { type: "m.room.power_levels", state_key: "", sender: BOB, content: { users: { [BOB]: 100 }, users_default: 5 } }], timeline: [plainMessage(BOB, "x")] }),
                [ROOM2]: joined({ state: [{ type: "m.room.name", state_key: "", sender: BOB, content: { name: "Team" } }] }),
            },
        }, { account_data: { events: [{ type: "m.direct", content: { [BOB]: [ROOM] } }] } }));
        expect(h.client.rooms().map((r) => [r.roomId, r.name, r.directWith])).toEqual([[ROOM, null, BOB], [ROOM2, "Team", null]]);
        expect(h.client.members(ROOM)).toEqual([{ userId: BOB, membership: "join", displayName: "Bob", powerLevel: 100 }]);
        expect(h.client.members(ROOM2)).toEqual([]);
        expect(h.client.members("!nope:hs")).toEqual([]);
        expect(h.client.room("!nope:hs")).toBeNull();
        expect(h.client.timeline("!nope:hs")).toBeNull();
        await h.client.stop();
        const fresh = await harness();
        await started(fresh, syncBody("s1", { join: { [ROOM]: joined({ state: [memberEvent(BOB, "join")] }) } }));
        expect(fresh.client.members(ROOM)[0].powerLevel).toBe(0);
        await fresh.client.stop();
    });

    it("a listener that throws does not stop the others; unsubscribe works", async () => {
        const h = await harness();
        h.client.subscribe(() => {
            throw new Error("boom");
        });
        const seen: string[] = [];
        const off = h.client.subscribe((e) => seen.push(e.type));
        await started(h);
        expect(seen.length).toBeGreaterThan(0);
        expect(h.logs).toContainEqual({ event: "listener-threw", code: null, count: null });
        off();
        const n = seen.length;
        await h.client.stop();
        expect(seen.length).toBe(n);
    });
});

describe("older events", () => {
    const page = (events: unknown[], end?: string) => () => ({ json: { chunk: events, start: "p0", ...(end ? { end } : {}) } });

    it("pages older events into memory, decrypts them, and says when there is nothing older", async () => {
        const h = await harness();
        const newest = encrypted(h.port, { sender: USER, body: "newest" });
        const older1 = encrypted(h.port, { sender: USER, body: "older 1" });
        const older2 = encrypted(h.port, { sender: USER, body: "older 2" });
        await started(h, initialRoom("s1", [newest]));
        expect(h.client.timeline(ROOM)?.hasOlder).toBe(true);
        h.hs.once("GET", `${roomPath(ROOM)}/messages`, page([older2, older1, newest], "p1"));
        expect(await h.client.loadOlder(ROOM)).toEqual({ ok: true, added: 2 });
        expect(h.hs.to(`${roomPath(ROOM)}/messages`)[0].query.get("from")).toBe("p0");
        expect(texts(h)).toEqual(["older 1", "older 2", "newest"]);
        expect(h.store.dump()).not.toContain("older");
        h.hs.once("GET", `${roomPath(ROOM)}/messages`, page([]));
        expect(await h.client.loadOlder(ROOM)).toEqual({ ok: true, added: 0 });
        expect(h.client.timeline(ROOM)?.hasOlder).toBe(false);
        expect(await h.client.loadOlder(ROOM)).toEqual({ ok: false, code: "no-older" });
        expect(await h.client.loadOlder("!nope:hs")).toEqual({ ok: false, code: "unknown-room" });
        await h.client.stop();
        expect(await h.client.loadOlder(ROOM)).toEqual({ ok: false, code: "not-running" });
    });

    it("a failed page, a full window, and a page that a gap made stale", async () => {
        const h = await harness({ tuning: { olderMax: 1, pageLimit: 5 } });
        await started(h, initialRoom("s1", [encrypted(h.port, { sender: USER, body: "n" })]));
        h.hs.once("GET", `${roomPath(ROOM)}/messages`, () => ({ status: 500, json: {} }));
        expect(await h.client.loadOlder(ROOM)).toEqual({ ok: false, code: "failed" });
        h.hs.once("GET", `${roomPath(ROOM)}/messages`, page([encrypted(h.port, { sender: USER, body: "o" })], "p1"));
        expect(await h.client.loadOlder(ROOM)).toEqual({ ok: true, added: 1 });
        expect(await h.client.loadOlder(ROOM)).toEqual({ ok: false, code: "window-full" });

        const h2 = await harness();
        await started(h2, initialRoom("s1", [encrypted(h2.port, { sender: USER, body: "n" })]));
        let answer: () => void = () => undefined;
        h2.hs.once("GET", `${roomPath(ROOM)}/messages`, () => new Promise((r) => (answer = () => r(page([encrypted(h2.port, { sender: USER, body: "stale" })], "p9")()))));
        const loading = h2.client.loadOlder(ROOM);
        await h2.until(() => h2.hs.to(`${roomPath(ROOM)}/messages`).length === 1, "requested");
        await next(h2, syncBody("s2", { join: { [ROOM]: joined({ timeline: [encrypted(h2.port, { sender: USER, body: "after gap" })], limited: true, prevBatch: "p5" }) } }));
        answer();
        expect(await loading).toEqual({ ok: false, code: "failed" });
        expect(texts(h2)).toEqual(["after gap"]);
        await h2.client.stop();
    });

    it("the focused room is decrypted first", async () => {
        const h = await harness();
        h.client.focusRoom(ROOM2);
        await started(h, syncBody("s1", { join: {
            [ROOM]: joined({ state: [encryptionEvent()], timeline: [encrypted(h.port, { sender: USER, body: "a" })] }),
            [ROOM2]: joined({ state: [encryptionEvent()], timeline: [encrypted(h.port, { roomId: ROOM2, sender: USER, body: "b" })] }),
        } }));
        expect((h.port.callsOf("decryptRoomEvent")[0][0] as { roomId: string }).roomId).toBe(ROOM2);
        await h.client.stop();
    });
});
