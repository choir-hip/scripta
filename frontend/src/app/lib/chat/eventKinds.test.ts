// The event-kind registry: human text renders for verified/pinned human senders,
// agent senders may only emit validated x.artifact.embed payloads, and every
// disallowed event, untrusted device, human agency claim, or unknown sender
// fails closed to `agent-refused` with a closed reason code.

import type { ArtifactEmbedContent } from "@mike/contracts";
import { describe, expect, it } from "vitest";
import type { DecryptOutcome } from "./cryptoPortTypes";
import {
    claimsAgent,
    classify,
    classifySender,
    displayable,
    failClosed,
    filterAgentRecipients,
    humanWhenDeviceKnown as everyoneHuman,
    isAgentLocalpart,
    isAgentUser,
    MAX_BODY,
    outcomeState,
    shieldFor,
} from "./eventKinds";
import { deriveRoomAgentState } from "./roomState";

const AGENT = "@aaaaaaaaaaaaaaaaaaaaa:hs.example";
const FOREIGN_AGENT = "@a234567abcdef234567ab:foreign.example:8448";
const IPV6_AGENT = "@a234567abcdef234567ab:[2001:db8::1]:8448";
const HUMAN = "@p234567abcdef234567ab:hs.example";
const OWNER = "@owner:hs.example";
const OTHER_OWNER = "@other:hs.example";

const shield = { color: "none", code: null, message: null } as const;
const validEmbed = (over: Partial<ArtifactEmbedContent> = {}): ArtifactEmbedContent => ({
    v: 1,
    kind: "document",
    url: "https://pub.content.example/d/abc123",
    title: "Quarterly Summary",
    mime_type: "application/pdf",
    version: { n: 7, living: true },
    access: "open",
    size_bytes: 482113,
    agent_attribution: {
        principal: AGENT,
        on_behalf_of: OWNER,
        runtime: "private-agent",
    },
    ...over,
});

const decrypted = (over: Partial<Extract<DecryptOutcome, { kind: "decrypted" }>> = {}): DecryptOutcome => ({
    kind: "decrypted",
    eventId: "$e",
    sender: HUMAN,
    senderDevice: "D",
    type: "m.room.message",
    content: { msgtype: "m.text", body: "hi" },
    trust: "verified",
    shieldStrict: shield,
    shieldLax: { color: "grey", code: null, message: null },
    sessionId: "s",
    messageIndex: 0,
    replayCheck: "recorded",
    ...over,
});

describe("senderKind classifier and recipient filter", () => {
    it("matches ^a[a-z2-7]{20}$ on any homeserver and rejects invalid user ids or non-agent localparts", () => {
        expect(isAgentLocalpart(AGENT)).toBe(true);
        expect(isAgentLocalpart(FOREIGN_AGENT)).toBe(true);
        expect(isAgentLocalpart(IPV6_AGENT)).toBe(true);
        expect(isAgentLocalpart(HUMAN)).toBe(false);
        expect(isAgentLocalpart("@a12345678901234567890:hs.example")).toBe(false);
        expect(isAgentLocalpart("@a:hs.example")).toBe(false);
        expect(isAgentLocalpart("not-a-user")).toBe(false);
    });

    it("implements the fail-closed classifier table across devices, namespaces, and room agent state", () => {
        const namedAgent = "@custom-bot:hs.example";
        const grantedOnly = "@granted-bot:hs.example";
        const state = deriveRoomAgentState(
            { [OWNER]: [grantedOnly] },
            { [namedAgent]: { owner: OWNER, runtime: "private-agent" } },
            { [OWNER]: { m: "join", n: "Owner" } },
        );

        expect(classifySender(HUMAN, null, state)).toBe("unknown");
        expect(classifySender(HUMAN, "", state)).toBe("unknown");
        expect(classifySender(AGENT, null, state)).toBe("unknown");
        expect(classifySender("not-a-user", "D", state)).toBe("unknown");
        expect(classifySender(AGENT, "D", state)).toBe("agent");
        expect(classifySender(FOREIGN_AGENT, "D")).toBe("agent");
        expect(classifySender(IPV6_AGENT, "D")).toBe("agent");
        expect(classifySender(namedAgent, "D", state)).toBe("agent");
        expect(classifySender(grantedOnly, "D", state)).toBe("agent");
        expect(classifySender(HUMAN, "D", state)).toBe("human");
        expect(isAgentUser(HUMAN, null)).toBe(false);
    });

    it("filterAgentRecipients drops namespace agents, x.agent.principal users, and x.agent.grant users", () => {
        const principalOnly = "@p-agent:hs.example";
        const grantOnly = "@g-agent:hs.example";
        const state = deriveRoomAgentState(
            { [OWNER]: [grantOnly] },
            { [principalOnly]: { owner: OWNER, runtime: "computer" } },
            { [OWNER]: { m: "join", n: null } },
        );
        expect(filterAgentRecipients([HUMAN, OWNER, AGENT, FOREIGN_AGENT, IPV6_AGENT, principalOnly, grantOnly], state)).toEqual([HUMAN, OWNER]);
    });
});

