import type { InstallableVectorStoreKind } from "../vectorstores/settings.js";

/**
 * Installations: an admin chooses databases and models on the setup page (or later in Settings) and this server installs
 * exactly those. The shapes GET/POST /v1/admin/installations use.
 */

export type InstallationItemKind = "vector-store" | "ollama" | "embedding-model" | "chat-model";
export type InstallationItemStatus = "waiting" | "downloading" | "starting" | "ready" | "failed";

export type InstallationErrorCode = "tls_inspection" | "no_space" | "network" | "timeout" | "installer" | "failed";
export type InstallationError = { code: InstallationErrorCode; message: string; hint?: string };

export type InstallationItem = {
  /** "store:qdrant", "ollama", "embedding:<provider>:<model>" or "chat:<model>". */
  id: string;
  kind: InstallationItemKind;
  label: string;
  status: InstallationItemStatus;
  percent: number | null;
  doneBytes?: number;
  totalBytes?: number;
  error?: InstallationError;
};

/** The setup page's answers, kept with the installation so that a reloaded page can finish with them. */
export type InstallationChoices = {
  vectorStoreId: string;
  /** `serviceId`: a model of an embedding service that exists already (nothing to install). */
  embedding: { provider: "builtin" | "ollama" | "openai-compatible"; model: string; serviceId?: string | null };
  chat: { model: string } | null;
  createSample: boolean;
};

export type Installation = {
  id: string;
  status: "running" | "succeeded" | "failed";
  startedAt: string;
  finishedAt: string | null;
  choices: InstallationChoices | null;
  items: InstallationItem[];
};

/** Where an Ollama to use runs: the `ollama` container of docker-compose.yml, or this computer. */
export type OllamaPlace = "docker" | "host";

export type InstallationRequest = {
  vectorStores: InstallableVectorStoreKind[];
  embeddingModels: Array<{ provider: "builtin" | "ollama"; model: string }>;
  chatModels: string[];
  ollama?: OllamaPlace;
  choices?: InstallationChoices;
};
