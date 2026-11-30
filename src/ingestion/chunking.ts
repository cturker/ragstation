import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Document } from "@langchain/core/documents";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";

/**
 * Version of how files become chunks: the loaders (pipeline.ts), text normalization and the splitter below.
 * Recorded in the index snapshot; an incremental re-index copies chunks only from an index built with the same
 * version. Raise it whenever a change would turn the same file into different chunks or metadata.
 */
export const INDEX_FORMAT_VERSION = 2;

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

/** Document metadata that only guides chunking; chunks do not keep it. */
const CHUNKING_ONLY_METADATA = ["chunking", "pageStartLines", "rowNumbers"] as const;

/**
 * Splits documents into chunks (in this thread; the parsing worker runs the same function), by each document's
 * `chunking` mode (see formats.ts):
 * - "text": the recursive character splitter.
 * - "markdown": the same splitter with Markdown separators (headings first); each chunk gets `section`.
 * - "rows": whole rows grouped up to the chunk size; each chunk gets `rowStart` / `rowEnd`.
 * A document with `pageStartLines` (a PDF) gives its chunks `pageNumber` and, across a page break, `pageEnd`.
 */
export async function splitDocumentsInProcess(documents: Document[], options: ChunkingOptions): Promise<Document[]> {
  const chunks: Document[] = [];
  for (const document of documents) {
    const mode = document.metadata.chunking;
    let parts: Document[];
    if (mode === "rows") {
      parts = await splitRows(document, options);
    } else {
      const splitter = mode === "markdown"
        ? RecursiveCharacterTextSplitter.fromLanguage("markdown", options)
        : new RecursiveCharacterTextSplitter(options);
      parts = await splitter.splitDocuments([document]);
      if (mode === "markdown") addSections(document.pageContent, parts);
      if (typeof document.metadata.pageStartLines === "string") addPages(document.metadata.pageStartLines, parts);
    }
    for (const part of parts) {
      for (const key of CHUNKING_ONLY_METADATA) delete part.metadata[key];
      chunks.push(part);
    }
  }
  return chunks;
}

/** The first line of a chunk (1-based) in its document, from the splitter's `loc.lines`. */
function chunkLines(chunk: Document): { from: number; to: number } | undefined {
  const lines = (chunk.metadata.loc as { lines?: { from?: unknown; to?: unknown } } | undefined)?.lines;
  return typeof lines?.from === "number" && typeof lines.to === "number" ? { from: lines.from, to: lines.to } : undefined;
}

/** "12:3" pairs (line a page starts on : page number) → the page of a chunk's first and last line. */
function addPages(pageStartLines: string, chunks: Document[]): void {
  const starts = pageStartLines.split(",")
    .map((pair) => pair.split(":").map(Number))
    .filter(([line, page]) => Number.isInteger(line) && Number.isInteger(page));
  const pageAt = (line: number) => {
    let page: number | undefined;
    for (const [start, number] of starts) {
      if (start > line) break;
      page = number;
    }
    return page;
  };
  for (const chunk of chunks) {
    const lines = chunkLines(chunk);
    if (!lines) continue;
    const first = pageAt(lines.from);
    const last = pageAt(lines.to);
    if (first !== undefined) chunk.metadata.pageNumber = first;
    else delete chunk.metadata.pageNumber;
    if (last !== undefined && first !== undefined && last > first) chunk.metadata.pageEnd = last;
  }
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

/** Heading text without Markdown marks: links keep their text, emphasis and code marks go. */
function plainHeading(text: string): string {
  return text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();
}

/** Each chunk's `section`: the headings in effect at its first line, outermost first, joined with " > ". */
function addSections(text: string, chunks: Document[]): void {
  const lines = text.split("\n");
  const sectionAtLine: Array<string | undefined> = [undefined];
  const stack: Array<{ level: number; title: string }> = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE.test(line)) inFence = !inFence;
    const heading = inFence ? null : HEADING.exec(line);
    if (heading) {
      const level = heading[1].length;
      while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
      const title = plainHeading(heading[2]);
      if (title) stack.push({ level, title });
    }
    sectionAtLine.push(stack.length > 0 ? stack.map((entry) => entry.title).join(" > ") : undefined);
  }
  for (const chunk of chunks) {
    const lines = chunkLines(chunk);
    const section = lines ? sectionAtLine[Math.min(lines.from, sectionAtLine.length - 1)] : undefined;
    if (section) chunk.metadata.section = section;
    else delete chunk.metadata.section;
  }
}

/**
 * Rows (one per line, `rowNumbers` naming each line's row) grouped into chunks of whole rows up to the chunk size,
 * without overlap. A row longer than the chunk size alone is split like text; its pieces keep its row number.
 */
async function splitRows(document: Document, options: ChunkingOptions): Promise<Document[]> {
  const rows = document.pageContent.split("\n");
  const numbers = String(document.metadata.rowNumbers ?? "").split(",").map(Number);
  const rowNumber = (index: number) => (Number.isInteger(numbers[index]) && numbers[index] >= 1 ? numbers[index] : index + 1);
  const metadata = { ...document.metadata };
  const chunks: Document[] = [];
  const chunk = (text: string, first: number, last: number) => chunks.push(new Document({
    pageContent: text,
    metadata: { ...metadata, rowStart: first, rowEnd: last },
  }));

  let group: string[] = [];
  let groupStart = 0;
  let length = 0;
  const flush = (endIndex: number) => {
    if (group.length > 0) chunk(group.join("\n"), rowNumber(groupStart), rowNumber(endIndex));
    group = [];
    length = 0;
  };
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row.trim()) continue;
    if (row.length > options.chunkSize) {
      flush(index - 1);
      const pieces = await new RecursiveCharacterTextSplitter(options).splitText(row);
      for (const piece of pieces) chunk(piece, rowNumber(index), rowNumber(index));
      continue;
    }
    if (group.length > 0 && length + 1 + row.length > options.chunkSize) flush(index - 1);
    if (group.length === 0) groupStart = index;
    group.push(row);
    length += (group.length > 1 ? 1 : 0) + row.length;
  }
  flush(rows.length - 1);
  return chunks;
}

/**
 * The title a chunk is embedded with (EmbeddingGemma's `title:` slot, a first line for other models): the file's
 * name, then its sheet and section when it has them. Search then also matches what a passage is about, not only
 * its words; the stored chunk text stays as it is.
 */
export function chunkTitle(metadata: Record<string, unknown>): string | undefined {
  const sourcePath = typeof metadata.sourcePath === "string" ? metadata.sourcePath : undefined;
  const parts = [
    sourcePath ? path.basename(sourcePath) : undefined,
    typeof metadata.sheet === "string" && metadata.sheet ? metadata.sheet : undefined,
    typeof metadata.section === "string" && metadata.section ? metadata.section : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" — ") : undefined;
}
