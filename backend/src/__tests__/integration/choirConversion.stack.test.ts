import http from "node:http";
import { randomUUID } from "node:crypto";
import express from "express";
import rateLimit from "express-rate-limit";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeStackDb,
  stackAuth,
  stackConfigured,
  stackSql,
} from "./stackDb";
import { authRouter } from "../../modules/auth/auth.routes";
import { choirRouter } from "../../modules/choir/choir.routes";
import { requireAuth, requireMfaIfEnrolled } from "../../middleware/auth";
import { requireRecentSignIn } from "../../middleware/recentSignIn";

const maybeDescribe = stackConfigured ? describe : describe.skip;
const secret = "mission22-stack-conversion-encryption-secret-0123456789";

maybeDescribe("Choir conversion on a live GoTrue", () => {
  let choirServer: http.Server;
  let choirUrl = "";
  let choirEmail = "";
  const userIds: string[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.DATABASE_TEST_URL;
    process.env.AUTH_URL = process.env.AUTH_TEST_URL;
    process.env.AUTH_SERVICE_KEY = process.env.AUTH_TEST_SERVICE_KEY;
    process.env.USER_API_KEYS_ENCRYPTION_SECRET = secret;
    process.env.CHOIR_CLIENT_ID = "scripta";
    process.env.CHOIR_CLIENT_REDIRECT_URI = "http://localhost:3000/auth/choir/callback";
    choirServer = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/auth/client/redeem") {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          const body = JSON.parse(raw || "{}") as Record<string, string>;
          if (!body.code_verifier || body.client_id !== "scripta") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "bad redeem" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              authenticated: true,
              choir_user_id: "choir-" + choirEmail,
              email: choirEmail,
              email_verified: true,
              auth_method: "passkey",
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => choirServer.listen(0, "127.0.0.1", resolve));
    const addr = choirServer.address();
    if (!addr || typeof addr === "string") throw new Error("choir server address");
    choirUrl = `http://127.0.0.1:${addr.port}`;
    process.env.CHOIR_PLATFORM_URL = choirUrl;
  });

  afterAll(async () => {
    try {
      await stackSql("delete from public.choir_identity_links where scripta_user_id = any($1::uuid[])", [userIds]);
      await stackSql("delete from public.choir_handoff_states where scripta_user_id = any($1::uuid[]) or intent = 'sign_in'", [userIds]);
      for (const id of userIds) await stackAuth().admin.deleteUser(id);
    } finally {
      await new Promise<void>((resolve) => choirServer.close(() => resolve()));
      await closeStackDb();
    }
  });

  function appWithRoutes() {
    const app = express();
    app.use(express.json());
    app.use(rateLimit({ windowMs: 60_000, max: 1_000, standardHeaders: true, legacyHeaders: false }));
    app.use("/auth/choir", choirRouter);
    app.use("/auth", authRouter);
    app.get(
      "/recent-probe",
      requireAuth,
      requireMfaIfEnrolled,
      requireRecentSignIn(),
      (_req, res) => {
        res.json({ ok: true });
      },
    );
    return app;
  }

  async function makeUser(email: string, mfaOnLogin = false) {
    const password = `StackTest!${randomUUID().slice(0, 8)}`;
    const created = await stackAuth().admin.createUser({ email, password, email_confirm: true });
    expect(created.error).toBeNull();
    const id = created.data.user!.id;
    userIds.push(id);
    if (mfaOnLogin) {
      await stackSql("update public.user_profiles set mfa_on_login = true where user_id = $1", [id]);
    } else {
      await stackSql("update public.user_profiles set mfa_on_login = false where user_id = $1", [id]);
    }
    return id;
  }

  async function startConversion(app: express.Express, email: string) {
    choirEmail = email;
    const started = await request(app).post("/auth/choir/convert/start").send({ next: "/projects" });
    expect(started.status).toBe(200);
    const url = new URL(started.body.url);
    expect(url.origin).toBe(choirUrl);
    expect(url.pathname).toBe("/auth/client/authorize");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    return url.searchParams.get("state")!;
  }

  it("converts a verified Choir email into a cookie session and keeps recent-sign-in strict", async () => {
    const email = `convert-${randomUUID()}@example.com`;
    const userId = await makeUser(email);
    const app = appWithRoutes();
    const state = await startConversion(app, email);
    const callback = await request(app).get("/auth/choir/callback").query({ state, code: "choir-code-1" });
    expect(callback.status).toBe(302);
    expect(callback.headers.location).toBe("/projects");
    const setCookies = callback.headers["set-cookie"] as unknown as string[] | undefined;
    expect(Array.isArray(setCookies) && setCookies.length > 0).toBe(true);
    const cookieHeader = (setCookies ?? []).map((c) => c.split(";")[0]).join("; ");
    expect(cookieHeader).toContain("mike-session");

    const session = await request(app).get("/auth/session").set("Cookie", cookieHeader);
    expect(session.status).toBe(200);
    expect(session.body.user.id).toBe(userId);
    expect(JSON.stringify(session.body)).not.toContain("access_token");

    const recent = await request(app).get("/recent-probe").set("Cookie", cookieHeader);
    // The converted session must not bypass recent-sign-in: GoTrue's link
    // verify records otp (not a first factor), so the protected action refuses.
    expect(recent.status).toBe(403);
    expect(recent.body.code).toBe("recent_sign_in_required");

    const links = await stackSql("select scripta_user_id, choir_user_id, proof from public.choir_identity_links where scripta_user_id = $1", [userId]);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ scripta_user_id: userId, choir_user_id: `choir-${email}`, proof: "verified_email" });
  });

  it("refuses conversion before linking or setting cookies for an MFA-enrolled account", async () => {
    const email = `mfa-${randomUUID()}@example.com`;
    const userId = await makeUser(email, true);
    const app = appWithRoutes();
    const state = await startConversion(app, email);
    const callback = await request(app).get("/auth/choir/callback").query({ state, code: "choir-code-2" });
    expect(callback.status).toBe(409);
    expect(callback.body.code).toBe("choir_mfa_required");
    expect(callback.headers["set-cookie"]).toBeUndefined();
    const links = await stackSql("select id from public.choir_identity_links where scripta_user_id = $1", [userId]);
    expect(links).toHaveLength(0);
  });
});
