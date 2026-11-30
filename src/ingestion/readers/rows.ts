import { Document } from "@langchain/core/documents";

/**
 * Renders a table as chunking "rows" text: one line per data row, `Header: value; Header: value`, without empty
 * cells. Returns the text and the data row number of each line (1 = the first row after the header); rows without
 * any value are skipped and leave a gap in the numbers. Returns null when no row has a value.
 */
export function renderTableRows(header: string[], rows: string[][]): { text: string; rowNumbers: number[] } | null {
  const lines: string[] = [];
  const rowNumbers: number[] = [];
  rows.forEach((row, index) => {
    const parts: string[] = [];
    row.forEach((raw, column) => {
      // Every kind of line break in a cell (also form feed and the Unicode line/paragraph separators, which text
      // normalization would turn into new lines) becomes a space: one row must stay one line, or rows drift.
      const value = raw.replace(/\s+/g, " ").trim();
      if (value.length === 0) return;
      const name = (header[column] ?? "").replace(/\s+/g, " ").trim() || `Column ${column + 1}`;
      parts.push(`${name}: ${value}`);
    });
    if (parts.length === 0) return;
    lines.push(parts.join("; "));
    rowNumbers.push(index + 1);
  });
  return lines.length === 0 ? null : { text: lines.join("\n"), rowNumbers };
}

/** A table document: the rendered rows and, in `rowNumbers`, the data row of each line. */
export function tableDocument(
  header: string[],
  rows: string[][],
  metadata: Record<string, string | number | boolean>,
): Document | null {
  const rendered = renderTableRows(header, rows);
  if (!rendered) return null;
  return new Document({
    pageContent: rendered.text,
    metadata: { ...metadata, rowNumbers: rendered.rowNumbers.join(",") },
  });
}
