import { describe, expect, it, vi } from "vitest";
import {
  choirWorkspaceSegments,
  createChoirComputerGateway,
  type ChoirFileEntry,
} from "../choir.service";

const connection = {
  baseUrl: "https://choir.example/",
  apiKey: "choir_sk_test_disposable",
  computerId: "computer-fixture",
  filesSubroot: "Workspace",
};

function response(body: BodyInit | null, init: ResponseInit = {}) {
  return new Response(body, { status: 200, ...init });
}

describe("choirWorkspaceSegments", () => {
  it("keeps paths under the Workspace subtree and encodes each segment", () => {
    expect(choirWorkspaceSegments("out/a b.txt")).toEqual({
      ok: true,
      segments: ["Workspace", "out", "a b.txt"],
    });
    expect(choirWorkspaceSegments("")).toEqual({ ok: true, segments: ["Workspace"] });
  });

  it("refuses absolute paths and directory escapes", () => {
    expect(choirWorkspaceSegments("/etc/passwd").ok).toBe(false);
    expect(choirWorkspaceSegments("../secret").ok).toBe(false);
    expect(choirWorkspaceSegments("out/../../secret").ok).toBe(false);
    expect(choirWorkspaceSegments("out\\..\\secret").ok).toBe(false);
  });
});

describe("createChoirComputerGateway", () => {
  it("validates the computer-bound credential and base URL", async () => {
    const fetch = vi.fn();
    const badKey = createChoirComputerGateway({ ...connection, apiKey: "not-a-choir-key", fetch });
    const result = await badKey.listDirectory("");
    expect(result).toMatchObject({ ok: false, kind: "validation" });
    expect(fetch).not.toHaveBeenCalled();

    const badUrl = createChoirComputerGateway({ ...connection, baseUrl: "file:///tmp", fetch });
    expect(await badUrl.listDirectory("")).toMatchObject({ ok: false, kind: "validation" });
  });

  it("lists the Workspace directory through Choir's files route", async () => {
    const entries: ChoirFileEntry[] = [
      { name: "out", type: "directory", size: 0, modified: "2026-12-17T00:00:00Z" },
      { name: "note.txt", type: "file", size: 5, modified: "2026-12-17T00:00:00Z" },
    ];
    const fetch = vi.fn(async () => response(JSON.stringify(entries)));
    const gateway = createChoirComputerGateway({ ...connection, fetch });
    const result = await gateway.listDirectory("");
    expect(result).toEqual({ ok: true, data: entries });
    expect(fetch).toHaveBeenCalledWith(
      "https://choir.example/api/files/Workspace",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Authorization: "Bearer choir_sk_test_disposable",
          "X-Choir-Computer": "computer-fixture",
        }),
      }),
    );
  });

  it("writes and reads a Workspace file with the right method and body", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(null))
      .mockResolvedValueOnce(response("written bytes"));
    const gateway = createChoirComputerGateway({ ...connection, fetch });

    expect(await gateway.writeFile("out/e1-note.txt", "written bytes")).toEqual({
      ok: true,
      data: undefined,
    });
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "https://choir.example/api/files/Workspace/out/e1-note.txt",
      expect.objectContaining({
        method: "PUT",
        body: "written bytes",
        headers: expect.objectContaining({ "Content-Type": "application/octet-stream" }),
      }),
    );

    const read = await gateway.readFile("out/e1-note.txt");
    expect(read.ok && read.data.toString()).toBe("written bytes");
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "https://choir.example/api/files/Workspace/out/e1-note.txt?disposition=inline",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("creates the Workspace subtree top-down and treats existing directories as success", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(null, { status: 201 }))
      .mockResolvedValueOnce(response(null, { status: 201 }))
      .mockResolvedValueOnce(
        response(JSON.stringify({ error: "directory already exists" }), { status: 409 }),
      )
      .mockResolvedValueOnce(response(JSON.stringify({}), { status: 409 }));
    const gateway = createChoirComputerGateway({ ...connection, fetch });
    expect(await gateway.ensureWorkspace()).toEqual({ ok: true, data: undefined });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://choir.example/api/files/Workspace",
      "https://choir.example/api/files/Workspace/out",
    ]);
  });

  it("deletes a Workspace file with DELETE and accepts 204", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const gateway = createChoirComputerGateway({ ...connection, fetch });
    expect(await gateway.deleteFile("out/old.txt")).toEqual({ ok: true, data: undefined });
    expect(fetch).toHaveBeenCalledWith(
      "https://choir.example/api/files/Workspace/out/old.txt",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("maps Choir errors without leaking backend bodies", async () => {
    const fetch = vi.fn(async () =>
      response(JSON.stringify({ error: "secret stack detail" }), { status: 403 }),
    );
    const gateway = createChoirComputerGateway({ ...connection, fetch });
    const result = await gateway.readFile("out/blocked.txt");
    expect(result).toMatchObject({ ok: false, kind: "forbidden", code: "choir_forbidden" });
    expect(JSON.stringify(result)).not.toContain("secret stack detail");
  });

  it("moves a file with PATCH /api/files and move_to, and builds the inline choir.news URL", async () => {
    const fetch = vi.fn(async () => response(JSON.stringify({ status: "moved" })));
    const gateway = createChoirComputerGateway({ ...connection, fetch });
    expect(await gateway.moveFile("out/a.txt", "out/b.txt")).toEqual({ ok: true, data: undefined });
    expect(fetch).toHaveBeenCalledWith(
      "https://choir.example/api/files/Workspace/out/a.txt",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ move_to: "Workspace/out/b.txt" }),
      }),
    );
    expect(gateway.openInChoirNewsUrl("out/b.txt")).toBe(
      "https://choir.example/api/files/Workspace/out/b.txt?disposition=inline",
    );
  });
});
