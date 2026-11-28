import type { CollectionRegistry } from "../../src/collections/types.js";

/**
 * Adds a chat service and chooses it with a model for a tenant, as an admin does in the admin panel (Chat services).
 * There is no chat LLM from the config any more: /query answers only with a tenant's choice.
 */
export async function chooseTestChat(
  registry: CollectionRegistry,
  options: { tenantId?: string; model?: string; baseUrl?: string; apiKey?: string; maxParallelRequests?: number; displayName?: string } = {},
) {
  const context = { tenantId: options.tenantId ?? "default", userId: "test", requestId: "test-chat-choice" };
  const service = await registry.createChatService(context, {
    displayName: options.displayName ?? "Test chat",
    baseUrl: options.baseUrl ?? "http://chat.test/v1",
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    maxParallelRequests: options.maxParallelRequests ?? 1,
  });
  await registry.setChatSettings(context, { serviceId: service.id, model: options.model ?? "test-chat-model" });
  return service;
}

/** Adds an embedding service for a tenant (admin panel: Embedding services). */
export async function addTestEmbeddingService(
  registry: CollectionRegistry,
  options: { tenantId?: string; baseUrl?: string; apiKey?: string; maxParallelRequests?: number; displayName?: string } = {},
) {
  const context = { tenantId: options.tenantId ?? "default", userId: "test", requestId: "test-embedding-service" };
  return registry.createEmbeddingService(context, {
    displayName: options.displayName ?? "Test embeddings",
    baseUrl: options.baseUrl ?? "http://embed.test/v1",
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    maxParallelRequests: options.maxParallelRequests ?? 1,
  });
}
