/// <reference path="../../types/turndown-plugin-gfm.d.ts" />
/// <reference path="../../types/domino.d.ts" />
import fs from "node:fs/promises";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import domino from "@mixmark-io/domino";
import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import { decodeTextFile } from "./text.js";
import type { FileReadResult, FileWarning } from "../formats.js";

/**
 * Elements without readable text (code, styles, graphics, embeds) and the site navigation. `header`, `aside` and
 * `form` stay: an article's `<header>` holds its title, and some sites wrap the whole page in one `<form>`.
 */
const REMOVED_ELEMENTS = ["script", "style", "noscript", "template", "svg", "nav", "footer", "iframe"];

function createTurndown(): TurndownService {
  const service = new TurndownService({ headingStyle: "atx", bulletListMarker: "-", codeBlockStyle: "fenced", fence: "```" });
  service.use(gfm);
  service.remove(REMOVED_ELEMENTS as unknown as TurndownService.Filter);
  // An image is its alt text, never its address: a DOCX's images arrive as data: URIs (megabytes of base64).
  service.addRule("imageAltText", {
    filter: "img",
    replacement: (_content, node) => {
      const alt = ((node as { getAttribute?: (name: string) => string | null }).getAttribute?.("alt") ?? "").replace(/\s+/g, " ").trim();
      return alt ? ` ${alt} ` : "";
    },
  });
  return service;
}

/** The text of an HTML document as Markdown (headings, lists, tables and code survive); only `<main>` / `<article>` when the page has one. */
export function htmlToMarkdown(html: string): string {
  return convert(domino.createDocument(html)).markdown;
}

/**
 * Makes tables convertible to GFM: its tables need a header row of `th` cells (a Word table has none, so its first
 * row becomes the header), no blank text between cells, and one paragraph per cell.
 */
function prepareTables(document: ReturnType<typeof domino.createDocument>): void {
  for (const table of Array.from<any>(document.querySelectorAll("table"))) {
    const rows: any[] = Array.from(table.querySelectorAll("tr"));
    for (const row of rows) {
      for (const node of Array.from(row.childNodes) as Array<{ nodeType: number; textContent: string | null }>) {
        if (node.nodeType === 3 && !(node.textContent ?? "").trim()) row.removeChild(node);
      }
      for (const cell of Array.from(row.children) as Array<{ innerHTML: string; querySelector(selector: string): unknown }>) {
        if (cell.querySelector("p")) cell.innerHTML = cell.innerHTML.replace(/<p\b[^>]*>/gi, "").replace(/<\/p>/gi, " ");
      }
    }
    const first = rows[0];
    if (!first || (Array.from(first.children) as Array<{ nodeName: string }>).every((cell) => cell.nodeName === "TH")) continue;
    for (const cell of Array.from(first.children) as Array<{ nodeName: string; innerHTML: string }>) {
      if (cell.nodeName === "TH") continue;
      const header = document.createElement("th");
      header.innerHTML = cell.innerHTML;
      first.replaceChild(header, cell);
    }
  }
}

function convert(document: ReturnType<typeof domino.createDocument>): { markdown: string; title: string } {
  prepareTables(document);
  const title = (document.title ?? "").replace(/\s+/g, " ").trim();
  const root = document.querySelector("main") ?? document.querySelector("article") ?? document.body ?? document.documentElement;
  const markdown = root ? createTurndown().turndown(root as unknown as TurndownService.Node) : "";
  return { markdown, title };
}

/** An HTML page as one Markdown document; the `<title>` is kept as metadata `title`. */
export class HtmlLoader extends BaseDocumentLoader {
  warnings: FileWarning[] = [];

  constructor(private readonly filePath: string) {
    super();
  }

  async load(): Promise<Document[]> {
    const { text, warnings } = decodeTextFile(await fs.readFile(this.filePath));
    this.warnings = warnings;
    const { markdown, title } = convert(domino.createDocument(text));
    return [new Document({ pageContent: markdown, metadata: { source: this.filePath, ...(title ? { title } : {}) } })];
  }
}

export async function readHtml(filePath: string): Promise<FileReadResult> {
  const loader = new HtmlLoader(filePath);
  const documents = await loader.load();
  return { documents, warnings: loader.warnings };
}
