import type { Request, RequestHandler, Response, Router } from "express";
import { isChatTargetReady } from "../chat.js";
import { resolveChatTarget } from "../chatServices.js";
import type { CollectionRegistry, RagCollection } from "../collections/types.js";
import type { ResolvedConfig } from "../config.js";
import { buildCollectionSnippets, type SnippetMode } from "../snippets/collectionSnippets.js";
import { hasAdminCapability, type AdminRole } from "./adminAuth.js";
import { HttpError } from "./errors.js";
import type { RequestContext } from "./requestContext.js";

/**
 * GET /v1/admin/collections/:collectionId/snippets: code that asks the collection through /v1/rag (HTML chatbot,
 * JavaScript, curl, Python), filled in with the server's address, the collection and, with ?accessKeyId, one of its
 * access keys. Generated here so the admin panel and any other client show the same thing.
 */

export type SnippetWarning = { code: string; message: string };

export type SnippetRouteDeps = {
  registry: CollectionRegistry;
  runtimeConfig: ResolvedConfig;
  requireVisibleCollection: (context: RequestContext, collectionId: string) => Promise<RagCollection>;
};

/** The address clients use: the configured public address, else the one this request was sent to. */
export function clientBaseUrl(req: Request, runtimeConfig: ResolvedConfig): { baseUrl: string; source: "setting" | "request" } {
  if (runtimeConfig.publicBaseUrl) return { baseUrl: runtimeConfig.publicBaseUrl, source: "setting" };
  return { baseUrl: `${req.protocol}://${req.get("host") ?? `localhost:${runtimeConfig.port}`}`, source: "request" };
}

export function registerSnippetRoutes(
  router: Router,
  deps: SnippetRouteDeps,
  options: { middleware: RequestHandler[]; adminAuthEnabled: () => boolean },
) {
  /** Whether the caller may see access keys (admins; everyone while admin auth is off). */
  function canSeeKeys(res: Response): boolean {
    if (!options.adminAuthEnabled()) return true;
    const role = (res.locals.adminSession as { role?: AdminRole } | undefined)?.role;
    return role !== undefined && hasAdminCapability(role, "manageAccessKeys");
  }

  router.get("/collections/:collectionId/snippets", ...options.middleware, async (req, res, next) => {
    try {
      const context = res.locals.requestContext as RequestContext;
      const collection = await deps.requireVisibleCollection(context, req.params.collectionId as string);
      res.setHeader("Cache-Control", "no-store");

      const accessKeyId = typeof req.query.accessKeyId === "string" && req.query.accessKeyId.trim()
        ? req.query.accessKeyId.trim()
        : null;
      let accessKey = null;
      if (accessKeyId) {
        if (!canSeeKeys(res)) {
          throw new HttpError(403, "FORBIDDEN", "Only admins may see access keys (manageAccessKeys).");
        }
        accessKey = await deps.registry.getAccessKey(context, accessKeyId);
        if (!accessKey || accessKey.collectionId !== collection.id) {
          throw new HttpError(404, "ACCESS_KEY_NOT_FOUND", `Access key not found for this collection: ${accessKeyId}`, { keyId: accessKeyId });
        }
      }

      // The same test /query uses, so a generated chatbot never calls /query when it would answer 503.
      const chatTarget = await resolveChatTarget({ registry: deps.registry, runtimeConfig: deps.runtimeConfig, context });
      const mode: SnippetMode = isChatTargetReady(chatTarget) ? "query" : "retrieve";
      const { baseUrl, source } = clientBaseUrl(req, deps.runtimeConfig);

      const warnings: SnippetWarning[] = [];
      if (!collection.activePhysicalCollection) {
        warnings.push({ code: "COLLECTION_NOT_INDEXED", message: "The collection has no index yet: upload documents and re-index it before the code can find anything." });
      }
      if (mode === "retrieve") {
        warnings.push({ code: "CHAT_NOT_CONFIGURED", message: "No chat LLM is chosen, so the code returns the matching passages (retrieve) instead of a written answer. Choose one in Chat services to get answers (query)." });
      }
      if (!accessKey) {
        warnings.push({ code: "ACCESS_KEY_NOT_SELECTED", message: "No access key is filled in: replace YOUR_ACCESS_KEY, or choose a key." });
      } else if (accessKey.allowedOrigins.length === 0) {
        warnings.push({ code: "ACCESS_KEY_NO_ORIGINS", message: "No website may use this key yet, so the HTML chatbot and the JavaScript only work on this server's own pages. Add the website that will use them to the key." });
      }
      if (!deps.runtimeConfig.requireAccessKey) {
        warnings.push({ code: "ACCESS_KEY_NOT_REQUIRED", message: "This server also answers /v1/rag without a key (ragApi.requireAccessKey is off). Turn it on (with admin auth) before you publish a collection on the internet." });
      }
      if (source === "request") {
        warnings.push({ code: "BASE_URL_FROM_REQUEST", message: `The address ${baseUrl} is the one this request used. If apps reach the server at another address (a proxy, a domain), set RAG_PUBLIC_BASE_URL.` });
      }

      res.json({
        baseUrl,
        baseUrlSource: source,
        collection: { id: collection.id, displayName: collection.displayName },
        mode,
        accessKey: accessKey ? { id: accessKey.id, name: accessKey.name, allowedOrigins: accessKey.allowedOrigins } : null,
        requireAccessKey: deps.runtimeConfig.requireAccessKey,
        warnings,
        snippets: buildCollectionSnippets({
          baseUrl,
          collectionId: collection.id,
          displayName: collection.displayName,
          mode,
          accessKey: accessKey?.key ?? null,
        }),
      });
    } catch (error) {
      next(error);
    }
  });
}
