import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Document } from "@langchain/core/documents";
import { chunkTitle, splitDocumentsInProcess } from "../src/ingestion/chunking.js";
import { normalizeText } from "../src/ingestion/transformers/normalizeText.js";
import { builtinDocumentInput } from "../src/embeddings/builtin.js";
import { loadFileDocuments } from "../src/ingestion/pipeline.js";
import path from "node:path";

const lines = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix} line ${i + 1} with some words.`);

describe("chunking by mode", () => {
  it("gives PDF chunks their page, and pageEnd when a chunk runs across a page break", async () => {
    const page1 = lines(6, "First").join("\n");
    const page2 = lines(6, "Second").join("\n");
    // As pipeline.ts joins pages: one line break between them (a page break is usually mid-paragraph),
    // pageStartLines "line:page".
    const document = new Document({
      pageContent: `${page1}\n${page2}`,
      metadata: { chunking: "text", pageStartLines: "1:1,7:2", sourcePath: "/d/h.pdf" },
    });
    // About five 30-character lines per chunk: the second chunk takes the end of page 1 and the start of page 2.
    const chunks = await splitDocumentsInProcess([document], { chunkSize: 160, chunkOverlap: 0 });
    assert.ok(chunks.length >= 3);
    assert.equal(chunks[0].metadata.pageNumber, 1);
    assert.equal(chunks.at(-1)!.metadata.pageNumber, 2);
    const crossing = chunks.find((chunk) => chunk.pageContent.includes("First line 6") && chunk.pageContent.includes("Second line 1"));
    assert.ok(crossing, "a chunk runs across the page break");
    assert.equal(crossing.metadata.pageNumber, 1);
    assert.equal(crossing.metadata.pageEnd, 2);
    for (const chunk of chunks) {
      assert.equal("pageStartLines" in chunk.metadata, false);
      assert.equal("chunking" in chunk.metadata, false);
      if (!chunk.pageContent.includes("First")) assert.equal(chunk.metadata.pageNumber, 2);
    }
  });

  it("gives Markdown chunks the headings above them, and ignores # lines inside code", async () => {
    const text = [
      "# Benefits",
      "Intro text about benefits.",
      "",
      "## Leave",
      ...lines(5, "Leave"),
      "",
      "```",
      "# not a heading",
      "```",
      "",
      "## Pension",
      ...lines(5, "Pension"),
    ].join("\n");
    const chunks = await splitDocumentsInProcess(
      [new Document({ pageContent: text, metadata: { chunking: "markdown" } })],
      { chunkSize: 200, chunkOverlap: 0 },
    );
    const sectionOf = (needle: string) => chunks.find((chunk) => chunk.pageContent.includes(needle))?.metadata.section;
    assert.equal(sectionOf("Intro text"), "Benefits");
    assert.equal(sectionOf("Leave line 3"), "Benefits > Leave");
    assert.equal(sectionOf("Pension line 4"), "Benefits > Pension");
  });

  it("groups whole rows up to the chunk size and names the row range", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => `Code: P-${i + 1}; Name: Product ${i + 1}; Price: ${10 + i}`);
    const document = new Document({
      pageContent: rows.join("\n"),
      // Row 4 was empty in the file: the numbers have a gap.
      metadata: { chunking: "rows", rowNumbers: "1,2,3,5,6,7,8,9,10,11", sheet: "Prices" },
    });
    const chunks = await splitDocumentsInProcess([document], { chunkSize: 120, chunkOverlap: 30 });
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      for (const line of chunk.pageContent.split("\n")) assert.ok(rows.includes(line), "no row is cut");
      assert.equal(chunk.metadata.sheet, "Prices");
      assert.equal("rowNumbers" in chunk.metadata, false);
    }
    assert.equal(chunks[0].metadata.rowStart, 1);
    assert.equal(chunks.at(-1)!.metadata.rowEnd, 11);
    const withP4 = chunks.find((chunk) => chunk.pageContent.includes("P-4;"))!;
    assert.ok((withP4.metadata.rowStart as number) <= 5 && (withP4.metadata.rowEnd as number) >= 5);
    // Every row appears exactly once: rows are not overlapped.
    assert.equal(chunks.map((chunk) => chunk.pageContent.split("\n").length).reduce((a, b) => a + b, 0), rows.length);
  });

  it("splits a single row longer than the chunk size, keeping its row number", async () => {
    const long = `Notes: ${"word ".repeat(80).trim()}`;
    const chunks = await splitDocumentsInProcess(
      [new Document({ pageContent: `Code: A\n${long}`, metadata: { chunking: "rows", rowNumbers: "1,2" } })],
      { chunkSize: 100, chunkOverlap: 0 },
    );
    assert.ok(chunks.length >= 3);
    assert.deepEqual(chunks.slice(1).map((chunk) => [chunk.metadata.rowStart, chunk.metadata.rowEnd]), chunks.slice(1).map(() => [2, 2]));
  });
});

