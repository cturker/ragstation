import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/**
 * The embedding model catalog, catalog/embedding-models.json: the models install.sh offers and the facts the setup
 * page shows about them (download size, vector length, longest input, Turkish support, recommended prompts). One
 * file for both readers; it is read from the project root (the repository, /app in the image).
 */

/** Relative to the project root. */
export const EMBEDDING_CATALOG_PATH = path.join("catalog", "embedding-models.json");

/** focused: built for Turkish; supported: a multilingual model that covers it; no: an English model. */
export const CATALOG_TURKISH_RATINGS = ["focused", "supported", "no"] as const;
export type CatalogTurkishRating = (typeof CATALOG_TURKISH_RATINGS)[number];

/** install.sh reads these values with sed, so they hold no double quote, backslash or line break. */
const installerText = z.string().regex(/^[^"\\\r\n]*$/, "no double quote, backslash or line break (install.sh reads it without a JSON parser)");

const catalogModelSchema = z.object({
  /** The short name install.sh --models accepts. */
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
  /** builtin: runs inside the backend; ollama: pulled into an Ollama with `ollama pull <model>`. */
  provider: z.enum(["builtin", "ollama"]),
  model: installerText.min(1).max(200),
  label: installerText.min(1).max(100),
  downloadMb: z.number().int().positive(),
  /** The longest input, in tokens. */
  contextTokens: z.number().int().positive(),
  /** Vector length; left out when not known. */
  dimensions: z.number().int().positive().optional(),
  languages: z.string().min(1),
  turkish: z.enum(CATALOG_TURKISH_RATINGS),
  license: z.string().min(1),
  note: installerText,
  /** The text the model card recommends before a question / a document ("" = none). */
  queryPrefix: z.string().optional(),
  documentPrefix: z.string().optional(),
}).strict();

export type EmbeddingCatalogModel = z.infer<typeof catalogModelSchema>;

const catalogSchema = z.object({
  description: z.string(),
  models: z.array(catalogModelSchema).min(1),
}).strict().superRefine((catalog, ctx) => {
  const seen = new Set<string>();
  catalog.models.forEach((model, index) => {
    for (const key of [`id ${model.id}`, `model ${model.provider} ${model.model.toLowerCase()}`]) {
      if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["models", index], message: `Listed twice: ${key}.` });
      seen.add(key);
    }
  });
});

/** Parses and validates the catalog file's text; throws with the reasons when it is not valid. */
export function parseEmbeddingCatalog(text: string): EmbeddingCatalogModel[] {
  const parsed = catalogSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    const reasons = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    throw new Error(`Invalid embedding model catalog: ${reasons.join("; ")}`);
  }
  return parsed.data.models;
}

const loaded = new Map<string, Promise<EmbeddingCatalogModel[]>>();

/**
 * The catalog's models, in the file's order. Read once per file and kept (the file ships with the server); a read
 * that failed is tried again on the next call. Rejects when the file is missing or not valid.
 */
export function loadEmbeddingCatalog(projectRoot: string): Promise<EmbeddingCatalogModel[]> {
  const file = path.resolve(projectRoot, EMBEDDING_CATALOG_PATH);
  let models = loaded.get(file);
  if (!models) {
    models = readFile(file, "utf8").then(parseEmbeddingCatalog);
    loaded.set(file, models);
    models.catch(() => { loaded.delete(file); });
  }
  return models;
}

export function clearEmbeddingCatalogCache(): void {
  loaded.clear();
}
