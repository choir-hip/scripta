// Brings ~/mike in a user's workstation up to date with what they can read in
// Scripta (goals/mission-16-documents-in-workstation.md, phase 1: a copy), and
// ~/skills with their skills (goals/mission-17-skills.md). Only changes
// travel: new and changed files are written, and files the user can no
// longer read, or that were deleted, are removed.

import { createHash } from "node:crypto";
import type { Db } from "../../lib/db";
import { unpackSkillZip } from "../../lib/skillFormat";
import { downloadFile } from "../../lib/storage";
import {
  readWorkspaceManifest,
  SKILLS_ROOT,
  WORKSPACE_ROOT,
  writeWorkspaceBatch,
  type ManifestEntry,
  type WorkspaceBatch,
  type WorkstationTarget,
} from "../../lib/workstation";
import { listWorkstationSkills } from "../workflows/workflows.service";
import type { ChoirComputerGateway } from "../choir/choir.service";
import { buildWorkspaceView, uniqueName, type WorkspaceView } from "./workspace.view";

/** Bytes per ssh session; a big first sync is several sessions. */
const BATCH_BYTES = 64 * 1024 * 1024;

type Tree = { root: string; writable: string };
const DOCUMENTS: Tree = { root: WORKSPACE_ROOT, writable: "out" };
const SKILLS: Tree = { root: SKILLS_ROOT, writable: "" };

/** One file the tree should hold: a version marker and its bytes on demand. */
type TreeEntry = { version: string; load: () => Promise<Buffer | null> };

type TreeSyncResult =
  | { ok: true; files: number; written: number; deleted: number; skipped: number }
  | { ok: false; error: string };

export type WorkspaceSyncResult =
  | { ok: true; files: number; written: number; deleted: number; skipped: number; view: WorkspaceView }
  | { ok: false; error: string };

export type SyncDeps = {
  buildView?: typeof buildWorkspaceView;
  listSkills?: typeof listWorkstationSkills;
  readManifest?: (
    target: WorkstationTarget,
    root: string,
  ) => Promise<{ ok: true; files: Record<string, ManifestEntry> } | { ok: false; error: string }>;
  writeBatch?: (
    target: WorkstationTarget,
    batch: WorkspaceBatch,
    tree: Tree,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  download?: (storagePath: string) => Promise<ArrayBuffer | null>;
};

async function syncTree(
  target: WorkstationTarget,
  tree: Tree,
  entries: Map<string, TreeEntry>,
  deps: SyncDeps,
): Promise<TreeSyncResult> {
  const readManifest = deps.readManifest ?? ((t, root) => readWorkspaceManifest(t, undefined, root));
  const writeBatch = deps.writeBatch ?? ((t, batch, where) => writeWorkspaceBatch(t, batch, undefined, where));

  const present = await readManifest(target, tree.root);
  if (!present.ok) return present;

  // What the VM will hold afterwards: what it has that is still current,
  // plus what this sync writes.
  const manifest: Record<string, ManifestEntry> = {};
  const toWrite: string[] = [];
  for (const [path, entry] of entries) {
    const there = present.files[path];
    if (there && there.version === entry.version) manifest[path] = there;
    else toWrite.push(path);
  }
  const toDelete = Object.keys(present.files).filter((path) => !entries.has(path) || !manifest[path]);

  let written = 0;
  let skipped = 0;
  let batch: { path: string; bytes: Buffer }[] = [];
  let batchBytes = 0;
  let deletes = toDelete;
  const flush = async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (!batch.length && !deletes.length) return { ok: true };
    const result = await writeBatch(target, { delete: deletes, files: batch, manifest: { ...manifest } }, tree);
    if (!result.ok) return result;
    written += batch.length;
    batch = [];
    batchBytes = 0;
    deletes = [];
    return { ok: true };
  };

  for (const path of toWrite) {
    const entry = entries.get(path)!;
    const bytes = await entry.load().catch(() => null);
    if (!bytes) {
      skipped += 1;
      continue;
    }
    batch.push({ path, bytes });
    batchBytes += bytes.byteLength;
    manifest[path] = { version: entry.version, size: bytes.byteLength };
    if (batchBytes >= BATCH_BYTES) {
      const result = await flush();
      if (!result.ok) return result;
    }
  }
  const result = await flush();
  if (!result.ok) return result;
  return { ok: true, files: entries.size - skipped, written, deleted: toDelete.length, skipped };
}

