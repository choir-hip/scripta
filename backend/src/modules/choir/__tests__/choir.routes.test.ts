import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const publish = vi.hoisted(() => vi.fn());
vi.mock("../choir.corpus", async (original) => ({
  ...(await original<typeof import("../choir.corpus")>()),
  publishScriptaDocumentToCorpus: publish,
}));
vi.mock("../../../lib/db", () => ({ createDb: () => ({}) }));
vi.mock("../../../middleware/auth", () => ({
  requireAuth: (_req: unknown, res: { locals: Record<string, unknown> }, next: () => void) => {
    res.locals.userId = "11111111-1111-4111-8111-111111111111";
    res.locals.userEmail = "owner@example.com";
    next();
  },
}));

import { choirCorpusRouter } from "../choir.routes";

function app() {
  const server = express();
  server.use(express.json());
  server.use("/choir", choirCorpusRouter);
  return server;
}

beforeEach(() => {
  vi.clearAllMocks();
  publish.mockResolvedValue({
    ok: true,
    data: {
      publication: {
        publication_id: "pub-1",
        publication_version_id: "pub-1-v1",
        route_path: "/pub/texture/retention-note-abc",
        content_hash: "a".repeat(64),
      },
      source: {
        document_id: "doc-1",
        version_id: "v1",
        title: "Retention note",
        content_sha256: "a".repeat(64),
        source_doc_id: "scripta:doc-1",
        source_revision_id: "scripta:v1",
      },
    },
  });
});

describe("POST /choir/corpus/publications", () => {
  it("stamps explicit consent with the signed-in owner and server time, ignoring client principal/timestamp", async () => {
    const res = await request(app())
      .post("/choir/corpus/publications")
      .send({
        document_id: "doc-1",
        version_id: "v1",
        title: "Retention note",
        consent: {
          granted: true,
          granted_by: "someone-else",
          granted_at: "2020-01-01T00:00:00Z",
          audience: "public",
          scope: "document",
          content_sha256: "a".repeat(64),
        },
      });
    expect(res.status).toBe(201);
    expect(res.body.publication.publication_id).toBe("pub-1");
    expect(publish).toHaveBeenCalledTimes(1);
    const [db, input] = publish.mock.calls[0]!;
    expect(db).toEqual({});
    expect(input).toMatchObject({
      userId: "11111111-1111-4111-8111-111111111111",
      userEmail: "owner@example.com",
      documentId: "doc-1",
      versionId: "v1",
      title: "Retention note",
      consent: {
        granted: true,
        granted_by: "11111111-1111-4111-8111-111111111111",
        audience: "public",
        scope: "document",
        content_sha256: "a".repeat(64),
      },
    });
    expect(input.consent.granted_at).not.toBe("2020-01-01T00:00:00Z");
    expect(Date.parse(input.consent.granted_at)).toBeGreaterThan(Date.now() - 60_000);
  });

  it("passes a non-consent body through so the service refuses it without changing its decision", async () => {
    publish.mockResolvedValueOnce({
      ok: false,
      kind: "forbidden",
      code: "corpus_consent_required",
      detail: "Explicit publication consent is required.",
    });
    const res = await request(app())
      .post("/choir/corpus/publications")
      .send({ document_id: "doc-1", consent: { granted: false } });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("corpus_consent_required");
    expect(publish.mock.calls[0]![1].consent).toEqual({ granted: false });
  });
});
