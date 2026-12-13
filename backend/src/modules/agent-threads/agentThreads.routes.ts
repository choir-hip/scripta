// HTTP layer for the agent-threads module, mounted at /agent-threads.
//
//   GET    /agent-threads/grants           list caller's thread grants
//   POST   /agent-threads/grants           mint a pending write-only thread grant
//   DELETE /agent-threads/grants/:grantId  revoke caller's own grant (reason: owner)
//
// Inert while off (404 agent_threads_unavailable). Requires an authenticated
// caller (requireAuth) and MFA when enrolled. Never queries the database
// directly and never leaks internal error messages.

import { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth, requireMfaIfEnrolled } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { createDb } from "../../lib/db";
import { sendServiceFailure } from "../../lib/serviceResult";
import {
  agentThreadsEnabled,
  createAgentThreadGrant,
  listAgentThreadGrants,
  revokeAgentThreadGrant,
} from "./agentThreads.service";

export const agentThreadsRouter = Router();

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  next();
}

function requireEnabled(_req: Request, res: Response, next: NextFunction): void {
  if (!agentThreadsEnabled()) {
    res.status(404).json({
      code: "agent_threads_unavailable",
      detail: "Agent threads are not available on this server.",
    });
    return;
  }
  next();
}

function perAccount(name: string, windowMs: number, max: number) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (_req, res) => `agent-threads-${name}:${String(res.locals.userId)}`,
    message: { detail: "Too many requests. Please try again later." },
  });
}

const grantsReadLimiter = perAccount("grants-read", 60_000, 60);
const grantsWriteLimiter = perAccount("grants-write", 60_000, 30);

agentThreadsRouter.get(
  "/grants",
  noStore,
  requireAuth,
  requireEnabled,
  grantsReadLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const rawRoomId =
      req.query.roomId !== undefined ? req.query.roomId : req.query.room_id;
    const roomId =
      rawRoomId === undefined || rawRoomId === "" ? undefined : rawRoomId;
    const includeRevoked =
      req.query.includeRevoked === "true" || req.query.include_revoked === "true";

    const result = await listAgentThreadGrants(createDb(), {
      ownerUserId: res.locals.userId as string,
      roomId,
      includeRevoked,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ grants: result.data });
  }),
);

agentThreadsRouter.post(
  "/grants",
  noStore,
  requireAuth,
  requireEnabled,
  grantsWriteLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const rawBody = req.body as unknown;
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return void res.status(400).json({
        code: "invalid_request",
        detail: "Request body must be a JSON object.",
      });
    }
    const body = rawBody as Record<string, unknown>;
    const pick = (camel: string, snake: string): unknown =>
      body[camel] !== undefined ? body[camel] : body[snake];
    const result = await createAgentThreadGrant(createDb(), {
      ownerUserId: res.locals.userId as string,
      principalId: pick("principalId", "principal_id"),
      roomId: pick("roomId", "room_id"),
      label: body.label,
      kinds: body.kinds,
      maxPerHour: pick("maxPerHour", "max_per_hour"),
      maxPerDay: pick("maxPerDay", "max_per_day"),
      standing: body.standing,
      expiresInDays: pick("expiresInDays", "expires_in_days"),
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(201).json({ grant: result.data });
  }),
);

agentThreadsRouter.delete(
  "/grants/:grantId",
  noStore,
  requireAuth,
  requireEnabled,
  grantsWriteLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const result = await revokeAgentThreadGrant(createDb(), {
      grantId: req.params.grantId,
      actorUserId: res.locals.userId as string,
      reason: "owner",
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ grant: result.data });
  }),
);

agentThreadsRouter.use(routerErrorHandler("[agent-threads]"));
