import type { NextFunction, Request, Response } from "express";
import type { ResolvedConfig } from "../config.js";
import { sendErrorResponse } from "./errors.js";
import type { RequestContext } from "./requestContext.js";
import { createAuditThrottle, takeLayered } from "../observability/auditThrottle.js";
import {
  emitOperationalLog,
  getHttpOperationTarget,
  requestSourceFields,
  type OperationalLogSink,
} from "../observability/logger.js";

/** "read": a list, detail or ready request with an access key (only key requests limit those). */
export type RateLimitOperation = "query" | "retrieve" | "reindex" | "read";

export type RateLimitInput = {
  tenantId: string;
  userId: string;
  collectionId: string;
  operation: RateLimitOperation;
  /** A request with a collection access key: one bucket per key, for every operation and user together. */
  accessKeyId?: string;
  /** The key's own limit per window (0 = none), used instead of the server's. */
  maxRequests?: number;
  nowMs?: number;
};

export type RateLimitDecision = {
  allowed: boolean;
  key: string;
  limit: number;
  remaining: number;
  resetAt: string;
  retryAfterMs?: number;
};

export interface RequestRateLimiter {
  check(input: RateLimitInput): RateLimitDecision;
}

type Bucket = {
  count: number;
  resetAtMs: number;
};

export type RateLimitSettings = {
  enabled: boolean;
  windowMs: number;
  maxRequestsPerWindow: number;
};

/** The server's limit as it is now (settings change at runtime in the admin panel). */
export function rateLimitSettingsOf(runtimeConfig: ResolvedConfig): () => RateLimitSettings {
  return () => ({
    enabled: runtimeConfig.rateLimitEnabled,
    windowMs: runtimeConfig.rateLimitWindowMs,
    maxRequestsPerWindow: runtimeConfig.rateLimitMaxRequestsPerWindow,
  });
}

/** Fixed settings, or a function read on every check so a changed setting applies at once. */
export function createInMemoryRequestRateLimiter(settings: RateLimitSettings | (() => RateLimitSettings)): RequestRateLimiter {
  const buckets = new Map<string, Bucket>();
  let lastPruneMs = 0;
  const PRUNE_INTERVAL_MS = 60_000;

  return {
    check(request) {
      const input = typeof settings === "function" ? settings() : settings;
      const key = createRateLimitKey(request);
      const nowMs = request.nowMs ?? Date.now();
      const resetAtMs = nowMs + input.windowMs;
      // An access key has its own limit, on or off whatever the server's is.
      const limit = request.maxRequests ?? input.maxRequestsPerWindow;
      const enabled = request.maxRequests !== undefined ? request.maxRequests > 0 : input.enabled;

      // Periodic pruning of expired buckets
      if (nowMs - lastPruneMs > PRUNE_INTERVAL_MS) {
        for (const [k, b] of buckets.entries()) {
          if (b.resetAtMs <= nowMs) {
            buckets.delete(k);
          }
        }
        lastPruneMs = nowMs;
      }

      if (!enabled) {
        return {
          allowed: true,
          key,
          limit,
          remaining: limit,
          resetAt: new Date(resetAtMs).toISOString(),
        };
      }

      const bucket = buckets.get(key);
      if (!bucket || bucket.resetAtMs <= nowMs) {
        buckets.set(key, { count: 1, resetAtMs });
        return {
          allowed: true,
          key,
          limit,
          remaining: Math.max(0, limit - 1),
          resetAt: new Date(resetAtMs).toISOString(),
        };
      }

      if (bucket.count >= limit) {
        return {
          allowed: false,
          key,
          limit,
          remaining: 0,
          resetAt: new Date(bucket.resetAtMs).toISOString(),
          retryAfterMs: Math.max(0, bucket.resetAtMs - nowMs),
        };
      }

      bucket.count += 1;
      return {
        allowed: true,
        key,
        limit,
        remaining: Math.max(0, limit - bucket.count),
        resetAt: new Date(bucket.resetAtMs).toISOString(),
      };
    },
  };
}

export function createRateLimitKey(input: RateLimitInput): string {
  // Use structured JSON to prevent collisions from separator characters like ":"
  // An access key's bucket cannot be reached from headers: no header-built key starts with this marker.
  if (input.accessKeyId) return JSON.stringify(["access-key", input.accessKeyId]);
  return JSON.stringify([
    input.tenantId,
    input.userId,
    input.collectionId,
    input.operation,
  ]);
}

