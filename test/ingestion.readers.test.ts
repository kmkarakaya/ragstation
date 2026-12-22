import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import JSZip from "jszip";
import { loadFileDocuments, type LoadedFile } from "../src/ingestion/pipeline.js";
import { fileFormatFor, FILE_FORMATS } from "../src/ingestion/formats.js";
import { loadZipFile, ZIP_MAX_ENTRIES, ZIP_MAX_UNCOMPRESSED_BYTES } from "../src/ingestion/readers/zipFile.js";
import { jsonMetadataKey } from "../src/ingestion/jsonMapping.js";

const CORPUS = path.resolve("test/eval/corpus");

type Question = { id: string; expect: null | { file: string; contains?: string; section?: string; slide?: number; sheet?: string; record?: string } };

let tempDir: string;
before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ragstation-readers-"));
});
after(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

async function load(filePath: string): Promise<LoadedFile> {
  const extension = path.extname(filePath).toLowerCase();
  const format = fileFormatFor(extension);
  assert.ok(format, `no format for ${extension}`);
  return loadFileDocuments({ filePath, extension, sourceType: format.sourceType });
}

const loadCorpus = (name: string) => load(path.join(CORPUS, name));

async function writeTemp(name: string, content: Buffer | string): Promise<string> {
  const filePath = path.join(tempDir, name);
  await fs.writeFile(filePath, content);
  return filePath;
}

/**
 * Writes `declared` as the uncompressed size one entry claims in the zip's central directory, which is what the
 * archive limits read (readers/zipFile.ts). A zip bomb is a small file that claims a huge expansion, so the tests
 * make one the same way: the record is edited after the archive is written.
 *
 * The write covers the 4-byte size field at offset 24 and nothing else. The next four bytes are the entry's name
 * length and extra-field length: writing across them leaves the record claiming a name of zero characters, and
 * every central directory record after this one is then lost, so the patched archive holds fewer entries than the
 * test believes and a test about the other entries would pass for the wrong reason.
 */
async function declareUncompressedSize(filePath: string, entryName: string, declared: number): Promise<void> {
  const bytes = Buffer.from(await fs.readFile(filePath));
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  let record = bytes.indexOf(signature);
  while (record >= 0) {
    const nameLength = bytes.readUInt16LE(record + 28);
    if (bytes.subarray(record + 46, record + 46 + nameLength).toString("utf8") === entryName) {
      bytes.writeUInt32LE(declared, record + 24);
      await fs.writeFile(filePath, bytes);
      return;
    }
    record = bytes.indexOf(signature, record + 46 + nameLength);
  }
  assert.fail(`the archive has no central directory record for ${entryName}`);
}

describe("format registry", () => {
  it("lists the formats in the documented order", () => {
    assert.deepEqual(
      FILE_FORMATS.map((format) => format.extension),
      [".txt", ".md", ".pdf", ".png", ".jpg", ".jpeg", ".doc", ".docx", ".pptx", ".html", ".htm", ".epub", ".csv", ".xlsx", ".json", ".jsonl"],
    );
  });
});

describe("corpus files", () => {
  const questions = (JSON.parse(
    readFileSync(path.resolve("test/eval/questions.json"), "utf8"),
  ) as Question[]).filter((question) => question.expect !== null
    // PDFs are checked separately because their pages are joined; images need the real OCR engine and are covered
    // by the OCR integration test instead of this no-network reader suite.
    && !question.expect.file.endsWith(".pdf") && !/\.(png|jpe?g)$/i.test(question.expect.file));

  for (const question of questions) {
    const expected = question.expect!;
    it(`${question.id}: ${expected.file} contains "${expected.contains}"`, async () => {
      const { documents, warnings } = await loadCorpus(expected.file);
      assert.deepEqual(warnings, []);
      assert.ok(documents.length > 0);
      for (const document of documents) assert.ok(document.pageContent.trim().length > 0);

      const candidates = documents.filter((document) =>
        (expected.slide === undefined || document.metadata.slideNumber === expected.slide)
        && (expected.sheet === undefined || document.metadata.sheet === expected.sheet)
        && (expected.record === undefined || document.metadata.recordId === expected.record));
      assert.ok(candidates.length > 0, "a document with the expected location exists");
      if (expected.contains) {
        assert.ok(
          candidates.some((document) => document.pageContent.includes(expected.contains!)),
          `"${expected.contains}" is in ${expected.file}${expected.slide ? ` slide ${expected.slide}` : ""}${expected.sheet ? ` sheet ${expected.sheet}` : ""}`,
        );
      }
      if (expected.section && /\.(docx|html|md)$/.test(expected.file)) {
        const text = documents.map((document) => document.pageContent).join("\n");
        assert.match(text, new RegExp(`^#{1,6} ${escapeRegExp(expected.section)}\\s*$`, "m"), "the section is a Markdown heading");
      }
    });
  }
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("PowerPoint", () => {
  it("gives one document per slide in presentation order, with the speaker notes on the right slide", async () => {
    const { documents } = await loadCorpus("sales-kickoff.pptx");
    assert.deepEqual(documents.map((document) => document.metadata.slideNumber), [1, 2, 3, 4, 5]);
    assert.match(documents[1].pageContent, /^# Targets for 2027\n/);
    assert.match(documents[1].pageContent, /Speaker notes:\n.*renewals exceed 91 percent/);
    assert.ok(!documents[2].pageContent.includes("Speaker notes:"));
    assert.match(documents[3].pageContent, /Speaker notes:\n.*up to 12 percent/);
    assert.ok(documents.every((document) => document.metadata.chunking === "markdown" && document.metadata.sourceType === "pptx"));
  });
});

describe("Word", () => {
  it("keeps headings, lists and tables as Markdown", async () => {
    const { documents } = await loadCorpus("benefits.docx");
    assert.equal(documents.length, 1);
    const text = documents[0].pageContent;
    assert.match(text, /^# Benefits at Lumora Systems$/m);
    assert.match(text, /^## Time off$/m);
    assert.match(text, /^- Gym membership/m);
    assert.match(text, /^\| Sick leave \| 10 working days \|/m);
    assert.match(text, /^\| --- \| --- \| --- \|$/m);
    assert.ok(!text.includes("<table"));
  });
});

describe("HTML", () => {
  it("keeps the page content and drops navigation, scripts and styles", async () => {
    const { documents } = await loadCorpus("support-faq.html");
    assert.equal(documents.length, 1);
    const text = documents[0].pageContent;
    assert.ok(!text.includes("<"), "no tags are left");
    assert.ok(!/function\s*\(|\{\s*color|var\s+\w+\s*=/.test(text), "no script or style text");
    assert.match(text, /^## What are the support hours\?$/m);
    assert.equal(documents[0].metadata.title, "Lumora Support - Frequently Asked Questions");
  });

  it("removes navigation, header, footer, scripts and styles, and reads only <main> when there is one", async () => {
    const filePath = await writeTemp("page.html", `<!doctype html><html><head><title> My  page </title><style>body{color:red}</style></head>
      <body><header>Site header</header><nav><a href="/">Home link</a></nav>
      <main><h1>Welcome</h1><p>Real content here.</p><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
      <pre><code>npm install</code></pre><script>var secret = 1;</script></main>
      <aside>Sidebar</aside><footer>Footer text</footer></body></html>`);
    const { documents } = await load(filePath);
    const text = documents[0].pageContent;
    assert.match(text, /^# Welcome$/m);
    assert.match(text, /Real content here\./);
    assert.match(text, /\| A \| B \|/);
    assert.match(text, /```\s*\nnpm install\n```/);
    for (const unwanted of ["Site header", "Home link", "Sidebar", "Footer text", "secret", "color:red"]) {
      assert.ok(!text.includes(unwanted), `${unwanted} is dropped`);
    }
    assert.equal(documents[0].metadata.title, "My page");
  });

  it("reads .htm files too", async () => {
    const { documents } = await load(await writeTemp("old.htm", "<html><body><h2>Legacy</h2><p>Old page.</p></body></html>"));
    assert.match(documents[0].pageContent, /^## Legacy$/m);
    assert.equal(documents[0].metadata.sourceType, "html");
  });

  it("warns FILE_HAS_NO_TEXT for a page with only navigation and scripts", async () => {
    const filePath = await writeTemp("empty.html", "<html><body><nav>Menu</nav><script>alert(1)</script></body></html>");
    const { documents, warnings } = await load(filePath);
    assert.equal(documents.length, 0);
    assert.deepEqual(warnings.map((warning) => warning.code), ["FILE_HAS_NO_TEXT"]);
  });
});

describe("CSV", () => {
  it("gives one document with one line per row and their row numbers", async () => {
    const { documents } = await loadCorpus("price-list.csv");
    assert.equal(documents.length, 1);
    const [document] = documents;
    const lines = document.pageContent.split("\n");
    const rowNumbers = String(document.metadata.rowNumbers).split(",").map(Number);
    assert.equal(lines.length, rowNumbers.length);
    assert.equal(rowNumbers[0], 1);
    assert.match(lines[0], /^product_code: LB-100; name: Beacon Mini;/);
    assert.ok(lines.some((line) => line.includes("name: Beacon Pro, outdoor kit")), "quoted comma stays in one cell");
  });

  it("detects a semicolon delimiter, skips empty cells and rows, and keeps row number gaps", async () => {
    const filePath = await writeTemp("semi.csv", "﻿Name;City;;Note\nAnna;Oslo;;first\n;;;\nBen;Rome;x;\"two\nlines\"\n");
    const { documents } = await load(filePath);
    assert.equal(documents[0].pageContent, "Name: Anna; City: Oslo; Note: first\nName: Ben; City: Rome; Column 3: x; Note: two lines");
    assert.equal(documents[0].metadata.rowNumbers, "1,3");
  });
});

describe("Excel", () => {
  it("gives one document per sheet with the sheet name, row numbers and ISO dates", async () => {
    const { documents } = await loadCorpus("office-locations.xlsx");
    assert.deepEqual(documents.map((document) => document.metadata.sheet), ["Offices", "Holidays"]);
    for (const document of documents) {
      assert.equal(document.pageContent.split("\n").length, String(document.metadata.rowNumbers).split(",").length);
    }
    assert.match(documents[0].pageContent, /^City: Tallinn \(headquarters\); Country: Estonia; Headcount: 212;/);
    assert.match(documents[1].pageContent, /^Date: 2027-01-01; Holiday: New Year;/m);
  });
});


describe("JSON and JSON Lines", () => {
  it("reads a JSON array as one document per record, with default text, id and metadata fields", async () => {
    const filePath = await writeTemp("records.json", JSON.stringify([
      {
        id: "KB-001",
        text: "Restart the Beacon relay before replacing its fuse.",
        category: "hardware",
        severity: 2,
        published: true,
        recordId: "not copied by default",
        nested: { owner: "not copied by default" },
      },
      { id: 42, text: "Reset the network gateway after a firmware upgrade.", category: "network" },
      "not an object",
      { id: "empty", text: "   " },
      { id: "missing-text", category: "network" },
    ]));
    const { documents, warnings } = await load(filePath);
    assert.equal(documents.length, 2);
    assert.deepEqual(documents.map((document) => document.pageContent), [
      "Restart the Beacon relay before replacing its fuse.",
      "Reset the network gateway after a firmware upgrade.",
    ]);
    assert.deepEqual(documents.map((document) => document.metadata.recordId), ["KB-001", "42"]);
    assert.equal(documents[0].metadata[jsonMetadataKey("category")], "hardware");
    assert.equal(documents[0].metadata[jsonMetadataKey("severity")], 2);
    assert.equal(documents[0].metadata[jsonMetadataKey("published")], true);
    assert.equal(documents[0].metadata.nested, undefined);
    assert.equal(documents[0].metadata[jsonMetadataKey("text")], undefined, "the text itself is not duplicated as metadata");
    assert.equal(documents[0].metadata[jsonMetadataKey("id")], undefined, "the id is the record location, not duplicated metadata");
    assert.equal(documents[0].metadata[jsonMetadataKey("recordId")], undefined, "a field named recordId is not duplicated by default");
    assert.ok(documents.every((document) => document.metadata.chunking === "text" && document.metadata.sourceType === "json"));
    assert.deepEqual(warnings.map((warning) => warning.code), ["FILE_RECORDS_SKIPPED"]);
    assert.match(warnings[0].message, /3 JSON records skipped/);
  });

  it("reads one JSON object as one record and follows a custom nested mapping", async () => {
    const filePath = await writeTemp("nested.json", JSON.stringify({
      ticket: { body: "Escalate incident A-17 to the network duty officer.", number: "A-17" },
      meta: { owner: "Ozge" },
      rating: 4.5,
      active: true,
      recordId: "inside-metadata",
    }));
    const format = fileFormatFor(".json")!;
    const { documents, warnings } = await loadFileDocuments({
      filePath,
      extension: ".json",
      sourceType: format.sourceType,
      jsonMapping: {
        textField: "ticket.body",
        idField: "ticket.number",
        metadataFields: ["meta.owner", "rating", "active", "recordId", "missing"],
      },
    });
    assert.deepEqual(warnings, []);
    assert.equal(documents.length, 1);
    assert.equal(documents[0].pageContent, "Escalate incident A-17 to the network duty officer.");
    assert.equal(documents[0].metadata.recordId, "A-17");
    assert.equal(documents[0].metadata[jsonMetadataKey("meta.owner")], "Ozge");
    assert.equal(documents[0].metadata[jsonMetadataKey("rating")], 4.5);
    assert.equal(documents[0].metadata[jsonMetadataKey("active")], true);
    assert.equal(documents[0].metadata[jsonMetadataKey("recordId")], "inside-metadata", "an explicit field named recordId is copied under its generated key");
    assert.equal(documents[0].metadata.recordId, "A-17", "the location still comes from the id field");
    assert.equal(documents[0].metadata[jsonMetadataKey("missing")], undefined);
  });

  it("reads JSON Lines one record per non-empty line and uses the line as a record's fallback id", async () => {
    const filePath = await writeTemp("events.jsonl", [
      JSON.stringify({ text: "First line without an id.", kind: "alpha" }),
      "",
      JSON.stringify({ text: "Third line without an id.", kind: "beta" }),
      JSON.stringify({ label: "no text" }),
    ].join("\n"));
    const { documents, warnings } = await load(filePath);
    assert.deepEqual(documents.map((document) => document.metadata.recordId), ["1", "3"]);
    assert.deepEqual(documents.map((document) => document.pageContent), [
      "First line without an id.",
      "Third line without an id.",
    ]);
    assert.equal(documents[0].metadata[jsonMetadataKey("kind")], "alpha");
    assert.deepEqual(warnings.map((warning) => warning.code), ["FILE_RECORDS_SKIPPED"]);
    assert.match(warnings[0].message, /1 JSON record skipped/);
  });

  it("lets a collection choose no record id field, without losing a citeable position", async () => {
    const filePath = await writeTemp("position.json", JSON.stringify([
      { text: "The first positional record." },
      { text: "The second positional record." },
    ]));
    const format = fileFormatFor(".json")!;
    const { documents } = await loadFileDocuments({
      filePath,
      extension: ".json",
      sourceType: format.sourceType,
      jsonMapping: { textField: "text", idField: null, metadataFields: [] },
    });
    assert.deepEqual(documents.map((document) => document.metadata.recordId), ["1", "2"]);
    assert.equal(documents[0].metadata[jsonMetadataKey("text")], undefined);
    assert.equal(Object.keys(documents[0].metadata).some((key) => key.startsWith("json_")), false);
  });

  it("stores record metadata under database-safe keys that cannot collide with index metadata", async () => {
    for (const field of ["category", "author.name", "customer-id"]) {
      const key = jsonMetadataKey(field);
      assert.match(key, /^json_[A-Za-z0-9_]+_[0-9a-f]{10}$/);
      assert.ok(key.length <= 100);
      assert.notEqual(key, field);
    }
    assert.notEqual(jsonMetadataKey("author.name"), jsonMetadataKey("author/name"));
    assert.equal(jsonMetadataKey("author.name"), jsonMetadataKey("author.name"));
  });

  it("does not store a non-finite number as metadata", async () => {
    const filePath = await writeTemp("non-finite.json", '{"id":"n","text":"A finite metadata test.","rating":1e999}');
    const { documents, warnings } = await load(filePath);
    assert.deepEqual(warnings, []);
    assert.equal(documents.length, 1);
    assert.equal(documents[0].metadata[jsonMetadataKey("rating")], undefined);
  });

  it("rejects malformed JSON and malformed JSON Lines as unreadable files", async () => {
    await assert.rejects(load(await writeTemp("broken.json", "{ not json")), /Invalid JSON/);
    await assert.rejects(load(await writeTemp("broken.jsonl", '{"text":"ok"}\n{"text":')), /Invalid JSON on line 2/);
  });
});

/** A minimal EPUB: a package file in OEBPS/, chapters under Text/, and the given spine item order. */
async function writeEpub(
  name: string,
  options: {
    chapters?: Array<{ href: string; mediaType?: string; body: string }>;
    spine?: string[];
    /** `null` writes the package file without a namespace, the shape of an EPUB 2 book. */
    opfNamespace?: string | null;
    opfVersion?: string;
    /** Where the package file sits in the zip; its folder is what a relative manifest href is counted from. */
    opfPath?: string;
    /** Where the chapter files sit; empty writes them at the archive root. */
    chapterPrefix?: string;
    /** Entries the spine never reads: images, fonts, and anything else an illustrated book carries. */
    extraEntries?: Array<{ name: string; data: string | Buffer }>;
  } = {},
): Promise<string> {
  const chapters = options.chapters ?? [
    {
      href: "Text/ch%201.xhtml",
      body: `<?xml version="1.0" encoding="UTF-8"?>
        <html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter One</title><style>p{color:red}</style></head>
        <body><nav>Site menu</nav><h1>Chapter One</h1><p>It was a bright cold day in April.</p></body></html>`,
    },
    {
      href: "Text/ch2.xhtml",
      body: `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter Two</title></head>
        <body><h1>Chapter Two</h1><p>Winston Smith worked in the Records Department.</p></body></html>`,
    },
  ];
  const spine = options.spine ?? chapters.map((_chapter, index) => `ch${index + 1}`);

  const opfPath = options.opfPath ?? "OEBPS/content.opf";
  const chapterPrefix = options.chapterPrefix ?? "OEBPS/";

  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip");
  zip.file("META-INF/container.xml", `<?xml version="1.0"?>
    <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles><rootfile full-path="${opfPath}" media-type="application/oebps-package+xml"/></rootfiles>
    </container>`);
  const manifest = chapters.map((chapter, index) => {
    const mediaType = chapter.mediaType ?? "application/xhtml+xml";
    return `<item id="ch${index + 1}" href="${chapter.href}" media-type="${mediaType}"/>`;
  }).join("\n            ");
  const namespace = options.opfNamespace === null ? "" : ` xmlns="${options.opfNamespace ?? "http://www.idpf.org/2007/opf"}"`;
  zip.file(decodeURIComponent(opfPath), `<?xml version="1.0"?>
    <package${namespace} version="${options.opfVersion ?? "3.0"}" unique-identifier="id">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Test Book</dc:title><dc:identifier id="id">test-book</dc:identifier></metadata>
      <manifest>
            ${manifest}
      </manifest>
      <spine>${spine.map((idref) => `<itemref idref="${idref}"/>`).join("")}</spine>
    </package>`);
  for (const chapter of chapters) {
    zip.file(`${chapterPrefix}${decodeURIComponent(chapter.href.replace(/^\//, ""))}`, chapter.body);
  }
  for (const entry of options.extraEntries ?? []) zip.file(entry.name, entry.data);
  return writeTemp(name, await zip.generateAsync({ type: "nodebuffer" }));
}

describe("EPUB", () => {
  it("gives one document per spine chapter in book order, with headings and without styles and navigation", async () => {
    const { documents, warnings } = await load(await writeEpub("book.epub"));
    assert.deepEqual(warnings, []);
    assert.equal(documents.length, 2);
    assert.match(documents[0].pageContent, /^# Chapter One$/m);
    assert.match(documents[0].pageContent, /bright cold day in April/);
    assert.ok(!documents[0].pageContent.includes("Site menu"), "navigation is dropped");
    assert.ok(!documents[0].pageContent.includes("color:red"), "styles are dropped");
    assert.match(documents[1].pageContent, /^# Chapter Two$/m);
    assert.match(documents[1].pageContent, /Records Department/);
    assert.ok(documents.every((document) => document.metadata.chunking === "markdown" && document.metadata.sourceType === "epub"));
  });

  it("follows the spine order, not the manifest order, and skips non-text spine items", async () => {
    const { documents } = await load(await writeEpub("reordered.epub", {
      chapters: [
        { href: "Text/cover.svg", mediaType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg"></svg>` },
        { href: "Text/a.xhtml", body: `<html><body><h1>First</h1><p>Alpha text.</p></body></html>` },
        { href: "Text/b.xhtml", body: `<html><body><h1>Second</h1><p>Beta text.</p></body></html>` },
      ],
      // The spine reads the third chapter first, the second next, and never opens the SVG cover.
      spine: ["ch3", "ch2"],
    }));
    assert.deepEqual(documents.map((document) => document.pageContent.match(/^# (.+)$/m)?.[1]), ["Second", "First"]);
  });

  it("warns FILE_HAS_NO_TEXT for an EPUB whose chapters have no readable text", async () => {
    const { documents, warnings } = await load(await writeEpub("empty.epub", {
      chapters: [{ href: "Text/cover.svg", mediaType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg"></svg>` }],
    }));
    assert.equal(documents.length, 0);
    assert.deepEqual(warnings.map((warning) => warning.code), ["FILE_HAS_NO_TEXT"]);
  });

  it("reads an EPUB 2 book, whose package file carries no namespace", async () => {
    const { documents, warnings } = await load(await writeEpub("epub2.epub", { opfVersion: "2.0", opfNamespace: null }));
    assert.deepEqual(warnings, []);
    assert.equal(documents.length, 2);
    assert.match(documents[0].pageContent, /^# Chapter One$/m);
    assert.match(documents[1].pageContent, /Records Department/);
  });

  it("finds a package file whose path is percent-encoded in container.xml", async () => {
    const { documents, warnings } = await load(await writeEpub("encoded-package.epub", { opfPath: "OEBPS/my%20book.opf" }));
    assert.deepEqual(warnings, []);
    assert.equal(documents.length, 2);
    assert.match(documents[0].pageContent, /bright cold day in April/);
  });

  it("counts an absolute manifest href from the archive root, not from the package file's folder", async () => {
    const { documents, warnings } = await load(await writeEpub("absolute-href.epub", {
      opfPath: "OEBPS/content.opf",
      chapterPrefix: "",
      chapters: [{ href: "/Text/ch1.xhtml", body: `<html><body><h1>At the root</h1><p>Text under Text/.</p></body></html>` }],
    }));
    assert.deepEqual(warnings, []);
    assert.equal(documents.length, 1);
    assert.match(documents[0].pageContent, /Text under Text\//);
  });

  it("reads a book whose package file sits in the zip root", async () => {
    const zip = new JSZip();
    zip.file("mimetype", "application/epub+zip");
    zip.file("META-INF/container.xml", `<?xml version="1.0"?>
      <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
        <rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles>
      </container>`);
    zip.file("content.opf", `<?xml version="1.0"?>
      <package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Root Book</dc:title></metadata>
        <manifest><item id="c1" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest>
        <spine><itemref idref="c1"/></spine>
      </package>`);
    zip.file("chapter.xhtml", `<html><body><h1>Root Chapter</h1><p>Text at the root.</p></body></html>`);
    const { documents, warnings } = await load(await writeTemp("root.epub", await zip.generateAsync({ type: "nodebuffer" })));
    assert.deepEqual(warnings, []);
    assert.equal(documents.length, 1);
    assert.match(documents[0].pageContent, /Text at the root\./);
  });
});

/**
 * A book a DRM scheme stores: the entry holds AES-256-CBC ciphertext of the chapter (stored, not deflated, as the
 * OCF spec advises) and `META-INF/encryption.xml` names it, the shape EPUB 3.3 §4.2.6.3.2 requires of an encrypted
 * resource and Readium LCP follows. `references` overrides the `CipherReference` when a test needs another shape
 * of the same entry.
 */
async function writeProtectedEpub(
  name: string,
  encrypted: string[],
  references?: string[],
): Promise<string> {
  const chapters = [
    { href: "Text/ch1.xhtml", body: `<html><body><h1>Chapter One</h1><p>It was a bright cold day in April.</p></body></html>` },
    { href: "Text/ch2.xhtml", body: `<html><body><h1>Chapter Two</h1><p>Winston Smith worked in the Records Department.</p></body></html>` },
  ];
  const key = randomBytes(32);
  const entries = chapters.map((chapter) => {
    if (!encrypted.includes(chapter.href)) return { name: `OEBPS/${chapter.href}`, data: chapter.body };
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-256-cbc", key, iv);
    const ciphertext = Buffer.concat([cipher.update(chapter.body, "utf8"), cipher.final()]);
    return { name: `OEBPS/${chapter.href}`, data: Buffer.concat([iv, ciphertext]) };
  });
  const encryption = (references ?? encrypted.map((href) =>
    `<enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/>`
    + `<ds:KeyInfo><ds:RetrievalMethod URI="license.lcpl#/encryption/content_key" Type="http://readium.org/2014/01/lcp#EncryptedContentKey"/></ds:KeyInfo>`
    + `<enc:CipherData><enc:CipherReference URI="OEBPS/${href}"/></enc:CipherData></enc:EncryptedData>`)).join("");
  return writeEpub(name, {
    chapters,
    extraEntries: [
      ...entries,
      {
        name: "META-INF/encryption.xml",
        data: `<?xml version="1.0"?>
          <encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#" xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${encryption}</encryption>`,
      },
      { name: "META-INF/license.lcpl", data: `{"id":"urn:uuid:protected","links":{}}` },
    ],
  });
}

/** A book whose font is obfuscated the way EPUB 3.3 §4.4 says: the first 1040 bytes XORed with the SHA-1 key. */
async function writeFontObfuscatedEpub(name: string): Promise<string> {
  const key = createHash("sha1").update("urn:uuid:font-book", "utf8").digest();
  const raw = Buffer.from(Array.from({ length: 2000 }, (_unused, index) => (index * 7 + 3) % 256));
  const obfuscated = Buffer.from(raw);
  for (let index = 0; index < 1040; index++) obfuscated[index] = raw[index] ^ key[index % 20];
  return writeEpub(name, {
    chapters: [{ href: "Text/ch1.xhtml", body: `<html><body><h1>Chapter One</h1><p>It was a bright cold day in April.</p></body></html>` }],
    extraEntries: [
      { name: "OEBPS/Fonts/Book.woff2", data: obfuscated },
      {
        name: "META-INF/encryption.xml",
        data: `<?xml version="1.0"?>
          <encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
            <enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
            <enc:CipherData><enc:CipherReference URI="OEBPS/Fonts/Book.woff2"/></enc:CipherData></enc:EncryptedData>
          </encryption>`,
      },
    ],
  });
}

describe("protected e-books", () => {
  it("indexes the readable chapters of a DRM book and warns about the encrypted one, never its ciphertext", async () => {
    const { documents, warnings } = await load(await writeProtectedEpub("drm.epub", ["Text/ch2.xhtml"]));
    assert.equal(documents.length, 1);
    assert.match(documents[0].pageContent, /bright cold day in April/);
    assert.ok(!documents.some((document) => document.pageContent.includes("Records Department")), "the ciphertext chapter is not indexed");
    assert.deepEqual(warnings.map((warning) => warning.code), ["FILE_ENCRYPTED_PARTS"]);
    assert.match(warnings[0].message, /1 of this e-book's 2 chapters are encrypted/);
  });

  it("refuses a DRM book whose every chapter is encrypted, instead of indexing its ciphertext", async () => {
    const filePath = await writeProtectedEpub("drm-all.epub", ["Text/ch1.xhtml", "Text/ch2.xhtml"]);
    await assert.rejects(() => load(filePath), /2 chapters are encrypted, so its text cannot be read/);
  });

  it("counts a chapter named by a fragment URI as encrypted too", async () => {
    const { documents, warnings } = await load(await writeProtectedEpub("drm-fragment.epub", ["Text/ch2.xhtml"], [
      `<enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>`
      + `<enc:CipherData><enc:CipherReference URI="OEBPS/Text/ch2.xhtml#xpointer(id('p1'))"/></enc:CipherData></enc:EncryptedData>`,
    ]));
    assert.equal(documents.length, 1);
    assert.deepEqual(warnings.map((warning) => warning.code), ["FILE_ENCRYPTED_PARTS"]);
  });

  it("reads a book whose only protection is an obfuscated font", async () => {
    const { documents, warnings } = await load(await writeFontObfuscatedEpub("obfuscated-font.epub"));
    assert.deepEqual(warnings, []);
    assert.equal(documents.length, 1);
    assert.match(documents[0].pageContent, /bright cold day in April/);
  });

  it("refuses an archive whose entries are encrypted with a password", async () => {
    const filePath = await writeEpub("password.epub");
    const bytes = Buffer.from(await fs.readFile(filePath));
    const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    let record = bytes.indexOf(signature);
    while (record >= 0) {
      bytes.writeUInt16LE(bytes.readUInt16LE(record + 8) | 0x0001, record + 8);
      record = bytes.indexOf(signature, record + 46 + bytes.readUInt16LE(record + 28));
    }
    const patched = await writeTemp("password.epub", bytes);
    await assert.rejects(() => load(patched), /Encrypted zip are not supported/);
  });
});

describe("broken files", () => {
  for (const extension of [".pptx", ".xlsx", ".docx", ".epub"]) {
    it(`rejects random bytes saved as ${extension}`, async () => {
      const filePath = await writeTemp(`broken${extension}`, randomBytes(2048));
      await assert.rejects(() => load(filePath));
    });
  }
});

/** A minimal presentation: `slides` in presentation order, plus whatever entries the test asks for. */
async function writePptx(
  name: string,
  slides: string[],
  extraEntries: Array<{ name: string; data: string | Buffer }> = [],
): Promise<string> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`);
  zip.file("_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  </Relationships>`);
  zip.file("ppt/presentation.xml", `<?xml version="1.0"?>
    <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <p:sldIdLst>${slides.map((_slide, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`).join("")}</p:sldIdLst>
    </p:presentation>`);
  zip.file("ppt/_rels/presentation.xml.rels", `<?xml version="1.0"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      ${slides.map((_slide, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${index + 1}.xml"/>`).join("")}
    </Relationships>`);
  slides.forEach((body, index) => zip.file(`ppt/slides/slide${index + 1}.xml`, body));
  for (const entry of extraEntries) zip.file(entry.name, entry.data);
  return writeTemp(name, await zip.generateAsync({ type: "nodebuffer" }));
}

function slideXml(title: string, text: string): string {
  const shape = (type: string, value: string): string => `<p:sp>
    <p:nvSpPr><p:cNvPr id="1" name="${type}"/><p:nvPr><p:ph type="${type}"/></p:nvPr></p:nvSpPr>
    <p:txBody><a:p><a:r><a:t>${value}</a:t></a:r></a:p></p:txBody>
  </p:sp>`;
  return `<?xml version="1.0"?>
    <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree>${shape("title", title)}${shape("body", text)}</p:spTree></p:cSld>
    </p:sld>`;
}

/** The two readers that open a zip with JSZip (EPUB and PPTX) refuse an archive that would cost too much memory. */
describe("archive limits", () => {
  const epubWithExtraEntries = async (): Promise<string> => {
    const zip = new JSZip();
    zip.file("mimetype", "application/epub+zip");
    for (let index = 0; index <= ZIP_MAX_ENTRIES; index++) {
      zip.file(`OEBPS/part${index}.xhtml`, `<html><body><h1>Part ${index}</h1><p>Text.</p></body></html>`);
    }
    return writeTemp("many-entries.epub", await zip.generateAsync({ type: "nodebuffer" }));
  };

  it("refuses an archive with more entries than the limit", async () => {
    const filePath = await epubWithExtraEntries();
    await assert.rejects(() => load(filePath), new RegExp(`more than the limit of ${ZIP_MAX_ENTRIES}`));
  });

  it("refuses an e-book whose chapter declares more than the limit unpacks to", async () => {
    const filePath = await writeEpub("bomb.epub");
    await declareUncompressedSize(filePath, "OEBPS/Text/ch2.xhtml", ZIP_MAX_UNCOMPRESSED_BYTES + 1);
    await assert.rejects(
      () => load(filePath),
      new RegExp(`more than ${ZIP_MAX_UNCOMPRESSED_BYTES / (1024 * 1024)} MB`),
    );
  });

  it("reads an illustrated e-book whose images and fonts declare more than the limit", async () => {
    const filePath = await writeEpub("illustrated.epub", {
      chapters: [{ href: "Text/ch1.xhtml", body: `<html><body><h1>Chapter One</h1><p>It was a bright cold day.</p></body></html>` }],
      extraEntries: [
        { name: "OEBPS/Images/cover.png", data: Buffer.alloc(4096, 7) },
        { name: "OEBPS/Fonts/Book.woff2", data: Buffer.alloc(4096, 9) },
      ],
    });
    for (const entry of ["OEBPS/Images/cover.png", "OEBPS/Fonts/Book.woff2"]) {
      await declareUncompressedSize(filePath, entry, ZIP_MAX_UNCOMPRESSED_BYTES);
    }
    const { documents, warnings } = await load(filePath);
    assert.deepEqual(warnings, []);
    assert.equal(documents.length, 1);
    assert.match(documents[0].pageContent, /bright cold day/);
  });

  it("reads a presentation whose media declare more than the limit", async () => {
    const filePath = await writePptx("media.pptx", [slideXml("Targets", "Renewals exceed 91 percent.")], [
      { name: "ppt/media/video1.mp4", data: Buffer.alloc(4096, 7) },
    ]);
    await declareUncompressedSize(filePath, "ppt/media/video1.mp4", ZIP_MAX_UNCOMPRESSED_BYTES);
    const { documents } = await load(filePath);
    assert.equal(documents.length, 1);
    assert.match(documents[0].pageContent, /Renewals exceed 91 percent/);
  });

  it("refuses a presentation with more entries than the limit", async () => {
    const extraEntries = Array.from({ length: ZIP_MAX_ENTRIES }, (_unused, index) => ({
      name: `ppt/media/part${index}.bin`,
      data: Buffer.alloc(16, 3),
    }));
    const filePath = await writePptx("many-entries.pptx", [slideXml("Targets", "Renewals.")], extraEntries);
    await assert.rejects(() => load(filePath), new RegExp(`more than the limit of ${ZIP_MAX_ENTRIES}`));
  });

  it("refuses a presentation whose slide declares more than the limit unpacks to", async () => {
    const filePath = await writePptx("bomb.pptx", [slideXml("Targets", "Renewals exceed 91 percent.")]);
    await declareUncompressedSize(filePath, "ppt/slides/slide1.xml", ZIP_MAX_UNCOMPRESSED_BYTES + 1);
    await assert.rejects(
      () => load(filePath),
      new RegExp(`more than ${ZIP_MAX_UNCOMPRESSED_BYTES / (1024 * 1024)} MB`),
    );
  });

  // The fixture patches the central directory of a real archive, so it must leave the rest of that archive alone:
  // an entry lost by the patch would make every test below it pass for a reason it does not say.
  it("leaves every other entry of the archive in place when one declared size is patched", async () => {
    const filePath = await writePptx("patched.pptx", [slideXml("Targets", "Renewals exceed 91 percent.")], [
      { name: "ppt/media/video1.mp4", data: Buffer.alloc(64, 7) },
      { name: "ppt/media/video2.mp4", data: Buffer.alloc(64, 8) },
      { name: "docProps/thumbnail.jpeg", data: Buffer.alloc(64, 9) },
    ]);
    await declareUncompressedSize(filePath, "ppt/media/video1.mp4", ZIP_MAX_UNCOMPRESSED_BYTES + 1);
    const archive = await loadZipFile(filePath);
    const entries = Object.entries(archive.zip.files).filter(([, entry]) => !entry.dir).map(([name]) => name).sort();
    assert.deepEqual(entries, [
      "[Content_Types].xml",
      "_rels/.rels",
      "docProps/thumbnail.jpeg",
      "ppt/_rels/presentation.xml.rels",
      "ppt/media/video1.mp4",
      "ppt/media/video2.mp4",
      "ppt/presentation.xml",
      "ppt/slides/slide1.xml",
    ]);
    // The record after the patched one still holds the bytes written into it, and its size is the one JSZip reads.
    const video2 = archive.zip.file("ppt/media/video2.mp4");
    assert.ok(video2, "the entry after the patched one is still there");
    assert.ok((await video2.async("nodebuffer")).equals(Buffer.alloc(64, 8)), "its bytes are the ones the archive was written with");
    assert.equal((video2 as unknown as { _data: { uncompressedSize: number } })._data.uncompressedSize, 64);
    assert.match((await archive.readText("ppt/slides/slide1.xml"))!, /Renewals exceed 91 percent/);
  });

  it("refuses an entry whose size JSZip does not report, instead of counting it as nothing", async () => {
    const filePath = await writeEpub("no-size.epub");
    const archive = await loadZipFile(filePath);
    // What a JSZip that renamed the private field would leave behind: the size is simply not there.
    const data = (archive.zip.files["OEBPS/Text/ch2.xhtml"] as unknown as { _data: Record<string, unknown> })._data;
    delete data.uncompressedSize;
    await assert.rejects(() => archive.readText("OEBPS/Text/ch2.xhtml"), /does not say how large/);
  });
});

describe("text encodings", () => {
  it("decodes UTF-16 LE with a BOM", async () => {
    const filePath = await writeTemp("utf16.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Merhaba dünya, İstanbul\nSecond line", "utf16le")]));
    const { documents, warnings } = await load(filePath);
    assert.equal(documents[0].pageContent, "Merhaba dünya, İstanbul\nSecond line");
    assert.deepEqual(warnings, []);
  });

  it("strips a UTF-8 BOM", async () => {
    const { documents } = await load(await writeTemp("bom.md", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# Title\n\nText")])));
    assert.equal(documents[0].pageContent, "# Title\n\nText");
  });

  it("reads invalid UTF-8 with a FILE_NOT_UTF8 warning", async () => {
    const filePath = await writeTemp("latin1.txt", Buffer.from("caf\xe9 au lait", "latin1"));
    const { documents, warnings } = await load(filePath);
    assert.match(documents[0].pageContent, /^caf. au lait$/);
    assert.deepEqual(warnings.map((warning) => warning.code), ["FILE_NOT_UTF8"]);
    assert.match(warnings[0].message, /not valid UTF-8/);
  });
});

describe("review fixes", () => {
  it("HTML and DOCX images become their alt text, never a data: URI", async () => {
    const filePath = await writeTemp("images.html", '<main><h1>Guide</h1><p>Before <img src="data:image/png;base64,AAAAAAAAAAAA" alt="Logo of Lumora"> after <img src="data:image/png;base64,BBBB"></p></main>');
    const { documents } = await load(filePath);
    assert.equal(documents.length, 1);
    assert.match(documents[0].pageContent, /Before Logo of Lumora after/);
    assert.doesNotMatch(documents[0].pageContent, /data:|base64/);
  });

  it("keeps an article's <header> (its title) and a page wrapped in a <form>", async () => {
    const article = await load(await writeTemp("article.html", "<article><header><h1>Release notes</h1></header><p>Body text.</p></article>"));
    assert.match(article.documents[0].pageContent, /^# Release notes/m);
    const wrapped = await load(await writeTemp("form.html", "<html><body><form><h2>Contact</h2><p>Call us on weekdays.</p></form></body></html>"));
    assert.deepEqual(wrapped.warnings, []);
    assert.match(wrapped.documents[0].pageContent, /Call us on weekdays/);
  });

  it("keeps one line per CSV row even when a cell holds a form feed or a Unicode line separator", async () => {
    const lineSeparator = String.fromCharCode(0x2028);
    const formFeed = String.fromCharCode(0x0c);
    const filePath = await writeTemp("breaks.csv", `Name,Note\nAda,first${lineSeparator}second\nBo,a${formFeed}b\nCy,plain\n`);
    const { documents } = await load(filePath);
    assert.equal(documents.length, 1);
    const lines = documents[0].pageContent.split("\n");
    assert.equal(lines.length, 3);
    assert.equal(documents[0].metadata.rowNumbers, "1,2,3");
    assert.equal(lines[0], "Name: Ada; Note: first second");
  });
});