describe("embedded titles", () => {
  it("are the words of the file name, then sheet and section", () => {
    assert.equal(chunkTitle({ sourcePath: "/data/c/employee-handbook_2026.docx", section: "Benefits > Leave" }), "employee handbook 2026 — Benefits > Leave");
    assert.equal(chunkTitle({ sourcePath: "/data/c/o.xlsx", sheet: "Offices" }), "o — Offices");
    assert.equal(chunkTitle({}), undefined);
  });

  it("go into EmbeddingGemma's title slot; a | or line break cannot end it early", () => {
    const spec = { documentPrefix: "title: none | text: " };
    assert.equal(builtinDocumentInput(spec, { text: "Body" }), "title: none | text: Body");
    assert.equal(builtinDocumentInput(spec, { text: "Body", title: "a.md — Intro" }), "title: a.md — Intro | text: Body");
    assert.equal(builtinDocumentInput(spec, { text: "Body", title: "x | y\nz" }), "title: x y z | text: Body");
    // A prompt without a title slot (an added model): the title becomes the first line.
    assert.equal(builtinDocumentInput({ documentPrefix: "passage: " }, { text: "Body", title: "T" }), "passage: T\n\nBody");
    assert.equal(builtinDocumentInput({ documentPrefix: "passage: " }, { text: "Body" }), "passage: Body");
  });
});

describe("normalizeText", () => {
  it("keeps indentation at the start of lines and collapses runs of spaces inside a line", () => {
    assert.equal(normalizeText("- item\n  - nested    item\n    code()"), "- item\n  - nested item\n    code()");
  });

  it("joins hyphenated line breaks only when asked (PDF)", () => {
    assert.equal(normalizeText("infor-\nmation"), "infor-\nmation");
    assert.equal(normalizeText("infor-\nmation", { joinHyphenatedLineBreaks: true }), "information");
  });
});

describe("a real PDF through the pipeline", () => {
  it("joins its pages so the sentence across the page 2-3 break is in one chunk, with pageNumber 2 and pageEnd 3", async () => {
    const filePath = path.resolve("test/eval/corpus/employee-handbook.pdf");
    const { documents, warnings } = await loadFileDocuments({ filePath, extension: ".pdf", sourceType: "pdf" });
    assert.deepEqual(warnings, []);
    assert.equal(documents.length, 1, "the pages are one document");
    const chunks = await splitDocumentsInProcess(documents, { chunkSize: 500, chunkOverlap: 200 });
    const crossing = chunks.find((chunk) => chunk.pageContent.replace(/\s+/g, " ").includes("rejected unless the finance director has granted"));
    assert.ok(crossing, "the sentence is not cut at the page break");
    assert.equal(crossing.metadata.pageNumber, 2);
    assert.equal(crossing.metadata.pageEnd, 3);
    assert.deepEqual(chunks.map((chunk) => chunk.metadata.pageNumber).filter((page) => typeof page !== "number"), []);
    assert.equal(chunks.at(-1)!.metadata.pageNumber, 4);
  });
});

describe("embedded titles from a document title", () => {
  it("use a web page's <title> instead of its file name", () => {
    assert.equal(chunkTitle({ sourcePath: "/d/faq-2.html", title: " Support FAQ ", section: "Hours" }), "Support FAQ — Hours");
  });
});
