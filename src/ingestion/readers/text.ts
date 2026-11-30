import fs from "node:fs/promises";
import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import type { FileReadResult, FileWarning } from "../formats.js";

const NOT_UTF8: FileWarning = {
  code: "FILE_NOT_UTF8",
  message: "This file is not valid UTF-8; some characters may be wrong. Save it as UTF-8 and upload it again.",
};

/** Decodes the bytes of a text file: UTF-8 (BOM stripped), UTF-16 LE/BE (by BOM); anything else invalid as UTF-8 is read with replacement characters. */
export function decodeTextFile(bytes: Buffer): { text: string; warnings: FileWarning[] } {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder("utf-16le").decode(bytes.subarray(2)), warnings: [] };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder("utf-16be").decode(bytes.subarray(2)), warnings: [] };
  }
  const body = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(body), warnings: [] };
  } catch {
    return { text: new TextDecoder("utf-8").decode(body), warnings: [{ ...NOT_UTF8 }] };
  }
}

/** A plain text or Markdown file as one document. */
export class EncodedTextLoader extends BaseDocumentLoader {
  warnings: FileWarning[] = [];

  constructor(private readonly filePath: string) {
    super();
  }

  async load(): Promise<Document[]> {
    const { text, warnings } = decodeTextFile(await fs.readFile(this.filePath));
    this.warnings = warnings;
    return [new Document({ pageContent: text, metadata: { source: this.filePath } })];
  }
}

export async function readTextFile(filePath: string): Promise<FileReadResult> {
  const loader = new EncodedTextLoader(filePath);
  const documents = await loader.load();
  return { documents, warnings: loader.warnings };
}