describe("classify", () => {
    it.each([
        ["m.room.message", { msgtype: "m.text", body: "hi" }, { kind: "text", body: "hi" }],
        ["m.room.message", { msgtype: "m.notice", body: "hi" }, { kind: "agent-refused", reason: "claims-agent" }],
        ["m.room.message", { msgtype: "m.text", body: "hi", agent_attribution: null }, { kind: "agent-refused", reason: "claims-agent" }],
        ["x.artifact.embed", validEmbed({ agent_attribution: { principal: HUMAN, on_behalf_of: OWNER, runtime: "private-agent" } }), { kind: "agent-refused", reason: "claims-agent" }],
        ["x.artifact.card", {}, { kind: "agent-refused", reason: "claims-agent" }],
        ["x.thing.embed", {}, { kind: "agent-refused", reason: "claims-agent" }],
        ["m.room.message", { msgtype: "m.image", body: "a.png" }, { kind: "unsupported", type: "m.room.message" }],
        ["m.room.message", { msgtype: "m.text", body: 7 }, { kind: "unsupported", type: "m.room.message" }],
        ["m.room.message", { msgtype: "m.text", body: "* x", "m.relates_to": { rel_type: "m.replace" } }, { kind: "unsupported", type: "m.replace" }],
        ["m.room.message", { msgtype: "m.text", body: "* x", "m.relates_to": { rel_type: "m.replace", "m.in_reply_to": { event_id: "$e1:hs" }, "x.artifact.pin": { n: 7 } } }, { kind: "unsupported", type: "m.replace" }],
        ["m.room.message", { msgtype: "m.text", body: "reply", "m.relates_to": { "m.in_reply_to": {} } }, { kind: "text", body: "reply" }],
        ["m.room.message", { msgtype: "m.text", body: "reply", "m.relates_to": { "m.in_reply_to": { event_id: "bad-id" }, "x.artifact.pin": { n: 7 } } }, { kind: "text", body: "reply" }],
        ["m.room.message", { msgtype: "m.text", body: "reply", "m.relates_to": { "x.artifact.pin": { n: 7 } } }, { kind: "text", body: "reply" }],
        ["m.room.message", { msgtype: "m.text", body: "pinned", "m.relates_to": { "m.in_reply_to": { event_id: "$embed1:hs" }, "x.artifact.pin": { n: 7 } } }, { kind: "text", body: "pinned", replyTo: { eventId: "$embed1:hs", pinnedVersion: 7 } }],
        ["m.room.message", { msgtype: "m.text", body: "pinned-min", "m.relates_to": { "m.in_reply_to": { event_id: "$embed1:hs" }, "x.artifact.pin": { n: 1 } } }, { kind: "text", body: "pinned-min", replyTo: { eventId: "$embed1:hs", pinnedVersion: 1 } }],
        ["m.room.message", { msgtype: "m.text", body: "pinned-max", "m.relates_to": { "m.in_reply_to": { event_id: "$embed1:hs" }, "x.artifact.pin": { n: 0x7fffffff } } }, { kind: "text", body: "pinned-max", replyTo: { eventId: "$embed1:hs", pinnedVersion: 0x7fffffff } }],
        ["m.room.message", { msgtype: "m.text", body: "unpinned", "m.relates_to": { "m.in_reply_to": { event_id: "$embed1:hs" } } }, { kind: "text", body: "unpinned", replyTo: { eventId: "$embed1:hs", pinnedVersion: null } }],
        ["m.room.message", { msgtype: "m.text", body: "bad-pin-0", "m.relates_to": { "m.in_reply_to": { event_id: "$embed1:hs" }, "x.artifact.pin": { n: 0 } } }, { kind: "text", body: "bad-pin-0", replyTo: { eventId: "$embed1:hs", pinnedVersion: null } }],
        ["m.room.message", { msgtype: "m.text", body: "bad-pin-neg", "m.relates_to": { "m.in_reply_to": { event_id: "$embed1:hs" }, "x.artifact.pin": { n: -3 } } }, { kind: "text", body: "bad-pin-neg", replyTo: { eventId: "$embed1:hs", pinnedVersion: null } }],
        ["m.room.message", { msgtype: "m.text", body: "bad-pin-over", "m.relates_to": { "m.in_reply_to": { event_id: "$embed1:hs" }, "x.artifact.pin": { n: 0x80000000 } } }, { kind: "text", body: "bad-pin-over", replyTo: { eventId: "$embed1:hs", pinnedVersion: null } }],
        ["m.room.message", { msgtype: "m.text", body: "bad-pin-float", "m.relates_to": { "m.in_reply_to": { event_id: "$embed1:hs" }, "x.artifact.pin": { n: 1.5 } } }, { kind: "text", body: "bad-pin-float", replyTo: { eventId: "$embed1:hs", pinnedVersion: null } }],
        ["m.room.message", { msgtype: "m.text", body: "bad-pin-str", "m.relates_to": { "m.in_reply_to": { event_id: "$embed1:hs" }, "x.artifact.pin": { n: "7" } } }, { kind: "text", body: "bad-pin-str", replyTo: { eventId: "$embed1:hs", pinnedVersion: null } }],
        ["m.room.message", { msgtype: "m.text", body: "bad-pin-type", "m.relates_to": { "m.in_reply_to": { event_id: "$embed1:hs" }, "x.artifact.pin": "bad" } }, { kind: "text", body: "bad-pin-type", replyTo: { eventId: "$embed1:hs", pinnedVersion: null } }],
        ["m.room.message", { msgtype: "m.text", body: "x", "m.relates_to": "nonsense" }, { kind: "text", body: "x" }],
        ["m.reaction", {}, { kind: "unsupported", type: "m.reaction" }],
    ])("human sender %s %j", (type, content, expected) => {
        expect(classify(type, content, "human")).toEqual(expected);
    });

    it("ignores prototype-polluted m.in_reply_to and x.artifact.pin", () => {
        const pollutedReply = JSON.parse(
            '{"msgtype":"m.text","body":"hi","m.relates_to":{"__proto__":{"m.in_reply_to":{"event_id":"$e:hs"}}}}',
        );
        expect(classify("m.room.message", pollutedReply, "human")).toEqual({ kind: "text", body: "hi" });

        const pollutedPin = JSON.parse(
            '{"msgtype":"m.text","body":"hi","m.relates_to":{"m.in_reply_to":{"event_id":"$e:hs"},"x.artifact.pin":{"__proto__":{"n":7}}}}',
        );
        expect(classify("m.room.message", pollutedPin, "human")).toEqual({
            kind: "text",
            body: "hi",
            replyTo: { eventId: "$e:hs", pinnedVersion: null },
        });
    });

    it.each([
        ["m.room.message", { msgtype: "m.text", body: "SECRET_PROSE" }],
        ["m.room.message", { msgtype: "m.notice", body: "SECRET_NOTICE" }],
        ["m.room.message", { msgtype: "m.emote", body: "SECRET_EMOTE" }],
        ["m.reaction", { "m.relates_to": { event_id: "$x", key: "👍", rel_type: "m.annotation" } }],
        ["m.room.redaction", { redacts: "$x" }],
        ["m.room.message", { msgtype: "m.text", body: "* edit", "m.relates_to": { rel_type: "m.replace", event_id: "$x" } }],
        ["m.room.message", { msgtype: "m.text", body: "rel", "m.relates_to": { "m.in_reply_to": { event_id: "$x" }, "x.artifact.pin": { n: 7 } } }],
        ["m.room.message", { msgtype: "m.text", body: "hi", "m.mentions": { user_ids: [HUMAN] } }],
        ["x.custom.event", { secret: "SECRET_CUSTOM" }],
    ])("refuses every non-embed agent event type (%s) with zero leaked strings", (type, content) => {
        const result = classify(type, content, "agent", { sender: AGENT });
        expect(result).toEqual({ kind: "agent-refused", reason: "wrong-type" });
        expect(JSON.stringify(result)).not.toContain("SECRET");
    });

    it("accepts valid x.artifact.embed from verified or pinned (unverified) agent and tracks ownerConfirmed", () => {
        const confirmedState = deriveRoomAgentState(
            { [OWNER]: [AGENT] },
            { [AGENT]: { owner: OWNER, runtime: "private-agent" } },
            { [OWNER]: { m: "join", n: "Owner" } },
        );
        const ownerLeftState = deriveRoomAgentState(
            { [OWNER]: [AGENT] },
            { [AGENT]: { owner: OWNER, runtime: "private-agent" } },
            { [OWNER]: { m: "leave", n: "Owner" } },
        );
        const ungrantedState = deriveRoomAgentState(
            {},
            { [AGENT]: { owner: OWNER, runtime: "private-agent" } },
            { [OWNER]: { m: "join", n: "Owner" } },
        );
        const mismatchPrincipalState = deriveRoomAgentState(
            { [OTHER_OWNER]: [AGENT] },
            { [AGENT]: { owner: OTHER_OWNER, runtime: "private-agent" } },
            { [OTHER_OWNER]: { m: "join", n: "Other" }, [OWNER]: { m: "join", n: "Owner" } },
        );
        const mismatchRuntimeState = deriveRoomAgentState(
            { [OWNER]: [AGENT] },
            { [AGENT]: { owner: OWNER, runtime: "computer" } },
            { [OWNER]: { m: "join", n: "Owner" } },
        );

        const embed = validEmbed();
        expect(classify("x.artifact.embed", embed, "agent", { sender: AGENT, trust: "unverified", roomAgentState: confirmedState })).toEqual({
            kind: "embed",
            embed,
            ownerConfirmed: true,
        });
        expect(classify("x.artifact.embed", embed, "agent", { trust: "verified" })).toEqual({
            kind: "embed",
            embed,
            ownerConfirmed: false,
        });
        expect(classify("x.artifact.embed", embed, "agent", { sender: AGENT, trust: "unverified", roomAgentState: ownerLeftState })).toEqual({
            kind: "embed",
            embed,
            ownerConfirmed: false,
        });
        expect(classify("x.artifact.embed", embed, "agent", { sender: AGENT, trust: "unverified", roomAgentState: ungrantedState })).toEqual({
            kind: "embed",
            embed,
            ownerConfirmed: false,
        });
        expect(classify("x.artifact.embed", embed, "agent", { sender: AGENT, trust: "unverified", roomAgentState: mismatchPrincipalState })).toEqual({
            kind: "agent-refused",
            reason: "invalid-attribution",
        });
        expect(classify("x.artifact.embed", embed, "agent", { sender: AGENT, trust: "unverified", roomAgentState: mismatchRuntimeState })).toEqual({
            kind: "agent-refused",
            reason: "invalid-attribution",
        });
    });

    it("refuses untrusted agent devices and invalid embed schemas", () => {
        const embed = validEmbed();
        expect(classify("x.artifact.embed", embed, "agent", { sender: AGENT })).toEqual({
            kind: "agent-refused",
            reason: "unknown-device",
        });
        for (const trust of ["identity-changed", "unsigned-device", "unknown-device", "insecure-source"] as const) {
            expect(classify("x.artifact.embed", embed, "agent", { sender: AGENT, trust })).toEqual({
                kind: "agent-refused",
                reason: trust,
            });
        }
        expect(classify("x.artifact.embed", { ...embed, title: "LEAK\u0007" }, "agent", { sender: AGENT, trust: "unverified" })).toEqual({
            kind: "agent-refused",
            reason: "invalid-title",
        });
        expect(classify("x.artifact.embed", embed, "agent", { sender: FOREIGN_AGENT, trust: "unverified" })).toEqual({
            kind: "agent-refused",
            reason: "principal-mismatch",
        });
        expect(classify("x.artifact.embed", { ...embed, url: "https://app.example.com/secret" }, "agent", { sender: AGENT, ownOrigin: "https://app.example.com", trust: "unverified" })).toEqual({
            kind: "agent-refused",
            reason: "own-origin-url",
        });
    });

    it("unknown sender fails closed regardless of payload", () => {
        expect(classify("m.room.message", { msgtype: "m.text", body: "hi" }, "unknown")).toEqual({
            kind: "agent-refused",
            reason: "unknown-sender",
        });
        expect(classify("x.artifact.embed", validEmbed(), "unknown")).toEqual({
            kind: "agent-refused",
            reason: "unknown-sender",
        });
    });

    it("an inherited or prototype key is not a claim", () => {
        const content = JSON.parse('{"__proto__": {"agent_attribution": 1, "msgtype": "m.notice"}, "msgtype": "m.text", "body": "b"}');
        expect(claimsAgent("m.room.message", content)).toBe(false);
    });
});

