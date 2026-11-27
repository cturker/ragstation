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
  accessKey?: { id: string; collectionId: string; maxRequestsPerMinute: number };
};

function readHeaderValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }

  return value;
}

export function createRequestContext(req: Request): RequestContext {
  return {
    requestId: readHeaderValue(req.headers["x-request-id"])?.trim() || randomUUID(),
    tenantId: readHeaderValue(req.headers["x-tenant-id"])?.trim() || "default",
    userId: readHeaderValue(req.headers["x-user-id"])?.trim() || "local-dev",
  };
}
