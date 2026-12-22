/**
 * Generates the sample documents in `data/sample` (`npx tsx scripts/make-sample-documents.ts`).
 *
 * The "Sample documents" collection a new server creates on its first start copies the files of `data/sample`
 * (the Docker image: `/app/samples`) and indexes them, so a new user can search right away. This script writes
 * every sample except the Markdown ones: the `data/sample/*.md` files are hand-written and committed, and are left
 * untouched here.
 *
 * The generated files are committed. The script uses no clocks and no randomness and zip entries carry a fixed date,
 * but not every file comes out byte for byte the same on every machine: the two OCR samples are drawn with the
 * platform's default font, and the EPUB is not identical from run to run.
 * The PDF is written by hand (PDF 1.4, Helvetica) and the Office files are minimal OOXML packages built with
 * jszip, as in `scripts/make-eval-fixtures.ts`. The `.doc` is the old binary Word 97-2003 format, an OLE2
 * compound file written byte by byte (there is no `.doc` writer among the dependencies); `word-extractor`, the
 * reader this repo uses, reads it back.
 *
 * One sample per format the sample collection reads (`FILE_FORMATS` in src/ingestion/formats.ts), each with
 * content worth searching, so the collection can be indexed with every optional feature on (which is how the
 * first-run collection is created). The two formats only OCR reads are covered by the two files whose names say
 * so: `scanned-field-note-ocr.pdf`, a PDF whose pages are images with no text layer, and `photo-whiteboard-ocr.png`,
 * an image of text. Their text is drawn with `@napi-rs/canvas` (the same renderer pdf-parse uses to render a
 * scanned page for OCR) into a pixel buffer, which becomes the PNG and, zlib-compressed, the images of the PDF;
 * the PNG and the PDF are written from those bytes, so the only part that can differ between machines is the
 * raster itself, which follows the platform's default sans-serif font. Regenerate on the platform you ship from
 * and commit the result. `.htm` and `.html` are the same format, so the single `.html` sample represents both.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { createCanvas } from "@napi-rs/canvas";
import JSZip from "jszip";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "data", "sample");
const ZIP_DATE = new Date(Date.UTC(2026, 0, 1));

function write(name: string, content: string | Buffer): void {
  fs.writeFileSync(path.join(outDir, name), content);
  console.log(`wrote ${name} (${Buffer.byteLength(content)} bytes)`);
}

function xml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function zipBuffer(entries: Array<[string, string]>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of entries) zip.file(name, content, { date: ZIP_DATE, createFolders: false });
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

const XML_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;

// ---------------------------------------------------------------------------------------------------------------
// welcome.txt
// ---------------------------------------------------------------------------------------------------------------
const WELCOME_TXT = `Welcome to RAGStation

RAGStation is a self-hosted retrieval server for your own documents. Upload your documents and it indexes them; then your application, script or AI assistant asks it for the passages most relevant to a question.

It is LLM-agnostic: retrieval does not need a chat model. Your application receives the relevant passages and passes them to whichever language model you prefer. Generating a written answer inside RAGStation is optional and works with any OpenAI-compatible chat API.

Quick start

1. Start the server with the sample collection: docker compose up -d
2. Open the admin panel at http://localhost:3010/admin and create the first admin with the setup code.
3. Wait for the "Sample documents" collection to be indexed, then try a search in the Try it tab.
4. Point your application at the public API under /v1/rag to retrieve passages.

Key ideas

- A collection is a set of documents indexed with its own settings.
- Indexing reads each file, splits it into chunks, and stores an embedding of every chunk.
- A search finds the chunks whose meaning is closest to the question, each with its source file and a distance.
- A smaller distance means a closer match; results above the distance threshold are dropped.
`;

// ---------------------------------------------------------------------------------------------------------------
// product-overview.pdf (hand-written PDF 1.4)
// ---------------------------------------------------------------------------------------------------------------
type PdfLine = { text: string; size?: number; y?: number };

const PAGE_TOP = 740;
const LINE_STEP = 16;

function pdfEscape(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** One content stream: every line is its own BT/ET block at an absolute position. */
function pageStream(lines: PdfLine[]): string {
  let y = PAGE_TOP;
  const ops: string[] = [];
  for (const line of lines) {
    const size = line.size ?? 11;
    if (line.y !== undefined) y = line.y;
    ops.push(`BT /F1 ${size} Tf 72 ${y} Td (${pdfEscape(line.text)}) Tj ET`);
    y -= size > 11 ? Math.round(size * 1.8) : LINE_STEP;
  }
  return ops.join("\n") + "\n";
}

