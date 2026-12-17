import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { createChoirComputerGateway } from "../choir.service";
import { syncWorkspaceToChoir } from "../../workspace/workspace.service";

type FixtureConfig = {
  base_url: string;
  computer_id: string;
  user_id: string;
  api_key: string;
};

const configPath = process.env.MISSION22_CHOIR_CONFIG_FILE;

function loadConfig(): FixtureConfig {
  if (!configPath || !existsSync(configPath)) {
    throw new Error("MISSION22_CHOIR_CONFIG_FILE is not set or missing");
  }
  return JSON.parse(readFileSync(configPath, "utf8")) as FixtureConfig;
}

describe.skipIf(!configPath)("Mission 22 E1 Choir files path", () => {
  it("creates a Workspace file through Scripta, opens it via the choir.news files route, and records the evidence", async () => {
    const config = loadConfig();
    const baseUrl = config.base_url.replace(/\/+$/, "");
    const gateway = createChoirComputerGateway({
      baseUrl,
      apiKey: config.api_key,
      computerId: config.computer_id,
    });

    const workspace = await gateway.ensureWorkspace();
    expect(workspace).toEqual({ ok: true, data: undefined });

    const marker = `mission22-e1-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const relativePath = `out/${marker}.txt`;
    const contents = `Scripta E1 proof ${marker}\n`;
    const wrote = await gateway.writeFile(relativePath, contents);
    expect(wrote).toEqual({ ok: true, data: undefined });

    const listing = await gateway.listDirectory("out");
    expect(listing.ok).toBe(true);
    if (!listing.ok) throw new Error(listing.kind === "error" ? "chunk error" : listing.detail);
    expect(listing.data.some((entry) => entry.name === `${marker}.txt` && entry.type === "file" && entry.size === Buffer.byteLength(contents))).toBe(true);

    const read = await gateway.readFile(relativePath);
    expect(read.ok).toBe(true);
    if (!read.ok) throw new Error(read.kind === "error" ? "chunk error" : read.detail);
    expect(read.data.toString()).toBe(contents);

    const openUrl = gateway.openInChoirNewsUrl(relativePath);
    expect(openUrl).toContain(`/api/files/Workspace/out/${marker}.txt?disposition=inline`);
    const opened = await fetch(openUrl, {
      headers: {
        Authorization: `Bearer ${config.api_key}`,
        "X-Choir-Computer": config.computer_id,
      },
    });
    expect(opened.status).toBe(200);
    expect(await opened.text()).toBe(contents);

    const evidenceFile = process.env.MISSION22_EVIDENCE_FILE;
    if (evidenceFile) {
      mkdirSync(dirname(evidenceFile), { recursive: true });
      const evidence = {
        recorded_at: new Date().toISOString(),
        environment: baseUrl.includes("choir.news") ? "staging-test-account" : "local-fixture",
        computer_id: config.computer_id,
        file_path: `Workspace/${relativePath}`,
        file_bytes: Buffer.byteLength(contents),
        listing_entry_seen: true,
        inline_url: openUrl,
        inline_status: opened.status,
        inline_body_sha256: "sha256:" + (await import("node:crypto")).createHash("sha256").update(contents).digest("hex"),
        corpus_index_check: baseUrl.includes("choir.news")
          ? "not part of the files gateway; see the cycle record's separate Choir search check"
          : "local fixture exposes only /api/files and /health (no corpus route), so the write path cannot index",
      };
      writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2) + "\n");
    }
  }, 180_000);

  it("syncs a Workspace document projection through the real Choir files route (local fixture only)", async () => {
    const config = loadConfig();
    if (!config.computer_id.startsWith("computer-mission22-fixture")) return;
    const gateway = createChoirComputerGateway({
      baseUrl: config.base_url,
      apiKey: config.api_key,
      computerId: config.computer_id,
    });
    const marker = `mission22-sync-${Date.now()}`;
    const result = await syncWorkspaceToChoir({} as never, { id: "u1", email: "me@example.com" }, gateway, {
      buildView: async () =>
        new Map([
          [
            `projects/Acme/${marker}.txt`,
            {
              documentId: "doc-1",
              versionId: "v1",
              projectId: "p1",
              storagePath: "store/doc-1",
              fileType: "txt",
              sizeBytes: 9,
            },
          ],
        ]),
      listSkills: async () => [],
      download: async () => new TextEncoder().encode("synced ok").buffer,
    });
    expect(result).toMatchObject({ ok: true, written: 1 });
    const read = await gateway.readFile(`projects/Acme/${marker}.txt`);
    expect(read.ok && read.data.toString()).toBe("synced ok");
    const listed = await gateway.listDirectory("projects/Acme");
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw new Error(listed.kind === "error" ? "chunk error" : listed.detail);
    expect(listed.data.some((entry) => entry.name === `${marker}.txt`)).toBe(true);
  });
});
