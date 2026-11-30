import fs from "node:fs/promises";
import { csvParseRows, dsvFormat } from "d3-dsv";
import type { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import { decodeTextFile } from "./text.js";
import { tableDocument } from "./rows.js";
import type { FileReadResult, FileWarning } from "../formats.js";

/** A CSV file as one document: the first row is the header, each data row becomes one line `Header: value; ...`. */
export class CsvLoader extends BaseDocumentLoader {
  warnings: FileWarning[] = [];

  constructor(private readonly filePath: string) {
    super();
  }

  async load(): Promise<Document[]> {
    const { text, warnings } = decodeTextFile(await fs.readFile(this.filePath));
    this.warnings = warnings;
    const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
    const semicolons = firstLine.split(";").length - 1;
    const commas = firstLine.split(",").length - 1;
    const parsed = semicolons > commas ? dsvFormat(";").parseRows(text) : csvParseRows(text);
    const [header = [], ...rows] = parsed;
    const document = tableDocument(header, rows, { source: this.filePath });
    return document ? [document] : [];
  }
}

export async function readCsv(filePath: string): Promise<FileReadResult> {
  const loader = new CsvLoader(filePath);
  const documents = await loader.load();
  return { documents, warnings: loader.warnings };
}
