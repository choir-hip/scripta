import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";
import {
  resolveChoirGatewayForUser,
  sealChoirCredential,
} from "../choir.service";

const envMaterial = "mission22-test-envelope-material-0123456789abcdef";

function linkRows(overrides: Record<string, unknown> = {}, computer: Record<string, unknown> = {}) {
  const sealed = sealChoirCredential("choir_sk_test_computer_bound");
  return {
    identity: {
      scripta_user_id: "u1",
      choir_host: "https://choir.example",
      choir_user_id: "choir-u1",
      state: "linked",
      ...sealed,
      ...overrides,
    },
    computer: {
      scripta_user_id: "u1",
      choir_host: "https://choir.example",
      choir_computer_id: "computer-linked-u1",
      desktop_id: "primary",
      state: "active",
      files_subroot: "Workspace",
      ...computer,
    },
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("resolveChoirGatewayForUser (durable link tables)", () => {
  it("resolves an active identity link + active computer link and opens the sealed credential", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", envMaterial);
    const rows = linkRows();
    const fake = scriptedDb([
      { table: "choir_identity_links", data: rows.identity },
      { table: "choir_computer_links", data: rows.computer },
    ]);
    const gateway = await resolveChoirGatewayForUser(fake.db, "u1", {});
    expect(gateway?.computerId).toBe("computer-linked-u1");
    expect(gateway?.openInChoirNewsUrl("out/x.txt")).toBe(
      "https://choir.example/api/files/Workspace/out/x.txt?disposition=inline",
    );
    fake.done();
  });

  it("refuses a revoked identity link and a non-active computer link", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", envMaterial);
    const revoked = scriptedDb([
      { table: "choir_identity_links", data: linkRows({ state: "revoked" }).identity },
    ]);
    expect(await resolveChoirGatewayForUser(revoked.db, "u1", {})).toBeNull();
    revoked.done();

    const inactiveRows = linkRows({}, { state: "degraded" });
    const inactive = scriptedDb([
      { table: "choir_identity_links", data: inactiveRows.identity },
      { table: "choir_computer_links", data: inactiveRows.computer },
    ]);
    expect(await resolveChoirGatewayForUser(inactive.db, "u1", {})).toBeNull();
    inactive.done();
  });

  it("refuses a link with no sealed credential", async () => {
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", envMaterial);
    const rows = linkRows({
      choir_credential_ciphertext: null,
      choir_credential_iv: null,
      choir_credential_tag: null,
    });
    const fake = scriptedDb([{ table: "choir_identity_links", data: rows.identity }]);
    expect(await resolveChoirGatewayForUser(fake.db, "u1", {})).toBeNull();
    fake.done();
  });
});
