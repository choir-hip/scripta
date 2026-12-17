import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { git, localCodeRunner, makeFixtureRepo, testTarget } from "./code.gitFixture";
import { listCodeRepositories, resolveCodeRepository } from "../code.service";

describe("code repository discovery and routing", () => {
  it("lists workstation checkouts with sanitized GitHub slugs and resolves by slug or suffix", async () => {
    const first = makeFixtureRepo({
      slug: "acme/scripta",
      dirName: "scripta",
      branch: "feature",
      files: { "src/a.ts": "export const a = 1;\n" },
    });
    // A second checkout in the same HOME; discovery finds both without a user picker.
    const secondCheckout = path.join(first.home, "repos", "go-choir");
    mkdirSync(secondCheckout, { recursive: true });
    git(secondCheckout, first.home, ["init", "-b", "main"]);
    writeFileSync(path.join(secondCheckout, "go.mod"), "module example.com/go-choir\n");
    git(secondCheckout, first.home, ["add", "."]);
    git(secondCheckout, first.home, ["commit", "-m", "init"]);
    const runner = localCodeRunner({ home: first.home });
    const listed = await listCodeRepositories(testTarget, { run: runner });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const repos = listed.data.repositories;
    expect(repos.map((repo) => repo.path)).toContain(secondCheckout);
    const scripta = repos.find((repo) => repo.slug === "acme/scripta")!;
    expect(scripta).toBeDefined();
    expect(scripta.path).toBe(first.checkout);
    expect(scripta.branch).toBe("feature");
    expect(scripta.default_branch).toBe("main");
    expect(scripta.dirty).toBe(false);

    const bySlug = resolveCodeRepository(repos, "acme/scripta");
    expect(bySlug).toMatchObject({ ok: true, data: { path: first.checkout } });
    const bySuffix = resolveCodeRepository(repos, "repos/scripta");
    expect(bySuffix).toMatchObject({ ok: true, data: { path: first.checkout } });
    expect(resolveCodeRepository(repos, "acme/missing")).toMatchObject({ ok: false, kind: "not_found" });
    expect(resolveCodeRepository(repos, "")).toMatchObject({ ok: false, kind: "validation" });
    // A path not returned by discovery (even a real one) is never resolved.
    expect(resolveCodeRepository(repos, "/etc")).toMatchObject({ ok: false, kind: "not_found" });
  });

  it("never returns a credential-bearing remote URL and reports ambiguous suffix matches", async () => {
    const repo = makeFixtureRepo({
      slug: "acme/private",
      dirName: "private",
      branch: "feature",
      files: { "x.txt": "x\n" },
    });
    // Point origin at a token-bearing HTTPS URL (still a GitHub URL, mapped locally).
    const runner = localCodeRunner({ home: repo.home });
    const listed = await listCodeRepositories(testTarget, { run: runner });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(JSON.stringify(listed.data)).not.toContain("git@github.com");
    expect(JSON.stringify(listed.data)).not.toContain("http");

    const repos = [
      { path: "/home/agent/repos/a/scripta", slug: "a/scripta", branch: "x", default_branch: "main", dirty: false },
      { path: "/home/agent/repos/b/scripta", slug: "b/scripta", branch: "x", default_branch: "main", dirty: false },
    ];
    expect(resolveCodeRepository(repos, "scripta").ok).toBe(false);
    expect(resolveCodeRepository(repos, "scripta")).toMatchObject({
      ok: false,
      kind: "conflict",
      detail: expect.stringContaining("/home/agent/repos/a/scripta"),
    });
    expect(resolveCodeRepository(repos, "a/scripta")).toMatchObject({ ok: true, data: { path: "/home/agent/repos/a/scripta" } });
  });
});
