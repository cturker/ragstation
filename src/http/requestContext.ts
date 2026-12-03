import { randomUUID } from "node:crypto";
import type { Request } from "express";

export type RequestContext = {
  requestId: string;
  tenantId: string;
  userId: string;
  /**
   * Set only by the /v1/rag access layer for a request with a valid collection access key (never from a header):
   * the request may read only this collection, and its rate limit is the key's.
   */
  accessKey?: { id: string; name: string; collectionId: string; maxRequestsPerMinute: number };
  /**
   * Who sent the request, for the audit log only (never for access decisions): the address follows RAG_TRUST_PROXY,
   * origin and user agent are what the client sent, cut to a safe length.
   */
  client?: { ip?: string; origin?: string; userAgent?: string };
  /** The user comes from an admin session (not from the caller's x-user-id header). */
  signedIn?: boolean;
  /** The caller sent an x-user-id header (userId is its claim unless a session or key replaced it). */
  userClaimed?: boolean;
};

/** Longest origin / user agent kept for the audit log. */
const MAX_CLIENT_FIELD_LENGTH = 200;
/** Longest tenant or user id taken from a header. */
const MAX_ID_LENGTH = 128;

function clip(value: string | undefined, max = MAX_CLIENT_FIELD_LENGTH): string | undefined {
  // Control characters out: they could fake lines where the audit log is shown.
  const trimmed = value?.trim().replace(/[\u0000-\u001f\u007f]/g, "?");
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function readHeaderValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }

  return value;
}

export function createRequestContext(req: Request): RequestContext {
  return {
    // The caller's id is echoed and logged: bounded, and printable characters only.
    requestId: readHeaderValue(req.headers["x-request-id"])?.trim().replace(/[^\x20-\x7e]/g, "").slice(0, 100) || randomUUID(),
    // Callers' claims, written to logs and rate-limit keys: printable and bounded.
    tenantId: clip(readHeaderValue(req.headers["x-tenant-id"]), MAX_ID_LENGTH) || "default",
    userId: clip(readHeaderValue(req.headers["x-user-id"]), MAX_ID_LENGTH) || "local-dev",
    userClaimed: Boolean(clip(readHeaderValue(req.headers["x-user-id"]))),
    client: {
      ip: req.ip ?? req.socket?.remoteAddress ?? undefined,
      origin: clip(readHeaderValue(req.headers.origin)),
      userAgent: clip(readHeaderValue(req.headers["user-agent"])),
    },
  };
}
