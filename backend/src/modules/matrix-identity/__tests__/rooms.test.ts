import { describe, expect, it } from "vitest";
import type { MatrixIdentityConfig } from "../../../lib/matrixIdentityConfig";
import {
  checkHomeserverRoomMembership,
  listHomeserverRoomMembers,
} from "../matrixIdentity.service";
import { fakeHomeserver } from "./fakes";

const TEST_CONFIG = {
  serverName: "home-a.test",
  homeserverUrl: "http://127.0.0.1:8008",
  homeserverPublicUrl: "https://matrix.home-a.test",
  registrationSharedSecret: "s".repeat(32),
  adminAccessToken: "admin-secret-token",
  loginSigningKey: {} as MatrixIdentityConfig["loginSigningKey"],
  loginIssuer: "test-issuer",
  identityReset: "off",
  reauthEncryptionSecret: null,
  requestTimeoutMs: 5000,
  credentialChangeCooldownHours: 24,
} satisfies MatrixIdentityConfig;

describe("matrixIdentity.rooms", () => {
  it("returns unavailable when the homeserver bridge is unconfigured", async () => {
    const listed = await listHomeserverRoomMembers("!team:home-a.test", { config: null });
    expect(listed).toMatchObject({
      ok: false,
      kind: "unavailable",
      code: "chat_identity_unavailable",
    });

    const checked = await checkHomeserverRoomMembership(
      "!team:home-a.test",
      "@puser1234567890123456:home-a.test",
      { config: null },
    );
    expect(checked).toMatchObject({
      ok: false,
      kind: "unavailable",
      code: "chat_identity_unavailable",
    });
  });

  it("lists room members and evaluates membership when configured", async () => {
    const hs = fakeHomeserver("home-a.test");
    hs.rooms.set(
      "!team:home-a.test",
      new Set(["@pmember12345678901234:home-a.test", "@pother123456789012345:home-a.test"]),
    );

    const listed = await listHomeserverRoomMembers("!team:home-a.test", {
      config: TEST_CONFIG,
      homeserver: hs.homeserver,
    });
    expect(listed).toEqual({
      ok: true,
      data: ["@pmember12345678901234:home-a.test", "@pother123456789012345:home-a.test"],
    });

    const joined = await checkHomeserverRoomMembership(
      "!team:home-a.test",
      "@pmember12345678901234:home-a.test",
      { config: TEST_CONFIG, homeserver: hs.homeserver },
    );
    expect(joined).toEqual({ ok: true, data: { joined: true } });

    const notJoined = await checkHomeserverRoomMembership(
      "!team:home-a.test",
      "@pstranger234567890123:home-a.test",
      { config: TEST_CONFIG, homeserver: hs.homeserver },
    );
    expect(notJoined).toEqual({ ok: true, data: { joined: false } });
  });

  it("maps 404 to not_found and homeserver 5xx/network failures to internal error", async () => {
    const hs = fakeHomeserver("home-a.test");

    const missing = await listHomeserverRoomMembers("!missing:home-a.test", {
      config: TEST_CONFIG,
      homeserver: hs.homeserver,
    });
    expect(missing).toMatchObject({
      ok: false,
      kind: "not_found",
      code: "chat_room_not_found",
    });

    hs.failNext("listRoomMembers", { kind: "server_error", status: 502 });
    const serverErr = await checkHomeserverRoomMembership(
      "!team:home-a.test",
      "@pmember12345678901234:home-a.test",
      { config: TEST_CONFIG, homeserver: hs.homeserver },
    );
    expect(serverErr).toMatchObject({ ok: false, kind: "error" });
  });
});
