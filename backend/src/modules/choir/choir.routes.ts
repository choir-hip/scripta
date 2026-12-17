// HTTP layer for the Mission 22 Choir client handoff. The browser-facing
// callback redirects back into Scripta after creating/rejecting a link row;
// the start route requires an already signed-in Scripta session (linking and
// sign-in conversion from a logged-out state remain separate work).

import { Router } from "express";
import { createDb } from "../../lib/db";
import { authAdmin } from "../../lib/gotrue";
import { createRequestAuth, clearRequestAuthCookies } from "../../lib/authSession";
import { failure, sendServiceFailure } from "../../lib/serviceResult";
import { requireAuth } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { issueConvertedChoirSession } from "../auth/auth.service";
import {
  completeChoirHandoff,
  startChoirHandoff,
  startChoirSignInHandoff,
} from "./choir.handoff";
import { bindCorpusConsentToSession, publishScriptaDocumentToCorpus } from "./choir.corpus";

export const choirRouter = Router();

choirRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
});

choirRouter.post(
  "/start",
  requireAuth,
  asyncRoute(async (req, res) => {
    const result = await startChoirHandoff(createDb(), {
      scriptaUserId: String(res.locals.userId ?? ""),
      scriptaEmail: String(res.locals.userEmail ?? ""),
      nextPath: (req.body as { next?: unknown } | undefined)?.next,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

choirRouter.post(
  "/convert/start",
  asyncRoute(async (req, res) => {
    const result = await startChoirSignInHandoff(createDb(), {
      nextPath: (req.body as { next?: unknown } | undefined)?.next,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

choirRouter.get(
  "/callback",
  asyncRoute(async (req, res) => {
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const result = await completeChoirHandoff(createDb(), { state, code });
    if (!result.ok) return void sendServiceFailure(res, result);
    if (result.data.intent === "sign_in") {
      let client;
      let admin;
      try {
        client = createRequestAuth(req, res);
        admin = authAdmin();
      } catch {
        return void sendServiceFailure(
          res,
          failure("unavailable", "Sign-in is not configured.", "choir_session_unavailable"),
        );
      }
      const session = await issueConvertedChoirSession(client, admin, {
        userId: result.data.scripta_user_id,
        verifiedEmail: result.data.choir_email,
      });
      if (!session.ok) {
        clearRequestAuthCookies(req, res);
        return void sendServiceFailure(
          res,
          failure("forbidden", "Session could not be established.", "choir_session_failed"),
        );
      }
    }
    res.redirect(302, result.data.next_path);
  }),
);

choirRouter.use(routerErrorHandler("[choir]"));

/** Authenticated corpus publication handoff, mounted at /choir by app.ts. */
export const choirCorpusRouter = Router();

choirCorpusRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
});

choirCorpusRouter.post(
  "/corpus/publications",
  requireAuth,
  asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = String(res.locals.userId ?? "");
    // The browser confirms an explicit public-document handoff; the server
    // binds that consent to the signed-in Scripta owner and the time it was
    // confirmed, never trusting principal or timestamp values from the client.
    const consent = bindCorpusConsentToSession(body.consent, userId, new Date());
    const result = await publishScriptaDocumentToCorpus(createDb(), {
      userId,
      userEmail: (res.locals.userEmail as string | undefined) ?? null,
      documentId: typeof body.document_id === "string" ? body.document_id : "",
      versionId: typeof body.version_id === "string" ? body.version_id : null,
      title: body.title,
      consent,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(201).json(result.data);
  }),
);

choirCorpusRouter.use(routerErrorHandler("[choir corpus]"));
