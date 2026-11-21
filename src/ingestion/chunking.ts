import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Document } from "@langchain/core/documents";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";

/**
 * Version of how files become chunks: the loaders (pipeline.ts), text normalization and the splitter below.
 * Recorded in the index snapshot; an incremental re-index copies chunks only from an index built with the same
 * version. Raise it whenever a change would turn the same file into different chunks or metadata.
 */
export const INDEX_FORMAT_VERSION = 1;

/**
 * Packages whose code turns a file into chunks: the splitter, the LangChain loaders and the parsers behind them.
 * Their installed versions are part of the index format fingerprint, so a dependency upgrade (which may change how
 * a PDF or DOCX is read) makes the next re-index rebuild everything instead of copying old chunks.
 */
export const CHUNK_SHAPING_PACKAGES = [
  "@langchain/textsplitters",
  "@langchain/classic",
  "@langchain/community",
  "pdf-parse",
  "mammoth",
  "word-extractor",
] as const;

const requireFromHere = createRequire(import.meta.url);

/** The installed version of a package ("unknown" when it cannot be found). */
export function installedPackageVersion(name: string): string {
  try {
    return (requireFromHere(`${name}/package.json`) as { version?: string }).version ?? "unknown";
  } catch {
    // Packages with an "exports" map may hide package.json: walk up from the resolved entry point instead.
  }
  try {
    let dir = path.dirname(requireFromHere.resolve(name));
    for (;;) {
      const file = path.join(dir, "package.json");
      if (fs.existsSync(file)) {
        const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as { name?: string; version?: string };
        if (pkg.name === name) return pkg.version ?? "unknown";
      }
      const parent = path.dirname(dir);
      if (parent === dir) return "unknown";
      dir = parent;
    }
  } catch {
    return "unknown";
  }
}

let fingerprint: string | null = null;

/**
 * INDEX_FORMAT_VERSION plus the installed versions of CHUNK_SHAPING_PACKAGES, e.g.
 * "1;@langchain/textsplitters@1.0.1;…". Recorded in the index snapshot; incremental re-index copies chunks only from
 * an index with the same fingerprint.
 */
export function indexFormatFingerprint(): string {
  fingerprint ??= [String(INDEX_FORMAT_VERSION), ...CHUNK_SHAPING_PACKAGES.map((name) => `${name}@${installedPackageVersion(name)}`)].join(";");
  return fingerprint;
}

export type ChunkingOptions = { chunkSize: number; chunkOverlap: number };

/** Splits documents into chunks (in this thread; the parsing worker runs the same function). */
export function splitDocumentsInProcess(documents: Document[], options: ChunkingOptions): Promise<Document[]> {
  return new RecursiveCharacterTextSplitter(options).splitDocuments(documents);
}
