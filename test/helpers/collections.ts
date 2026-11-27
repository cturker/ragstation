import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config, type ResolvedConfig } from "../../src/config.js";
import { collectionFolder } from "../../src/documents/collectionFiles.js";

/**
 * A runtime config whose project root, uploads folder and registry live in a fresh temp folder, so a test that
 * writes or deletes collection documents never touches the repo's data/ folder. Call cleanup() when done.
 */
export async function makeTestRuntimeConfig(overrides: Partial<ResolvedConfig> = {}): Promise<{
  runtimeConfig: ResolvedConfig;
  projectRoot: string;
  cleanup: () => Promise<void>;
}> {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rag-test-"));
  const runtimeConfig: ResolvedConfig = {
    ...config,
    projectRoot,
    uploadsDir: path.join(projectRoot, "data", "collections"),
    registryPath: path.join(projectRoot, "data", "registry.sqlite"),
    ...overrides,
  };
  return {
    runtimeConfig,
    projectRoot,
    cleanup: () => fs.rm(projectRoot, { recursive: true, force: true }),
  };
}

/** Writes documents into a collection's folder, as an upload would. Returns the folder. */
export async function writeCollectionFiles(
  runtimeConfig: { uploadsDir: string },
  collectionId: string,
  files: Record<string, string | Buffer>,
): Promise<string> {
  const folder = collectionFolder(runtimeConfig, collectionId);
  await fs.mkdir(folder, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(folder, name), content);
  }
  return folder;
}
