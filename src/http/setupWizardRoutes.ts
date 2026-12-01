import type { RequestHandler, Router } from "express";
import { z } from "zod";
import {
  getSetupWizardState,
  installedVectorStores,
  resolveCollectionDefaults,
  serializeCollectionDefaults,
  type InstalledVectorStore,
  type ResolvedCollectionDefaults,
} from "../collections/defaults.js";
import {
  isServerStateStore,
  SETUP_WIZARD_DONE,
  SETUP_WIZARD_PENDING,
  SETUP_WIZARD_STATE_KEY,
} from "../collections/types.js";
import {
  BUILTIN_EMBEDDING_SERVICE_NAME,
  getBuiltinEmbeddingModelSpec,
  isBuiltinModelCached,
  listEmbeddingModels,
} from "../embeddings/index.js";
import { serviceConnection } from "../embeddings/services.js";
import type { IndexJobRunner } from "../indexing/jobRunner.js";
import type { OperationalLogSink } from "../observability/logger.js";
import { checkChromaHealth } from "../rag.js";
import {
  ensureSampleCollection,
  findSampleSourcePath,
  SAMPLE_COLLECTION_NAME,
  type SampleCollectionResult,
} from "../samples/sampleCollection.js";
import {
  collectionDefaultsBodySchema,
  defaultsAuditDetails,
  parseBody,
  requireCollectionDefaultsStore,
  validateCollectionDefaultsChoice,
  type CollectionDefaultsRouteDeps,
} from "./collectionDefaultsRoutes.js";
import { HttpError } from "./errors.js";
import type { RequestContext } from "./requestContext.js";

/**
 * GET/POST /v1/admin/setup-wizard: the one-time page after the first admin (POST /v1/admin/setup) that asks which
 * installed vector database and which embedding model new collections use by default, and whether to create the
 * sample collection with them. Its state is on the server ("pending" is stored with the first admin), so it shows
 * once, in any browser, and never again once an admin finished it; Settings changes the defaults later.
 */

export type SetupWizardRouteDeps = CollectionDefaultsRouteDeps & {
  jobRunner?: IndexJobRunner;
  logEvent?: OperationalLogSink;
  healthChecks?: CollectionDefaultsRouteDeps["healthChecks"] & {
    checkChromaHealth?: typeof checkChromaHealth;
    listEmbeddingModels?: typeof listEmbeddingModels;
  };
  /** Creates the first-run sample collection (injectable for tests). */
  ensureSampleCollection?: typeof ensureSampleCollection;
};

const setupWizardBodySchema = collectionDefaultsBodySchema.extend({
  /** Default true: create the "Sample documents" collection with the chosen defaults (first start only). */
  createSample: z.boolean().optional(),
}).strict();