export function createRateLimitMiddleware(input: {
  limiter: RequestRateLimiter;
  runtimeConfig: ResolvedConfig;
  logEvent?: OperationalLogSink;
}): (req: Request, res: Response, next: NextFunction) => void {
  // A client hammering past its limit: one audit row per bucket a minute (300 overall), the rest counted.
  const auditThrottle = createAuditThrottle();
  return (req, res, next) => {
    const target = getRateLimitTarget(req, res);
    if (!target) {
      next();
      return;
    }

    const context = res.locals.requestContext as RequestContext | undefined;
    const decision = input.limiter.check({
      tenantId: context?.tenantId ?? "unknown",
      userId: context?.userId ?? "unknown",
      collectionId: target.collectionId,
      operation: target.operation,
      ...(context?.accessKey ? { accessKeyId: context.accessKey.id, maxRequests: context.accessKey.maxRequestsPerMinute } : {}),
    });

    // An access key without a limit has nothing to report.
    if (!(context?.accessKey && context.accessKey.maxRequestsPerMinute === 0)) {
      res.setHeader("X-RateLimit-Limit", String(decision.limit));
      res.setHeader("X-RateLimit-Remaining", String(decision.remaining));
      res.setHeader("X-RateLimit-Reset", decision.resetAt);
    }

    if (decision.allowed) {
      next();
      return;
    }

    const retryAfterSeconds = Math.ceil((decision.retryAfterMs ?? input.runtimeConfig.rateLimitWindowMs) / 1000);
    res.setHeader("Retry-After", String(retryAfterSeconds));
    res.locals.collectionId = target.collectionId;
    res.locals.errorCode = "RATE_LIMIT_EXCEEDED";

    // The bucket once a minute, its address 20 times (a rotated x-user-id is a new bucket), everyone 300 times.
    const { emit, suppressed } = takeLayered(auditThrottle, [
      [decision.key, 1],
      [`addr:${context?.client?.ip ?? ""}`, 20],
      ["*", 300],
    ]);
    const rateLimitDetails = {
      rateLimitKey: decision.key,
      limit: decision.limit,
      resetAt: decision.resetAt,
      retryAfterMs: decision.retryAfterMs,
      ...(suppressed > 0 ? { suppressed } : {}),
    };
    if (getHttpOperationTarget(req)) {
      // The request log writes this request's one row (status rejected, RATE_LIMIT_EXCEEDED); it gets the details.
      if (emit) res.locals.auditDetails = rateLimitDetails;
      else res.locals.skipAudit = true;
    } else if (emit) {
      // A key's list or readiness request: the request log has no row for it, so this is the row.
      const source = requestSourceFields(context, req.path, {
        recordPublicClientDetails: () => input.runtimeConfig.auditClientDetails === true,
      });
      emitOperationalLog(input.logEvent, {
        requestId: context?.requestId,
        tenantId: context?.tenantId,
        userId: source.userId,
        accessKeyId: source.accessKeyId,
        collectionId: target.collectionId,
        operation: target.operation,
        status: "rejected",
        errorCode: "RATE_LIMIT_EXCEEDED",
        details: { method: req.method, path: req.path, statusCode: 429, ...source.details, ...rateLimitDetails },
      });
    }

    sendErrorResponse(res, {
      statusCode: 429,
      error: "Rate limit exceeded",
      code: "RATE_LIMIT_EXCEEDED",
      message: `Rate limit exceeded for ${target.operation} on collection ${target.collectionId}. Wait and try again (see Retry-After).`,
      context,
      details: {
        operation: target.operation,
        collectionId: target.collectionId,
        limit: decision.limit,
        remaining: decision.remaining,
        resetAt: decision.resetAt,
        retryAfterMs: decision.retryAfterMs,
      },
    });
  };
}

function getRateLimitTarget(req: Request, res: Response): { operation: RateLimitOperation; collectionId: string } | null {
  // With an access key every /v1/rag request counts (lists and readiness included), against the key's limit.
  const accessKey = (res.locals.requestContext as RequestContext | undefined)?.accessKey;
  if (accessKey && req.path.startsWith("/v1/rag/")) {
    const operation = getHttpOperationTarget(req)?.operation;
    return {
      operation: operation === "query" || operation === "retrieve" ? operation : "read",
      collectionId: accessKey.collectionId,
    };
  }
  const target = getHttpOperationTarget(req);
  if (!target?.collectionId) {
    return null;
  }

  if (target.operation === "query" || target.operation === "retrieve" || target.operation === "reindex") {
    return {
      operation: target.operation,
      collectionId: target.collectionId,
    };
  }

  return null;
}