function buildPdf(pages: PdfLine[][]): Buffer {
  const objects: string[] = [];
  // 1 catalog, 2 page tree, 3 font, then a page object and a content stream per page.
  const pageObjectNumbers = pages.map((_, index) => 4 + index * 2);
  objects[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[2] = `<< /Type /Pages /Kids [${pageObjectNumbers.map((n) => `${n} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`;
  pages.forEach((lines, index) => {
    const pageNumber = 4 + index * 2;
    const stream = pageStream(lines);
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

const h = (text: string): PdfLine => ({ text, size: 15 });
const l = (text: string): PdfLine => ({ text });
const gap = (): PdfLine => ({ text: "" });

// The sentence "The retrieval result is ... traced to the documents it came from." runs across the page 2-3
// break, so a chunk carries both pageNumber and pageEnd.
const OVERVIEW_PAGES: PdfLine[][] = [
  [
    { text: "RAGStation", size: 22 },
    l("A self-hosted retrieval server for your own documents"),
    gap(),
    h("What it is"),
    l("RAGStation indexes the documents you upload and finds the passages most"),
    l("relevant to a question. It is LLM-agnostic: retrieval does not need a chat"),
    l("model. Your application asks a question and receives the closest chunks,"),
    l("each with its source file and a distance."),
    gap(),
    l("Generating a written answer is optional. When you turn it on, the retrieved"),
    l("chunks are put into a prompt with the question and sent to a chat model,"),
    l("which is instructed to answer only from that context."),
  ],
  [
    h("How retrieval works"),
    l("Indexing happens once per document set. Every supported file is read and"),
    l("turned into plain text, the text is split into chunks, and each chunk is"),
    l("embedded into a vector and stored in the vector database."),
    gap(),
    l("For every question, the question is embedded with the same model and the"),
    l("database returns the chunks whose vectors are closest to it. Results above"),
    l("the collection's distance threshold are dropped, so unrelated text is not"),
    l("returned. The retrieval result is the closest chunks, with their source"),
    { text: "file names and distances, so every answer can be traced to", y: 120 },
  ],
  [
    { text: "the documents it came from.", y: PAGE_TOP },
    gap(),
    h("Running it"),
    l("One command starts the server with the sample collection:"),
    l("docker compose up -d"),
    gap(),
    l("The admin panel at /admin manages collections, documents and searches, and"),
    l("the public API under /v1/rag retrieves passages from your application."),
  ],
];

// ---------------------------------------------------------------------------------------------------------------
// rag-glossary.doc (Word 97-2003, an OLE2 compound file written byte by byte)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The minimal Word 97-2003 container `word-extractor` reads: a 512-byte header, one FAT sector, one directory
 * sector (Root Entry + WordDocument + 0Table), the WordDocument stream (a FIB with a single-piece table and the
 * text as UTF-16) and the 0Table stream (the piece table). No mini stream: every stream is a regular sector
 * chain (shortStreamMax = 0). Deterministic: fixed bytes, no clocks or randomness.
 */
function buildDoc(text: string): Buffer {
  const SECTOR = 512;
  const charCount = text.length;
  const textBytes = Buffer.from(text, "utf16le");
  const fibSize = SECTOR; // the FIB region; the text starts right after it
  const wordDocSize = fibSize + textBytes.length;
  const wordDocSectors = Math.ceil(wordDocSize / SECTOR);

  // The 0Table stream: a Clx holding one Pcdt (a single piece), at offset 0 of the stream.
  const table = Buffer.alloc(SECTOR, 0);
  table.writeUInt8(0x02, 0); // Pcdt marker
  table.writeUInt32LE(16, 1); // piece table size = 12 bytes per piece + 4
  table.writeUInt32LE(0, 5); // CP[0]
  table.writeUInt32LE(charCount, 9); // CP[1]
  table.writeUInt16LE(0, 13); // piece descriptor: prm
  table.writeUInt32LE(fibSize, 15); // piece descriptor: fc -> text offset in WordDocument (bit 30 clear = UTF-16)
  table.writeUInt16LE(0, 19); // piece descriptor: prm

  // The WordDocument stream: the FIB region, then the UTF-16 text.
  const wordDoc = Buffer.alloc(wordDocSectors * SECTOR, 0);
  wordDoc.writeUInt16LE(0xa5ec, 0x00); // wIdent magic
  wordDoc.writeUInt16LE(0x00c1, 0x02); // nFib (Word 97)
  wordDoc.writeUInt16LE(0x0000, 0x0a); // A flags: fWhichTblStm = 0, so the table stream is "0Table"
  wordDoc.writeUInt32LE(fibSize, 0x18); // fcMin (the extractor does not use it)
  wordDoc.writeUInt32LE(charCount, 0x4c); // ccpText: the body character count
  wordDoc.writeUInt32LE(0, 0x1a2); // fcClx: the piece table is at offset 0 of the table stream
  textBytes.copy(wordDoc, fibSize);

  // Sector layout: 0 = FAT, 1 = directory, then WordDocument, then 0Table.
  const dirSecId = 1;
  const wdSecId = 2;
  const tableSecId = 2 + wordDocSectors;
  const totalSectors = 2 + wordDocSectors + 1;

  const fat = new Int32Array(128).fill(-1);
  fat[0] = -3; // the FAT sector itself
  fat[1] = -2; // directory: one sector, end of chain
  for (let i = 0; i < wordDocSectors; i += 1) fat[wdSecId + i] = i === wordDocSectors - 1 ? -2 : wdSecId + i + 1;
  fat[tableSecId] = -2;
  const fatBuf = Buffer.alloc(SECTOR);
  for (let i = 0; i < 128; i += 1) fatBuf.writeInt32LE(fat[i], i * 4);

  const dir = Buffer.alloc(SECTOR, 0);
  const dirEntry = (index: number, name: string, type: number, left: number, right: number, storageDirId: number, secId: number, size: number): void => {
    const off = index * 128;
    const nameBytes = Buffer.from(name, "utf16le");
    nameBytes.copy(dir, off);
    dir.writeInt16LE(nameBytes.length + 2, off + 64); // name length in bytes, including the null terminator
    dir.writeInt8(type, off + 66);
    dir.writeInt8(1, off + 67); // black
    dir.writeInt32LE(left, off + 68);
    dir.writeInt32LE(right, off + 72);
    dir.writeInt32LE(storageDirId, off + 76);
    dir.writeInt32LE(secId, off + 116);
    dir.writeInt32LE(size, off + 120);
  };
  dirEntry(0, "Root Entry", 5, -1, -1, 1, -2, 0);
  dirEntry(1, "WordDocument", 2, -1, 2, -1, wdSecId, wordDocSize);
  dirEntry(2, "0Table", 2, -1, -1, -1, tableSecId, table.length);

  const header = Buffer.alloc(SECTOR, 0);
  Buffer.from("D0CF11E0A1B11AE1", "hex").copy(header, 0);
  header.writeInt16LE(9, 30); // sector size 2^9 = 512
  header.writeInt16LE(6, 32); // short sector size 2^6 = 64
  header.writeInt32LE(1, 44); // SATSize: one FAT sector
  header.writeInt32LE(dirSecId, 48); // the directory stream starts at sector 1
  header.writeInt32LE(0, 56); // shortStreamMax = 0: no mini stream, every stream is a regular chain
  header.writeInt32LE(-2, 60); // SSATSecId: end of chain
  header.writeInt32LE(0, 64); // SSATSize
  header.writeInt32LE(-2, 68); // MSATSecId: end of chain
  header.writeInt32LE(0, 72); // MSATSize
  header.writeInt32LE(0, 76); // partial MSAT[0] = sector 0 (the FAT)
  for (let i = 1; i < 109; i += 1) header.writeInt32LE(-1, 76 + i * 4);

  const file = Buffer.alloc(SECTOR + totalSectors * SECTOR);
  header.copy(file, 0);
  fatBuf.copy(file, SECTOR);
  dir.copy(file, SECTOR + dirSecId * SECTOR);
  wordDoc.copy(file, SECTOR + wdSecId * SECTOR);
  table.copy(file, SECTOR + tableSecId * SECTOR);
  return file;
}

const GLOSSARY_DOC = buildDoc([
  "RAGStation glossary",
  "This glossary explains the main terms RAGStation uses. It is a sample in the old Word 97-2003 (.doc) format.",
  "Chunk: a small overlapping piece of text. A chunk is the unit that is searched and returned; the chunk size and the overlap are collection settings.",
  "Embedding: a list of numbers that captures the meaning of a text. Texts with similar meaning get vectors that are close to each other.",
  "Vector store: the database that stores the chunk embeddings and finds the chunks closest to a question's vector. RAGStation uses Chroma by default.",
  "Distance: how far apart a question's vector and a chunk's vector are. A smaller distance means a closer match.",
  "Distance threshold: results farther from the question than the threshold are dropped, so unrelated text is not returned.",
  "Reranker: an optional model that reorders the retrieved chunks to put the most relevant ones first.",
  "Hybrid search: searching by keywords as well as by meaning and merging the two results; it finds exact terms that a search by meaning can miss.",
  "Collection: a set of uploaded documents indexed with its own settings. Each collection is searched separately.",
].join("\r"));

// ---------------------------------------------------------------------------------------------------------------
// product-brief.docx
// ---------------------------------------------------------------------------------------------------------------
const W_NS = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;

function wPara(text: string, style?: "Heading1" | "Heading2"): string {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : "";
  return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${xml(text)}</w:t></w:r></w:p>`;
}

function wTable(rows: string[][]): string {
  const border = (side: string) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="808080"/>`;
  const grid = rows[0].map(() => `<w:gridCol w:w="3000"/>`).join("");
  const body = rows
    .map((cells) => `<w:tr>${cells.map((cell) => `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>${wPara(cell)}</w:tc>`).join("")}</w:tr>`)
    .join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="6000" w:type="dxa"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(border).join("")}</w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${body}</w:tbl>`;
}

async function buildDocx(): Promise<Buffer> {
  const body = [
    wPara("RAGStation Product Brief", "Heading1"),
    wPara("RAGStation is a self-hosted, LLM-agnostic retrieval server for your own documents. It indexes what you upload and returns the passages most relevant to a question."),
    wPara("What it does", "Heading2"),
    wPara("Retrieval is the core; a chat model is optional. Every feature below is part of one server you run yourself."),
    wPara("• Collections group documents and are indexed with their own settings"),
    wPara("• The public API retrieves passages; an optional chat model writes grounded answers"),
    wPara("• Users, roles, access keys and an audit log keep a server secure"),
    wPara("• A built-in embedding model runs on the CPU, so no external service is needed"),
    wPara("Defaults", "Heading2"),
    wPara("A new collection starts with these defaults; each one is a setting you can change."),
    wTable([
      ["Setting", "Default"],
      ["Chunk size", "500 characters"],
      ["Chunk overlap", "200 characters"],
      ["Embedding model", "built-in"],
    ]),
    wPara("Getting started", "Heading2"),
    wPara("One command starts the server with a sample collection: docker compose up -d. The admin panel then walks you through creating the first admin."),
  ].join("");
  const sectPr = `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>`;
  const style = (id: string, name: string, size: number) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="${id === "Heading1" ? 0 : 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  return zipBuffer([
    ["[Content_Types].xml", `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`],
    ["_rels/.rels", `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ["word/document.xml", `${XML_HEAD}<w:document ${W_NS}><w:body>${body}${sectPr}</w:body></w:document>`],
    ["word/styles.xml", `${XML_HEAD}<w:styles ${W_NS}><w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${style("Heading1", "heading 1", 36)}${style("Heading2", "heading 2", 28)}</w:styles>`],
    ["word/_rels/document.xml.rels", `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
  ]);
}

