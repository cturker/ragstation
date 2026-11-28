import { noChatTarget, type ChatConnection, type ChatTarget } from "./chat.js";
import type { ChatService, CollectionRegistry, RequestContext } from "./collections/types.js";
import type { ResolvedConfig } from "./config.js";

/** The connection of a service stored through the chat services API. */
export function chatServiceConnection(service: ChatService): ChatConnection {
  return {
    serviceId: service.id,
    baseUrl: service.baseUrl,
    apiKey: service.apiKey,
    maxParallelRequests: service.maxParallelRequests,
    version: service.updatedAt,
  };
}

/**
 * The chat LLM that answers /query for the request's tenant: its choice (chat settings: a chat service and a
 * model), otherwise none (retrieve-only).
 * A chosen service that no longer exists yields connection: null with a reason, never another service, so
 * questions and document text are never sent somewhere the admin did not choose.
 */
export async function resolveChatTarget(input: {
  registry?: Pick<CollectionRegistry, "getChatSettings" | "getChatService">;
  runtimeConfig: ResolvedConfig;
  context: RequestContext;
}): Promise<ChatTarget> {
  const settings = input.registry ? await input.registry.getChatSettings(input.context) : null;
  if (!settings) {
    return noChatTarget();
  }

  const service = await input.registry!.getChatService(input.context, settings.serviceId);
  if (!service) {
    return {
      source: "tenant",
      serviceId: settings.serviceId,
      model: settings.model,
      connection: null,
      connectionError: `the chosen chat service "${settings.serviceId}" does not exist any more. Choose another one with `
        + "PUT /v1/admin/chat-settings, or reset the choice with DELETE /v1/admin/chat-settings.",
    };
  }
  return { source: "tenant", serviceId: service.id, model: settings.model, connection: chatServiceConnection(service) };
}
