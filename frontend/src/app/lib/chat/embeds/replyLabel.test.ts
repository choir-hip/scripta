// @vitest-environment node
import type { ArtifactEmbedContent } from "@mike/contracts";
import { describe, expect, it } from "vitest";
import type { TimelineEntry } from "../model";
import {
    buildEmbedLabelIndex,
    embedDisplayLabel,
    formatReplyingBanner,
    formatReplyLabel,
    isPinnedVersion,
    isValidEmbedReplyRef,
    MAX_PINNED_VERSION,
    resolveReplyEmbedLabel,
} from "./replyLabel";

const AGENT = "@aaaaaaaaaaaaaaaaaaaaa:hs.example";
const OWNER = "@owner:hs.example";

function makeEmbed(over: Partial<ArtifactEmbedContent> = {}): ArtifactEmbedContent {
    return {
        v: 1,
        kind: "document",
        url: "https://pub.content.example/d/abc",
        title: "Quarterly Summary",
        mime_type: "application/pdf",
        version: { n: 7, living: true },
        access: "open",
        size_bytes: 1024,
        agent_attribution: {
            principal: AGENT,
            on_behalf_of: OWNER,
            runtime: "private-agent",
        },
        ...over,
    };
}

function makeEmbedEntry(
    eventId: string | null,
    embed: ArtifactEmbedContent,
): TimelineEntry {
    return {
        key: eventId ?? "local:1",
        eventId,
        txnId: null,
        sender: AGENT,
        ts: 1_700_000_000_000,
        state: {
            s: "decrypted",
            content: { kind: "embed", embed, ownerConfirmed: true },
            senderKind: "agent",
            trust: "verified",
            shield: { color: "none", code: null, message: null },
            caution: null,
        },
    };
}

describe("reply pin validation and embed label helpers (S6 F4)", () => {
    it("isPinnedVersion accepts strict positive 32-bit signed integers and rejects everything else", () => {
        expect(isPinnedVersion(1)).toBe(true);
        expect(isPinnedVersion(7)).toBe(true);
        expect(isPinnedVersion(MAX_PINNED_VERSION)).toBe(true);

        for (const bad of [
            0,
            -1,
            1.5,
            NaN,
            Infinity,
            -Infinity,
            MAX_PINNED_VERSION + 1,
            "7",
            null,
            undefined,
            true,
            {},
        ]) {
            expect(isPinnedVersion(bad)).toBe(false);
        }
    });

    it("isValidEmbedReplyRef checks own properties and rejects malformed refs or prototype pollution", () => {
        expect(isValidEmbedReplyRef({ eventId: "$e1:hs", pinnedVersion: 7 })).toBe(true);
        expect(isValidEmbedReplyRef({ eventId: "$e1:hs", pinnedVersion: null })).toBe(true);

        const protoPolluted = JSON.parse(
            '{"__proto__": {"eventId": "$e1:hs", "pinnedVersion": 7}}',
        );
        expect(isValidEmbedReplyRef(protoPolluted)).toBe(false);

        for (const bad of [
            null,
            "str",
            [],
            { eventId: "no-dollar", pinnedVersion: 7 },
            { eventId: "$", pinnedVersion: 7 },
            { eventId: "$e1:hs" },
            { eventId: "$e1:hs", pinnedVersion: 0 },
            { eventId: "$e1:hs", pinnedVersion: 1.2 },
            { eventId: "$e1:hs", pinnedVersion: MAX_PINNED_VERSION + 1 },
        ]) {
            expect(isValidEmbedReplyRef(bad)).toBe(false);
        }
    });

    it("embedDisplayLabel prefers non-empty title, falls back to host, then 'an artifact'", () => {
        expect(embedDisplayLabel(makeEmbed({ title: "Board Deck" }))).toBe("Board Deck");
        expect(
            embedDisplayLabel(makeEmbed({ title: null, url: "https://docs.example.org/spec" })),
        ).toBe("docs.example.org");
        expect(
            embedDisplayLabel(makeEmbed({ title: null, url: "" })),
        ).toBe("an artifact");
    });

    it("buildEmbedLabelIndex and resolveReplyEmbedLabel match only decrypted agent embeds in window", () => {
        const entries: TimelineEntry[] = [
            makeEmbedEntry("$embed-titled", makeEmbed({ title: "Quarterly Summary" })),
            makeEmbedEntry(
                "$embed-host",
                makeEmbed({ kind: "external", title: null, url: "https://spec.example.net/v2" }),
            ),
            makeEmbedEntry(null, makeEmbed({ title: "No event id" })),
            {
                key: "$human-text",
                eventId: "$human-text",
                txnId: null,
                sender: OWNER,
                ts: 1_700_000_001_000,
                state: {
                    s: "decrypted",
                    content: { kind: "text", body: "Human prose never becomes an embed label" },
                    senderKind: "human",
                    trust: "verified",
                    shield: { color: "none", code: null, message: null },
                    caution: null,
                },
            },
            {
                key: "$encrypted",
                eventId: "$encrypted",
                txnId: null,
                sender: AGENT,
                ts: 1_700_000_002_000,
                state: { s: "encrypted" },
            },
        ];

        const index = buildEmbedLabelIndex(entries);
        expect(index.get("$embed-titled")).toBe("Quarterly Summary");
        expect(index.get("$embed-host")).toBe("spec.example.net");
        expect(index.has("$human-text")).toBe(false);
        expect(index.has("$encrypted")).toBe(false);
        expect(index.size).toBe(2);

        expect(resolveReplyEmbedLabel(entries, "$embed-titled")).toBe("Quarterly Summary");
        expect(resolveReplyEmbedLabel(entries, "$embed-host")).toBe("spec.example.net");
        expect(resolveReplyEmbedLabel(entries, "$human-text")).toBeNull();
        expect(resolveReplyEmbedLabel(entries, "$encrypted")).toBeNull();
        expect(resolveReplyEmbedLabel(entries, "$missing")).toBeNull();
    });

    it("formatReplyLabel formats window hits, out-of-window fallbacks, and never reads reply body text", () => {
        const replyBodyText = "SECRET_REPLY_BODY_NEVER_ECHOED_IN_LABEL";
        expect(replyBodyText).toBeTruthy();

        const pinned = formatReplyLabel(
            { eventId: "$e1", pinnedVersion: 7 },
            "Quarterly Summary",
        );
        expect(pinned).toBe("Re: Quarterly Summary, version 7");
        expect(pinned).not.toContain(replyBodyText);

        expect(
            formatReplyLabel({ eventId: "$e1", pinnedVersion: null }, "example.com"),
        ).toBe("Re: example.com");

        expect(
            formatReplyLabel({ eventId: "$missing", pinnedVersion: 7 }, null),
        ).toBe("Re: an artifact, version 7");

        expect(
            formatReplyLabel({ eventId: "$missing", pinnedVersion: null }, null),
        ).toBe("Re: an artifact");

        expect(
            formatReplyLabel({ eventId: "$missing", pinnedVersion: 3 }, ""),
        ).toBe("Re: an artifact, version 3");
    });

    it("formatReplyingBanner formats both versioned and unversioned targets", () => {
        expect(formatReplyingBanner({ label: "Quarterly Summary", versionN: 7 })).toBe(
            "Replying to Quarterly Summary, version 7",
        );
        expect(formatReplyingBanner({ label: "example.com", versionN: null })).toBe(
            "Replying to example.com",
        );
    });
});
