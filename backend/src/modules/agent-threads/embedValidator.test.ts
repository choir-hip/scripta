import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ArtifactEmbedContent, ArtifactEmbedRefusalReason } from "@mike/contracts";
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_EMBED_EVENT_TYPE,
  EMBED_LIMITS,
  validateEmbed,
  type ValidateEmbedOptions,
} from "./agentThreads.service";

interface EmbedVector {
  readonly name: string;
  readonly content: unknown;
  readonly options?: ValidateEmbedOptions;
  readonly expected:
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: ArtifactEmbedRefusalReason };
}

const VECTORS_PATH = resolve(
  __dirname,
  "../../../../packages/contracts/fixtures/artifact-embed-vectors.json",
);
const fixture = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as {
  readonly vectors: readonly EmbedVector[];
};

const validBase = (): ArtifactEmbedContent => ({
  v: 1,
  kind: "document",
  url: "https://pub.content.example/d/abc123",
  title: "Quarterly Summary",
  mime_type: "application/pdf",
  version: { n: 7, living: true },
  access: "open",
  size_bytes: 482113,
  agent_attribution: {
    principal: "@a0123456789abcdefghij:home.example",
    on_behalf_of: "@p0123456789abcdefghij:home.example",
    runtime: "private-agent",
  },
});

describe("agent-threads embedValidator (S6 V1)", () => {
  it("exports event type and limits via agentThreads.service facade", () => {
    expect(ARTIFACT_EMBED_EVENT_TYPE).toBe("x.artifact.embed");
    expect(EMBED_LIMITS).toEqual({
      maxContentBytes: 4096,
      maxUrlBytes: 2048,
      maxTitleCodePoints: 80,
      maxVersionNumber: 0x7fffffff,
      maxDepth: 3,
    });
  });

  it("has substantial accepted and refused shared vectors", () => {
    const accepted = fixture.vectors.filter((v) => v.expected.ok).length;
    const refused = fixture.vectors.filter((v) => !v.expected.ok).length;
    expect(accepted).toBeGreaterThanOrEqual(15);
    expect(refused).toBeGreaterThanOrEqual(45);
  });

  it.each(fixture.vectors)("$name", (vector) => {
    const result = validateEmbed(vector.content, vector.options);
    if (vector.expected.ok) {
      expect(result).toEqual({ ok: true, value: vector.content });
    } else {
      expect(result).toEqual({ ok: false, reason: vector.expected.reason });
    }
  });

  it("rejects lone surrogates in title", () => {
    expect(validateEmbed({ ...validBase(), title: "Bad\uD800Title" })).toEqual({
      ok: false,
      reason: "invalid-title",
    });
    expect(validateEmbed({ ...validBase(), title: "Bad\uDC00Title" })).toEqual({
      ok: false,
      reason: "invalid-title",
    });
  });

  it("rejects inherited keys and custom prototypes while allowing null-prototype records", () => {
    const protoInherited = Object.assign(Object.create({ body: "prose" }), validBase());
    expect(validateEmbed(protoInherited)).toEqual({ ok: false, reason: "invalid-schema" });

    const onlyInherited = Object.create(validBase());
    expect(validateEmbed(onlyInherited)).toEqual({ ok: false, reason: "invalid-schema" });

    const nullProto = Object.assign(Object.create(null), validBase());
    expect(validateEmbed(nullProto)).toEqual({ ok: true, value: validBase() });
  });

  it("rejects non-JSON values, circular objects, throwing toJSON, and deep arrays", () => {
    expect(validateEmbed(undefined)).toEqual({ ok: false, reason: "invalid-schema" });
    expect(validateEmbed({ ...validBase(), size_bytes: undefined })).toEqual({
      ok: false,
      reason: "invalid-schema",
    });
    expect(validateEmbed({ ...validBase(), extra: BigInt(1) })).toEqual({
      ok: false,
      reason: "invalid-schema",
    });

    const cyclic: Record<string, unknown> = { ...validBase() };
    cyclic.extra = cyclic;
    expect(validateEmbed(cyclic)).toEqual({ ok: false, reason: "invalid-schema" });

    const throwingJson = {
      ...validBase(),
      extra: {
        get boom() {
          throw new Error("boom");
        },
      },
    };
    expect(validateEmbed(throwingJson)).toEqual({ ok: false, reason: "invalid-schema" });

    expect(validateEmbed({ ...validBase(), extra: [[[[1]]]] })).toEqual({
      ok: false,
      reason: "invalid-schema",
    });
  });

  it("enforces UTF-8 byte size rather than character count", () => {
    const base = validBase();
    const prefix = JSON.stringify({ ...base, title: "X", extra: "" });
    const remaining = 4096 - new TextEncoder().encode(prefix).byteLength;
    const multiByteCount = Math.floor(remaining / 3) + 1;
    const overByMultiByte = { ...base, extra: "€".repeat(multiByteCount) };
    expect(JSON.stringify(overByMultiByte).length).toBeLessThan(4096);
    expect(validateEmbed(overByMultiByte)).toEqual({ ok: false, reason: "content-too-large" });
  });

  it("rejects Matrix user ID edge cases", () => {
    for (const badId of [
      "@a:example.com:70000",
      "@:example.com",
      "@a:",
      "@a:example.com\n",
      `@${"a".repeat(250)}:example.com`,
    ]) {
      const payload = {
        ...validBase(),
        agent_attribution: { ...validBase().agent_attribution, principal: badId },
      };
      expect(validateEmbed(payload)).toEqual({ ok: false, reason: "invalid-attribution" });
    }
  });
});
