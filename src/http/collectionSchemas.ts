import { z } from "zod";
import { MAX_RETRIEVAL_K } from "../config.js";
import { EMBEDDING_PROVIDERS } from "../embeddings/models.js";
import { MAX_SYSTEM_PROMPT_CHARS } from "../systemPrompts.js";

/** A collection's own system prompt (its chatbot's character); the retrieved context is always added by the server. */
const systemPromptSchema = z.string().trim().min(1).max(MAX_SYSTEM_PROMPT_CHARS);

export const collectionCreateSchema = z.object({
  displayName: z.string().trim().min(1),
  description: z.string().optional(),
  distanceMetric: z.enum(["l2", "cosine", "ip"]).optional(),
  chunkSize: z.number().int().positive().optional(),
  chunkOverlap: z.number().int().nonnegative().optional(),
  retrievalK: z.number().int().positive().max(MAX_RETRIEVAL_K).optional(),
  retrievalDistanceThreshold: z.number().nonnegative().optional(),
  embeddingProvider: z.enum(EMBEDDING_PROVIDERS).optional(),
  embeddingModel: z.string().trim().min(1).optional(),
  /** openai-compatible only: the id of an embedding service (admin panel: Embedding services). */
  embeddingServiceId: z.string().trim().min(1).optional(),
  systemPrompt: systemPromptSchema.optional(),
}).strict();

export const collectionUpdateSchema = z.object({
  displayName: z.string().trim().min(1).optional(),
  description: z.string().nullable().optional(),
  distanceMetric: z.enum(["l2", "cosine", "ip"]).optional(),
  chunkSize: z.number().int().positive().optional(),
  chunkOverlap: z.number().int().nonnegative().optional(),
  retrievalK: z.number().int().positive().max(MAX_RETRIEVAL_K).optional(),
  retrievalDistanceThreshold: z.number().nonnegative().optional(),
  embeddingProvider: z.enum(EMBEDDING_PROVIDERS).optional(),
  embeddingModel: z.string().trim().min(1).optional(),
  embeddingServiceId: z.string().trim().min(1).optional(),
  /** null: back to the default (the tenant's, else the built-in prompt). */
  systemPrompt: systemPromptSchema.nullable().optional(),
}).strict();
