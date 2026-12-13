// The event-kind registry: one kind renders as a human message, everything an
// agent could have written is agent content, the rest is unsupported.

import { describe, expect, it } from "vitest";
import type { DecryptOutcome } from "./cryptoPortTypes";
import { claimsAgent, classify, displayable, failClosed, humanWhenDeviceKnown as everyoneHuman, MAX_BODY, outcomeState, shieldFor } from "./eventKinds";

const shield = { color: "none", code: null, message: null } as const;
const decrypted = (over: Partial<Extract<DecryptOutcome, { kind: "decrypted" }>> = {}): DecryptOutcome => ({
    kind: "decrypted",
    eventId: "$e",
    sender: "@a:hs",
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

describe("classify", () => {
    it.each([
        ["m.room.message", { msgtype: "m.text", body: "hi" }, { kind: "text", body: "hi" }],
        ["m.room.message", { msgtype: "m.notice", body: "hi" }, { kind: "agent-content", type: "m.room.message" }],
        ["m.room.message", { msgtype: "m.text", body: "hi", agent_attribution: null }, { kind: "agent-content", type: "m.room.message" }],
        ["x.artifact.card", {}, { kind: "agent-content", type: "x.artifact.card" }],
        ["x.thing.embed", {}, { kind: "agent-content", type: "x.thing.embed" }],
        ["m.room.message", { msgtype: "m.image", body: "a.png" }, { kind: "unsupported", type: "m.room.message" }],
        ["m.room.message", { msgtype: "m.text", body: 7 }, { kind: "unsupported", type: "m.room.message" }],
        ["m.room.message", { msgtype: "m.text", body: "* x", "m.relates_to": { rel_type: "m.replace" } }, { kind: "unsupported", type: "m.replace" }],
        ["m.room.message", { msgtype: "m.text", body: "reply", "m.relates_to": { "m.in_reply_to": {} } }, { kind: "text", body: "reply" }],
        ["m.room.message", { msgtype: "m.text", body: "x", "m.relates_to": "nonsense" }, { kind: "text", body: "x" }],
        ["m.reaction", {}, { kind: "unsupported", type: "m.reaction" }],
    ])("%s %j", (type, content, expected) => {
        expect(classify(type, content, "human")).toEqual(expected);
    });

    it("an agent sender's text is agent content, never a human message", () => {
        expect(classify("m.room.message", { msgtype: "m.text", body: "prose" }, "agent")).toEqual({ kind: "agent-content", type: "m.room.message" });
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
        expect(outcomeState(decrypted(), everyoneHuman)).toEqual({ s: "decrypted", content: { kind: "text", body: "hi" }, senderKind: "human", trust: "verified", shield, caution: null });
        expect(outcomeState(decrypted({ replayCheck: "unverifiable" }), everyoneHuman)).toMatchObject({ caution: "unverifiable" });
        expect(outcomeState(decrypted({ replayCheck: "not-recorded" }), everyoneHuman)).toMatchObject({ caution: null });
        const seen: Array<[string, string | null]> = [];
        expect(outcomeState(decrypted(), (u, d) => (seen.push([u, d]), "agent"))).toMatchObject({ senderKind: "agent", content: { kind: "agent-content" } });
        expect(seen).toEqual([["@a:hs", "D"]]);
    });

    it("a replay goes back to the caller", () => {
        const replay: DecryptOutcome = { kind: "replay", eventId: "$b", sessionId: "s", messageIndex: 0, firstSeenOriginServerTs: null, earlierThanFirstSeen: false, earlierCopy: null };
        expect(outcomeState(replay, everyoneHuman)).toEqual({ replay });
    });

    it.each(["missing-key", "not-hybrid", "sender-mismatch", "failed"] as const)("undecryptable %s", (reason) => {
        expect(outcomeState({ kind: "undecryptable", eventId: "$e", reason, withheldCode: reason === "failed" ? "m.unverified" : null }, everyoneHuman)).toEqual({
            s: "undecryptable",
            reason,
            withheldCode: reason === "failed" ? "m.unverified" : null,
            retry: reason === "missing-key" ? "waiting" : "none",
            syncsWaited: 0,
        });
    });

    it("an outcome outside the union is not silently mapped", () => {
        const odd = { kind: "future" } as unknown as DecryptOutcome;
        expect(outcomeState(odd, everyoneHuman)).toBe(odd);
    });
});

describe("the sender classifier fails closed", () => {
    it("no device: never human, whatever a classifier says; a classifier's odd answer is unknown", () => {
        expect(everyoneHuman("@a:hs", null)).toBe("unknown");
        expect(everyoneHuman("@a:hs", "D")).toBe("human");
        const lenient = failClosed(() => "human");
        expect(lenient("@a:hs", null)).toBe("unknown");
        expect(lenient("@a:hs", "D")).toBe("human");
        expect(failClosed(() => "agent")("@a:hs", "D")).toBe("agent");
        expect(failClosed(() => "robot" as never)("@a:hs", "D")).toBe("unknown");
    });

    it("a decrypted event whose device the port could not name is never a person's message", () => {
        expect(outcomeState(decrypted({ senderDevice: null }), failClosed(() => "human"))).toMatchObject({ senderKind: "unknown", content: { kind: "agent-content" } });
    });
});

describe("shieldFor", () => {
    it("no warning only for verified; red otherwise, with the trust as the code", () => {
        expect(shieldFor("verified")).toEqual({ color: "none", code: null, message: null });
        for (const t of ["unverified", "identity-changed", "unsigned-device", "unknown-device", "insecure-source"] as const) expect(shieldFor(t)).toEqual({ color: "red", code: t, message: null });
    });
});
