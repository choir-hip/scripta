// HTTP layer for the chat identity bridge, mounted at /matrix.
//
//   GET    /matrix/account             whether chat sign-in is available, and the caller's account state
//   POST   /matrix/session             make sure the caller's Matrix account exists, then return
//                                      { homeserver_base_url, server_name, user_id, login_token, expires_in }
//   GET    /matrix/devices             the caller's own devices
//   DELETE /matrix/devices/:deviceId   remove one of the caller's own devices             (recent sign-in)
//   POST   /matrix/devices/remove-all  remove every device: "sign out of chat everywhere" (recent sign-in)
//   POST   /matrix/identity-reset      complete the password stage of the caller's own
//                                      reset challenge { session }                         (recent sign-in)
//   POST   /matrix/identity-reset/finish  the replacement is done: close that session now { session }
//   GET    /matrix/handle              the caller's own searchable server-local handle
//   PUT    /matrix/handle              claim/rename that handle ({ handle })
//   POST   /matrix/contacts/search     local directory: handle/display-name prefix or exact email
//
// All are for the signed-in caller only (requireAuth; cookie requests from an
// untrusted origin are refused there), need MFA when the person has enrolled
// it, and are rate limited per account (the limiter runs before the MFA
// check, so a flood is turned away before it costs a lookup). Nothing in a
// request names the account acted on: it is always the caller's own,
// resolved from the session. Responses are no-store; nothing here logs a
// token, a password or a reset session id. While the bridge is switched off
// or not fully configured, every route but GET /account answers 404
// chat_identity_unavailable and does nothing else.

import { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth, requireMfaIfEnrolled } from "../../middleware/auth";
import { requireRecentSignIn } from "../../middleware/recentSignIn";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { createDb } from "../../lib/db";
import { envInt } from "../../lib/runtimeConfig";
import { sendServiceFailure } from "../../lib/serviceResult";
import {
  authorizeIdentityReset,
  coarseNetwork,
  finishIdentityReset,
  createMatrixSession,
  getMatrixAccount,
  IDENTITY_RESET_RATE_LIMITED,
  listMatrixDevices,
  readyMatrixIdentityConfig,
  removeAllMatrixDevices,
  removeMatrixDevice,
  getChatHandle,
  setChatHandle,
  searchChatContacts,
} from "./matrixIdentity.service";

export const matrixIdentityRouter = Router();

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  next();
}

// Inert while off: refuse before the MFA lookup or the limiter does any work.
function requireEnabled(_req: Request, res: Response, next: NextFunction): void {
  if (!readyMatrixIdentityConfig()) {
    res.status(404).json({
      code: "chat_identity_unavailable",
      detail: "Chat sign-in is not available on this server.",
    });
    return;
  }
  next();
}

// Per account, after authentication: each session mints a token that signs
// in as a new device, so minting is kept rare.
const sessionLimiter = rateLimit({
  windowMs: 60_000,
  max: envInt("RATE_LIMIT_MATRIX_SESSION_MAX", 10),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (_req, res) => `matrix-session:${String(res.locals.userId)}`,
  message: { detail: "Too many requests. Please try again later." },
});

function perAccount(name: string, windowMs: number, max: number) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (_req, res) => `matrix-${name}:${String(res.locals.userId)}`,
    message: { detail: "Too many requests. Please try again later." },
  });
}

const HOUR = 60 * 60_000;
const devicesReadLimiter = perAccount("devices-read", 60_000, 30);
// Removing devices is rare; a burst means something is wrong.
const devicesWriteLimiter = perAccount("devices-write", HOUR, 20);
// The durable limit is three in any rolling 24 hours per account (matrixIdentity.reset.ts);
// this one keeps a flood of refused attempts off the homeserver.
const resetLimiter = perAccount("identity-reset", HOUR, 10);
const resetFinishLimiter = perAccount("identity-reset-finish", HOUR, 30);
const directorySearchLimiter = perAccount("directory-search", 60_000, 30);
const handleWriteLimiter = perAccount("handle-write", HOUR, 10);

