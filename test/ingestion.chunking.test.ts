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

describe("short pieces join their neighbour", () => {
  const markdown = (text: string, chunkSize = 200, chunkOverlap = 0) =>
    splitDocumentsInProcess([new Document({ pageContent: text, metadata: { chunking: "markdown" } })], { chunkSize, chunkOverlap });
  const list = (count: number) => lines(count, "-").join("\n");

  it("puts a heading in front of the list below it instead of leaving it as a chunk of its own", async () => {
    const chunks = await markdown(`## Setup\n\n${list(12)}\n\n## Other\n\n${list(2)}`);
    assert.ok(chunks.every((chunk) => chunk.pageContent !== "## Setup"));
    const first = chunks.find((chunk) => chunk.pageContent.includes("- line 1 "))!;
    assert.ok(first.pageContent.startsWith("## Setup\n\n- line 1 "));
    assert.equal(first.metadata.section, "Setup");
  });

  it("puts an intro line in front of the first chunk of the list that follows", async () => {
    const chunks = await markdown(`## Usage\n\nUsing the API:\n\n${list(12)}`);
    const first = chunks.find((chunk) => chunk.pageContent.includes("- line 1 "))!;
    assert.ok(first.pageContent.startsWith("## Usage"));
    assert.ok(first.pageContent.includes("Using the API:\n\n- line 1 "));
    assert.ok(chunks.every((chunk) => chunk.pageContent !== "Using the API:"));
  });

  it("puts a short last piece after the chunk before it and never moves it into the next section", async () => {
    const chunks = await markdown(`## One\n\n${list(12)}\n\nThe end.\n\n## Two\n\n${list(2)}`);
    const withEnd = chunks.find((chunk) => chunk.pageContent.includes("The end."))!;
    assert.ok(withEnd.pageContent.length > "The end.".length);
    assert.equal(withEnd.metadata.section, "One");
    assert.ok(withEnd.pageContent.includes("- line 12 "));
    const two = chunks.filter((chunk) => chunk.metadata.section === "Two");
    assert.equal(two.length, 1);
    assert.ok(!two[0].pageContent.includes("The end."));
  });

  it("gives both a short first and a short last piece to the long middle one", async () => {
    const chunks = await markdown(`## One\n\nIntro:\n\n${list(12)}\n\nEnd.`);
    assert.ok(chunks.every((chunk) => chunk.pageContent !== "Intro:" && chunk.pageContent !== "End."));
    assert.ok(chunks.some((chunk) => chunk.pageContent.includes("Intro:\n\n- line 1 ")));
    assert.ok(chunks.at(-1)!.pageContent.endsWith("End."));
    assert.ok(chunks.every((chunk) => chunk.metadata.section === "One"));
  });

  it("leaves a short section that is a single piece as it is", async () => {
    const chunks = await markdown(`## A\n\nShort note.\n\n## B\n\n${list(12)}`);
    const a = chunks.filter((chunk) => chunk.metadata.section === "A");
    assert.deepEqual(a.map((chunk) => chunk.pageContent), ["## A\n\nShort note."]);
    assert.ok(chunks.filter((chunk) => chunk.metadata.section === "B").every((chunk) => !chunk.pageContent.includes("Short note.")));
  });

  it("keeps merging while the result is still short", async () => {
    // "Intro" and "More" are each short and together still short (under 40 characters): both lead the list.
    const chunks = await splitDocumentsInProcess(
      [new Document({ pageContent: `Intro\n\nMore\n\n${list(12)}`, metadata: { chunking: "text" } })],
      { chunkSize: 200, chunkOverlap: 0 },
    );
    assert.ok(chunks[0].pageContent.startsWith("Intro\n\nMore\n\n- line 1 "));
    assert.ok(chunks.every((chunk) => chunk.pageContent !== "Intro" && chunk.pageContent !== "More"));
  });

  it("writes the overlapping text once when the short piece is the overlap plus a little more", async () => {
    // 211 characters: the splitter gives 200 and then a piece of 31 (the 20 characters of overlap and the rest).
    const words = Array.from({ length: 53 }, (_, i) => `w${String(i).padStart(2, "0")}`).join(" ");
    const chunks = await splitDocumentsInProcess([new Document({ pageContent: words, metadata: { chunking: "text" } })], { chunkSize: 200, chunkOverlap: 20 });
    assert.deepEqual(chunks.map((chunk) => chunk.pageContent), [words]);
    assert.deepEqual((chunks[0].metadata.loc as { lines: unknown }).lines, { from: 1, to: 1 });
  });

  it("without an overlap joins pieces of one line with a space and keeps a word repeated at the cut", async () => {
    const words = Array.from({ length: 53 }, (_, i) => `w${String(i).padStart(2, "0")}`).join(" ");
    const joined = await splitDocumentsInProcess([new Document({ pageContent: words, metadata: { chunking: "text" } })], { chunkSize: 200, chunkOverlap: 0 });
    assert.deepEqual(joined.map((chunk) => chunk.pageContent), [words]);
    // The cut falls between the two "had": the second must not be taken for an overlap.
    const repeated = `${"x ".repeat(97)}had had the tail`;
    const kept = await splitDocumentsInProcess([new Document({ pageContent: repeated, metadata: { chunking: "text" } })], { chunkSize: 200, chunkOverlap: 0 });
    assert.deepEqual(kept.map((chunk) => chunk.pageContent), [repeated]);
  });

  it("puts a last piece that is mostly the previous piece's overlap after that piece", async () => {
    // 223 characters on one line at 200/80: the splitter gives 199 and a last piece of 103, of which only 24 are new.
    const words = Array.from({ length: 56 }, (_, i) => `w${String(i).padStart(2, "0")}`).join(" ");
    const chunks = await splitDocumentsInProcess([new Document({ pageContent: words, metadata: { chunking: "text" } })], { chunkSize: 200, chunkOverlap: 80 });
    assert.deepEqual(chunks.map((chunk) => chunk.pageContent), [words]);
    assert.deepEqual((chunks[0].metadata.loc as { lines: unknown }).lines, { from: 1, to: 1 });
  });

  it("keeps a last piece that adds enough new text as a chunk of its own", async () => {
    // 255 characters at 200/80: the last piece has 56 new characters, more than a fifth of 200.
    const words = Array.from({ length: 64 }, (_, i) => `w${String(i).padStart(2, "0")}`).join(" ");
    const chunks = await splitDocumentsInProcess([new Document({ pageContent: words, metadata: { chunking: "text" } })], { chunkSize: 200, chunkOverlap: 80 });
    assert.equal(chunks.length, 2);
    assert.ok(chunks[1].pageContent.endsWith("w63"));
  });

  it("puts the tail of a long Markdown table row after the piece before it, inside its section", async () => {
    const cells = Array.from({ length: 50 }, (_, i) => `c${String(i).padStart(2, "0")}`).join(" ");
    const text = `## Troubleshooting\n\n| Problem | Fix |\n| --- | --- |\n| Slow | ${cells} |\n\n## Next\n\n${lines(3, "Next").join("\n")}`;
    const chunks = await splitDocumentsInProcess([new Document({ pageContent: text, metadata: { chunking: "markdown" } })], { chunkSize: 200, chunkOverlap: 80 });
    const trouble = chunks.filter((chunk) => chunk.metadata.section === "Troubleshooting");
    assert.ok(trouble.at(-1)!.pageContent.endsWith("c49 |"));
    for (const chunk of trouble) {
      for (const cell of ["c10", "c30", "c49"]) assert.ok(chunk.pageContent.split(cell).length <= 2, `${cell} written once per chunk`);
    }
    assert.ok(trouble.every((chunk, i) => i === 0 || !chunk.pageContent.startsWith("c")), "no chunk starts in the middle of the row with mostly repeated text");
    assert.ok(chunks.filter((chunk) => chunk.metadata.section === "Next").every((chunk) => !chunk.pageContent.includes("c49")));
  });

  it("merges in text mode and gives the merged PDF chunk its pages", async () => {
    // "Closing remarks here." (line 8) is a short paragraph at the end of page 1; page 2 starts at line 10.
    const text = `${lines(6, "First").join("\n")}\n\nClosing remarks here.\n\n${lines(8, "Second").join("\n")}`;
    const chunks = await splitDocumentsInProcess(
      [new Document({ pageContent: text, metadata: { chunking: "text", pageStartLines: "1:1,10:2", sourcePath: "/d/h.pdf" } })],
      { chunkSize: 200, chunkOverlap: 0 },
    );
    assert.ok(chunks.every((chunk) => chunk.pageContent !== "Closing remarks here."));
    const merged = chunks.find((chunk) => chunk.pageContent.startsWith("Closing remarks here.\n\nSecond line 1 "))!;
    assert.deepEqual((merged.metadata.loc as { lines: unknown }).lines, { from: 8, to: 15 });
    assert.equal(merged.metadata.pageNumber, 1);
    assert.equal(merged.metadata.pageEnd, 2);
  });

  it("leaves no chunk below a fifth of the chunk size or above 1.4 times it", async () => {
    const section = (title: string, items: number) => `## ${title}\n\nAbout ${title}:\n\n${list(items)}\n\nDone.`;
    const text = ["# Guide", "Welcome.", section("Install", 14), section("Use", 9)].join("\n\n");
    const chunkSize = 200;
    const chunks = await markdown(text, chunkSize, 40);
    assert.ok(chunks.length > 4);
    for (const chunk of chunks) {
      // Only a section that is a single piece may stay short ("# Guide" with its welcome line).
      const alone = chunks.filter((other) => other.metadata.section === chunk.metadata.section).length === 1;
      if (!alone) assert.ok(chunk.pageContent.length >= chunkSize / 5, `too short: ${JSON.stringify(chunk.pageContent)}`);
      assert.ok(chunk.pageContent.length <= chunkSize * 1.4 + 4, `too long: ${chunk.pageContent.length} characters`);
    }
  });

  it("does not touch rows", async () => {
    const rows = ["Code: A", "Code: B"];
    const chunks = await splitDocumentsInProcess(
      [new Document({ pageContent: rows.join("\n"), metadata: { chunking: "rows", rowNumbers: "1,2" } })],
      { chunkSize: 400, chunkOverlap: 0 },
    );
    assert.equal(chunks.length, 1);
    const tiny = await splitDocumentsInProcess(
      [new Document({ pageContent: `${rows[0]}\nNotes: ${"word ".repeat(120).trim()}`, metadata: { chunking: "rows", rowNumbers: "1,2" } })],
      { chunkSize: 400, chunkOverlap: 0 },
    );
    assert.equal(tiny[0].pageContent, rows[0], "a short row stays a chunk of its own");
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
