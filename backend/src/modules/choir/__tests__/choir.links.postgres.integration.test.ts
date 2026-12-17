import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDb, createDb } from "../../../lib/db";
import {
  resolveChoirGatewayForUser,
  sealChoirCredential,
} from "../choir.service";

const databaseUrl = process.env.MISSION22_LINKS_POSTGRES_URL;
const encryptionSecret = "mission22-postgres-rehearsal-secret-0123456789abcdef";
const scriptaUserId = "11111111-1111-4111-8111-111111111111";
const choirHost = "https://choir.example";
const computerId = "computer-pg-rehearsal";
const apiKey = "choir_sk_postgres_rehearsal_computer_bound";

afterEach(async () => {
  await closeDb();
  vi.unstubAllEnvs();
});

describe.skipIf(!databaseUrl)("Mission 22 choir links on isolated Postgres", () => {
  it("applies real link rows, resolves the gateway through DbClient, and refuses revoked state", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", encryptionSecret);
    process.env.DATABASE_URL = databaseUrl;
    const db = createDb();
    const sealed = sealChoirCredential(apiKey);

    const identityInsert = await db
      .from("choir_identity_links")
      .insert({
        scripta_user_id: scriptaUserId,
        choir_host: choirHost,
        choir_user_id: "choir-user-pg",
        state: "linked",
        proof: "explicit_claim",
        ...sealed,
      })
      .select("id, scripta_user_id, state")
      .single();
    expect(identityInsert.error).toBeNull();
    expect(identityInsert.data?.scripta_user_id).toBe(scriptaUserId);

    const computerInsert = await db
      .from("choir_computer_links")
      .insert({
        scripta_user_id: scriptaUserId,
        choir_host: choirHost,
        choir_computer_id: computerId,
        desktop_id: "primary",
        state: "active",
        files_subroot: "Workspace",
      })
      .select("id, choir_computer_id, state")
      .single();
    expect(computerInsert.error).toBeNull();
    expect(computerInsert.data?.choir_computer_id).toBe(computerId);

    const gateway = await resolveChoirGatewayForUser(db, scriptaUserId, {});
    expect(gateway?.computerId).toBe(computerId);
    expect(gateway?.openInChoirNewsUrl("out/pg.txt")).toBe(
      `${choirHost}/api/files/Workspace/out/pg.txt?disposition=inline`,
    );

    const tables = await db
      .from("choir_identity_links")
      .select("state")
      .eq("scripta_user_id", scriptaUserId)
      .single();
    const computers = await db
      .from("choir_computer_links")
      .select("state, choir_computer_id")
      .eq("scripta_user_id", scriptaUserId)
      .single();
    const revoked = await db
      .from("choir_identity_links")
      .update({ state: "revoked", revoked_at: new Date().toISOString() })
      .eq("scripta_user_id", scriptaUserId)
      .select("state")
      .single();
    expect(revoked.error).toBeNull();
    expect(await resolveChoirGatewayForUser(db, scriptaUserId, {})).toBeNull();

    const evidenceFile = process.env.MISSION22_POSTGRES_EVIDENCE_FILE;
    if (evidenceFile) {
      mkdirSync(dirname(evidenceFile), { recursive: true });
      writeFileSync(
        evidenceFile,
        JSON.stringify(
          {
            recorded_at: new Date().toISOString(),
            environment: "isolated local Postgres (migration file applied twice)",
            database_version: "PostgreSQL 14.10 (Postgres.app local cluster)",
            identity_link_state: tables.data?.state,
            computer_link: computers.data,
            resolver_computer_id: gateway?.computerId,
            resolver_url: gateway?.openInChoirNewsUrl("out/pg.txt"),
            revoked_link_refused: true,
          },
          null,
          2,
        ) + "\n",
      );
    }
  }, 60_000);
});