describe("displayable", () => {
    it("replaces lone surrogates and bounds the length", () => {
        expect(displayable("a\uD800b")).toBe("a�b");
        expect(displayable("x".repeat(MAX_BODY + 5))).toHaveLength(MAX_BODY);
    });

    it("a cut through a surrogate pair leaves no half character", () => {
        const s = "x".repeat(MAX_BODY - 1) + "😀";
        expect(displayable(s).isWellFormed()).toBe(true);
    });
});

describe("outcomeState", () => {
    it("decrypted: trust, the strict shield, the caution, the classifier", () => {
        expect(outcomeState(decrypted())).toEqual({ s: "decrypted", content: { kind: "text", body: "hi" }, senderKind: "human", trust: "verified", shield, caution: null });
        expect(outcomeState(decrypted({ replayCheck: "unverifiable" }))).toMatchObject({ caution: "unverifiable" });
        expect(outcomeState(decrypted({ replayCheck: "not-recorded" }))).toMatchObject({ caution: null });
        const seen: Array<[string, string | null]> = [];
        expect(outcomeState(decrypted(), (u, d) => (seen.push([u, d]), "agent"))).toMatchObject({
            senderKind: "agent",
            content: { kind: "agent-refused", reason: "wrong-type" },
        });
        expect(seen).toEqual([[HUMAN, "D"]]);
    });

    it("a replay goes back to the caller", () => {
        const replay: DecryptOutcome = { kind: "replay", eventId: "$b", sessionId: "s", messageIndex: 0, firstSeenOriginServerTs: null, earlierThanFirstSeen: false, earlierCopy: null };
        expect(outcomeState(replay)).toEqual({ replay });
    });

    it.each(["missing-key", "not-hybrid", "sender-mismatch", "failed"] as const)("undecryptable %s", (reason) => {
        expect(outcomeState({ kind: "undecryptable", eventId: "$e", reason, withheldCode: reason === "failed" ? "m.unverified" : null })).toEqual({
            s: "undecryptable",
            reason,
            withheldCode: reason === "failed" ? "m.unverified" : null,
            retry: reason === "missing-key" ? "waiting" : "none",
            syncsWaited: 0,
        });
    });

    it("an outcome outside the union is not silently mapped", () => {
        const odd = { kind: "future" } as unknown as DecryptOutcome;
        expect(outcomeState(odd)).toBe(odd);
    });
});