export async function syncWorkspace(
  db: Db,
  user: { id: string; email: string | null | undefined },
  target: WorkstationTarget,
  deps: SyncDeps = {},
): Promise<WorkspaceSyncResult> {
  const download = deps.download ?? downloadFile;
  const view = await (deps.buildView ?? buildWorkspaceView)(db, user);
  const entries = new Map<string, TreeEntry>();
  for (const [path, file] of view) {
    entries.set(path, {
      version: file.versionId,
      load: async () => {
        const raw = await download(file.storagePath);
        return raw ? Buffer.from(raw) : null;
      },
    });
  }
  const result = await syncTree(target, DOCUMENTS, entries, deps);
  return result.ok ? { ...result, view } : result;
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** ~/skills/<name>/SKILL.md and each skill's other files. */
export async function syncSkills(
  db: Db,
  user: { id: string; email: string | null | undefined },
  target: WorkstationTarget,
  deps: SyncDeps = {},
): Promise<TreeSyncResult> {
  const download = deps.download ?? downloadFile;
  const skills = await (deps.listSkills ?? listWorkstationSkills)(db, user);
  const entries = new Map<string, TreeEntry>();
  const taken = new Set<string>();
  for (const skill of skills) {
    const dir = uniqueName(skill.name, taken);
    const skillMd = Buffer.from(skill.skillMd, "utf8");
    entries.set(`${dir}/SKILL.md`, { version: sha256(skillMd), load: async () => skillMd });
    // One download and unpack per bundle, shared by its files.
    let bundle: Promise<Map<string, Buffer>> | null = null;
    const files = () => {
      bundle ??= (async () => {
        const raw = skill.filesPath ? await download(skill.filesPath) : null;
        const unpacked = raw ? await unpackSkillZip(Buffer.from(raw)) : [];
        return new Map(unpacked.map((file) => [file.path, file.bytes]));
      })();
      return bundle;
    };
    for (const file of skill.files) {
      if (file.path === "SKILL.md") continue;
      entries.set(`${dir}/${file.path}`, {
        version: `${skill.filesPath}:${file.path}`,
        load: async () => (await files()).get(file.path) ?? null,
      });
    }
  }
  return syncTree(target, SKILLS, entries, deps);
}

const synced = new WeakMap<object, Promise<WorkspaceSyncResult>>();

/**
 * Sync once per turn, before its first command: documents, then skills.
 * `turn` is any object that lives exactly as long as the turn (the
 * dispatcher's edit state). A failure does not stop the command; it is
 * reported with the command's result.
 */
export function syncWorkspaceOncePerTurn(
  turn: object | undefined,
  db: Db,
  user: { id: string; email: string | null | undefined },
  target: WorkstationTarget,
  deps?: SyncDeps,
): Promise<WorkspaceSyncResult> {
  const run = async (): Promise<WorkspaceSyncResult> => {
    const documents = await syncWorkspace(db, user, target, deps);
    const skills = await syncSkills(db, user, target, deps).catch(() => ({ ok: false as const, error: "" }));
    if (!documents.ok) return documents;
    if (!skills.ok) return { ok: false, error: "the skills could not be copied to the workstation" };
    return documents;
  };
  if (!turn) return run();
  let pending = synced.get(turn);
  if (!pending) {
    pending = run().catch((error: unknown) => {
      console.warn("[workspace] sync failed", { error: error instanceof Error ? error.name : "unknown" });
      return { ok: false as const, error: "the documents could not be copied to the workstation" };
    });
    synced.set(turn, pending);
  }
  return pending;
}

/** Clears the per-turn sync cache after a skill save or install so the next cell sees the new files. */
export function invalidateWorkspaceTurnSync(turn: object | undefined): void {
  if (turn) synced.delete(turn);
}


type ChoirTreeEntry = { load: () => Promise<Buffer | null> };

export type ChoirWorkspaceSyncDeps = {
  buildView?: typeof buildWorkspaceView;
  listSkills?: typeof listWorkstationSkills;
  download?: (storagePath: string) => Promise<ArrayBuffer | null>;
};

function failureDetail(result: { kind: string; detail?: string }): string {
  return result.kind === "error" ? "the Choir workspace request failed" : result.detail ?? "the Choir workspace request failed";
}

async function ensureChoirDirectory(
  gateway: ChoirComputerGateway,
  path: string,
  known: Set<string>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const parts = path.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (known.has(current)) continue;
    const result = await gateway.createDirectory(current);
    if (!result.ok && result.kind !== "conflict") {
      return { ok: false, error: failureDetail(result) };
    }
    known.add(current);
  }
  return { ok: true };
}