export type SetupWizardSampleResult = SampleCollectionResult | { status: "declined" } | { status: "failed"; reason: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function notPending(): HttpError {
  return new HttpError(
    409,
    "SETUP_DONE",
    "The setup wizard is done. Change the defaults for new collections under Settings (PUT /v1/admin/collection-defaults).",
  );
}

export function registerSetupWizardRoutes(
  router: Router,
  deps: SetupWizardRouteDeps,
  options: { middleware: RequestHandler[] },
) {
  const { runtimeConfig } = deps;

  /**
   * Reachability of one installed store (never creates anything). Chroma goes through its injectable health check,
   * given the store (the same seam GET /ready uses); every other store is pinged.
   */
  async function probeVectorStore(store: InstalledVectorStore) {
    const startedAt = Date.now();
    try {
      const resolved = deps.vectorStores?.get(store.id);
      if (resolved && store.kind !== "chroma") {
        const ping = await resolved.ping({ timeoutMs: runtimeConfig.readyTimeoutMs });
        return { ...store, reachable: true, latencyMs: ping.latencyMs, ...(ping.version ? { version: ping.version } : {}) };
      }
      const health = await (deps.healthChecks?.checkChromaHealth ?? checkChromaHealth)(runtimeConfig, resolved ? { store: resolved } : undefined);
      return { ...store, reachable: health.ok, latencyMs: health.latencyMs, ...(health.error ? { error: health.error } : {}) };
    } catch (error) {
      return { ...store, reachable: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) };
    }
  }

  /** The built-in models (size, downloaded or not) and the models every embedding service of the tenant lists. */
  async function listChoosableModels(context: RequestContext) {
    const services = deps.registry
      ? (await deps.registry.listEmbeddingServices(context)).map((service) => ({
        connection: serviceConnection(service),
        name: service.displayName,
      }))
      : [];
    const catalog = await (deps.healthChecks?.listEmbeddingModels ?? listEmbeddingModels)(runtimeConfig, { services });
    const builtin = catalog.providers.builtin.models.map((model) => {
      const spec = getBuiltinEmbeddingModelSpec(model);
      return {
        provider: "builtin" as const,
        model,
        serviceId: null,
        serviceName: BUILTIN_EMBEDDING_SERVICE_NAME,
        dimensions: spec?.dimensions ?? null,
        approxDownloadMb: spec?.approxDownloadMb ?? null,
        downloaded: isBuiltinModelCached(model, runtimeConfig.embedding.cacheDir),
      };
    });
    const offered = catalog.embeddingServices.flatMap((service) => service.models.map((model) => ({
      provider: "openai-compatible" as const,
      model,
      serviceId: service.id,
      serviceName: service.name,
    })));
    return {
      embeddingModels: [...builtin, ...offered],
      embeddingServices: catalog.embeddingServices.map(({ models, ...service }) => ({ ...service, modelCount: models.length })),
    };
  }

  /** Whether finishing the wizard would create the sample collection (first start, documents present). */
  async function sampleWillBeCreated(): Promise<boolean> {
    if (!runtimeConfig.sampleCollectionEnabled || !deps.registry || !deps.jobRunner) return false;
    if ((await deps.registry.countAllCollections()) > 0) return false;
    return findSampleSourcePath(runtimeConfig.projectRoot) !== null;
  }

  async function createSample(
    context: RequestContext,
    defaults: ResolvedCollectionDefaults,
    wanted: boolean,
  ): Promise<SetupWizardSampleResult> {
    if (!wanted) return { status: "declined" };
    if (!deps.registry || !deps.jobRunner) return { status: "disabled" };
    try {
      return await (deps.ensureSampleCollection ?? ensureSampleCollection)({
        registry: deps.registry,
        jobRunner: deps.jobRunner,
        runtimeConfig,
        logEvent: deps.logEvent,
        checkEmbedding: deps.healthChecks?.checkEmbeddingTarget,
        defaults: { embedding: defaults.embedding, vectorStoreId: defaults.vectorStoreId },
        vectorStores: deps.vectorStores,
        context,
      });
    } catch (error) {
      // The defaults are saved and the wizard is done either way; the admin can still create collections.
      return { status: "failed", reason: errorMessage(error) };
    }
  }

  router.get("/setup-wizard", ...options.middleware, async (_req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const stores = installedVectorStores(deps.vectorStores);
      const [state, vectorStores, models, defaults, willCreate] = await Promise.all([
        getSetupWizardState(deps.registry),
        Promise.all(stores.map(probeVectorStore)),
        listChoosableModels(context),
        resolveCollectionDefaults(deps.registry, context, stores),
        sampleWillBeCreated(),
      ]);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        required: state === SETUP_WIZARD_PENDING,
        vectorStores,
        ...models,
        defaults: serializeCollectionDefaults(defaults),
        sample: { name: SAMPLE_COLLECTION_NAME, willCreate },
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/setup-wizard", ...options.middleware, async (req, res, next) => {
    try {
      const defaultsStore = requireCollectionDefaultsStore(deps.registry);
      if (!isServerStateStore(deps.registry)) throw new HttpError(500, "INTERNAL_ERROR", "Server state is not available.");
      const stateStore = deps.registry;
      const body = parseBody(
        setupWizardBodySchema,
        req.body,
        "Send { vectorStoreId, embedding: { provider, model, serviceId? }, createSample? }.",
      );
      if ((await getSetupWizardState(deps.registry)) !== SETUP_WIZARD_PENDING) throw notPending();

      const context = res.locals.requestContext as RequestContext;
      const input = await validateCollectionDefaultsChoice(deps, context, body);
      // One step from "pending" to "done": of two requests at once, only one gets here (the other: 409).
      if (!(await stateStore.setServerState(SETUP_WIZARD_STATE_KEY, SETUP_WIZARD_DONE, context.userId, SETUP_WIZARD_PENDING))) {
        throw notPending();
      }
      await defaultsStore.setCollectionDefaults(context, input);
      const defaults = await resolveCollectionDefaults(deps.registry, context, installedVectorStores(deps.vectorStores));
      const sample = await createSample(context, defaults, body.createSample !== false);

      res.locals.auditDetails = { ...defaultsAuditDetails(input), sample: sample.status };
      res.json({ required: false, defaults: serializeCollectionDefaults(defaults), sample });
    } catch (error) {
      next(error);
    }
  });
}
