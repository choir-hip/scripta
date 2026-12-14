// HTTP layer for the matrix-push module:
//
//   User device registration router (mounted at /matrix/push):
//     GET    /matrix/push/devices      list caller's registered mobile push devices
//     POST   /matrix/push/devices      register/update a mobile push device -> returns pusher_config
//     DELETE /matrix/push/devices/:id  delete one of the caller's push registrations
//
//   Sygnal push gateway router (mounted at /_matrix/push):
//     POST   /_matrix/push/v1/notify   receive content-free event_id_only notifications
//
// Off by default unless MATRIX_PUSH_ENABLED=true (404 not_found).
// Never queries the database directly and never logs pushkeys, secrets, or notification content.

import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import rateLimit from "express-rate-limit";
import { createDb } from "../../lib/db";
import { sendServiceFailure } from "../../lib/serviceResult";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { requireAuth, requireMfaIfEnrolled } from "../../middleware/auth";
import {
  deletePushRegistration,
  listPushRegistrationsForUser,
  matrixPushEnabled,
  processSygnalNotify,
  readMatrixPushConfig,
  upsertPushRegistration,
  verifyMatrixPushSecret,
  type PushProviderRegistry,
} from "./matrixPush.service";

export interface MatrixPushRouterDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly gatewayUrl?: string | null;
}

export interface MatrixPushGatewayRouterDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly providers?: PushProviderRegistry;
}

const REGISTER_DEVICE_ALLOWED_KEYS = new Set<string>([
  "deviceId",
  "device_id",
  "platform",
  "appId",
  "app_id",
  "pushkey",
]);

const MAX_GATEWAY_BODY_BYTES = 64 * 1024;

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  next();
}

function makeRequireEnabled(env?: NodeJS.ProcessEnv) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    if (!matrixPushEnabled(env)) {
      res.status(404).json({
        error: "not_found",
        message: "Push notifications are not enabled.",
      });
      return;
    }
    next();
  };
}

function perAccount(name: string, windowMs: number, max: number) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (_req, res) => `matrix-push-${name}:${String(res.locals.userId)}`,
    message: { detail: "Too many requests. Please try again later." },
  });
}

function isPlainJsonObject(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const proto = Object.getPrototypeOf(raw);
  return (
    (proto === Object.prototype || proto === null) &&
    !Object.prototype.hasOwnProperty.call(raw, "__proto__")
  );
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

function extractGatewaySecret(req: Request): { ok: true; secret: string | null } | { ok: false } {
  const authHeader = req.get("authorization");
  let bearerSecret: string | null = null;
  if (authHeader !== undefined) {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match) return { ok: false };
    bearerSecret = match[1]!;
  }

  const headerSecretRaw = req.get("x-matrix-push-secret");
  const headerSecret =
    headerSecretRaw !== undefined && headerSecretRaw.trim().length > 0
      ? headerSecretRaw.trim()
      : null;

  if (bearerSecret !== null && headerSecret !== null && bearerSecret !== headerSecret) {
    return { ok: false };
  }

  return { ok: true, secret: bearerSecret ?? headerSecret };
}

export function createMatrixPushRouter(deps: MatrixPushRouterDeps = {}): Router {
  const router = Router();
  const requireEnabled = makeRequireEnabled(deps.env);
  const readLimiter = perAccount("read", 60_000, 60);
  const writeLimiter = perAccount("write", 60_000, 30);

  router.use(noStore);
  router.use(requireEnabled);

  router.get(
    "/devices",
    requireAuth,
    readLimiter,
    requireMfaIfEnrolled,
    asyncRoute(async (_req, res) => {
      const result = await listPushRegistrationsForUser(createDb(), {
        userId: res.locals.userId as string,
      });
      if (!result.ok) return void sendServiceFailure(res, result);
      res.json({ devices: result.data });
    }),
  );

  router.post(
    "/devices",
    requireAuth,
    writeLimiter,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
      const rawBody = req.body as unknown;
      if (!isPlainJsonObject(rawBody)) {
        return void res.status(400).json({
          code: "invalid_request",
          detail: "Request body must be a JSON object.",
        });
      }
      for (const key of Object.keys(rawBody)) {
        if (!REGISTER_DEVICE_ALLOWED_KEYS.has(key)) {
          return void res.status(400).json({
            code: "invalid_request",
            detail: "Request body contains unsupported fields.",
          });
        }
      }

      const deviceIdPick = pickAlias(rawBody, "deviceId", "device_id");
      const appIdPick = pickAlias(rawBody, "appId", "app_id");
      if (!deviceIdPick.ok || !appIdPick.ok) {
        return void res.status(400).json({
          code: "invalid_request",
          detail: "Request body contains conflicting duplicate fields.",
        });
      }

      const result = await upsertPushRegistration(
        createDb(),
        {
          userId: res.locals.userId as string,
          deviceId: deviceIdPick.value,
          platform: rawBody.platform,
          appId: appIdPick.value,
          pushkey: rawBody.pushkey,
        },
        { env: deps.env, gatewayUrl: deps.gatewayUrl },
      );
      if (!result.ok) return void sendServiceFailure(res, result);
      res.json(result.data);
    }),
  );

  router.delete(
    "/devices/:id",
    requireAuth,
    writeLimiter,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
      const result = await deletePushRegistration(createDb(), {
        userId: res.locals.userId as string,
        registrationId: req.params.id,
      });
      if (!result.ok) return void sendServiceFailure(res, result);
      res.status(204).end();
    }),
  );

  router.use(routerErrorHandler("[matrix-push]"));
  return router;
}

export function createMatrixPushGatewayRouter(
  deps: MatrixPushGatewayRouterDeps = {},
): Router {
  const router = Router();
  const requireEnabled = makeRequireEnabled(deps.env);
  const gatewayLimiter = rateLimit({
    windowMs: 60_000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: "rate_limited",
      message: "Too many push gateway requests. Please try again later.",
    },
  });

  router.use(noStore);
  router.use(requireEnabled);

  router.post(
    "/v1/notify",
    gatewayLimiter,
    asyncRoute(async (req, res) => {
      const config = readMatrixPushConfig(deps.env);
      if (!config.sharedSecretValid || !config.sharedSecret) {
        return void res.status(503).json({
          error: "push_gateway_unconfigured",
          message: "Push gateway secret is not configured.",
        });
      }

      const provided = extractGatewaySecret(req);
      if (!provided.ok || !verifyMatrixPushSecret(provided.secret, config.sharedSecret)) {
        return void res.status(401).json({
          error: "unauthorized",
          message: "Invalid push gateway credentials.",
        });
      }

      const contentLength = Number(req.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_GATEWAY_BODY_BYTES) {
        return void res.status(413).json({
          error: "request_too_large",
          message: "Push notification payload exceeds size limit.",
        });
      }

      const result = await processSygnalNotify(createDb(), req.body, {
        providers: deps.providers,
        env: deps.env,
      });
      if (!result.ok) {
        if (result.kind === "validation") {
          return void res.status(400).json({
            error: "bad_request",
            message: result.detail,
          });
        }
        return void sendServiceFailure(res, result);
      }

      res.status(200).json(result.data);
    }),
  );

  router.use(routerErrorHandler("[matrix-push-gateway]"));
  return router;
}