async function listChoirFiles(
  gateway: ChoirComputerGateway,
  path: string,
  out: string[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  const listed = await gateway.listDirectory(path);
  if (!listed.ok) {
    if (listed.kind === "not_found") return { ok: true };
    return { ok: false, error: failureDetail(listed) };
  }
  for (const entry of listed.data) {
    const child = `${path}/${entry.name}`;
    if (entry.type === "directory") {
      const nested = await listChoirFiles(gateway, child, out);
      if (!nested.ok) return nested;
    } else {
      out.push(child);
    }
  }
  return { ok: true };
}

async function syncChoirTree(
  gateway: ChoirComputerGateway,
  entries: Map<string, ChoirTreeEntry>,
  pruneRoots: string[],
  knownDirs: Set<string>,
): Promise<TreeSyncResult> {
  let written = 0;
  let skipped = 0;
  for (const [path, entry] of entries) {
    const bytes = await entry.load().catch(() => null);
    if (!bytes) {
      skipped += 1;
      continue;
    }
    const existing = await gateway.readFile(path);
    if (existing.ok && existing.data.equals(bytes)) {
      skipped += 1;
      continue;
    }
    if (!existing.ok && existing.kind !== "not_found") {
      return { ok: false, error: failureDetail(existing) };
    }
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (parent) {
      const prepared = await ensureChoirDirectory(gateway, parent, knownDirs);
      if (!prepared.ok) return prepared;
    }
    const wrote = await gateway.writeFile(path, bytes);
    if (!wrote.ok) return { ok: false, error: failureDetail(wrote) };
    written += 1;
  }

  let deleted = 0;
  for (const root of pruneRoots) {
    const files: string[] = [];
    const listed = await listChoirFiles(gateway, root, files);
    if (!listed.ok) return listed;
    for (const path of files) {
      if (entries.has(path)) continue;
      const removed = await gateway.deleteFile(path);
      if (!removed.ok) return { ok: false, error: failureDetail(removed) };
      deleted += 1;
    }
  }
  return { ok: true, files: entries.size - skipped, written, deleted, skipped };
}

function choirTreeEntries(view: WorkspaceView, download: (storagePath: string) => Promise<ArrayBuffer | null>): Map<string, ChoirTreeEntry> {
  const entries = new Map<string, ChoirTreeEntry>();
  for (const [path, file] of view) {
    entries.set(path, {
      load: async () => {
        const raw = await download(file.storagePath);
        return raw ? Buffer.from(raw) : null;
      },
    });
  }
  return entries;
}

/**
 * Brings the Choir computer's Workspace subtree up to date with the user's
 * accessible documents and skills. This is the Mission 22 E1 replacement for
 * the SSH `~/mike` copy when a Choir computer is linked: files land under
 * Workspace/projects, Workspace/library, Workspace/templates and
 * Workspace/skills, and stale files in those roots are deleted. Workspace/out
 * and Workspace/repos stay agent-owned and are never pruned here.
 */
export async function syncWorkspaceToChoir(
  db: Db,
  user: { id: string; email: string | null | undefined },
  gateway: ChoirComputerGateway,
  deps: ChoirWorkspaceSyncDeps = {},
): Promise<WorkspaceSyncResult> {
  const prepared = await gateway.ensureWorkspace();
  if (!prepared.ok) return { ok: false, error: failureDetail(prepared) };
  const download = deps.download ?? downloadFile;
  const view = await (deps.buildView ?? buildWorkspaceView)(db, user);
  const knownDirs = new Set<string>(["out"]);
  const docs = await syncChoirTree(
    gateway,
    choirTreeEntries(view, download),
    ["projects", "library", "templates"],
    knownDirs,
  );
  if (!docs.ok) return docs;

  const skills = await (deps.listSkills ?? listWorkstationSkills)(db, user).catch(() => []);
  const skillEntries = new Map<string, ChoirTreeEntry>();
  const taken = new Set<string>();
  for (const skill of skills) {
    const dir = uniqueName(skill.name, taken);
    const skillMd = Buffer.from(skill.skillMd, "utf8");
    skillEntries.set(`skills/${dir}/SKILL.md`, { load: async () => skillMd });
    let bundle: Promise<Map<string, Buffer>> | null = null;
    const files = () => {
      bundle ??= (async () => {
        const raw = skill.filesPath ? await download(skill.filesPath) : null;
        const unpacked = raw ? await unpackSkillZip(Buffer.from(raw)) : [];
        return new Map(unpacked.map((file) => [file.path, file.bytes]));
      })();
      return bundle;
    };
    for (const file of skill.files) {
      if (file.path === "SKILL.md") continue;
      skillEntries.set(`skills/${dir}/${file.path}`, {
        load: async () => (await files()).get(file.path) ?? null,
      });
    }
  }
  const skillResult = await syncChoirTree(gateway, skillEntries, ["skills"], knownDirs);
  if (!skillResult.ok) return { ok: false, error: skillResult.error };
  return {
    ok: true,
    files: docs.files + skillResult.files,
    written: docs.written + skillResult.written,
    deleted: docs.deleted + skillResult.deleted,
    skipped: docs.skipped + skillResult.skipped,
    view,
  };
}

/**
 * Sync once per turn through the Choir computer gateway, cached on the turn
 * object exactly like syncWorkspaceOncePerTurn.
 */
export function syncWorkspaceToChoirOncePerTurn(
  turn: object | undefined,
  db: Db,
  user: { id: string; email: string | null | undefined },
  gateway: ChoirComputerGateway,
  deps?: ChoirWorkspaceSyncDeps,
): Promise<WorkspaceSyncResult> {
  const run = async (): Promise<WorkspaceSyncResult> => {
    try {
      return await syncWorkspaceToChoir(db, user, gateway, deps);
    } catch (error: unknown) {
      console.warn("[workspace] Choir sync failed", { error: error instanceof Error ? error.name : "unknown" });
      return { ok: false, error: "the documents could not be brought up to date in the Choir workspace" };
    }
  };
  if (!turn) return run();
  let pending = synced.get(turn);
  if (!pending) {
    pending = run();
    synced.set(turn, pending);
  }
  return pending;
}
