import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { loadFileDocuments, type LoadedFile } from "../src/ingestion/pipeline.js";
import { fileFormatFor, FILE_FORMATS } from "../src/ingestion/formats.js";

const CORPUS = path.resolve("test/eval/corpus");

type Question = { id: string; expect: null | { file: string; contains?: string; section?: string; slide?: number; sheet?: string } };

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

describe("format registry", () => {
  it("lists the formats in the documented order", () => {
    assert.deepEqual(
      FILE_FORMATS.map((format) => format.extension),
      [".txt", ".md", ".pdf", ".png", ".jpg", ".jpeg", ".doc", ".docx", ".pptx", ".html", ".htm", ".csv", ".xlsx"],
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
        && (expected.sheet === undefined || document.metadata.sheet === expected.sheet));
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

describe("broken files", () => {
  for (const extension of [".pptx", ".xlsx", ".docx"]) {
    it(`rejects random bytes saved as ${extension}`, async () => {
      const filePath = await writeTemp(`broken${extension}`, randomBytes(2048));
      await assert.rejects(() => load(filePath));
    });
  }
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
