import crypto from "node:crypto";
import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearWebSnapshots, getWebSnapshot, searchWithCorpusFallback } from "../../../lib/search/index";
import {
  bindCorpusConsentToSession,
  prepareScriptaDocumentForCorpus,
  publishScriptaDocumentToCorpus,
} from "../choir.service";

const sha256 = (text: string) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

type Published = {
  publication_id: string;
  publication_version_id: string;
  title: string;
  route_path: string;
  content: string;
  content_hash: string;
  source_id: string;
  span_id: string;
  citation_id: string;
};

describe("E4 consent-gated Scripta-document to Choir corpus handoff", () => {
  let server: http.Server;
  let base = "";
  const published: Published[] = [];
  const publishBodies: Record<string, unknown>[] = [];
  const publishAuth: string[] = [];

  beforeEach(async () => {
    published.length = 0;
    publishBodies.length = 0;
    publishAuth.length = 0;
    clearWebSnapshots();
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/api/platform/corpus/publications") {
        publishAuth.push(req.headers.authorization ?? "");
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          const body = JSON.parse(raw || "{}") as {
            schema?: string;
            title?: string;
            content?: string;
            content_sha256?: string;
            consent?: { granted?: boolean; content_sha256?: string; granted_by?: string };
            metadata?: { document_id?: string; provenance?: { origin?: string } };
          };
          publishBodies.push(body);
          const valid =
            body.schema === "choir.corpus_publication_handoff.v1" &&
            body.consent?.granted === true &&
            typeof body.content === "string" &&
            typeof body.title === "string" &&
            body.content_sha256 === sha256(body.content) &&
            body.consent.content_sha256 === body.content_sha256 &&
            body.metadata?.provenance?.origin === "scripta";
          if (!valid) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "explicit verified consent required" }));
            return;
          }
          const n = published.length + 1;
          const docId = body.metadata?.document_id ?? "doc";
          const entry: Published = {
            publication_id: `pub-scripta-${n}`,
            publication_version_id: `pv-scripta-${n}`,
            title: body.title!,
            route_path: `/corpus/scripta/${docId}`,
            content: body.content!,
            content_hash: body.content_sha256!,
            source_id: `src-${n}`,
            span_id: `span-${n}`,
            citation_id: `cite-${n}`,
          };
          published.push(entry);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              publication_id: entry.publication_id,
              publication_version_id: entry.publication_version_id,
              route_path: entry.route_path,
              content_hash: entry.content_hash,
              retrieval_source_id: entry.source_id,
              retrieval_span_ids: [entry.span_id],
              citation_ids: [entry.citation_id],
              consent_id: `consent-${n}`,
              state: "published",
            }),
          );
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/platform/retrieval/search") {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        const results = published
          .filter((work) => `${work.title} ${work.content}`.toLowerCase().includes(q))
          .map((work) => ({
            publication_id: work.publication_id,
            publication_version_id: work.publication_version_id,
            title: work.title,
            route_path: work.route_path,
            source_id: work.source_id,
            span_id: work.span_id,
            content_hash: work.content_hash,
            source_revision_hash: work.content_hash,
            snippet: work.content.slice(0, 240),
            score: 5,
          }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ query: q, results }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("fixture address");
    base = `http://127.0.0.1:${addr.port}`;
    vi.stubEnv("CHOIR_PLATFORM_URL", base);
    vi.stubEnv("SEARCH_PROVIDER", "keenable");
    vi.stubEnv("KEENABLE_API_KEY", "test-keenable");
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target.startsWith("https://api.keenable.ai/v1/search")) {
        return Promise.resolve(Response.json({ results: [] }));
      }
      return realFetch(input as RequestInfo, init);
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    clearWebSnapshots();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("requires fresh matching consent, publishes with provenance, and returns a cited corpus result on the next query", async () => {
    const now = new Date("2026-12-17T02:20:00Z");
    const content = "Grounded field note: the retention schedule keeps records for seven years. Quote this sentence.";
    const contentSha256 = sha256(content);
    const version = {
      id: "version-1",
      storage_path: "docs/version-1.md",
      pdf_storage_path: null,
      version_number: 3,
      filename: "Retention Field Note.md",
      source: "upload",
      file_type: "md",
      size_bytes: content.length,
      page_count: null,
    };
    const access = {
      ok: true as const,
      projectRole: "owner",
      doc: { id: "doc-1", user_id: "u1", project_id: "project-1", org_id: null, workflow_id: null },
    };
    const receipts: Record<string, unknown>[] = [];
    const deps = {
      endpoint: `${base}/api/platform/corpus/publications`,
      fetch: globalThis.fetch,
      now: () => now,
      access: (async () => access) as never,
      loadVersion: (async () => version) as never,
      download: async () => {
        const bytes = Buffer.from(content, "utf8");
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      },
      recordPublication: async (_db: unknown, row: Record<string, unknown>) => {
        receipts.push(row);
      },
      choirCredential: async () => ({ host: base, choirUserId: "choir-user-1", apiKey: "choir_sk_test_computer_bound" }),
    };
    const baseInput = {
      userId: "u1",
      userEmail: "owner@example.com",
      documentId: "doc-1",
    };

    // No/false/wrong-principal/old/wrong-hash consent sends nothing.
    expect(
      await publishScriptaDocumentToCorpus({} as never, { ...baseInput, consent: undefined }, deps),
    ).toMatchObject({ ok: false, kind: "forbidden", code: "corpus_consent_required" });
    expect(
      await publishScriptaDocumentToCorpus(
        {} as never,
        {
          ...baseInput,
          consent: { granted: false, granted_by: "u1", granted_at: now.toISOString(), audience: "public", scope: "document", content_sha256: contentSha256 },
        },
        deps,
      ),
    ).toMatchObject({ ok: false, kind: "forbidden", code: "corpus_consent_required" });
    expect(
      await publishScriptaDocumentToCorpus(
        {} as never,
        {
          ...baseInput,
          consent: { granted: true, granted_by: "other", granted_at: now.toISOString(), audience: "public", scope: "document", content_sha256: contentSha256 },
        },
        deps,
      ),
    ).toMatchObject({ ok: false, kind: "forbidden", code: "corpus_consent_principal" });
    expect(
      await publishScriptaDocumentToCorpus(
        {} as never,
        {
          ...baseInput,
          consent: { granted: true, granted_by: "u1", granted_at: new Date("2026-12-17T00:00:00Z").toISOString(), audience: "public", scope: "document", content_sha256: contentSha256 },
        },
        deps,
      ),
    ).toMatchObject({ ok: false, kind: "validation", code: "corpus_consent_stale" });
    expect(
      await publishScriptaDocumentToCorpus(
        {} as never,
        {
          ...baseInput,
          consent: { granted: true, granted_by: "u1", granted_at: now.toISOString(), audience: "public", scope: "document", content_sha256: "0".repeat(64) },
        },
        deps,
      ),
    ).toMatchObject({ ok: false, kind: "conflict", code: "corpus_content_changed" });
    expect(publishBodies).toHaveLength(0);

    const consent = {
      granted: true as const,
      granted_by: "u1",
      granted_at: now.toISOString(),
      audience: "public" as const,
      scope: "document" as const,
      content_sha256: contentSha256,
    };
    const publishedResult = await publishScriptaDocumentToCorpus(
      {} as never,
      { ...baseInput, title: "Retention field note", consent },
      deps,
    );
    expect(publishedResult).toMatchObject({
      ok: true,
      data: {
        publication: {
          publication_id: "pub-scripta-1",
          publication_version_id: "pv-scripta-1",
          route_path: "/corpus/scripta/doc-1",
          content_hash: contentSha256,
          retrieval_source_id: "src-1",
          retrieval_span_ids: ["span-1"],
          citation_ids: ["cite-1"],
        },
        source: {
          document_id: "doc-1",
          version_id: "version-1",
          title: "Retention field note",
          content_sha256: contentSha256,
          source_doc_id: "scripta:doc-1",
          source_revision_id: "scripta:version-1",
        },
      },
    });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      scripta_user_id: "u1",
      document_id: "doc-1",
      version_id: "version-1",
      content_sha256: contentSha256,
      publication_id: "pub-scripta-1",
      publication_version_id: "pv-scripta-1",
      route_path: "/corpus/scripta/doc-1",
      retrieval_source_id: "src-1",
      retrieval_span_ids: ["span-1"],
      citation_ids: ["cite-1"],
      consent_audience: "public",
      consent_scope: "document",
    });
    expect(publishAuth).toEqual(["Bearer choir_sk_test_computer_bound"]);
    expect(publishBodies[0]).toMatchObject({
      schema: "choir.corpus_publication_handoff.v1",
      content: content,
      content_sha256: contentSha256,
      consent: { ...consent, granted_by: "choir-user-1" },
      metadata: {
        source_kind: "scripta_document",
        document_id: "doc-1",
        version_id: "version-1",
        filename: "Retention Field Note.md",
        project_id: "project-1",
        provenance: { origin: "scripta", user_id: "u1" },
      },
    });

    // Next query retrieves the published work with citation provenance.
    const hit = await searchWithCorpusFallback("retention schedule", { limit: 5 });
    expect(hit.provider).toBe("choir");
    expect(hit.corpus).toEqual({ checked: true, hit: true });
    expect(hit.results[0]).toMatchObject({
      title: "Retention field note",
      url: `${base}/corpus/scripta/doc-1`,
      source: "choir",
      citation: {
        publication_id: "pub-scripta-1",
        publication_version_id: "pv-scripta-1",
        source_id: "src-1",
        span_id: "span-1",
        content_hash: contentSha256,
        source_revision_hash: contentSha256,
      },
    });
    expect(getWebSnapshot(`${base}/corpus/scripta/doc-1`)?.content).toContain("retention schedule keeps records");

    // Unpublished private content is absent from the corpus.
    const miss = await searchWithCorpusFallback("private-unpublished-marker", { limit: 5 });
    expect(miss.corpus).toEqual({ checked: true, hit: false, fallback_provider: "keenable" });
    expect(JSON.stringify(miss.results)).not.toContain("private-unpublished-marker");
  });
  it("refuses to call Choir without a linked credential or when it belongs to another host", async () => {
    const now = new Date("2026-12-17T02:20:00Z");
    const content = "Credential gated content.";
    const contentSha256 = sha256(content);
    const version = {
      id: "version-1",
      storage_path: "docs/version-1.md",
      pdf_storage_path: null,
      version_number: 1,
      filename: "Note.md",
      source: "upload",
      file_type: "md",
      size_bytes: content.length,
      page_count: null,
    };
    const access = {
      ok: true as const,
      projectRole: "owner",
      doc: { id: "doc-1", user_id: "u1", project_id: null, org_id: null, workflow_id: null },
    };
    const baseDeps = {
      endpoint: `${base}/api/platform/corpus/publications`,
      fetch: globalThis.fetch,
      now: () => now,
      access: (async () => access) as never,
      loadVersion: (async () => version) as never,
      download: async () => {
        const bytes = Buffer.from(content, "utf8");
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      },
      recordPublication: async () => {},
    };
    const consent = {
      granted: true as const,
      granted_by: "u1",
      granted_at: now.toISOString(),
      audience: "public" as const,
      scope: "document" as const,
      content_sha256: contentSha256,
    };
    const input = { userId: "u1", documentId: "doc-1", consent };
    expect(
      await publishScriptaDocumentToCorpus({} as never, input, {
        ...baseDeps,
        choirCredential: async () => null,
      }),
    ).toMatchObject({ ok: false, kind: "forbidden", code: "choir_not_linked" });
    expect(
      await publishScriptaDocumentToCorpus({} as never, input, {
        ...baseDeps,
        choirCredential: async () => ({ host: "https://other.example", choirUserId: "choir-user-other", apiKey: "choir_sk_other" }),
      }),
    ).toMatchObject({ ok: false, kind: "unavailable", code: "corpus_publish_host_mismatch" });
    expect(publishBodies).toHaveLength(0);
  });

  it("prepares the exact document version hash without contacting Choir", async () => {
    const content = "Grounded field note for corpus consent.";
    const version = {
      id: "version-9",
      storage_path: "docs/version-9.md",
      pdf_storage_path: null,
      version_number: 4,
      filename: "Consent Note.md",
      source: "upload",
      file_type: "md",
      size_bytes: content.length,
      page_count: null,
    };
    const access = {
      ok: true as const,
      projectRole: "owner",
      doc: { id: "doc-9", user_id: "u1", project_id: "project-9", org_id: null, workflow_id: null },
    };
    const prepared = await prepareScriptaDocumentForCorpus(
      {} as never,
      { userId: "u1", documentId: "doc-9", title: "Suggested title" },
      {
        access: (async () => access) as never,
        loadVersion: (async () => version) as never,
        download: async () => {
          const bytes = Buffer.from(content, "utf8");
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        },
      },
    );
    expect(prepared).toMatchObject({
      ok: true,
      data: {
        document_id: "doc-9",
        version_id: "version-9",
        revision_number: 4,
        title: "Suggested title",
        filename: "Consent Note.md",
        project_id: "project-9",
        content,
        content_sha256: sha256(content),
      },
    });
    expect(publishBodies).toHaveLength(0);
  });

  it("binds consent to the signed-in owner and server time, ignoring spoofed fields", () => {
    const now = new Date("2026-12-17T03:00:00Z");
    expect(
      bindCorpusConsentToSession(
        {
          granted: true,
          granted_by: "someone-else",
          granted_at: "2020-01-01T00:00:00Z",
          audience: "public",
          scope: "document",
          content_sha256: "a".repeat(64),
        },
        "owner-1",
        now,
      ),
    ).toEqual({
      granted: true,
      granted_by: "owner-1",
      granted_at: now.toISOString(),
      audience: "public",
      scope: "document",
      content_sha256: "a".repeat(64),
    });
    expect(bindCorpusConsentToSession({ granted: false }, "owner-1", now)).toEqual({ granted: false });
    expect(bindCorpusConsentToSession(undefined, "owner-1", now)).toBeUndefined();
  });
});
