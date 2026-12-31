import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { loadFileDocuments } from "../src/ingestion/pipeline.js";
import { splitDocumentsInProcess } from "../src/ingestion/chunking.js";
import { subtractTableRows } from "../src/ingestion/readers/pdf.js";

// The PDFs of this file are written by hand (PDF 1.4, Helvetica), with the vector drawing operators real
// generators emit — a full line grid (reportlab style) or one rectangle per cell (Word style) — because the
// table detection reads exactly those operators. No authoring tool is needed.

function pdfEscape(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

const textOp = (x: number, y: number, text: string, size = 11): string =>
  `BT /F1 ${size} Tf ${x} ${y} Td (${pdfEscape(text)}) Tj ET`;
const lineOp = (x1: number, y1: number, x2: number, y2: number): string =>
  `${x1} ${y1} m ${x2} ${y2} l S`;
const rectOp = (x: number, y: number, w: number, h: number): string =>
  `${x} ${y} ${w} ${h} re S`;

function buildPdf(pageOps: string[][]): Buffer {
  const objects: string[] = [];
  const pageObjectNumbers = pageOps.map((_, index) => 4 + index * 2);
  objects[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[2] = `<< /Type /Pages /Kids [${pageObjectNumbers.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageOps.length} >>`;
  objects[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`;
  pageOps.forEach((ops, index) => {
    const pageNumber = 4 + index * 2;
    const stream = `1 w\n` + ops.join("\n") + "\n";
    objects[pageNumber] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageNumber + 1} 0 R >>`;
    objects[pageNumber + 1] = `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream`;
  });
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let number = 1; number < objects.length; number += 1) {
    offsets[number] = Buffer.byteLength(out, "latin1");
    out += `${number} 0 obj\n${objects[number]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let number = 1; number < objects.length; number += 1) {
    out += `${String(offsets[number]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** A page whose table is drawn as one grid of lines, the way reportlab draws it. */
function gridTablePage(): string[] {
  const ops: string[] = [];
  ops.push(textOp(72, 780, "Inventory report", 16));
  ops.push(textOp(72, 752, "The paragraph before the table stays narrative."));
  const cols = [72, 168, 264, 360];
  const rows = [720, 696, 672, 648, 624];
  for (const x of cols) ops.push(lineOp(x, rows[0]!, x, rows[rows.length - 1]!));
  for (const y of rows) ops.push(lineOp(cols[0]!, y, cols[cols.length - 1]!, y));
  const data = [
    ["Product", "Price", "Stock"],
    ["Apple", "15 TL", "142"],
    ["Pear", "22 TL", "87"],
    ["Cherry", "60 TL", "31"],
  ];
  data.forEach((row, r) => {
    row.forEach((cell, c) => {
      ops.push(textOp(cols[c]! + 6, rows[r]! - 17, cell));
    });
  });
  ops.push(textOp(72, 560, "The paragraph after the table stays narrative too."));
  return ops;
}

/** A page whose table is drawn as one rectangle per cell, the way Word exports it. */
function rectTablePage(): string[] {
  const ops: string[] = [];
  const cols = [72, 168, 264, 360];
  const rows = [720, 696, 672, 648];
  const data = [
    ["City", "Population", "Area"],
    ["Ankara", "5.7M", "25632"],
    ["Izmir", "4.4M", "12012"],
  ];
  for (let r = 0; r < rows.length - 1; r += 1) {
    for (let c = 0; c < cols.length - 1; c += 1) {
      ops.push(rectOp(cols[c]!, rows[r + 1]!, cols[c + 1]! - cols[c]!, rows[r]! - rows[r + 1]!));
    }
  }
  data.forEach((row, r) => {
    row.forEach((cell, c) => {
      ops.push(textOp(cols[c]! + 6, rows[r]! - 17, cell));
    });
  });
  return ops;
}

/** A table drawn with horizontal rules only (booktabs style): no vertical lines, no rectangles. */
function horizontalOnlyPage(): string[] {
  const ops: string[] = [];
  const rows = [720, 696, 672, 648];
  for (const y of rows) ops.push(lineOp(72, y, 360, y));
  const data = [
    ["Name", "Score", "Rank"],
    ["Alpha", "91", "1"],
    ["Beta", "84", "2"],
  ];
  const cols = [72, 168, 264];
  data.forEach((row, r) => {
    row.forEach((cell, c) => {
      ops.push(textOp(cols[c]! + 6, rows[r]! - 17, cell));
    });
  });
  return ops;
}

/** No table at all: narrative lines only. */
function narrativeOnlyPage(): string[] {
  return [
    textOp(72, 780, "A plain report", 16),
    textOp(72, 752, "Only paragraphs, never a table."),
    textOp(72, 736, "Nothing to extract here."),
  ];
}

let tempDir: string;
before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ragstation-pdf-tables-"));
});
after(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

async function writePdf(name: string, pages: string[][]): Promise<string> {
  const filePath = path.join(tempDir, name);
  await fs.writeFile(filePath, buildPdf(pages));
  return filePath;
}

async function loadPdf(name: string, pages: string[][]) {
  const filePath = await writePdf(name, pages);
  return loadFileDocuments({ filePath, extension: ".pdf", sourceType: "file" });
}

const textDocuments = <T extends { metadata: Record<string, unknown> }>(documents: T[]): T[] =>
  documents.filter((document) => document.metadata.chunking !== "rows");
const rowDocuments = <T extends { metadata: Record<string, unknown> }>(documents: T[]): T[] =>
  documents.filter((document) => document.metadata.chunking === "rows");

describe("PDF tables", () => {
  it("a line-grid table becomes one rows-mode document with the header's names on every row", async () => {
    const loaded = await loadPdf("grid.pdf", [gridTablePage()]);
    const tables = rowDocuments(loaded.documents);
    assert.equal(tables.length, 1);
    const lines = tables[0]!.pageContent.split("\n");
    assert.equal(lines.length, 3);
    assert.equal(lines[0], "Product: Apple; Price: 15 TL; Stock: 142");
    assert.equal(lines[2], "Product: Cherry; Price: 60 TL; Stock: 31");
    assert.equal(tables[0]!.metadata.rowNumbers, "1,2,3");
    assert.equal(tables[0]!.metadata.pageNumber, 1);
  });

  it("the narrative text no longer holds the table's rows", async () => {
    const loaded = await loadPdf("grid-flow.pdf", [gridTablePage()]);
    const narrative = textDocuments(loaded.documents);
    assert.equal(narrative.length, 1);
    assert.match(narrative[0]!.pageContent, /paragraph before the table/);
    assert.match(narrative[0]!.pageContent, /paragraph after the table/);
    assert.doesNotMatch(narrative[0]!.pageContent, /Apple/);
    assert.doesNotMatch(narrative[0]!.pageContent, /Product/);
  });

  it("rows chunks carry the page number and the row range", async () => {
    const loaded = await loadPdf("grid-chunks.pdf", [gridTablePage()]);
    const chunks = await splitDocumentsInProcess(loaded.documents, { chunkSize: 1000, chunkOverlap: 200 });
    const rowChunks = chunks.filter((chunk) => chunk.metadata.rowStart !== undefined);
    assert.equal(rowChunks.length, 1);
    assert.equal(rowChunks[0]!.metadata.pageNumber, 1);
    assert.equal(rowChunks[0]!.metadata.rowStart, 1);
    assert.equal(rowChunks[0]!.metadata.rowEnd, 3);
    assert.match(rowChunks[0]!.pageContent, /Product: Apple/);
  });

  it("a rectangle-per-cell table is read just the same", async () => {
    const loaded = await loadPdf("rect.pdf", [rectTablePage()]);
    const tables = rowDocuments(loaded.documents);
    assert.equal(tables.length, 1);
    assert.match(tables[0]!.pageContent, /City: Ankara; Population: 5\.7M/);
  });

  it("a horizontal-rules-only table is not detected: its text stays in the flow", async () => {
    const loaded = await loadPdf("booktabs.pdf", [horizontalOnlyPage()]);
    assert.equal(rowDocuments(loaded.documents).length, 0);
    const narrative = textDocuments(loaded.documents);
    assert.equal(narrative.length, 1);
    assert.match(narrative[0]!.pageContent, /Alpha/);
  });

  it("a PDF without tables reads exactly as before: one text document per file", async () => {
    const loaded = await loadPdf("plain.pdf", [narrativeOnlyPage()]);
    assert.equal(rowDocuments(loaded.documents).length, 0);
    const narrative = textDocuments(loaded.documents);
    assert.equal(narrative.length, 1);
    assert.match(narrative[0]!.pageContent, /plain report/);
  });

  it("tables on two pages become one document per page, each citing its own page", async () => {
    const loaded = await loadPdf("two-pages.pdf", [gridTablePage(), rectTablePage()]);
    const tables = rowDocuments(loaded.documents);
    assert.equal(tables.length, 2);
    assert.equal(tables[0]!.metadata.pageNumber, 1);
    assert.equal(tables[1]!.metadata.pageNumber, 2);
  });

  it("a table without data rows yields no document", async () => {
    // One grid row only: the header row alone has nothing to group.
    const ops: string[] = [];
    const cols = [72, 168, 264];
    const rows = [720, 696];
    for (const x of cols) ops.push(lineOp(x, rows[0]!, x, rows[1]!));
    for (const y of rows) ops.push(lineOp(cols[0]!, y, cols[cols.length - 1]!, y));
    ops.push(textOp(cols[0]! + 6, rows[0]! - 17, "Product"));
    ops.push(textOp(cols[1]! + 6, rows[0]! - 17, "Price"));
    ops.push(textOp(72, 640, "Narrative survives."));
    const loaded = await loadPdf("header-only.pdf", [ops]);
    assert.equal(rowDocuments(loaded.documents).length, 0);
    assert.match(textDocuments(loaded.documents)[0]!.pageContent, /Narrative survives/);
  });
});

describe("subtractTableRows", () => {
  it("removes the flow lines that are exactly a table row", () => {
    const text = "Intro\nProduct Price Stock\nApple 15 TL 142\nOutro";
    const tables = [
      [
        ["Product", "Price", "Stock"],
        ["Apple", "15 TL", "142"],
      ],
    ];
    assert.equal(subtractTableRows(text, tables), "Intro\nOutro");
  });

  it("collapses whitespace on both sides before matching", () => {
    const text = "Apple   15 TL    142";
    const tables = [[["Apple", "15 TL", "142"]]];
    assert.equal(subtractTableRows(text, tables), "");
  });

  it("never removes a line that is not a whole row", () => {
    const text = "The Apple 15 TL 142 figures are current";
    const tables = [[["Apple", "15 TL", "142"]]];
    assert.equal(subtractTableRows(text, tables), text);
  });

  it("keeps a row whose cells span several lines, because the flow fragments it unpredictably", () => {
    const text = "Green apple\n12 TL 55";
    const tables = [[["Green\napple", "12 TL", "55"]]];
    assert.equal(subtractTableRows(text, tables), text);
  });

  it("never lets an empty table row blank out the page's empty lines", () => {
    const text = "One\n\nTwo";
    const tables = [[["", "", ""]]];
    assert.equal(subtractTableRows(text, tables), text);
  });

  it("returns the text unchanged when there are no tables", () => {
    assert.equal(subtractTableRows("anything", []), "anything");
  });
});
