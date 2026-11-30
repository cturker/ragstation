import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import mammoth from "mammoth";
import { htmlToMarkdown } from "./html.js";
import type { FileReadResult } from "../formats.js";

/** Paragraphs that start with a typed bullet character ("• item", not a real Word list) become Markdown list items. */
function typedBulletsToList(markdown: string): string {
  return markdown
    .replace(/^([ \t]*)[•▪◦‣●○][ \t]+/gmu, "$1- ")
    .replace(/^(\s*- .*)\n\n(?=\s*- )/gm, "$1\n");
}

/** A Word (.docx) file as one Markdown document: mammoth converts it to HTML, headings, lists and tables survive. */
export class DocxMarkdownLoader extends BaseDocumentLoader {
  constructor(private readonly filePath: string) {
    super();
  }

  async load(): Promise<Document[]> {
    const { value } = await mammoth.convertToHtml({ path: this.filePath });
    return [new Document({ pageContent: typedBulletsToList(htmlToMarkdown(value)), metadata: { source: this.filePath } })];
  }
}

export async function readDocx(filePath: string): Promise<FileReadResult> {
  return { documents: await new DocxMarkdownLoader(filePath).load() };
}
