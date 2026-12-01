import type { RequestHandler, Router } from "express";
import { z } from "zod";
import {
  FALLBACK_EMBEDDING_DEFAULT,
  getSetupWizardState,
  installedVectorStores,
  resolveCollectionDefaults,
  serializeCollectionDefaults,
  type EmbeddingDefault,
  type InstalledVectorStore,
  type ResolvedCollectionDefaults,
} from "../collections/defaults.js";
import { loadChatCatalog } from "../chatCatalog.js";
import {
  isServerStateStore,
  SETUP_WIZARD_DONE,
  SETUP_WIZARD_PENDING,
  SETUP_WIZARD_STATE_KEY,
  type ChatService,
  type EmbeddingService,
} from "../collections/types.js";
import { loadEmbeddingCatalog, type EmbeddingCatalogModel } from "../embeddings/catalog.js";
import {
  BUILTIN_EMBEDDING_SERVICE_NAME,
  getBuiltinEmbeddingModelSpec,
  isBuiltinModelCached,
  listEmbeddingModels,
} from "../embeddings/index.js";
import {
  findServiceByBaseUrl,
  listOllamaModels,
  OLLAMA_LIST_TIMEOUT_MS,
  OLLAMA_SERVICE_NAME,
  ollamaEndpoints,
  ollamaModelKey,
  type OllamaModelList,
} from "../embeddings/ollama.js";
import { serviceConnection } from "../embeddings/services.js";
import type { IndexJobRunner } from "../indexing/jobRunner.js";
import { withoutModelsOfKind, type ModelKindResolver } from "../modelKinds.js";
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
 * installed vector database and which embedding model new collections use by default, optionally which chat model
 * of the server's Ollama writes the answers of Query, and whether to create the sample collection with them. Its state is on the server ("pending" is stored with the first admin), so it shows
 * once, in any browser, and never again once an admin finished it; Settings changes the defaults later.
 */

export type SetupWizardRouteDeps = CollectionDefaultsRouteDeps & {
  jobRunner?: IndexJobRunner;
  logEvent?: OperationalLogSink;
  healthChecks?: CollectionDefaultsRouteDeps["healthChecks"] & {
    checkChromaHealth?: typeof checkChromaHealth;
    listEmbeddingModels?: typeof listEmbeddingModels;
  };
  /** What a model can do (chat, embedding); without it every listed model is offered. */
  modelKinds?: ModelKindResolver;
  /**
   * The Ollama of RAG_OLLAMA_URL as the tenant's chat service (the chat routes'): `checkOllamaModel` applies the
   * rules of PUT /v1/admin/chat-settings and stores nothing, `chooseOllamaModel` creates the service when the tenant
   * has none (named "Ollama", never a second one) and saves the choice.
   */
  chat?: {
    findOllamaService(context: RequestContext): Promise<ChatService | null>;
    checkOllamaModel(context: RequestContext, model: string): Promise<string[]>;
    chooseOllamaModel(context: RequestContext, model: string): Promise<{ serviceId: string; serviceName: string; model: string }>;
  };
  /** Creates the first-run sample collection (injectable for tests). */
  ensureSampleCollection?: typeof ensureSampleCollection;
};

