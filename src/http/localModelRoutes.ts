import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { BUILTIN_EMBEDDING_MODELS } from "../embeddings/models.js";
import { localModelAddSchema, localModelCheckSchema, type LocalModelListEntry, type LocalModelService } from "../localModels/service.js";
import { BUILTIN_RERANK_MODELS } from "../reranking/models.js";
import { hasAdminCapability, type AdminRole, type AdminSessionRecord } from "./adminAuth.js";
import { HttpError } from "./errors.js";

/**
 * Retrieval models (/v1/admin/retrieval-models): embedding and rerank models from the Hugging Face hub that run inside
 * this server. Server-wide, not per tenant, and admin only (they are files on this server's disk). The rules live in
 * src/localModels/service.ts; this file only turns HTTP into service calls.
 */

export type LocalModelRouteDeps = {
  localModels?: LocalModelService;
};

/** One Hugging Face id: owner and name, as one path segment each. */
const ID_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

/** The models that ship with the server, in the shape of a list entry (state "ready", never removable). */
function catalogEntries(): Array<Pick<LocalModelListEntry, "id" | "kind" | "dtype" | "sizeMb" | "license" | "pooling" | "queryPrefix" | "documentPrefix" | "dimensions">> {
  return [
    ...Object.values(BUILTIN_EMBEDDING_MODELS).map((model) => ({
      id: model.id,
      kind: "embedding" as const,
      dtype: model.dtype,
      sizeMb: model.approxDownloadMb,
      license: null,
      pooling: model.pooling,
      queryPrefix: model.queryPrefix,
      documentPrefix: model.documentPrefix,
      dimensions: model.dimensions,
    })),
    ...Object.values(BUILTIN_RERANK_MODELS).map((model) => ({
      id: model.id,
      kind: "rerank" as const,
      dtype: model.dtype,
      sizeMb: model.approxDownloadMb,
      license: null,
      pooling: null,
      queryPrefix: "",
      documentPrefix: "",
      dimensions: null,
    })),
  ];
}

export function registerLocalModelRoutes(
  router: Router,
  deps: LocalModelRouteDeps,
  options: { middleware?: RequestHandler[] } = {},
) {
  // Besides the admin route guard: only a session whose role may manage retrieval models gets past (fail closed).
  const requireManage: RequestHandler = (_req: Request, res: Response, next: NextFunction) => {
    const role = (res.locals.adminSession as { role?: AdminRole } | undefined)?.role;
    if (role && hasAdminCapability(role, "manageRetrievalModels")) return next();
    next(new HttpError(403, "FORBIDDEN", "Admin role does not allow this operation."));
  };
  const middleware = [...(options.middleware ?? []), requireManage];

  function service(): LocalModelService {
    if (!deps.localModels) {
      throw new HttpError(503, "UNAVAILABLE_MODEL", "Retrieval models are not available on this server.");
    }
    return deps.localModels;
  }

  function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: unknown[] } } }, body: unknown, message: string): T {
    const parsed = schema.safeParse(body ?? {});
    if (!parsed.success) throw new HttpError(400, "INVALID_REQUEST_BODY", message, { issues: parsed.error.issues });
    return parsed.data;
  }

  function modelId(req: Request): string {
    const { owner, name } = req.params as { owner: string; name: string };
    if (!ID_PART.test(owner) || !ID_PART.test(name) || owner === ".." || name === "..") {
      throw new HttpError(400, "INVALID_REQUEST_BODY", "A model id is <owner>/<name>, as on Hugging Face.");
    }
    return `${owner}/${name}`;
  }

  const username = (res: Response) => (res.locals.adminSessionRecord as AdminSessionRecord | undefined)?.username ?? null;

  router.get("/retrieval-models", ...middleware, async (_req, res, next) => {
    try {
      const models = await service().list(catalogEntries());
      res.setHeader("Cache-Control", "no-store");
      res.json({ models });
    } catch (error) {
      next(error);
    }
  });

  // Reads the hub only (like a connection test): no action token.
  router.post("/retrieval-models/check", ...middleware, async (req, res, next) => {
    try {
      const input = parse(localModelCheckSchema, req.body, "Send { model, kind } (kind: embedding or rerank).");
      const check = await service().check(input.model, input.kind);
      res.setHeader("Cache-Control", "no-store");
      res.json({ check });
    } catch (error) {
      next(error);
    }
  });

  router.post("/retrieval-models", ...middleware, async (req, res, next) => {
    try {
      const input = parse(localModelAddSchema, req.body, "Send { model, kind } and, for embedding, optionally pooling, queryPrefix, documentPrefix.");
      res.locals.auditDetails = { modelId: input.model, kind: input.kind };
      const model = await service().add(input, username(res));
      res.setHeader("Cache-Control", "no-store");
      res.status(202).json({ model });
    } catch (error) {
      next(error);
    }
  });

  router.post("/retrieval-models/:owner/:name/retry", ...middleware, async (req, res, next) => {
    try {
      const id = modelId(req);
      res.locals.auditDetails = { modelId: id };
      const model = await service().retry(id);
      res.locals.auditDetails = { modelId: id, kind: model.kind };
      res.setHeader("Cache-Control", "no-store");
      res.status(202).json({ model });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/retrieval-models/:owner/:name", ...middleware, async (req, res, next) => {
    try {
      const id = modelId(req);
      res.locals.auditDetails = { modelId: id };
      await service().remove(id);
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });
}
