import path from "node:path";
import JSZip from "jszip";
import { DOMParser } from "@xmldom/xmldom";
import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import { htmlToMarkdown } from "./html.js";
import { loadZipFile } from "./zipFile.js";
import type { FileReadResult } from "../formats.js";

const OPF_MEDIA_TYPE = "application/oebps-package+xml";

/** Spine items that hold text; covers, images and other parts of the book are skipped. */
const TEXT_MEDIA_TYPES = new Set(["application/xhtml+xml", "text/html"]);

type XmlElement = NonNullable<ReturnType<InstanceType<typeof DOMParser>["parseFromString"]>["documentElement"]>;

function parseXml(xml: string): XmlElement {
  const root = new DOMParser({ onError: () => undefined }).parseFromString(xml, "text/xml").documentElement;
  if (!root) throw new Error("Not a valid EPUB: an XML part is empty.");
  return root;
}

/**
 * Every descendant with this local name, whatever its namespace: an EPUB 3 package file is in
 * `http://www.idpf.org/2007/opf`, an EPUB 2 one carries no namespace at all, and both must be read.
 */
function descendantsNamed(parent: XmlElement, name: string): XmlElement[] {
  const found: XmlElement[] = [];
  const visit = (node: XmlElement): void => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType !== 1) continue;
      const element = child as XmlElement;
      if (element.localName === name) found.push(element);
      visit(element);
    }
  };
  visit(parent);
  return found;
}

function attribute(element: XmlElement | undefined, name: string): string {
  return element ? (element.getAttribute(name) ?? "") : "";
}

/**
 * Resolves a path from a package file (percent-encoded) to a zip entry name: an absolute one is counted from the
 * archive root, as the EPUB spec says, any other from `baseDir`. Used for the manifest hrefs and for the
 * container's `full-path` alike, so a package file with a space in its name is found too.
 */
function resolvePath(baseDir: string, encoded: string): string {
  let decoded = encoded;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    // A malformed escape stays as written.
  }
  return path.posix.normalize(decoded.startsWith("/") ? decoded.slice(1) : path.posix.join(baseDir, decoded));
}

/**
 * An entry as text. The bytes are decoded as UTF-8 and the encoding a chapter's prolog declares is not read: the
 * XML and the EPUB specs require UTF-8 or UTF-16 for a content document, and a book that declares windows-1252
 * (or anything else outside them) is indexed as its UTF-8 decoding, mojibake and all.
 */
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
  const rootfiles = descendantsNamed(parseXml(containerXml), "rootfile");
  const rootfile = rootfiles.find((candidate) => attribute(candidate, "media-type") === OPF_MEDIA_TYPE) ?? rootfiles[0];
  const opfPath = rootfile ? resolvePath("", attribute(rootfile, "full-path")) : "";
  const opfXml = opfPath ? await readEntry(zip, opfPath) : null;
  if (!opfXml) throw new Error("Not an EPUB: the package file named by container.xml is missing.");

  const opf = parseXml(opfXml);
  const baseDir = path.posix.dirname(opfPath);
  const itemById = new Map<string, { path: string; mediaType: string }>();
  for (const item of descendantsNamed(opf, "item")) {
    itemById.set(attribute(item, "id"), { path: resolvePath(baseDir, attribute(item, "href")), mediaType: attribute(item, "media-type") });
  }
  return descendantsNamed(opf, "itemref")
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
    const zip = await loadZipFile(this.filePath);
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