const setupWizardBodySchema = collectionDefaultsBodySchema.extend({
  /** Default true: create the "Sample documents" collection with the chosen defaults (first start only). */
  createSample: z.boolean().optional(),
  /**
   * The chat model that writes the answers of Query: a model of the Ollama of RAG_OLLAMA_URL, as GET lists it under
   * chatModels. Absent or null: no answers (search only); a chat service can be added later.
   */
  chat: z.object({
    model: z.string().trim().min(1).max(200),
    source: z.literal("ollama"),
  }).strict().nullable().optional(),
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

  /** The model catalog's entries; none (and why) when the file cannot be read: the page works without it. */
  async function readModelCatalog(): Promise<{ models: EmbeddingCatalogModel[]; error?: string }> {
    try {
      return { models: await loadEmbeddingCatalog(runtimeConfig.projectRoot) };
    } catch (error) {
      return { models: [], error: errorMessage(error) };
    }
  }

  /**
   * The Ollama of RAG_OLLAMA_URL: the catalog's Ollama models, each pulled (`installed`) or not (with its pull
   * command, never a default). An Ollama that does not answer is a note, never an error. `serviceId` is the tenant's
   * embedding service at that address, or null: POST then creates it.
   */
  async function describeOllama(
    stored: EmbeddingService[],
    catalog: { models: EmbeddingCatalogModel[]; error?: string },
    listing: OllamaModelList | null,
  ) {
    if (!runtimeConfig.ollamaUrl || !listing) return { ollama: { configured: false as const }, models: [] };
    const { rootUrl, baseUrl } = ollamaEndpoints(runtimeConfig.ollamaUrl);
    const service = findServiceByBaseUrl(stored, baseUrl);
    const state = { configured: true as const, baseUrl, serviceId: service?.id ?? null, reachable: listing.reachable };
    if (!listing.reachable) {
      const note = `Ollama at ${rootUrl} does not answer (${listing.error ?? "no answer"}), so its models are not listed. `
        + "Start it and open this page again, or finish with the built-in model and change the default under Settings later.";
      return { ollama: { ...state, note }, models: [] };
    }
    const pulled = new Set(listing.models.map(ollamaModelKey));
    const models = catalog.models.filter((entry) => entry.provider === "ollama").map((entry) => {
      const installed = pulled.has(ollamaModelKey(entry.model));
      return {
        provider: "openai-compatible" as const,
        model: entry.model,
        serviceId: service?.id ?? null,
        serviceName: service?.displayName ?? OLLAMA_SERVICE_NAME,
        source: "ollama" as const,
        label: entry.label,
        downloadMb: entry.downloadMb,
        dimensions: entry.dimensions ?? null,
        contextTokens: entry.contextTokens,
        turkish: entry.turkish,
        installed,
        ...(installed ? {} : { pullCommand: `ollama pull ${entry.model}` }),
      };
    });
    const note = catalog.error
      ? `The model catalog could not be read (${catalog.error}), so the models of Ollama at ${rootUrl} are not listed.`
      : models.some((model) => model.installed)
        ? undefined
        : `Ollama at ${rootUrl} has none of the catalog's embedding models yet. Pull one on the server, then open this page again.`;
    return { ollama: { ...state, ...(note ? { note } : {}) }, models };
  }

  /**
   * What the "Answers" step offers: the chat catalog's models, each pulled into the Ollama of RAG_OLLAMA_URL
   * (`installed`) or not (with its pull command), and the other pulled models Ollama itself calls chat models.
   * Installed ones first. Empty without RAG_OLLAMA_URL; an Ollama that does not answer has nothing installed.
   * `serviceId` is the tenant's chat service at that address, or null: POST then creates it.
   */
  async function describeChatModels(context: RequestContext, listing: OllamaModelList | null) {
    if (!runtimeConfig.ollamaUrl || !listing) return [];
    const [catalog, service] = await Promise.all([
      loadChatCatalog(runtimeConfig.projectRoot).catch(() => []),
      deps.chat?.findOllamaService(context) ?? null,
    ]);
    const serviceId = service?.id ?? null;
    const pulled = new Set(listing.models.map(ollamaModelKey));
    const listed = catalog.map((entry) => {
      const installed = pulled.has(ollamaModelKey(entry.model));
      return {
        model: entry.model,
        label: entry.label,
        downloadMb: entry.downloadMb,
        note: entry.note,
        source: "ollama" as const,
        serviceId,
        installed,
        ...(installed ? {} : { pullCommand: `ollama pull ${entry.model}` }),
      };
    });
    // Pulled models outside the catalog: only those Ollama itself calls chat-only (POST /api/show).
    const inCatalog = new Set(catalog.map((entry) => ollamaModelKey(entry.model)));
    const others = listing.models.filter((model) => !inCatalog.has(ollamaModelKey(model)));
    const kinds = deps.modelKinds && others.length > 0
      ? await deps.modelKinds({ baseUrl: ollamaEndpoints(runtimeConfig.ollamaUrl).baseUrl, cacheKey: `ollama|${serviceId ?? ""}` }, others)
      : new Map<string, string>();
    const extra = others.filter((model) => kinds.get(model) === "chat")
      .map((model) => ({ model, label: model, source: "ollama" as const, serviceId, installed: true }));
    return [...listed.filter((model) => model.installed), ...extra, ...listed.filter((model) => !model.installed)];
  }

  /**
   * What the model step offers: the built-in models (size, downloaded or not), the pulled Ollama models of the
   * catalog, the models every embedding service of the tenant lists, and last the catalog's Ollama models that are
   * not pulled yet. `installed`: the model is on this machine already (built-in: its files are in the model cache;
   * Ollama: pulled), so choosing it downloads nothing.
   */
  async function listChoosableModels(context: RequestContext) {
    const stored = deps.registry ? await deps.registry.listEmbeddingServices(context) : [];
    const services = stored.map((service) => ({ connection: serviceConnection(service), name: service.displayName }));
    const facts = await readModelCatalog();
    // Asked once: the embedding step and the "Answers" step list the models of the same Ollama.
    const listing = runtimeConfig.ollamaUrl
      ? listOllamaModels(runtimeConfig.ollamaUrl, { timeoutMs: Math.min(runtimeConfig.readyTimeoutMs, OLLAMA_LIST_TIMEOUT_MS) })
      : Promise.resolve(null);
    const [catalog, ollama, chatModels] = await Promise.all([
      (deps.healthChecks?.listEmbeddingModels ?? listEmbeddingModels)(runtimeConfig, { services }),
      listing.then((models) => describeOllama(stored, facts, models)),
      listing.then((models) => describeChatModels(context, models)),
    ]);
    const builtin = catalog.providers.builtin.models.map((model) => {
      const spec = getBuiltinEmbeddingModelSpec(model);
      const entry = facts.models.find((item) => item.provider === "builtin" && item.model === model);
      const downloaded = isBuiltinModelCached(model, runtimeConfig.embedding.cacheDir);
      return {
        provider: "builtin" as const,
        model,
        serviceId: null,
        serviceName: BUILTIN_EMBEDDING_SERVICE_NAME,
        source: "builtin" as const,
        dimensions: spec?.dimensions ?? null,
        approxDownloadMb: spec?.approxDownloadMb ?? null,
        downloaded,
        installed: downloaded,
        ...(entry ? { label: entry.label, contextTokens: entry.contextTokens, turkish: entry.turkish } : {}),
      };
    });
    // A pulled catalog model is listed once: as the Ollama entry, not again among its service's models.
    const listedAsOllama = new Set(ollama.models
      .filter((model) => model.installed && model.serviceId)
      .map((model) => `${model.serviceId}|${ollamaModelKey(model.model)}`));
    // A chat-only model cannot make vectors: it is not offered as embedding model.
    const embeddingOnly = await Promise.all(catalog.embeddingServices.map(async (service) => {
      const connection = services.find((item) => item.connection.serviceId === service.id)?.connection;
      if (!deps.modelKinds || !connection) return service;
      const kindService = { baseUrl: connection.baseUrl, cacheKey: `${connection.serviceId}|${connection.version}` };
      return { ...service, models: await withoutModelsOfKind(deps.modelKinds, kindService, service.models, "chat") };
    }));
    const offered = embeddingOnly.flatMap((service) => service.models
      .filter((model) => !listedAsOllama.has(`${service.id}|${ollamaModelKey(model)}`))
      .map((model) => ({
        provider: "openai-compatible" as const,
        model,
        serviceId: service.id,
        serviceName: service.name,
        source: "service" as const,
      })));
    return {
      embeddingModels: [
        ...builtin,
        ...ollama.models.filter((model) => model.installed),
        ...offered,
        ...ollama.models.filter((model) => !model.installed),
      ],
      embeddingServices: catalog.embeddingServices.map(({ models, ...service }) => ({ ...service, modelCount: models.length })),
      ollama: ollama.ollama,
      chatModels,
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
      const [state, vectorStores, models, willCreate] = await Promise.all([
        getSetupWizardState(deps.registry),
        Promise.all(stores.map(probeVectorStore)),
        listChoosableModels(context),
        sampleWillBeCreated(),
      ]);
      // Nothing chosen yet: the first installed model of the list (the built-in one first, then Ollama's), so the
      // page never proposes a download while a model is there; the built-in model when nothing is installed.
      const defaults = await resolveCollectionDefaults(deps.registry, context, stores, async (): Promise<EmbeddingDefault> => {
        const installed = models.embeddingModels.find((model) => "installed" in model && model.installed);
        return installed
          ? { provider: installed.provider, model: installed.model, serviceId: installed.serviceId }
          : { ...FALLBACK_EMBEDDING_DEFAULT };
      });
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
        "Send { vectorStoreId, embedding: { provider, model, serviceId?, source? }, chat?: { model, source: \"ollama\" } | null, createSample? }.",
      );
      if ((await getSetupWizardState(deps.registry)) !== SETUP_WIZARD_PENDING) throw notPending();
      const context = res.locals.requestContext as RequestContext;
      // The chat model first: this check stores nothing, so a refused one leaves no embedding service behind.
      if (body.chat && !deps.chat) throw new HttpError(500, "INTERNAL_ERROR", "Chat settings are not available.");
      const chatWarnings = body.chat ? await deps.chat!.checkOllamaModel(context, body.chat.model) : [];
      const input = await validateCollectionDefaultsChoice(deps, context, body);
      // One step from "pending" to "done": of two requests at once, only one gets here (the other: 409).
      if (!(await stateStore.setServerState(SETUP_WIZARD_STATE_KEY, SETUP_WIZARD_DONE, context.userId, SETUP_WIZARD_PENDING))) {
        throw notPending();
      }
      await defaultsStore.setCollectionDefaults(context, input);
      const defaults = await resolveCollectionDefaults(deps.registry, context, installedVectorStores(deps.vectorStores));
      // Absent or null: search only (no chat service is created, an earlier choice is not touched).
      const chat = body.chat
        ? { ...await deps.chat!.chooseOllamaModel(context, body.chat.model), warnings: chatWarnings }
        : null;
      const sample = await createSample(context, defaults, body.createSample !== false);
      res.locals.auditDetails = {
        ...defaultsAuditDetails(input),
        sample: sample.status,
        ...(chat ? { chatServiceId: chat.serviceId, chatModel: chat.model } : {}),
      };
      res.json({ required: false, defaults: serializeCollectionDefaults(defaults), chat, sample });
    } catch (error) {
      next(error);
    }
  });
}
