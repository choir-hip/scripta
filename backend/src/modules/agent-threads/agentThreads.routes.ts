// HTTP layer for the agent-threads module, mounted at /agent-threads.
//
//   GET    /agent-threads/grants                                      list caller's thread grants
//   POST   /agent-threads/grants                                      mint a pending write-only thread grant
//   DELETE /agent-threads/grants/:grantId                             revoke caller's own grant (reason: owner)
//   GET    /agent-threads/grants/:grantId/deliveries                  list content-free delivery statuses
//   POST   /agent-threads/grants/:grantId/deliver                     owner-approved typed DeliverEmbed
//   POST   /agent-threads/principals/:principalId/credentials         mint one external-runtime bearer token
//   GET    /agent-threads/principals/:principalId/credentials         list credential metadata (never secret)
//   DELETE /agent-threads/principals/:principalId/credentials/:id     revoke a delivery credential
//   POST   /agent-threads/deliver                                     external-runtime typed DeliverEmbed (bearer)
//
// Inert while off (404 agent_threads_unavailable). Never queries the database
// directly and never leaks internal error messages.

import { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth, requireMfaIfEnrolled } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { createDb } from "../../lib/db";
import { sendServiceFailure } from "../../lib/serviceResult";
import {
  DELIVERY_RATE_LIMIT_CODES,
  agentThreadsEnabled,
  authenticateDeliveryCredential,
  createAgentDeliveryCredential,
  createAgentThreadGrant,
  deliverEmbed,
  listAgentDeliveryCredentials,
  listAgentGrantDeliveries,
  listAgentThreadGrants,
  revokeAgentDeliveryCredential,
  revokeAgentThreadGrant,
} from "./agentThreads.service";

export const agentThreadsRouter = Router();

import type { DeliverEmbedResult } from "./agentThreads.types";
import type { ServiceResult } from "../../lib/serviceResult";

const OWNER_DELIVER_ALLOWED_KEYS = new Set<string>([
  "txnId",
  "txn_id",
  "kind",
  "url",
  "title",
  "mimeType",
  "mime_type",
  "sizeBytes",
  "size_bytes",
]);

const DELIVER_ALLOWED_KEYS = new Set<string>([
  "grantId",
  "grant_id",
  ...OWNER_DELIVER_ALLOWED_KEYS,
]);

const CREDENTIAL_ALLOWED_KEYS = new Set<string>(["label"]);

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
const deliverLimiter = rateLimit({
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { detail: "Too many requests. Please try again later." },
});

function isPlainJsonObject(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const proto = Object.getPrototypeOf(raw);
  return proto === Object.prototype || proto === null;
}

function pickAlias(
  body: Record<string, unknown>,
  camel: string,
  snake: string,
): { ok: true; value: unknown } | { ok: false } {
  const hasCamel = Object.prototype.hasOwnProperty.call(body, camel);
  const hasSnake = Object.prototype.hasOwnProperty.call(body, snake);
  if (hasCamel && hasSnake && body[camel] !== body[snake]) {
    return { ok: false };
  }
  return { ok: true, value: hasCamel ? body[camel] : body[snake] };
}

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
    if (!isPlainJsonObject(rawBody)) {
      return void res.status(400).json({
        code: "invalid_request",
        detail: "Request body must be a JSON object.",
      });
    }
    const pick = (camel: string, snake: string): unknown =>
      rawBody[camel] !== undefined ? rawBody[camel] : rawBody[snake];
    const result = await createAgentThreadGrant(createDb(), {
      ownerUserId: res.locals.userId as string,
      principalId: pick("principalId", "principal_id"),
      roomId: pick("roomId", "room_id"),
      label: rawBody.label,
      kinds: rawBody.kinds,
      maxPerHour: pick("maxPerHour", "max_per_hour"),
      maxPerDay: pick("maxPerDay", "max_per_day"),
      standing: rawBody.standing,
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

agentThreadsRouter.get(
  "/grants/:grantId/deliveries",
  noStore,
  requireAuth,
  requireEnabled,
  grantsReadLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const rawLimit = req.query.limit;
    const limit = rawLimit === undefined || rawLimit === "" ? undefined : rawLimit;
    const result = await listAgentGrantDeliveries(createDb(), {
      ownerUserId: res.locals.userId as string,
      grantId: req.params.grantId,
      limit,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ deliveries: result.data });
  }),
);

agentThreadsRouter.post(
  "/principals/:principalId/credentials",
  noStore,
  requireAuth,
  requireEnabled,
  grantsWriteLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const rawBody = req.body as unknown;
    let label: unknown = undefined;
    if (rawBody !== undefined) {
      if (!isPlainJsonObject(rawBody)) {
        return void res.status(400).json({
          code: "invalid_request",
          detail: "Request body must be a JSON object.",
        });
      }
      for (const key of Object.keys(rawBody)) {
        if (!CREDENTIAL_ALLOWED_KEYS.has(key)) {
          return void res.status(400).json({
            code: "invalid_request",
            detail: "Request body contains unsupported fields.",
          });
        }
      }
      label = rawBody.label;
    }

    const result = await createAgentDeliveryCredential(createDb(), {
      ownerUserId: res.locals.userId as string,
      principalId: req.params.principalId,
      label,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(201).json(result.data);
  }),
);

