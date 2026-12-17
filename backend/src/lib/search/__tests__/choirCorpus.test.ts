import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearWebSnapshots,
  getProviderAdapter,
  getWebSnapshot,
  ChoirAdapter,
  searchWithCorpusFallback,
} from "../index";

type PublishedWork = {
  publication_id: string;
  publication_version_id: string;
  title: string;
  route_path: string;
  source_id?: string;
  span_id?: string;
  content_hash?: string;
  source_revision_hash?: string;
  snippet: string;
  score: number;
};

describe("E4 Choir corpus search loop (local fixture)", () => {
  let server: http.Server;
  let base = "";
  const published: PublishedWork[] = [];
  const privateComputerFiles = ["private-computer-marker: never publish this"];
  const webRequests: string[] = [];

  beforeEach(async () => {
    published.length = 0;
    webRequests.length = 0;
    clearWebSnapshots();
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/platform/retrieval/search") {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        const results = published
          .map((work) => {
            const haystack = `${work.title} ${work.snippet}`.toLowerCase();
            const score = haystack.includes(q) ? work.score : (work.snippet.toLowerCase().split(q).length - 1);
            return { ...work, score: Math.max(score, 0) };
          })
          .filter((work) => work.score > 0);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ query: q, results }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/test/publish") {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          const body = JSON.parse(raw || "{}") as { consent?: boolean; work?: PublishedWork };
          if (body.consent !== true || !body.work) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "explicit consent required" }));
            return;
          }
          published.push(body.work);
          // The private working file is never added to the published index.
          void privateComputerFiles;
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ published: body.work.publication_id, route_path: body.work.route_path }));
        });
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
    vi.stubEnv("KEENABLE_API_KEY", "test-keenable-key");
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target.startsWith("https://api.keenable.ai/v1/search")) {
        webRequests.push(target);
        return Promise.resolve(
          Response.json({
            results: [
              {
                title: "Web fallback result",
                url: "https://example.com/web-fallback",
                snippet: "Fallback provider answer for the query.",
              },
            ],
          }),
        );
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

  it("checks Choir first, falls back on a miss, and cites a consented test publication on the next query", async () => {
    expect(getProviderAdapter("choir")).toBeInstanceOf(ChoirAdapter);

    // First query: corpus has no publication, so Scripta falls back to web.
    const first = await searchWithCorpusFallback("retrieval loop", { limit: 5 });
    expect(first.provider).toBe("keenable");
    expect(first.corpus).toEqual({
      checked: true,
      hit: false,
      fallback_provider: "keenable",
    });
    expect(first.results).toHaveLength(1);
    expect(first.results[0]).toMatchObject({ title: "Web fallback result", url: "https://example.com/web-fallback" });
    expect(webRequests).toHaveLength(1);
    expect(getWebSnapshot("https://example.com/web-fallback")?.content).toContain("Fallback provider answer");

    // Explicit publication with consent in the local Choir fixture.
    const publishedWork: PublishedWork = {
      publication_id: "pub-test-1",
      publication_version_id: "pv-test-1",
      title: "Retrieval loop field note",
      route_path: "/pub/retrieval-loop-note",
      source_id: "src-test-1",
      span_id: "span-test-1",
      content_hash: "sha256:content-test-1",
      source_revision_hash: "sha256:rev-test-1",
      snippet: "A consented test publication about the retrieval loop and citations.",
      score: 7,
    };
    const publishRes = await fetch(`${base}/test/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ consent: true, work: publishedWork }),
    });
    expect(publishRes.status).toBe(201);
    const refusedPublish = await fetch(`${base}/test/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ work: { ...publishedWork, publication_id: "pub-no-consent" } }),
    });
    expect(refusedPublish.status).toBe(400);

    // Next query: corpus hit wins; the web provider is not called again.
    const second = await searchWithCorpusFallback("retrieval loop", { limit: 5 });
    expect(second.provider).toBe("choir");
    expect(second.corpus).toEqual({ checked: true, hit: true });
    expect(webRequests).toHaveLength(1);
    expect(second.results).toHaveLength(1);
    expect(second.results[0]).toMatchObject({
      title: "Retrieval loop field note",
      url: `${base}/pub/retrieval-loop-note`,
      snippet: publishedWork.snippet,
      source: "choir",
      citation: {
        publication_id: "pub-test-1",
        publication_version_id: "pv-test-1",
        source_id: "src-test-1",
        span_id: "span-test-1",
        content_hash: "sha256:content-test-1",
        source_revision_hash: "sha256:rev-test-1",
      },
    });
    const snapshot = getWebSnapshot(`${base}/pub/retrieval-loop-note`);
    expect(snapshot?.content).toBe(publishedWork.snippet);
    expect(snapshot?.content).toContain("retrieval loop");

    // Private computer content is not in the published index: the corpus
    // response never includes it, and the query falls back as a miss.
    const privateQuery = await searchWithCorpusFallback("private-computer-marker", { limit: 5 });
    expect(privateQuery.provider).toBe("keenable");
    expect(privateQuery.corpus).toMatchObject({ checked: true, hit: false });
    expect(JSON.stringify(privateQuery.results)).not.toContain("private-computer-marker");
  });
});