matrixIdentityRouter.get(
  "/account",
  noStore,
  requireAuth,
  asyncRoute(async (_req, res) => {
    const result = await getMatrixAccount(createDb(), { userId: res.locals.userId as string });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

matrixIdentityRouter.post(
  "/session",
  noStore,
  requireAuth,
  requireEnabled,
  // Per-account limit before the MFA check (as computers' deviceLimiter runs
  // before requireDevice): a flood is turned away before it costs an MFA
  // lookup. It needs requireAuth's user id, so it cannot go earlier.
  sessionLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (_req, res) => {
    const result = await createMatrixSession(createDb(), {
      userId: res.locals.userId as string,
      // requireAuth sets userEmail only for a confirmed address.
      emailConfirmed: Boolean(res.locals.userEmail),
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

matrixIdentityRouter.get(
  "/devices",
  noStore,
  requireAuth,
  requireEnabled,
  devicesReadLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (_req, res) => {
    const result = await listMatrixDevices(createDb(), { userId: res.locals.userId as string });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

// Removing devices cannot be undone: a removed device loses its session and
// the messages only it could read. Hence a recent sign-in, not just a session.
matrixIdentityRouter.delete(
  "/devices/:deviceId",
  noStore,
  requireAuth,
  requireEnabled,
  devicesWriteLimiter,
  requireMfaIfEnrolled,
  requireRecentSignIn(),
  asyncRoute(async (req, res) => {
    const result = await removeMatrixDevice(createDb(), {
      userId: res.locals.userId as string,
      deviceId: String(req.params.deviceId),
      network: coarseNetwork(req.ip),
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(204).end();
  }),
);

matrixIdentityRouter.post(
  "/devices/remove-all",
  noStore,
  requireAuth,
  requireEnabled,
  devicesWriteLimiter,
  requireMfaIfEnrolled,
  requireRecentSignIn(),
  asyncRoute(async (req, res) => {
    const result = await removeAllMatrixDevices(createDb(), {
      userId: res.locals.userId as string,
      network: coarseNetwork(req.ip),
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

matrixIdentityRouter.post(
  "/identity-reset",
  noStore,
  requireAuth,
  requireEnabled,
  resetLimiter,
  requireMfaIfEnrolled,
  requireRecentSignIn(),
  asyncRoute(async (req, res) => {
    // The notice goes to the account's confirmed address.
    if (!res.locals.userEmail) {
      return void res.status(403).json({ code: "email_unconfirmed", detail: "Confirm your email address before using chat." });
    }
    const result = await authorizeIdentityReset(createDb(), {
      userId: res.locals.userId as string,
      session: (req.body as { session?: unknown } | undefined)?.session,
      network: coarseNetwork(req.ip),
    });
    if (!result.ok) {
      if (result.kind !== "error" && result.code === IDENTITY_RESET_RATE_LIMITED) {
        return void res.status(429).json({ code: result.code, detail: result.detail });
      }
      return void sendServiceFailure(res, result);
    }
    res.json(result.data);
  }),
);

// Closing a session only takes a capability away, so it asks for no fresh
// sign-in: a client must always be able to report its reset finished.
matrixIdentityRouter.post(
  "/identity-reset/finish",
  noStore,
  requireAuth,
  requireEnabled,
  resetFinishLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const result = await finishIdentityReset(createDb(), {
      userId: res.locals.userId as string,
      session: (req.body as { session?: unknown } | undefined)?.session,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

matrixIdentityRouter.get(
  "/handle",
  noStore,
  requireAuth,
  requireEnabled,
  requireMfaIfEnrolled,
  asyncRoute(async (_req, res) => {
    const result = await getChatHandle(createDb(), { userId: res.locals.userId as string });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

matrixIdentityRouter.put(
  "/handle",
  noStore,
  requireAuth,
  requireEnabled,
  handleWriteLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const result = await setChatHandle(createDb(), {
      userId: res.locals.userId as string,
      emailConfirmed: Boolean(res.locals.userEmail),
      handle: (req.body as { handle?: unknown } | undefined)?.handle,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

matrixIdentityRouter.post(
  "/contacts/search",
  noStore,
  requireAuth,
  requireEnabled,
  directorySearchLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const result = await searchChatContacts(createDb(), {
      userId: res.locals.userId as string,
      emailConfirmed: Boolean(res.locals.userEmail),
      body: req.body,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

matrixIdentityRouter.use(routerErrorHandler("[matrix-identity]"));