agentThreadsRouter.get(
  "/principals/:principalId/credentials",
  noStore,
  requireAuth,
  requireEnabled,
  grantsReadLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const result = await listAgentDeliveryCredentials(createDb(), {
      ownerUserId: res.locals.userId as string,
      principalId: req.params.principalId,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ credentials: result.data });
  }),
);

agentThreadsRouter.delete(
  "/principals/:principalId/credentials/:credentialId",
  noStore,
  requireAuth,
  requireEnabled,
  grantsWriteLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const result = await revokeAgentDeliveryCredential(createDb(), {
      ownerUserId: res.locals.userId as string,
      principalId: req.params.principalId,
      credentialId: req.params.credentialId,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ credential: result.data });
  }),
);

function parseDeliverPayload(
  rawBody: unknown,
  allowedKeys: ReadonlySet<string>,
  requireGrantId: boolean,
):
  | {
      ok: true;
      grantId: unknown;
      txnId: unknown;
      kind: unknown;
      url: unknown;
      title: unknown;
      mimeType: unknown;
      sizeBytes: unknown;
    }
  | { ok: false; detail: string } {
  if (!isPlainJsonObject(rawBody)) {
    return { ok: false, detail: "Request body must be a typed DeliverEmbed JSON object." };
  }
  for (const key of Object.keys(rawBody)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, detail: "Request body contains unsupported fields." };
    }
  }
  const grantIdPick = requireGrantId
    ? pickAlias(rawBody, "grantId", "grant_id")
    : ({ ok: true, value: undefined } as const);
  const txnIdPick = pickAlias(rawBody, "txnId", "txn_id");
  const mimeTypePick = pickAlias(rawBody, "mimeType", "mime_type");
  const sizeBytesPick = pickAlias(rawBody, "sizeBytes", "size_bytes");
  if (!grantIdPick.ok || !txnIdPick.ok || !mimeTypePick.ok || !sizeBytesPick.ok) {
    return { ok: false, detail: "Request body contains conflicting duplicate fields." };
  }
  return {
    ok: true,
    grantId: grantIdPick.value,
    txnId: txnIdPick.value,
    kind: rawBody.kind,
    url: rawBody.url,
    title: rawBody.title,
    mimeType: mimeTypePick.value,
    sizeBytes: sizeBytesPick.value,
  };
}

function sendDeliverOutcome(res: Response, result: ServiceResult<DeliverEmbedResult>): void {
  if (!result.ok) {
    if (result.kind !== "error" && result.code && DELIVERY_RATE_LIMIT_CODES.has(result.code)) {
      res.status(429).json({ code: result.code, detail: result.detail });
      return;
    }
    sendServiceFailure(res, result);
    return;
  }
  res.status(result.data.duplicate ? 200 : 202).json(result.data);
}

agentThreadsRouter.post(
  "/grants/:grantId/deliver",
  noStore,
  requireAuth,
  requireEnabled,
  grantsWriteLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const parsed = parseDeliverPayload(req.body, OWNER_DELIVER_ALLOWED_KEYS, false);
    if (!parsed.ok) {
      return void res.status(400).json({
        code: "invalid_deliver_embed",
        detail: parsed.detail,
      });
    }

    const result = await deliverEmbed(createDb(), {
      grantId: req.params.grantId,
      txnId: parsed.txnId,
      kind: parsed.kind,
      url: parsed.url,
      title: parsed.title,
      mimeType: parsed.mimeType,
      sizeBytes: parsed.sizeBytes,
      callerOwnerUserId: res.locals.userId as string,
    });
    sendDeliverOutcome(res, result);
  }),
);

agentThreadsRouter.post(
  "/deliver",
  noStore,
  requireEnabled,
  deliverLimiter,
  asyncRoute(async (req, res) => {
    const authHeader = req.headers.authorization ?? "";
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    const rawToken = bearerMatch ? bearerMatch[1]! : "";
    if (!rawToken) {
      return void res.status(401).json({
        code: "delivery_credential_required",
        detail: "Bearer delivery credential is required.",
      });
    }

    const db = createDb();
    const authRes = await authenticateDeliveryCredential(db, rawToken);
    if (!authRes.ok) return void sendServiceFailure(res, authRes);
    if (!authRes.data) {
      return void res.status(401).json({
        code: "delivery_credential_invalid",
        detail: "Delivery credential is invalid or revoked.",
      });
    }

    const parsed = parseDeliverPayload(req.body, DELIVER_ALLOWED_KEYS, true);
    if (!parsed.ok) {
      return void res.status(400).json({
        code: "invalid_deliver_embed",
        detail: parsed.detail,
      });
    }

    const result = await deliverEmbed(db, {
      grantId: parsed.grantId,
      txnId: parsed.txnId,
      kind: parsed.kind,
      url: parsed.url,
      title: parsed.title,
      mimeType: parsed.mimeType,
      sizeBytes: parsed.sizeBytes,
      callerPrincipalId: authRes.data.principalId,
    });
    sendDeliverOutcome(res, result);
  }),
);

agentThreadsRouter.use(routerErrorHandler("[agent-threads]"));
