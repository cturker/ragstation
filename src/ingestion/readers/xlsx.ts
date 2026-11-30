import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import readXlsxFile from "read-excel-file/node";
import { tableDocument } from "./rows.js";
import type { FileReadResult } from "../formats.js";

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 10);
  return String(value);
}

/** An Excel workbook: one document per sheet (metadata `sheet`), the first row of a sheet is its header. */
export class XlsxLoader extends BaseDocumentLoader {
  constructor(private readonly filePath: string) {
    super();
  }

  async load(): Promise<Document[]> {
    const sheets = await readXlsxFile(this.filePath);
    const documents: Document[] = [];
    for (const { sheet, data } of sheets) {
      const [header = [], ...rows] = data.map((row) => row.map(cellText));
      const document = tableDocument(header, rows, { source: this.filePath, sheet });
      if (document) documents.push(document);
    }
    return documents;
  }
}

export async function readXlsx(filePath: string): Promise<FileReadResult> {
  return { documents: await new XlsxLoader(filePath).load() };
}
