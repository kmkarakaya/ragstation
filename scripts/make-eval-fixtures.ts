/**
 * Generates the retrieval-evaluation corpus into test/eval/corpus/ (`npx tsx scripts/make-eval-fixtures.ts`).
 *
 * A fictional company handbook ("Lumora Systems"): every fact appears in exactly ONE file, so the expected file of
 * a question in test/eval/questions.json is unambiguous. The generated files are committed; running this script
 * again reproduces them byte for byte (no clocks, no randomness; zip entries carry a fixed date).
 *
 * The PDF is written by hand (PDF 1.4, Helvetica) and the Office files are minimal OOXML packages built with jszip,
 * so no authoring tool is needed. They are valid enough for parsers (mammoth, pdf.js, zip + XML readers); the PPTX
 * has no slide master / notes master, which PowerPoint itself would want, but text extractors do not.
 *
 * `rag-kisa-rehber.epub` is not generated here: it is a hand-written e-book (a short RAG primer in Turkish, seven
 * chapters, `OPS/content.opf` names its author) committed as the evaluation fixture. This script leaves it alone.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "test", "eval", "corpus");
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
const WELCOME_TXT = `Welcome to Lumora Systems

Lumora Systems was founded in 2011 in the Estonian city of Tartu by Mara Veldkamp and Oskar Lindqvist. The two founders started in a rented garage with a single idea: a small sensor that tells a fleet manager where every vehicle is right now.

Today the company builds the Lumora Beacon platform, a fleet monitoring service that logistics firms across Europe use to follow their trucks, vans and trailers.

Our three values are Clarity, Care and Craft. We explain things plainly, we look after each other and our customers, and we take pride in work that is finished properly.

Your first day

Orientation starts at 9:30 in the Harbour Room on the second floor. Please collect your laptop from the IT desk before orientation begins, because the first session is hands-on.

Every new employee is paired with a buddy for their first 90 days. Your buddy answers the small questions that nobody writes down and joins you for lunch in your first week.

The company mascot is a lighthouse otter called Pip. You will find Pip on the mugs, the stickers and the login screen of the intranet.

Friday lunch is on the house: the whole team eats together at 12:15 in the canteen.
`;

// ---------------------------------------------------------------------------------------------------------------
// security-policy.md
// ---------------------------------------------------------------------------------------------------------------
const SECURITY_MD = `# Lumora Systems Security Policy

This policy applies to every employee, contractor and visitor who uses Lumora systems or enters a Lumora office.

## Accounts and passwords

- Passwords
  - Must be at least 14 characters long
  - Must be changed every 180 days
  - Must never be reused on another system
- Multi-factor authentication
  - Every account is protected by a Lumora Key hardware token
  - A lost token must be reported within 1 hour

## Data classification

Company data has four levels: Public, Internal, Confidential and Restricted. Restricted data may never leave the Narva data centre, and it may only be opened on a company laptop.

## Devices

All laptops use full-disk encryption with XTS-AES 256. Employees may not install software from outside the company app catalogue.

## Remote access

Connect to the corporate network with the VPN client:

\`\`\`bash
lumora-vpn connect --profile corp --duration 8h
\`\`\`

The VPN session closes automatically after 8 hours and has to be started again.

## Reporting an incident

Report any suspected security incident within 2 hours to the security desk at security-desk@lumora.example. Do not try to investigate on your own.

### Severity levels

- Level 1: a single account is affected
- Level 2: several accounts or one server are affected
- Level 3: customer data may have been exposed
`;

// ---------------------------------------------------------------------------------------------------------------
// employee-handbook.pdf (hand-written PDF 1.4)
// ---------------------------------------------------------------------------------------------------------------
type PdfLine = { text: string; size?: number; y?: number } | { raw: string };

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
    if ("raw" in line) {
      // Vector drawing operators and absolutely positioned text, for the ruled table of the parts catalog: the
      // table detection reads exactly these operators, so the fixture draws its grid the way a real generator does.
      ops.push(line.raw);
      continue;
    }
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

const HANDBOOK_PAGES: PdfLine[][] = [
  [
    { text: "Lumora Systems Employee Handbook", size: 20 },
    l("Edition for all offices"),
    gap(),
    h("1. Working hours"),
    l("Core hours are 10:00 to 15:00 local time. During core hours everyone is expected"),
    l("to be reachable by chat. Outside core hours employees organise their day freely"),
    l("as long as the agreed weekly hours are met."),
    gap(),
    l("Employees may work remotely up to three days per week. Teams agree on a fixed"),
    l("office day so that meetings with the whole team can happen in person."),
    gap(),
    h("2. Dress code"),
    l("The dress code is casual. Employees who visit a customer site wear the navy"),
    l("Lumora jacket, which is handed out on the first day."),
  ],
  [
    h("3. Travel and expenses"),
    l("Business travel must be approved by the team lead before anything is booked."),
    l("While travelling, the meal allowance is 45 euros per day. Hotel stays are"),
    l("reimbursed up to 140 euros per night. Flights shorter than six hours are booked"),
    l("in economy class."),
    gap(),
    l("Expenses are claimed in the finance portal. Attach a photo of every receipt and"),
    l("choose the cost centre of your team. Claims are normally paid within ten days."),
    { text: "Receipts are mandatory for every claim. Any expense report that is submitted more", y: 100 },
    { text: "than forty-five days after the purchase date will be rejected unless the finance" },
  ],
  [
    { text: "director has granted a written exception before the deadline expires. Approved", y: PAGE_TOP },
    l("exceptions are paid with the next monthly salary run."),
    gap(),
    h("4. Equipment"),
    l("Laptops are replaced every 36 months. A broken laptop is replaced the same day"),
    l("from the IT desk stock. Employees who work from home receive a one-time monitor"),
    l("allowance of 250 euros."),
    gap(),
    h("5. Performance reviews"),
    l("Performance reviews are held twice a year, in April and October. Each review is a"),
    l("conversation between the employee and the team lead, and the employee writes a"),
    l("short self-assessment beforehand."),
  ],
  [
    h("6. Booking trips"),
    l("All trips are booked through the Voyager portal. Bookings made anywhere else are"),
    l("not reimbursed, because the portal applies the negotiated hotel and airline rates."),
    gap(),
    h("7. Leaving the company"),
    l("The notice period is two months for every employee. On the last working day the"),
    l("badge is handed in at the reception desk."),
    gap(),
    l("Company equipment must be returned within 5 working days after the last day of"),
    l("employment. An HR partner invites every leaver to an exit interview."),
    gap(),
    h("8. Raising a concern"),
    l("Anyone who sees behaviour that conflicts with our values can call the Speak-Up"),
    l("line. Calls are answered by an external service and can be anonymous."),
  ],
];

// ---------------------------------------------------------------------------------------------------------------
// parts-catalog.pdf: a ruled table between narrative paragraphs, drawn with the line operators a real generator
// emits. The numbers carry no unit in their cells — the unit is in the header, exactly as in real catalogs — so a
// row read as bare flow text ("XR-200 coupling 0.8 45 310") does not say which number is the weight, while a row
// read as a table row does ("Weight (kg): 0.8").
// ---------------------------------------------------------------------------------------------------------------
function catalogTableOps(): string[] {
  const ops: string[] = ["1 w"];
  const cols = [72, 216, 312, 408, 504];
  const rows = [600, 576, 552, 528, 504, 480];
  for (const x of cols) ops.push(`${x} ${rows[0]} m ${x} ${rows[rows.length - 1]} l S`);
  for (const y of rows) ops.push(`${cols[0]} ${y} m ${cols[cols.length - 1]} ${y} l S`);
  const data = [
    ["Part", "Weight (kg)", "Price (EUR)", "Stock"],
    ["XR-200 coupling", "0.8", "45", "310"],
    ["ZT-55 gasket", "0.05", "6", "2400"],
    ["BM-12 rotor", "3.4", "210", "25"],
    ["QN-7 valve", "1.2", "88", "140"],
  ];
  data.forEach((row, r) => {
    row.forEach((cell, c) => {
      ops.push(`BT /F1 11 Tf ${cols[c]! + 6} ${rows[r]! - 17} Td (${pdfEscape(cell)}) Tj ET`);
    });
  });
  return ops;
}

const CATALOG_PAGE: PdfLine[] = [
  { text: "Lumora Systems Spare Parts Catalog", size: 20 },
  l("Service edition, valid for all regions"),
  gap(),
  l("The table below lists the spare parts kept at the central warehouse. Weights are"),
  l("per piece and include the packaging. Prices are net prices before the regional"),
  l("surcharge and are renegotiated every spring."),
  { raw: catalogTableOps().join("\n") },
  { text: "Parts marked as consumables are not part of this table; they are ordered through", y: 430 },
  l("the maintenance portal. Warranty replacements of any part above are free within"),
  l("the first two years after the machine's installation date."),
];

// ---------------------------------------------------------------------------------------------------------------
// benefits.docx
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
  return `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(border).join("")}</w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${body}</w:tbl>`;
}

async function buildDocx(): Promise<Buffer> {
  const body = [
    wPara("Benefits at Lumora Systems", "Heading1"),
    wPara("This page describes what every Lumora employee receives in addition to the salary."),
    wPara("Health and wellbeing", "Heading2"),
    wPara("Every employee receives private health insurance that covers 90 percent of dental costs. In addition, a wellness budget of 600 euros per year can be spent on anything that supports health."),
    wPara("Perks", "Heading2"),
    wPara("• Gym membership is reimbursed up to 40 euros per month"),
    wPara("• Fresh fruit is delivered to every office on Mondays and Thursdays"),
    wPara("• Employees can lease a bicycle through the company and pay it from the gross salary"),
    wPara("Time off", "Heading2"),
    wPara("Leave entitlements other than annual leave are listed in the table below."),
    wTable([
      ["Leave type", "Entitlement", "How to request"],
      ["Sick leave", "10 working days", "Tell your team lead on the first morning"],
      ["Parental leave", "16 weeks", "Apply 60 days before the start"],
      ["Study leave", "5 days per year", "Agree the dates with your team lead"],
    ]),
    wPara("Retirement", "Heading2"),
    wPara("The company matches pension contributions up to 6 percent of the gross salary."),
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
// sales-kickoff.pptx
// ---------------------------------------------------------------------------------------------------------------
const P_NS = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"`;
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

type Slide = { title: string; body: string[]; notes?: string };

const SLIDES: Slide[] = [
  { title: "Sales Kickoff 2027", body: ["Lumora Systems", "Ljubljana, 20 January"] },
  {
    title: "Targets for 2027",
    body: ["Revenue target: 48 million euros", "Net new customers: 140"],
    notes: "Stretch target: 52 million euros, but only if renewals exceed 91 percent.",
  },
  { title: "New markets", body: ["Expansion in 2027: Brazil and Japan", "Local partners sign in the first quarter"] },
  {
    title: "Pricing changes",
    body: ["Beacon Cloud subscription rises to 39 euros per device per month", "Annual contracts keep the old price until renewal"],
    notes: "Reps may approve discounts of up to 12 percent without VP sign-off.",
  },
  { title: "Next steps", body: ["Regional plans are due on 5 February", "Questions go to the sales operations channel"] },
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
// support-faq.html
// ---------------------------------------------------------------------------------------------------------------
const SUPPORT_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Lumora Support - Frequently Asked Questions</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { font-family: Arial, sans-serif; margin: 0; color: #1d2733; }
    nav ul { list-style: none; display: flex; gap: 24px; padding: 16px 32px; background: #0b2540; }
    nav a { color: #ffffff; text-decoration: none; }
    main { max-width: 760px; margin: 32px auto; }
    footer { text-align: center; padding: 24px; color: #5b6b7a; }
  </style>
  <script>
    window.dataLayer = window.dataLayer || [];
    var promoBanner = "Spring sale: free Beacon Mini carrying case with every order";
    function trackClick(label) { window.dataLayer.push({ event: "faq_click", label: label }); }
  </script>
</head>
<body>
  <nav>
    <ul>
      <li><a href="/products">Products</a></li>
      <li><a href="/downloads">Download centre</a></li>
      <li><a href="/community">Community forum</a></li>
      <li><a href="/status">System status</a></li>
      <li><a href="/contact">Contact sales</a></li>
    </ul>
  </nav>
  <main>
    <h1>Frequently asked questions</h1>

    <h2>What are the support hours?</h2>
    <p>The support team answers phone calls and chats Monday to Saturday, 08:00 to 20:00 CET. On Sundays and public holidays only the emergency line is staffed.</p>

    <h2>How do I reset my Beacon device?</h2>
    <p>Follow these steps to restore the factory settings:</p>
    <ul>
      <li>Unplug the power cable and wait for ten seconds.</li>
      <li>Hold the recessed reset button for 12 seconds while you plug the cable back in.</li>
      <li>Release the button when the status light flashes blue.</li>
    </ul>

    <h2>How fast do you respond to critical tickets?</h2>
    <p>A ticket marked critical receives a first response within 30 minutes, at any hour of the day. Normal tickets are answered the next working day.</p>

    <h2>Where do I find the serial number of my device?</h2>
    <p>The serial number is printed on a white label inside the battery compartment. It starts with the letters LSB followed by eight digits.</p>

    <h2>How do I reach priority support?</h2>
    <p>Customers with a premium plan can call the priority line on +372 555 0142. The line is answered by a named engineer.</p>
  </main>
  <footer>
    <p>&copy; Lumora Systems. All rights reserved. <a href="/privacy">Privacy notice</a> | <a href="/terms">Terms of use</a></p>
  </footer>
</body>
</html>
`;

// ---------------------------------------------------------------------------------------------------------------
// price-list.csv
// ---------------------------------------------------------------------------------------------------------------
const PRICE_ROWS: Array<[string, string, string, number]> = [
  ["LB-100", "Beacon Mini", "59.00", 12],
  ["LB-200", "Beacon Standard", "89.00", 24],
  ["LB-300", "Beacon Plus", "119.00", 24],
  ["LB-310", "\"Beacon Pro, outdoor kit\"", "249.00", 36],
  ["LB-400", "Beacon Max", "329.00", 36],
  ["LN-110", "Lantern Dock", "45.50", 12],
  ["LN-120", "Lantern Dock XL", "64.90", 12],
  ["LN-210", "Lantern Mount", "19.90", 6],
  ["LN-220", "Lantern Mount Heavy", "27.50", 6],
  ["LN-310", "Lantern Solar Panel", "79.00", 18],
  ["LN-320", "Lantern Solar Panel XL", "139.00", 18],
  ["PX-1010", "Prism Hub", "199.00", 24],
  ["PX-2020", "Prism Hub Max", "389.00", 36],
  ["PX-3030", "Prism Gateway", "459.00", 30],
  ["PX-3040", "Prism Gateway Rugged", "549.00", 30],
  ["PX-4010", "Prism Antenna", "34.90", 12],
  ["PX-4020", "Prism Antenna Long Range", "74.90", 12],
  ["RL-01", "Relay Mini", "29.00", 12],
  ["RL-02", "Relay Standard", "49.00", 12],
  ["RL-03", "Relay Industrial", "129.00", 48],
  ["RL-04", "Relay Cold Chain", "149.00", 42],
  ["AC-001", "Power Cable 2 m", "7.50", 6],
  ["AC-002", "Power Cable 5 m", "11.90", 6],
  ["AC-003", "CAN Bus Adapter", "22.00", 12],
  ["AC-004", "OBD-II Adapter", "18.50", 12],
  ["AC-005", "SIM Card Pack (10)", "39.00", 0],
  ["AC-006", "Mounting Kit Universal", "14.90", 6],
  ["AC-007", "Magnetic Mount", "12.90", 6],
  ["AC-008", "Tamper Seal Set", "9.90", 0],
  ["SN-101", "Temperature Probe", "24.00", 24],
  ["SN-102", "Humidity Probe", "26.00", 24],
  ["SN-103", "Door Sensor", "19.00", 24],
  ["SN-104", "Fuel Level Sensor", "84.00", 33],
  ["SN-105", "Tyre Pressure Sensor", "31.50", 18],
  ["SN-106", "Vibration Sensor", "41.00", 21],
  ["SV-100", "Installation Visit", "120.00", 3],
  ["SV-200", "Remote Setup", "45.00", 1],
  ["SV-300", "Training Day", "480.00", 0],
  ["SV-400", "Extended Warranty 1 Year", "99.00", 12],
  ["SV-500", "Spare Parts Pack", "149.00", 15],
];

const PRICE_CSV = ["product_code,name,price_eur,warranty_months", ...PRICE_ROWS.map((row) => row.join(","))].join("\n") + "\n";

// ---------------------------------------------------------------------------------------------------------------
// office-locations.xlsx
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

const OFFICES: Cell[][] = [
  ["City", "Country", "Headcount", "Floor area m2"],
  ["Tallinn (headquarters)", "Estonia", 212, 3400],
  ["Tartu", "Estonia", 64, 900],
  ["Riga", "Latvia", 48, 760],
  ["Vilnius", "Lithuania", 41, 700],
  ["Helsinki", "Finland", 33, 520],
  ["Stockholm", "Sweden", 27, 480],
  ["Warsaw", "Poland", 55, 880],
  ["Berlin", "Germany", 38, 640],
  ["Lisbon", "Portugal", 19, 310],
  ["Madrid", "Spain", 22, 350],
  ["Istanbul", "Turkey", 31, 450],
  ["Prague", "Czechia", 17, 280],
  ["Dublin", "Ireland", 14, 240],
  ["Amsterdam", "Netherlands", 26, 410],
  ["Oslo", "Norway", 12, 205],
];

const HOLIDAYS: Cell[][] = [
  ["Date", "Holiday", "Offices"],
  ["2027-01-01", "New Year", "All offices"],
  ["2027-02-24", "Independence Day", "Tallinn, Tartu"],
  ["2027-03-14", "Lantern Day", "All offices"],
  ["2027-04-23", "Turkish Children's Day", "Istanbul"],
  ["2027-05-01", "Spring Day", "All offices except Dublin"],
  ["2027-06-23", "Midsummer Eve", "Tallinn, Tartu, Riga, Vilnius"],
  ["2027-06-24", "Midsummer Day", "Tallinn, Tartu, Riga, Vilnius, Helsinki, Stockholm"],
  ["2027-08-20", "Harbour Cleanup Day", "Tallinn"],
  ["2027-10-03", "German Unity Day", "Berlin"],
  ["2027-10-25", "Cinder Festival", "Dublin"],
  ["2027-11-01", "All Saints", "Warsaw, Lisbon, Madrid"],
  ["2027-12-06", "Saint Nicholas Day", "Amsterdam, Warsaw"],
  ["2027-12-24", "Christmas Eve", "All offices"],
  ["2027-12-25", "Christmas Day", "All offices"],
  ["2027-12-31", "Year-end close", "All offices"],
];

async function buildXlsx(): Promise<Buffer> {
  return zipBuffer([
    ["[Content_Types].xml", `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ["_rels/.rels", `${XML_HEAD}<Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${REL_TYPE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `${XML_HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL_TYPE}"><sheets><sheet name="Offices" sheetId="1" r:id="rId1"/><sheet name="Holidays" sheetId="2" r:id="rId2"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `${XML_HEAD}<Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${REL_TYPE}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL_TYPE}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${REL_TYPE}/styles" Target="styles.xml"/></Relationships>`],
    ["xl/worksheets/sheet1.xml", sheetXml(OFFICES)],
    ["xl/worksheets/sheet2.xml", sheetXml(HOLIDAYS)],
    ["xl/styles.xml", `${XML_HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>`],
  ]);
}

// ---------------------------------------------------------------------------------------------------------------
// izin-politikasi.md (Turkish)
// ---------------------------------------------------------------------------------------------------------------
const IZIN_MD = `# İzin Politikası

Bu belge Lumora Systems İstanbul ofisinde çalışan herkes için geçerlidir.

## Yıllık izin

İstanbul ofisinde çalışan herkes yılda 20 iş günü ücretli yıllık izin hakkına sahiptir. Kullanılmayan izin günlerinden en fazla 5 günü bir sonraki yıla devredilebilir.

## Özel izinler

Evlilik izni 3 iş günüdür. Çalışanlar ayrıca doğum günlerinde 1 gün ücretli izin kullanabilir; bu günü başka bir tarihe ertelemek mümkün değildir.

## İzin talebi

İzin talepleri İK Portalı üzerinden en az 7 gün önce yapılır ve yöneticinin onayıyla kesinleşir. Şirket tatilleri takvimde ayrıca gösterilir.
`;

// ---------------------------------------------------------------------------------------------------------------
// fleet-alerts.json / service-escalations.jsonl (structured records)
// ---------------------------------------------------------------------------------------------------------------
const FLEET_ALERTS = [
  {
    id: "alert-temperature",
    severity: "critical",
    text: "The TEMP-HIGH alert means the cargo compartment has been above 8 degrees Celsius for fifteen minutes. The driver must move the affected cargo into the shaded bay and call the cold-chain desk before the route continues.",
  },
  {
    id: "alert-door",
    severity: "warning",
    text: "The DOOR-OPEN alert pages the duty fleet controller when a trailer door stays open for more than five minutes. The controller calls the driver and the customer before the vehicle may leave the stop.",
  },
  {
    id: "alert-battery",
    severity: "maintenance",
    text: "When the BATTERY-LOW alert repeats for two consecutive nights, the installer replaces the beacon battery at the next depot visit instead of waiting for the monthly inspection.",
  },
  {
    id: "alert-shock",
    severity: "critical",
    text: "A SHOCK-HARD alert over 12 g marks the delivery as a fragile-handling incident, and the claims team receives photographs of the packaging within one hour.",
  },
];
const FLEET_ALERTS_JSON = `${JSON.stringify(FLEET_ALERTS, null, 2)}\n`;

// sistem-kilavuzu.md (Turkish): base forms of the nouns the morphology question pairs inflect.
const SISTEM_MD = `# Sistem ve Süreç Kılavuzu

Bu belge Lumora Systems İstanbul ofisindeki operasyon süreçlerini anlatır.

## Envanter

Envanter sayımı her yıl Kasım ayında yapılır ve sayım sonuçları VERA-9 sistemine işlenir. Sayım sırasında eksik çıkan malzeme amirine bildirilir.

## Sözleşme

Sözleşme yenileme talepleri bitiş tarihinden en az 60 gün önce hukuk birimine iletilir. Yenileme kararı hukuk biriminin onayıyla kesinleşir.

## Arıza

Arıza kaydı açıldıktan sonra teknik servis 4 saat içinde müdahale eder. Müdahale tamamlanınca kayıt kapanış nedeniyle birlikte arşivlenir.

## Vardiya

Vardiya değişimleri iki hafta önceden vardiya planına işlenir. Plan dışı değişimler yalnızca vardiya amirinin onayıyla yapılır.

## Ödeme

Ödeme talimatları her ayın 25'inde muhasebeye teslim edilir. Geç kalan talimatlar bir sonraki ayın ödeme takvimine aktarılır.

## Başvuru

Başvuru sonuçları 10 iş günü içinde adaya bildirilir. Sonuç bildirimleri yalnızca yazılı olarak yapılır.`;

const SERVICE_ESCALATIONS = [
  {
    id: "esc-warehouse",
    team: "logistics",
    text: "A warehouse scanning outage is escalated to Ines Kask after thirty minutes because the picking lines cannot confirm parcels without the scanner service.",
  },
  {
    id: "esc-billing",
    team: "finance",
    text: "A duplicate invoice complaint is escalated to the revenue desk after one repeating customer report, and the finance controller freezes automatic reminders until the invoice pair is reviewed.",
  },
  {
    id: "esc-api",
    team: "platform",
    text: "When the customer API returns authentication faults for ten percent of requests, the incident bridge is opened by the platform duty engineer and customer success posts the first update within twenty minutes.",
  },
  {
    id: "esc-training",
    team: "enablement",
    text: "A request for installer certification in a new country goes to Marta Reyes, who schedules the training only after the local safety checklist is translated.",
  },
];
const SERVICE_ESCALATIONS_JSONL = `${SERVICE_ESCALATIONS.map((record) => JSON.stringify(record)).join("\n")}\n`;

// ---------------------------------------------------------------------------------------------------------------
async function main(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true });
  write("welcome.txt", WELCOME_TXT);
  write("security-policy.md", SECURITY_MD);
  write("employee-handbook.pdf", buildPdf(HANDBOOK_PAGES));
  write("parts-catalog.pdf", buildPdf([CATALOG_PAGE]));
  write("benefits.docx", await buildDocx());
  write("sales-kickoff.pptx", await buildPptx());
  write("support-faq.html", SUPPORT_HTML);
  write("price-list.csv", PRICE_CSV);
  write("office-locations.xlsx", await buildXlsx());
  write("izin-politikasi.md", IZIN_MD);
  write("sistem-kilavuzu.md", SISTEM_MD);
  write("fleet-alerts.json", FLEET_ALERTS_JSON);
  write("service-escalations.jsonl", SERVICE_ESCALATIONS_JSONL);
}

await main();
