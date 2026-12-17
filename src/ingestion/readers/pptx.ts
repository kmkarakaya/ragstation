import path from "node:path";
import JSZip from "jszip";
import { DOMParser } from "@xmldom/xmldom";
import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import { loadZipFile } from "./zipFile.js";
import type { FileReadResult } from "../formats.js";

const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL_NOTES = "/notesSlide";

/** Placeholders that hold furniture, not content: date, footer, slide number, slide image. */
const SKIPPED_PLACEHOLDERS = new Set(["dt", "ftr", "sldNum", "sldImg", "hdr"]);

type XmlElement = NonNullable<ReturnType<InstanceType<typeof DOMParser>["parseFromString"]>["documentElement"]>;

function parseXml(xml: string): XmlElement {
  const root = new DOMParser({ onError: () => undefined }).parseFromString(xml, "text/xml").documentElement;
  if (!root) throw new Error("Not a valid presentation: an XML part is empty.");
  return root;
}

function childElements(parent: XmlElement, namespace: string, name: string): XmlElement[] {
  const found: XmlElement[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && (node as XmlElement).localName === name && (node as XmlElement).namespaceURI === namespace) {
      found.push(node as XmlElement);
    }
  }
  return found;
}

function descendants(parent: XmlElement, namespace: string, name: string): XmlElement[] {
  return Array.from(parent.getElementsByTagNameNS(namespace, name)) as XmlElement[];
}

/** The text of one `a:p`: its runs and fields in order, a line break as a space. */
function paragraphText(paragraph: XmlElement): string {
  let text = "";
  const walk = (node: XmlElement): void => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType !== 1) continue;
      const element = child as XmlElement;
      if (element.namespaceURI !== NS_A) continue;
      if (element.localName === "t") text += element.textContent ?? "";
      else if (element.localName === "br") text += " ";
      else if (element.localName === "r" || element.localName === "fld") walk(element);
    }
  };
  walk(paragraph);
  return text.replace(/\s+/g, " ").trim();
}

type ShapeText = { placeholder: string | null; lines: string[] };

/** Shapes (and tables, and shapes inside groups) of a slide or notes page in reading order. */
function collectShapes(tree: XmlElement): ShapeText[] {
  const shapes: ShapeText[] = [];
  const visit = (parent: XmlElement): void => {
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      if (node.nodeType !== 1) continue;
      const element = node as XmlElement;
      if (element.namespaceURI !== NS_P) continue;
      if (element.localName === "grpSp") {
        visit(element);
      } else if (element.localName === "sp") {
        const ph = descendants(element, NS_P, "ph")[0];
        const placeholder = ph ? (ph.getAttribute("type") || "body") : null;
        const body = childElements(element, NS_P, "txBody")[0];
        const lines = body ? childElements(body, NS_A, "p").map(paragraphText).filter((line) => line.length > 0) : [];
        shapes.push({ placeholder, lines });
      } else if (element.localName === "graphicFrame") {
        const lines: string[] = [];
        for (const row of descendants(element, NS_A, "tr")) {
          const cells = childElements(row, NS_A, "tc").map((cell) => {
            const body = childElements(cell, NS_A, "txBody")[0];
            return body ? childElements(body, NS_A, "p").map(paragraphText).filter(Boolean).join(" ") : "";
          });
          if (cells.some((cell) => cell.length > 0)) lines.push(cells.join(" | "));
        }
        shapes.push({ placeholder: null, lines });
      }
    }
  };
  const spTree = descendants(tree, NS_P, "spTree")[0];
  if (spTree) visit(spTree);
  return shapes;
}

type Relationship = { id: string; type: string; target: string };

function parseRelationships(xml: string, baseDir: string): Relationship[] {
  const root = parseXml(xml);
  return Array.from(root.getElementsByTagName("Relationship")).map((rel) => {
    const target = (rel as XmlElement).getAttribute("Target") ?? "";
    return {
      id: (rel as XmlElement).getAttribute("Id") ?? "",
      type: (rel as XmlElement).getAttribute("Type") ?? "",
      target: target.startsWith("/") ? target.slice(1) : path.posix.normalize(path.posix.join(baseDir, target)),
    };
  });
}

async function readEntry(zip: JSZip, name: string): Promise<string | null> {
  const entry = zip.file(name);
  return entry ? entry.async("string") : null;
}

/** Slide parts in presentation order; falls back to the numeric order of ppt/slides/slideN.xml. */
async function slidePaths(zip: JSZip): Promise<string[]> {
  const presentation = await readEntry(zip, "ppt/presentation.xml");
  const rels = await readEntry(zip, "ppt/_rels/presentation.xml.rels");
  if (presentation && rels) {
    const byId = new Map(parseRelationships(rels, "ppt").map((rel) => [rel.id, rel.target]));
    const ordered = descendants(parseXml(presentation), NS_P, "sldId")
      .map((slideId) => byId.get(slideId.getAttributeNS(NS_R, "id") ?? ""))
      .filter((target): target is string => typeof target === "string" && zip.file(target) !== null);
    if (ordered.length > 0) return ordered;
  }
  return Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((left, right) => Number(left.match(/(\d+)\.xml$/)![1]) - Number(right.match(/(\d+)\.xml$/)![1]));
}

async function slideNotes(zip: JSZip, slidePath: string): Promise<string[]> {
  const relsPath = `${path.posix.dirname(slidePath)}/_rels/${path.posix.basename(slidePath)}.rels`;
  const rels = await readEntry(zip, relsPath);
  if (!rels) return [];
  const notesPath = parseRelationships(rels, path.posix.dirname(slidePath)).find((rel) => rel.type.endsWith(REL_NOTES))?.target;
  const notes = notesPath ? await readEntry(zip, notesPath) : null;
  if (!notes) return [];
  return collectShapes(parseXml(notes))
    .filter((shape) => shape.placeholder === "body")
    .flatMap((shape) => shape.lines);
}

/** A PowerPoint (.pptx) file: one document per slide with text, `slideNumber` 1-based in presentation order. */
export class PptxLoader extends BaseDocumentLoader {
  constructor(private readonly filePath: string) {
    super();
  }

  async load(): Promise<Document[]> {
    const zip = await loadZipFile(this.filePath);
    const slides = await slidePaths(zip);
    if (slides.length === 0) throw new Error("Not a PowerPoint presentation: it has no slides.");
    const documents: Document[] = [];

    for (const [index, slidePath] of slides.entries()) {
      const xml = await readEntry(zip, slidePath);
      if (!xml) continue;
      const shapes = collectShapes(parseXml(xml)).filter((shape) => shape.placeholder === null || !SKIPPED_PLACEHOLDERS.has(shape.placeholder));
      const isTitle = (shape: ShapeText) => shape.placeholder === "title" || shape.placeholder === "ctrTitle";
      const title = shapes.filter(isTitle).flatMap((shape) => shape.lines).join(" ");
      const lines = shapes.filter((shape) => !isTitle(shape)).flatMap((shape) => shape.lines);
      const notes = await slideNotes(zip, slidePath);

      const parts: string[] = [];
      if (title) parts.push(`# ${title}`);
      parts.push(...lines);
      if (notes.length > 0) parts.push("Speaker notes:", ...notes);
      if (title.length === 0 && lines.length === 0 && notes.length === 0) continue;
      documents.push(new Document({
        pageContent: parts.join("\n"),
        metadata: { source: this.filePath, slideNumber: index + 1 },
      }));
    }
    return documents;
  }
}

export async function readPptx(filePath: string): Promise<FileReadResult> {
  return { documents: await new PptxLoader(filePath).load() };
}
