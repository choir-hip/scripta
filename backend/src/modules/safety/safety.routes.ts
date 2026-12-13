// HTTP layer for the safety module, mounted at /safety.
//
//   GET    /safety/terms                  caller's Terms of Use acceptance status
//   POST   /safety/terms/accept           accept the current Terms of Use version
//   GET    /safety/reports                caller's own submitted reports
//   POST   /safety/reports                submit a report to the human review queue
//   GET    /safety/blocks                 caller's user and server block records
//   POST   /safety/blocks                 block a Matrix user or server
//   DELETE /safety/blocks/:blockId        remove one of the caller's block records
//   GET    /safety/review-queue           human review queue (reviewer/admin only)
//   PATCH  /safety/review-queue/:reportId triage/resolve a report (reviewer/admin only)
//
// Never queries the database directly and never leaks internal error messages.

import { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth, requireMfaIfEnrolled } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { createDb } from "../../lib/db";
import { sendServiceFailure } from "../../lib/serviceResult";
import {
  addUserBlock,
  createSafetyReport,
  getTermsAcceptanceStatus,
  isSafetyReviewer,
  listOwnSafetyReports,
  listReviewQueueReports,
  listUserBlocks,
  recordTermsAcceptance,
  removeUserBlock,
  resolveSafetyReport,
} from "./safety.service";

export const safetyRouter = Router();

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  next();
}

function perAccount(name: string, windowMs: number, max: number) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (_req, res) => `safety-${name}:${String(res.locals.userId)}`,
    message: { detail: "Too many requests. Please try again later." },
  });
}

const safetyReadLimiter = perAccount("read", 60_000, 60);
const safetyWriteLimiter = perAccount("write", 60_000, 30);
const reviewQueueReadLimiter = perAccount("review-read", 60_000, 60);
const reviewQueueWriteLimiter = perAccount("review-write", 60_000, 30);

function jsonObjectBody(
  req: Request,
  res: Response,
): Record<string, unknown> | null {
  const rawBody = req.body as unknown;
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    res.status(400).json({
      code: "invalid_request",
      detail: "Request body must be a JSON object.",
    });
    return null;
  }
  return rawBody as Record<string, unknown>;
}

function pick(
  body: Record<string, unknown>,
  camel: string,
  snake: string,
): unknown {
  return body[camel] !== undefined ? body[camel] : body[snake];
}

function requireSafetyReviewer(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  void isSafetyReviewer(createDb(), {
    userId: res.locals.userId as string,
    userEmail: res.locals.userEmail as string | undefined,
  })
    .then((result) => {
      if (!result.ok) return void sendServiceFailure(res, result);
      if (!result.data) {
        return void res.status(403).json({
          code: "reviewer_required",
          detail: "Safety reviewer access is required.",
        });
      }
      next();
    })
    .catch(next);
}

safetyRouter.get(
  "/terms",
  noStore,
  requireAuth,
  safetyReadLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (_req, res) => {
    const result = await getTermsAcceptanceStatus(createDb(), {
      userId: res.locals.userId as string,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

safetyRouter.post(
  "/terms/accept",
  noStore,
  requireAuth,
  safetyWriteLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const body = jsonObjectBody(req, res);
    if (!body) return;
    const result = await recordTermsAcceptance(createDb(), {
      userId: res.locals.userId as string,
      termsVersion: pick(body, "termsVersion", "terms_version"),
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

safetyRouter.get(
  "/reports",
  noStore,
  requireAuth,
  safetyReadLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (_req, res) => {
    const result = await listOwnSafetyReports(createDb(), {
      reporterUserId: res.locals.userId as string,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ reports: result.data });
  }),
);

safetyRouter.post(
  "/reports",
  noStore,
  requireAuth,
  safetyWriteLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const body = jsonObjectBody(req, res);
    if (!body) return;
    const result = await createSafetyReport(createDb(), {
      reporterUserId: res.locals.userId as string,
      targetKind: pick(body, "targetKind", "target_kind"),
      roomId: pick(body, "roomId", "room_id"),
      eventId: pick(body, "eventId", "event_id"),
      reportedMatrixUserId: pick(
        body,
        "reportedMatrixUserId",
        "reported_matrix_user_id",
      ),
      reportedServerName: pick(
        body,
        "reportedServerName",
        "reported_server_name",
      ),
      reason: body.reason,
      details: body.details,
      frankedPayload: pick(body, "frankedPayload", "franked_payload"),
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(201).json({ report: result.data });
  }),
);

safetyRouter.get(
  "/blocks",
  noStore,
  requireAuth,
  safetyReadLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (_req, res) => {
    const result = await listUserBlocks(createDb(), {
      userId: res.locals.userId as string,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ blocks: result.data });
  }),
);

safetyRouter.post(
  "/blocks",
  noStore,
  requireAuth,
  safetyWriteLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const body = jsonObjectBody(req, res);
    if (!body) return;
    const result = await addUserBlock(createDb(), {
      userId: res.locals.userId as string,
      blockKind: pick(body, "blockKind", "block_kind"),
      target: body.target,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(201).json({ block: result.data });
  }),
);

safetyRouter.delete(
  "/blocks/:blockId",
  noStore,
  requireAuth,
  safetyWriteLimiter,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const result = await removeUserBlock(createDb(), {
      userId: res.locals.userId as string,
      blockId: req.params.blockId,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(204).end();
  }),
);

safetyRouter.get(
  "/review-queue",
  noStore,
  requireAuth,
  reviewQueueReadLimiter,
  requireMfaIfEnrolled,
  requireSafetyReviewer,
  asyncRoute(async (req, res) => {
    const result = await listReviewQueueReports(createDb(), {
      status: req.query.status,
      limit: req.query.limit,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ reports: result.data });
  }),
);

safetyRouter.patch(
  "/review-queue/:reportId",
  noStore,
  requireAuth,
  reviewQueueWriteLimiter,
  requireMfaIfEnrolled,
  requireSafetyReviewer,
  asyncRoute(async (req, res) => {
    const body = jsonObjectBody(req, res);
    if (!body) return;
    const result = await resolveSafetyReport(createDb(), {
      reportId: req.params.reportId,
      reviewerUserId: res.locals.userId as string,
      status: body.status,
      resolutionNote: pick(body, "resolutionNote", "resolution_note"),
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ report: result.data });
  }),
);

safetyRouter.use(routerErrorHandler("[safety]"));
