import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { DOMParser } from "@xmldom/xmldom";
import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import { htmlToMarkdown } from "./html.js";
import type { FileReadResult } from "../formats.js";

const CONTAINER_NS = "urn:oasis:names:tc:opendocument:xmlns:container";
const OPF_NS = "http://www.idpf.org/2007/opf";
const OPF_MEDIA_TYPE = "application/oebps-package+xml";

/** Spine items that hold text; covers, images and other parts of the book are skipped. */
const TEXT_MEDIA_TYPES = new Set(["application/xhtml+xml", "text/html"]);

type XmlElement = NonNullable<ReturnType<InstanceType<typeof DOMParser>["parseFromString"]>["documentElement"]>;

function parseXml(xml: string): XmlElement {
  const root = new DOMParser({ onError: () => undefined }).parseFromString(xml, "text/xml").documentElement;
  if (!root) throw new Error("Not a valid EPUB: an XML part is empty.");
  return root;
}

function elementsIn(parent: XmlElement, namespace: string, name: string): XmlElement[] {
  return Array.from(parent.getElementsByTagNameNS(namespace, name)) as XmlElement[];
}

function attribute(element: XmlElement | undefined, name: string): string {
  return element ? (element.getAttribute(name) ?? "") : "";
}

/** Resolves a manifest href (percent-encoded, relative to the package file) to a zip entry name. */
function resolveHref(baseDir: string, href: string): string {
  let decoded = href;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    // A malformed escape stays as written.
  }
  return path.posix.normalize(path.posix.join(baseDir, decoded));
}

async function readEntry(zip: JSZip, name: string): Promise<string | null> {
  const entry = zip.file(name);
  return entry ? entry.async("string") : null;
}

/** A spine item that holds text: by its media type, or by its extension when the item names none. */
function isTextPart(item: { path: string; mediaType: string }): boolean {
  return TEXT_MEDIA_TYPES.has(item.mediaType)
    || (!item.mediaType && /\.(xhtml|html|htm)$/i.test(item.path));
}

/** The book's text files in reading order, from the spine of the package file (EPUB 2 and 3 both require one). */
async function chapterPaths(zip: JSZip): Promise<string[]> {
  const containerXml = await readEntry(zip, "META-INF/container.xml");
  if (!containerXml) throw new Error("Not an EPUB: META-INF/container.xml is missing.");
  const rootfiles = elementsIn(parseXml(containerXml), CONTAINER_NS, "rootfile");
  const rootfile = rootfiles.find((candidate) => attribute(candidate, "media-type") === OPF_MEDIA_TYPE) ?? rootfiles[0];
  const opfPath = attribute(rootfile, "full-path");
  const opfXml = opfPath ? await readEntry(zip, opfPath) : null;
  if (!opfXml) throw new Error("Not an EPUB: the package file named by container.xml is missing.");

  const opf = parseXml(opfXml);
  const baseDir = path.posix.dirname(opfPath);
  const itemById = new Map<string, { path: string; mediaType: string }>();
  for (const item of elementsIn(opf, OPF_NS, "item")) {
    itemById.set(attribute(item, "id"), { path: resolveHref(baseDir, attribute(item, "href")), mediaType: attribute(item, "media-type") });
  }
  return elementsIn(opf, OPF_NS, "itemref")
    .map((itemref) => itemById.get(attribute(itemref, "idref")))
    .filter((item): item is { path: string; mediaType: string } => item !== undefined)
    .filter((item) => isTextPart(item) && zip.file(item.path) !== null)
    .map((item) => item.path);
}

/** An EPUB e-book: one Markdown document per chapter of the book's reading order; headings become sections. */
export class EpubLoader extends BaseDocumentLoader {
  constructor(private readonly filePath: string) {
    super();
  }

  async load(): Promise<Document[]> {
    const zip = await JSZip.loadAsync(await fs.readFile(this.filePath));
    const documents: Document[] = [];
    for (const chapterPath of await chapterPaths(zip)) {
      const xml = await readEntry(zip, chapterPath);
      if (!xml) continue;
      const markdown = htmlToMarkdown(xml);
      if (markdown.trim().length === 0) continue;
      documents.push(new Document({ pageContent: markdown, metadata: { source: this.filePath } }));
    }
    return documents;
  }
}

export async function readEpub(filePath: string): Promise<FileReadResult> {
  return { documents: await new EpubLoader(filePath).load() };
}
