import type { RequestHandler, Router } from "express";
import { z } from "zod";
import {
  installedVectorStores,
  resolveCollectionDefaults,
  serializeCollectionDefaults,
  type InstalledVectorStore,
} from "../collections/defaults.js";
import {
  isCollectionDefaultsStore,
  type CollectionDefaultsInput,
  type CollectionDefaultsStore,
  type CollectionRegistry,
} from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { EMBEDDING_PROVIDERS, type checkEmbeddingTarget, type EmbeddingProvider } from "../embeddings/index.js";
import { resolveEmbeddingTarget } from "../embeddings/services.js";
import type { VectorStoreResolver } from "../vectorstores/types.js";
import { HttpError } from "./errors.js";
import { assertEmbeddingAvailable } from "./modelAvailability.js";
import type { RequestContext } from "./requestContext.js";

/**
 * GET/PUT /v1/admin/collection-defaults: what a new collection uses when the request names none, the vector
 * database and the embedding (admin panel: Settings, and the setup wizard). Everyone signed in reads them, admins
 * change them (manageSettings, action token). A collection can still pick any other installed database or model.
 */

export type CollectionDefaultsRouteDeps = {
  registry?: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  vectorStores?: VectorStoreResolver;
  healthChecks?: { checkEmbeddingTarget?: typeof checkEmbeddingTarget };
  /**
   * The admin router's rule for an embedding's service, the one a collection create uses: a given id must exist
   * for the tenant (and only goes with openai-compatible); none picks the default service.
   */
  chooseEmbeddingService: (
    context: RequestContext,
    provider: EmbeddingProvider,
    requested: string | null | undefined,
    mode: "create",
  ) => Promise<string | null | undefined>;
};

const embeddingChoiceSchema = z.object({
  provider: z.enum(EMBEDDING_PROVIDERS),
  model: z.string().trim().min(1).max(200),
  /** openai-compatible: an embedding service id; left out, the tenant's default service. */
  serviceId: z.string().trim().min(1).max(200).nullable().optional(),
}).strict();

export const collectionDefaultsBodySchema = z.object({
  vectorStoreId: z.string().trim().min(1).max(64),
  embedding: embeddingChoiceSchema,
}).strict();

export type CollectionDefaultsBody = z.infer<typeof collectionDefaultsBodySchema>;

export function parseBody<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, body: unknown, message: string): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new HttpError(400, "INVALID_REQUEST_BODY", message, { issues: parsed.error.issues });
  }
  return parsed.data;
}

export function requireCollectionDefaultsStore(registry: unknown): CollectionDefaultsStore {
  if (!isCollectionDefaultsStore(registry)) {
    throw new HttpError(500, "INTERNAL_ERROR", "Collection defaults are not available.");
  }
  return registry;
}

/** 422 VECTOR_STORE_NOT_INSTALLED unless the store is one of this server's. */
export function assertVectorStoreInstalled(stores: InstalledVectorStore[], vectorStoreId: string): void {
  if (stores.some((store) => store.id === vectorStoreId)) return;
  const installed = stores.map((store) => store.id);
  throw new HttpError(
    422,
    "VECTOR_STORE_NOT_INSTALLED",
    `The vector database "${vectorStoreId}" is not installed on this server (installed: ${installed.join(", ")}).`,
    {
      vectorStoreId,
      installed,
      recommendedActions: [
        "Pick one of the installed vector databases. Another one is installed on the server machine, not in the admin panel.",
      ],
    },
  );
}

/**
 * Checks a defaults choice like a collection create would: the vector database must be installed, the embedding
 * service (openai-compatible) must exist and the model must be available (free checks, never an embedding).
 */
export async function validateCollectionDefaultsChoice(
  deps: CollectionDefaultsRouteDeps,
  context: RequestContext,
  body: CollectionDefaultsBody,
): Promise<CollectionDefaultsInput> {
  assertVectorStoreInstalled(installedVectorStores(deps.vectorStores), body.vectorStoreId);
  const { provider, model } = body.embedding;
  const serviceId = (await deps.chooseEmbeddingService(context, provider, body.embedding.serviceId, "create")) ?? null;
  await assertEmbeddingAvailable({
    runtimeConfig: deps.runtimeConfig,
    target: await resolveEmbeddingTarget({
      registry: deps.registry,
      runtimeConfig: deps.runtimeConfig,
      context,
      target: { provider, model, serviceId },
    }),
    action: "The defaults cannot be saved.",
    check: deps.healthChecks?.checkEmbeddingTarget,
  });
  return { vectorStoreId: body.vectorStoreId, embeddingProvider: provider, embeddingModel: model, embeddingServiceId: serviceId };
}

/** What the audit log records about a defaults change (ids and names only). */
export function defaultsAuditDetails(input: CollectionDefaultsInput): Record<string, unknown> {
  return {
    vectorStoreId: input.vectorStoreId,
    embeddingProvider: input.embeddingProvider,
    embeddingModel: input.embeddingModel,
    ...(input.embeddingServiceId ? { embeddingServiceId: input.embeddingServiceId } : {}),
  };
}

export function registerCollectionDefaultsRoutes(
  router: Router,
  deps: CollectionDefaultsRouteDeps,
  options: { middleware: RequestHandler[] },
) {
  async function describe(context: RequestContext) {
    const vectorStores = installedVectorStores(deps.vectorStores);
    const defaults = await resolveCollectionDefaults(deps.registry, context, vectorStores);
    return { defaults: serializeCollectionDefaults(defaults), vectorStores };
  }

  router.get("/collection-defaults", ...options.middleware, async (_req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      res.setHeader("Cache-Control", "no-store");
      res.json(await describe(context));
    } catch (error) {
      next(error);
    }
  });

  router.put("/collection-defaults", ...options.middleware, async (req, res, next) => {
    try {
      const store = requireCollectionDefaultsStore(deps.registry);
      const body = parseBody(
        collectionDefaultsBodySchema,
        req.body,
        "Send { vectorStoreId, embedding: { provider, model, serviceId? } }.",
      );
      const context = res.locals.requestContext as RequestContext;
      const input = await validateCollectionDefaultsChoice(deps, context, body);
      await store.setCollectionDefaults(context, input);
      res.locals.auditDetails = defaultsAuditDetails(input);
      res.json(await describe(context));
    } catch (error) {
      next(error);
    }
  });
}
