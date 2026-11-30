import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import readXlsxFile from "read-excel-file/node";
import { tableDocument } from "./rows.js";
import type { FileReadResult } from "../formats.js";

/** A cell as text: a date as YYYY-MM-DD (with HH:MM when it has a time of day), anything else as its value. */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    const iso = value.toISOString();
    return iso.slice(11, 16) === "00:00" ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
  }
  return String(value);
}

const isEmptyRow = (row: string[]) => row.every((cell) => cell.trim() === "");

/** An Excel workbook: one document per sheet (metadata `sheet`), the first row of a sheet is its header. */
export class XlsxLoader extends BaseDocumentLoader {
  constructor(private readonly filePath: string) {
    super();
  }

  async load(): Promise<Document[]> {
    const sheets = await readXlsxFile(this.filePath);
    const documents: Document[] = [];
    for (const { sheet, data } of sheets) {
      // The header is the first row with a value: empty rows above a table are not its header.
      const cells = data.map((row) => row.map(cellText));
      const start = cells.findIndex((row) => !isEmptyRow(row));
      if (start < 0) continue;
      const [header = [], ...rows] = cells.slice(start);
      const document = tableDocument(header, rows, { source: this.filePath, sheet });
      if (document) documents.push(document);
    }
    return documents;
  }
}

export async function readXlsx(filePath: string): Promise<FileReadResult> {
  return { documents: await new XlsxLoader(filePath).load() };
}