describe("the sender classifier fails closed", () => {
    it("no device: never human, whatever a classifier says; agents stay agents; odd answers are unknown", () => {
        expect(everyoneHuman(HUMAN, null)).toBe("unknown");
        expect(everyoneHuman(HUMAN, "")).toBe("unknown");
        expect(everyoneHuman(HUMAN, "D")).toBe("human");
        const lenient = failClosed(() => "human");
        expect(lenient(HUMAN, null)).toBe("unknown");
        expect(lenient(HUMAN, "")).toBe("unknown");
        expect(lenient("bad-user", "D")).toBe("unknown");
        expect(lenient(AGENT, "D")).toBe("agent");
        const namedAgent = "@custom-bot:hs.example";
        const grantedOnly = "@granted-bot:hs.example";
        const state = deriveRoomAgentState(
            { [OWNER]: [grantedOnly] },
            { [namedAgent]: { owner: OWNER, runtime: "private-agent" } },
            { [OWNER]: { m: "join", n: "Owner" } },
        );
        expect(lenient(namedAgent, "D", state)).toBe("agent");
        expect(lenient(grantedOnly, "D", state)).toBe("agent");
        expect(lenient(HUMAN, "D")).toBe("human");
        expect(failClosed(() => "agent")(HUMAN, "D")).toBe("agent");
        expect(failClosed(() => "robot" as never)(HUMAN, "D")).toBe("unknown");
    });

    it("a decrypted event whose device the port could not name is never a person's message", () => {
        expect(outcomeState(decrypted({ senderDevice: null }), failClosed(() => "human"))).toMatchObject({
            senderKind: "unknown",
            content: { kind: "agent-refused", reason: "unknown-sender" },
        });
    });
});

describe("shieldFor", () => {
    it("no warning only for verified; red otherwise, with the trust as the code", () => {
        expect(shieldFor("verified")).toEqual({ color: "none", code: null, message: null });
        for (const t of ["unverified", "identity-changed", "unsigned-device", "unknown-device", "insecure-source"] as const) expect(shieldFor(t)).toEqual({ color: "red", code: t, message: null });
    });
});
