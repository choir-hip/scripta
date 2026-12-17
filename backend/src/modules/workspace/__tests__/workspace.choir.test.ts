import { describe, expect, it } from "vitest";
import type { Db } from "../../../lib/db";
import { failure, ok, type ServiceResult } from "../../../lib/serviceResult";
import type { ChoirComputerGateway, ChoirFileEntry } from "../../choir/choir.service";
import { syncWorkspaceToChoir, syncWorkspaceToChoirOncePerTurn } from "../workspace.service";
import type { WorkspaceFile } from "../workspace.service";

class MemoryChoirGateway implements ChoirComputerGateway {
  readonly computerId = "computer-memory";
  readonly dirs = new Set(["out"]);
  readonly files = new Map<string, Buffer>();
  readonly writes: string[] = [];
  readonly deletes: string[] = [];

  async ensureWorkspace() {
    this.dirs.add("out");
    return ok(undefined);
  }

  async createDirectory(path: string): Promise<ServiceResult<void>> {
    if (this.dirs.has(path)) return failure("conflict", "directory already exists");
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (parent && !this.dirs.has(parent)) return failure("not_found", "parent directory not found");
    this.dirs.add(path);
    return ok(undefined);
  }

  async listDirectory(path: string): Promise<ServiceResult<ChoirFileEntry[]>> {
    if (path && !this.dirs.has(path)) return failure("not_found", "directory not found");
    const prefix = path ? `${path}/` : "";
    const entries = new Map<string, ChoirFileEntry>();
    for (const dir of this.dirs) {
      if (!dir.startsWith(prefix) || dir === path) continue;
      const rest = dir.slice(prefix.length);
      if (!rest.includes("/")) entries.set(rest, { name: rest, type: "directory", size: 0, modified: "" });
    }
    for (const [file, bytes] of this.files) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length);
      if (!rest.includes("/")) entries.set(rest, { name: rest, type: "file", size: bytes.length, modified: "" });
    }
    return ok([...entries.values()]);
  }

  async readFile(path: string): Promise<ServiceResult<Buffer>> {
    const bytes = this.files.get(path);
    return bytes ? ok(Buffer.from(bytes)) : failure("not_found", "file not found");
  }

  async writeFile(path: string, bytes: Buffer | Uint8Array | string): Promise<ServiceResult<void>> {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (parent && !this.dirs.has(parent)) return failure("not_found", "parent directory not found");
    this.files.set(path, typeof bytes === "string" ? Buffer.from(bytes) : Buffer.from(bytes));
    this.writes.push(path);
    return ok(undefined);
  }

  async deleteFile(path: string): Promise<ServiceResult<void>> {
    this.files.delete(path);
    this.deletes.push(path);
    return ok(undefined);
  }

  async moveFile(): Promise<ServiceResult<void>> {
    return ok(undefined);
  }

  openInChoirNewsUrl(path: string) {
    return `https://choir.example/api/files/Workspace/${path}`;
  }
}

const user = { id: "u1", email: "me@example.com" };
const db = {} as Db;
const view = () =>
  new Map<string, WorkspaceFile>([
    ["projects/Acme/contract.txt", { documentId: "d1", versionId: "v1", projectId: "p1", storagePath: "store/d1", fileType: "txt", sizeBytes: 8 }],
  ]);

describe("syncWorkspaceToChoir", () => {
  it("writes documents and skills under Workspace, deletes stale tree files, and leaves out/ alone", async () => {
    const gateway = new MemoryChoirGateway();
    gateway.files.set("out/agent-own.txt", Buffer.from("keep"));
    gateway.files.set("projects/Acme/stale.txt", Buffer.from("remove"));
    gateway.dirs.add("projects");
    gateway.dirs.add("projects/Acme");

    const result = await syncWorkspaceToChoir(db, user, gateway, {
      buildView: async () => view(),
      listSkills: async () => [
        {
          id: "s1",
          name: "research",
          skillMd: "# Research",
          filesPath: null,
          files: [],
        } as never,
      ],
      download: async () => new TextEncoder().encode("contract").buffer,
    } as never);

    expect(result).toMatchObject({ ok: true, written: 2, deleted: 1 });
    expect(gateway.files.get("projects/Acme/contract.txt")?.toString()).toBe("contract");
    expect(gateway.files.get("skills/research/SKILL.md")?.toString()).toBe("# Research");
    expect(gateway.files.has("projects/Acme/stale.txt")).toBe(false);
    expect(gateway.files.get("out/agent-own.txt")?.toString()).toBe("keep");
    expect(gateway.deletes).toEqual(["projects/Acme/stale.txt"]);
  });

  it("skips unchanged files on the next turn and caches one sync per turn", async () => {
    const gateway = new MemoryChoirGateway();
    const deps = {
      buildView: async () => view(),
      listSkills: async () => [],
      download: async () => new TextEncoder().encode("contract").buffer,
    } as never;
    await syncWorkspaceToChoir(db, user, gateway, deps);
    gateway.writes.length = 0;
    const again = await syncWorkspaceToChoir(db, user, gateway, deps);
    expect(again).toMatchObject({ ok: true, written: 0, skipped: 1 });
    expect(gateway.writes).toEqual([]);

    const turn = {};
    await Promise.all([
      syncWorkspaceToChoirOncePerTurn(turn, db, user, gateway, deps),
      syncWorkspaceToChoirOncePerTurn(turn, db, user, gateway, deps),
    ]);
    expect(gateway.writes).toEqual([]);
  });
});