// ---------------------------------------------------------------------------------------------------------------
// product-tour.pptx
// ---------------------------------------------------------------------------------------------------------------
const P_NS = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"`;
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

type Slide = { title: string; body: string[]; notes?: string };

const SLIDES: Slide[] = [
  { title: "RAGStation", body: ["A self-hosted retrieval server", "Product tour"] },
  {
    title: "What it is",
    body: ["Indexes the documents you upload", "Retrieves the passages closest to a question", "LLM-agnostic: no chat model required"],
    notes: "Retrieval does not need a chat model; generating an answer is optional.",
  },
  {
    title: "How retrieval works",
    body: ["Index once: read, chunk, embed, store", "Per question: embed it and find the closest chunks"],
    notes: "Results above the distance threshold are dropped, so unrelated text is not returned.",
  },
  { title: "Features", body: ["Collections and access keys", "Admin panel and the Try it tab", "Optional chat answers"] },
  { title: "Get started", body: ["docker compose up -d", "Open /admin and create the first admin"], notes: "The sample collection is indexed on the first start." },
];

function pSp(id: number, name: string, ph: string, paragraphs: string[]): string {
  const text = paragraphs.map((t) => `<a:p><a:r><a:rPr lang="en-US"/><a:t>${xml(t)}</a:t></a:r></a:p>`).join("");
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${text}</p:txBody></p:sp>`;
}

const GROUP_HEAD = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`;

async function buildPptx(): Promise<Buffer> {
  const entries: Array<[string, string]> = [];
  const slideOverrides: string[] = [];
  const slideRels: string[] = [];
  const sldIds: string[] = [];

  SLIDES.forEach((slide, index) => {
    const n = index + 1;
    entries.push([
      `ppt/slides/slide${n}.xml`,
      `${XML_HEAD}<p:sld ${P_NS}><p:cSld><p:spTree>${GROUP_HEAD}${pSp(2, "Title 1", `<p:ph type="title"/>`, [slide.title])}${pSp(3, "Content Placeholder 2", `<p:ph idx="1"/>`, slide.body)}</p:spTree></p:cSld></p:sld>`,
    ]);
    const notesRel = slide.notes ? `<Relationship Id="rId1" Type="${REL_TYPE}/notesSlide" Target="../notesSlides/notesSlide${n}.xml"/>` : "";
    entries.push([`ppt/slides/_rels/slide${n}.xml.rels`, `${XML_HEAD}<Relationships xmlns="${REL_NS}">${notesRel}</Relationships>`]);
    slideOverrides.push(`<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
    slideRels.push(`<Relationship Id="rId${n}" Type="${REL_TYPE}/slide" Target="slides/slide${n}.xml"/>`);
    sldIds.push(`<p:sldId id="${255 + n}" r:id="rId${n}"/>`);
    if (slide.notes) {
      entries.push([
        `ppt/notesSlides/notesSlide${n}.xml`,
        `${XML_HEAD}<p:notes ${P_NS}><p:cSld><p:spTree>${GROUP_HEAD}${pSp(2, "Slide Image Placeholder 1", `<p:ph type="sldImg"/>`, [])}${pSp(3, "Notes Placeholder 2", `<p:ph type="body" idx="1"/>`, [slide.notes])}</p:spTree></p:cSld></p:notes>`,
      ]);
      entries.push([`ppt/notesSlides/_rels/notesSlide${n}.xml.rels`, `${XML_HEAD}<Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${REL_TYPE}/slide" Target="../slides/slide${n}.xml"/></Relationships>`]);
      slideOverrides.push(`<Override PartName="/ppt/notesSlides/notesSlide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`);
    }
  });

  return zipBuffer([
    ["[Content_Types].xml", `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>${slideOverrides.join("")}</Types>`],
    ["_rels/.rels", `${XML_HEAD}<Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${REL_TYPE}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`],
    ["ppt/presentation.xml", `${XML_HEAD}<p:presentation ${P_NS}><p:sldIdLst>${sldIds.join("")}</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`],
    ["ppt/_rels/presentation.xml.rels", `${XML_HEAD}<Relationships xmlns="${REL_NS}">${slideRels.join("")}</Relationships>`],
    ...entries,
  ]);
}

// ---------------------------------------------------------------------------------------------------------------
// features.html
// ---------------------------------------------------------------------------------------------------------------
const FEATURES_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>RAGStation - Features</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { font-family: Arial, sans-serif; margin: 0; color: #1d2733; }
    main { max-width: 760px; margin: 32px auto; }
  </style>
  <script>
    function trackClick() { /* dropped by the reader */ }
  </script>
</head>
<body>
  <nav><a href="/">Home</a></nav>
  <main>
    <h1>Features</h1>
    <p>RAGStation is a self-hosted retrieval server. These are the features it ships with.</p>

    <h2>Collections</h2>
    <p>Each collection is a set of documents indexed with its own settings. A server holds many collections, and each is searched separately.</p>

    <h2>Retrieval</h2>
    <ul>
      <li>Chunks are embedded with a built-in model that runs on the CPU.</li>
      <li>A search returns the closest chunks, each with its source file and a distance.</li>
      <li>Hybrid search also matches exact terms such as product codes and names.</li>
    </ul>

    <h2>Answers</h2>
    <p>Generating a written answer is optional. When it is on, the retrieved chunks are sent to any OpenAI-compatible chat model, which answers only from that context.</p>

    <h2>Access and security</h2>
    <table>
      <tr><th>Feature</th><th>What it does</th></tr>
      <tr><td>Access keys</td><td>Publishable keys limit a client to one collection.</td></tr>
      <tr><td>Users and roles</td><td>Viewer, operator and admin roles guard the panel.</td></tr>
      <tr><td>Audit log</td><td>Records who did what, from where.</td></tr>
    </table>
  </main>
  <footer>Sample document</footer>
</body>
</html>
`;

// ---------------------------------------------------------------------------------------------------------------
// handbook.epub (a minimal EPUB 3 package: META-INF/container.xml, the package file, three chapters)
// ---------------------------------------------------------------------------------------------------------------
const EPUB_CHAPTERS: Array<{ id: string; file: string; title: string; paragraphs: string[] }> = [
  {
    id: "ch1",
    file: "chapter1.xhtml",
    title: "What an e-book file is",
    paragraphs: [
      "An EPUB e-book is a zip archive: the text of each chapter is an XHTML file inside it, and a package file lists those chapters in the order the book reads them.",
      "RAGStation opens the archive, walks that list and indexes every chapter that has text. Covers, stylesheets and images are left out, as they carry no sentences to search.",
      "A DRM-protected e-book cannot be opened: its chapters are encrypted, and the file is reported as not indexed instead of failing the whole job.",
    ],
  },
  {
    id: "ch2",
    file: "chapter2.xhtml",
    title: "How a chapter becomes a passage",
    paragraphs: [
      "Each chapter is read as one Markdown text, so the headings of the book stay visible: a chapter titled " +
        "\"Search\" gives a passage whose location says Search.",
      "That location is the section of the passage. A search result therefore tells you not only which file matched, but which chapter and which heading inside it.",
      "A chapter without any text is skipped, and a book whose chapters have no text at all is reported with a FILE_HAS_NO_TEXT warning in the index job.",
    ],
  },
  {
    id: "ch3",
    file: "chapter3.xhtml",
    title: "Searching the book",
    paragraphs: [
      "Upload the e-book to a collection like any other file, or put it in a folder the collection reads. The collection indexes it and the chapters become searchable passages.",
      "A question is answered with the passages whose meaning is closest to it, whichever file they came from: an e-book sits beside the PDFs, the spreadsheets and the web pages of the same collection.",
    ],
  },
];

function epubChapter(chapter: (typeof EPUB_CHAPTERS)[number]): string {
  const body = chapter.paragraphs.map((paragraph) => `    <p>${xml(paragraph)}</p>`).join("\n");
  return `${XML_HEAD}<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head><title>${xml(chapter.title)}</title></head>
  <body>
    <h1>${xml(chapter.title)}</h1>
${body}
  </body>
</html>
`;
}

async function buildEpub(): Promise<Buffer> {
  const zip = new JSZip();
  // The mimetype is the first entry and is not compressed, as the EPUB spec asks; everything else is deflated.
  zip.file("mimetype", "application/epub+zip", { date: ZIP_DATE, compression: "STORE" });
  zip.file("META-INF/container.xml", `${XML_HEAD}<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`, { date: ZIP_DATE });
  const items = EPUB_CHAPTERS.map((chapter) => `<item id="${chapter.id}" href="${chapter.file}" media-type="application/xhtml+xml"/>`).join("\n    ");
  const itemrefs = EPUB_CHAPTERS.map((chapter) => `<itemref idref="${chapter.id}"/>`).join("");
  zip.file("OEBPS/content.opf", `${XML_HEAD}<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="en">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>RAGStation: a short handbook</dc:title>
    <dc:language>en</dc:language>
    <dc:identifier id="bookid">urn:ragstation:sample-handbook</dc:identifier>
  </metadata>
  <manifest>
    ${items}
  </manifest>
  <spine>${itemrefs}</spine>
</package>
`, { date: ZIP_DATE });
  for (const chapter of EPUB_CHAPTERS) {
    zip.file(`OEBPS/${chapter.file}`, epubChapter(chapter), { date: ZIP_DATE });
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

// ---------------------------------------------------------------------------------------------------------------
// release-history.csv
// ---------------------------------------------------------------------------------------------------------------
const RELEASE_ROWS: Array<[string, string, string]> = [
  ["0.11.1", "2026-12-15", "Maintenance: dependencies updated; the PDF and DOC readers are now classes of our own."],
  ["0.11.0", "2026-12-14", "Vector store names are neutral; clients rename the fields that said Chroma."],
  ["0.10.6", "2026-12-14", "A collection whose storage was lost answers 503; an unreachable store answers MODEL_BACKPRESSURE."],
  ["0.10.5", "2026-12-12", "A database that cannot be written is caught at start-up instead of mid-indexing."],
  ["0.10.4", "2026-12-11", "Library updates; the admin panel is built with Tailwind CSS 4."],
  ["0.10.3", "2026-12-10", "Security update of the validation library (zod 4)."],
  ["0.10.0", "2026-12-06", "Neighbouring passages: results also return the chunks around each passage found."],
  ["0.8.0", "2026-12-04", "Hybrid search merges keyword and meaning results; on for new collections."],
];

const RELEASE_CSV = ["version,date,summary", ...RELEASE_ROWS.map((row) => row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(","))].join("\n") + "\n";

// ---------------------------------------------------------------------------------------------------------------
// reference-tables.xlsx
// ---------------------------------------------------------------------------------------------------------------
type Cell = string | number;

function columnLetter(index: number): string {
  return String.fromCharCode(65 + index);
}

function sheetXml(rows: Cell[][]): string {
  const body = rows
    .map((cells, rowIndex) => {
      const r = rowIndex + 1;
      const cellXml = cells
        .map((cell, columnIndex) => {
          const ref = `${columnLetter(columnIndex)}${r}`;
          return typeof cell === "number"
            ? `<c r="${ref}"><v>${cell}</v></c>`
            : `<c r="${ref}" t="inlineStr"><is><t>${xml(cell)}</t></is></c>`;
        })
        .join("");
      return `<row r="${r}">${cellXml}</row>`;
    })
    .join("");
  return `${XML_HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`;
}

const FORMATS_SHEET: Cell[][] = [
  ["extension", "format", "chunking", "locations"],
  [".txt", "Text file", "text", "none"],
  [".md", "Markdown document", "markdown", "section"],
  [".pdf", "PDF document", "text", "pageNumber, pageEnd"],
  [".png", "PNG image", "text", "none"],
  [".jpg", "JPEG image", "text", "none"],
  [".jpeg", "JPEG image", "text", "none"],
  [".doc", "Word 97-2003 document", "text", "none"],
  [".docx", "Word document", "markdown", "section"],
  [".pptx", "PowerPoint presentation", "markdown", "slideNumber, section"],
  [".html", "Web page", "markdown", "section"],
  [".htm", "Web page", "markdown", "section"],
  [".epub", "EPUB e-book", "markdown", "section"],
  [".csv", "CSV table", "rows", "rowStart, rowEnd"],
  [".xlsx", "Excel workbook", "rows", "sheet, rowStart, rowEnd"],
  [".json", "JSON records", "text", "recordId"],
  [".jsonl", "JSON Lines records", "text", "recordId"],
];

const INDEXING_SHEET: Cell[][] = [
  ["phase", "step", "description"],
  ["Indexing", "Loading", "Every supported file is read and turned into plain text."],
  ["Indexing", "Chunking", "The text is split into small overlapping pieces called chunks."],
  ["Indexing", "Embedding", "An embedding model turns each chunk into a vector of numbers."],
  ["Indexing", "Storing", "The vectors and their chunks are stored in the vector database."],
  ["Retrieval", "Embed the question", "The question is turned into a vector with the same model."],
  ["Retrieval", "Find closest chunks", "The database finds the chunks whose vectors are closest to the question."],
  ["Retrieval", "Apply the threshold", "Results above the distance threshold are dropped."],
];

async function buildXlsx(): Promise<Buffer> {
  return zipBuffer([
    ["[Content_Types].xml", `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ["_rels/.rels", `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_TYPE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `${XML_HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL_TYPE}"><sheets><sheet name="Formats" sheetId="1" r:id="rId1"/><sheet name="Indexing" sheetId="2" r:id="rId2"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `${XML_HEAD}<Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${REL_TYPE}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL_TYPE}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${REL_TYPE}/styles" Target="styles.xml"/></Relationships>`],
    ["xl/worksheets/sheet1.xml", sheetXml(FORMATS_SHEET)],
    ["xl/worksheets/sheet2.xml", sheetXml(INDEXING_SHEET)],
    ["xl/styles.xml", `${XML_HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>`],
  ]);
}

// ---------------------------------------------------------------------------------------------------------------
// api-records.json / indexing-events.jsonl (structured records)
// ---------------------------------------------------------------------------------------------------------------
const API_RECORDS = [
  {
    id: "json-record-mapping",
    category: "ingestion",
    text: "A JSON file is read as records: each object in the array becomes one searchable document. The collection's JSON record mapping chooses the text field, the record id field and the metadata fields.",
  },
  {
    id: "json-default-mapping",
    category: "ingestion",
    text: "By default RAGStation reads the field named text as a JSON record's content and the field named id as its record id. A record without an id is cited by its position in the array.",
  },
  {
    id: "json-nested-fields",
    category: "configuration",
    text: "A JSON field path uses dots for nested object fields, such as author.name. Arrays inside a record are not traversed by a field path.",
  },
];
const API_RECORDS_JSON = `${JSON.stringify(API_RECORDS, null, 2)}\n`;

const INDEXING_EVENTS = [
  {
    id: "event-loaded",
    stage: "loading",
    text: "The loading stage of an indexing job reads each JSON Lines record from its own non-empty line. A malformed line makes the file unreadable and the job reports it.",
  },
  {
    id: "event-chunked",
    stage: "chunking",
    text: "The chunking stage can split a long JSON Lines record into overlapping chunks, and every chunk keeps the record id of the line it came from.",
  },
  {
    id: "event-cited",
    stage: "retrieval",
    text: "A passage from JSON Lines carries recordId in its source location, so an application can cite the exact record that answered the question.",
  },
];
const INDEXING_EVENTS_JSONL = `${INDEXING_EVENTS.map((record) => JSON.stringify(record)).join("\n")}\n`;

// ---------------------------------------------------------------------------------------------------------------
// scanned-field-note-ocr.pdf and photo-whiteboard-ocr.png (two samples only OCR reads)
// ---------------------------------------------------------------------------------------------------------------

/** One drawn page: RGB, three bytes per pixel, rows top to bottom. */
type Raster = { width: number; height: number; rgb: Buffer };

/**
 * Draws lines of text as dark text on a light background, the way a scan or a photo of a page looks. Both OCR
 * samples come from this one raster: the PNG file is it encoded, and the scanned PDF holds it as a page image.
 * The width comes from the measured lines, so a line can never be cut off; the font is the platform's default
 * sans-serif, which is the one part of these two files that is not the same on every machine.
 */
function drawText(lines: string[], options: { fontSize: number; lineStep: number; margin: number; minWidth?: number }): Raster {
  const canvas = createCanvas(1, 1);
  const measuring = canvas.getContext("2d");
  measuring.font = `${options.fontSize}px sans-serif`;
  const widest = Math.max(...lines.map((line) => measuring.measureText(line).width));
  const width = Math.ceil(Math.max(options.minWidth ?? 0, widest + options.margin * 2));
  const height = options.margin * 2 + (lines.length - 1) * options.lineStep + options.fontSize;

  const context = createCanvas(width, height).getContext("2d");
  context.fillStyle = "#f7f6f2";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "#1b1b1b";
  context.font = `${options.fontSize}px sans-serif`;
  context.textBaseline = "top";
  lines.forEach((line, index) => context.fillText(line, options.margin, options.margin + index * options.lineStep));

  const rgba = context.getImageData(0, 0, width, height).data;
  const rgb = Buffer.alloc(width * height * 3);
  for (let source = 0, target = 0; source < rgba.length; source += 4, target += 3) {
    rgb[target] = rgba[source]!;
    rgb[target + 1] = rgba[source + 1]!;
    rgb[target + 2] = rgba[source + 2]!;
  }
  return { width, height, rgb };
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, checksum]);
}

/** A PNG of a raster: 8-bit true colour, every scanline with the "none" filter, one fixed zlib setting. */
function encodePng(raster: Raster): Buffer {
  const stride = raster.width * 3;
  const raw = Buffer.alloc((stride + 1) * raster.height);
  for (let y = 0; y < raster.height; y += 1) {
    raster.rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(raster.width, 0);
  header.writeUInt32BE(raster.height, 4);
  header[8] = 8; // bits per component
  header[9] = 2; // colour type: true colour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * A PDF whose every page is one image and nothing else: no font and no text operators, so a reader finds a page
 * with no text layer and OCR is the only way to read it. One page pixel is half a point, so a page rendered at
 * OCR's width (1600 pixels) shows the image at the size it was drawn.
 */
function buildScannedPdf(pages: Raster[]): Buffer {
  const objects: string[] = [];
  const pageNumbers = pages.map((_, index) => 3 + index * 3);
  objects[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[2] = `<< /Type /Pages /Kids [${pageNumbers.map((number) => `${number} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  pages.forEach((page, index) => {
    const pageNumber = 3 + index * 3;
    const widthPt = page.width / 2;
    const heightPt = page.height / 2;
    const content = `q\n${widthPt} 0 0 ${heightPt} 0 0 cm\n/Im0 Do\nQ\n`;
    const image = deflateSync(page.rgb, { level: 9 });
    objects[pageNumber] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${widthPt} ${heightPt}] /Resources << /XObject << /Im0 ${pageNumber + 2} 0 R >> >> /Contents ${pageNumber + 1} 0 R >>`;
    objects[pageNumber + 1] = `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}endstream`;
    objects[pageNumber + 2] = `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>\nstream\n${image.toString("latin1")}\nendstream`;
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

const SCANNED_FIELD_NOTE = drawText([
  "RAGStation - scanned field note",
  "",
  "This page is a scan. Everything on it is one picture,",
  "so it has no text layer to read.",
  "",
  "RAGStation reads such a page with OCR while it indexes",
  "the collection. Turn OCR on in the collection settings,",
  "choose the languages of your scans, then re-index it.",
  "",
  "A passage that was read by OCR says so, together with",
  "how sure the engine was.",
  "",
  "The archive code of this scan is ZEPHYR-8841.",
], { fontSize: 34, lineStep: 58, margin: 120, minWidth: 1400 });

const PHOTO_WHITEBOARD = drawText([
  "RAGStation - whiteboard",
  "",
  "Search = meaning + keywords",
  "Scans and photos need OCR on",
  "",
  "Whiteboard code: OTTERLIGHT-27",
], { fontSize: 40, lineStep: 68, margin: 90 });

// ---------------------------------------------------------------------------------------------------------------
async function main(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true });
  write("welcome.txt", WELCOME_TXT);
  write("product-overview.pdf", buildPdf(OVERVIEW_PAGES));
  write("rag-glossary.doc", GLOSSARY_DOC);
  write("product-brief.docx", await buildDocx());
  write("product-tour.pptx", await buildPptx());
  write("features.html", FEATURES_HTML);
  write("handbook.epub", await buildEpub());
  write("release-history.csv", RELEASE_CSV);
  write("reference-tables.xlsx", await buildXlsx());
  write("api-records.json", API_RECORDS_JSON);
  write("indexing-events.jsonl", INDEXING_EVENTS_JSONL);
  write("scanned-field-note-ocr.pdf", buildScannedPdf([SCANNED_FIELD_NOTE]));
  write("photo-whiteboard-ocr.png", encodePng(PHOTO_WHITEBOARD));
}

await main();