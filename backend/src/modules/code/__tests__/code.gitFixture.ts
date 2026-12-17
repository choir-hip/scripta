import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RunCommandResult, WorkstationTarget } from "../../../lib/workstation";
import type { CodeRunner } from "../code.service";

export const testTarget: WorkstationTarget = {
  host: "vm",
  user: "agent",
  identityFile: "/keys/dev",
};

/** Runs a code-module command locally with a disposable HOME and PATH. */
export function localCodeRunner(env: { home: string; bin?: string; extraEnv?: Record<string, string> }): CodeRunner {
  return (_target, command) =>
    new Promise<RunCommandResult>((resolve) => {
      const started = Date.now();
      const child = spawn("bash", ["-lc", command], {
        env: {
          ...process.env,
          HOME: env.home,
          PATH: `${env.bin ? `${env.bin}:` : ""}${process.env.PATH ?? "/usr/bin:/bin"}`,
          GIT_CONFIG_NOSYSTEM: "1",
          ...env.extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.on("error", () => resolve({ ok: false, error: "spawn failed" }));
      child.on("close", (exitCode) =>
        resolve({
          ok: true,
          exitCode,
          stdout,
          stderr,
          truncated: false,
          timedOut: false,
          durationMs: Date.now() - started,
        }),
      );
    });
}

export function git(cwd: string, home: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Mission Test",
      GIT_AUTHOR_EMAIL: "mission22@example.com",
      GIT_COMMITTER_NAME: "Mission Test",
      GIT_COMMITTER_EMAIL: "mission22@example.com",
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

export type FixtureRepo = {
  home: string;
  remote: string;
  checkout: string;
  slug: string;
  baseHead: string;
};

/** A disposable checkout whose GitHub-looking origin is rewritten to a local bare remote. */
export function makeFixtureRepo(options: {
  slug: string;
  dirName: string;
  branch: string;
  files: Record<string, string>;
  /** Share one HOME when several checkouts must be discovered together. */
  home?: string;
}): FixtureRepo {
  const home = options.home ?? realpathSync(mkdtempSync(path.join(tmpdir(), "mission22-code-")));
  const remote = path.join(home, "remotes", `${options.dirName}.git`);
  const checkout = path.join(home, "repos", options.dirName);
  mkdirSync(path.dirname(remote), { recursive: true });
  mkdirSync(path.dirname(checkout), { recursive: true });
  git(home, home, ["init", "--bare", remote]);
  mkdirSync(checkout, { recursive: true });
  git(checkout, home, ["init", "-b", "main"]);
  writeFileSync(path.join(checkout, "README.md"), `# ${options.dirName}\n`);
  git(checkout, home, ["add", "README.md"]);
  git(checkout, home, ["commit", "-m", "initial"]);
  const origin = `git@github.com:${options.slug}.git`;
  // Rewrite the GitHub URL to the local bare remote for both fetch and push.
  git(home, home, ["config", "--global", `url.${remote}.insteadOf`, origin]);
  git(checkout, home, ["remote", "add", "origin", origin]);
  git(checkout, home, ["push", "-u", "origin", "main"]);
  git(checkout, home, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const baseHead = git(checkout, home, ["rev-parse", "HEAD"]);
  git(checkout, home, ["checkout", "-b", options.branch]);
  for (const [rel, contents] of Object.entries(options.files)) {
    const target = path.join(checkout, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  git(checkout, home, ["add", "."]);
  git(checkout, home, ["commit", "-m", "make the change"]);
  return { home, remote, checkout, slug: options.slug, baseHead };
}

export function installFakeGh(binDir: string, url?: string): { log: string; body: string } {
  mkdirSync(binDir, { recursive: true });
  const log = path.join(binDir, "gh.args");
  const body = path.join(binDir, "gh.body");
  const script = path.join(binDir, "gh");
  const print = url
    ? `printf '%s\\n' ${JSON.stringify(url)}`
    : `repo=""\nwhile [[ $# -gt 0 ]]; do\n  if [[ "$1" == "--repo" ]]; then repo="$2"; shift 2; else shift; fi\ndone\nprintf 'https://github.com/%s/pull/7\\n' "$repo"`;
  writeFileSync(
    script,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncat >> ${JSON.stringify(body)}\n${print}\n`,
  );
  chmodSync(script, 0o755);
  return { log, body };
}
