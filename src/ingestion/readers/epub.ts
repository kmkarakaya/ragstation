import path from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import { Document } from "@langchain/core/documents";
import { BaseDocumentLoader } from "@langchain/core/document_loaders/base";
import { htmlToMarkdown } from "./html.js";
import { loadZipFile, type ZipArchive } from "./zipFile.js";
import type { FileReadResult, FileWarning } from "../formats.js";

const OPF_MEDIA_TYPE = "application/oebps-package+xml";

/** The IDPF font obfuscation (EPUB 3.3 §4.4.5), the one `encryption.xml` algorithm that is not encryption. */
const FONT_OBFUSCATION_ALGORITHM = "http://www.idpf.org/2008/embedding";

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

/** A spine item that holds text: by its media type, or by its extension when the item names none. */
function isTextPart(item: { path: string; mediaType: string }): boolean {
  return TEXT_MEDIA_TYPES.has(item.mediaType)
    || (!item.mediaType && /\.(xhtml|html|htm)$/i.test(item.path));
}

/** The book's text files in reading order, from the spine of the package file (EPUB 2 and 3 both require one). */
async function chapterPaths(archive: ZipArchive): Promise<string[]> {
  const containerXml = await archive.readText("META-INF/container.xml");
  if (!containerXml) throw new Error("Not an EPUB: META-INF/container.xml is missing.");
  const rootfiles = descendantsNamed(parseXml(containerXml), "rootfile");
  const rootfile = rootfiles.find((candidate) => attribute(candidate, "media-type") === OPF_MEDIA_TYPE) ?? rootfiles[0];
  const opfPath = rootfile ? resolvePath("", attribute(rootfile, "full-path")) : "";
  const opfXml = opfPath ? await archive.readText(opfPath) : null;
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
    .filter((item) => isTextPart(item) && archive.has(item.path))
    .map((item) => item.path);
}

/**
 * The resources `META-INF/encryption.xml` names, as zip entry names; empty for a book that declares no encryption.
 *
 * The rule this keys on is the container's, not a vendor's: OCF encrypts whole files and the ciphertext replaces
 * the resource in the zip ("OCF encryption supports only the encryption of entire files within the container, not
 * parts of files", EPUB 3.3 §4.2.6.3.2), so the entries themselves are readable and only their bytes are not.
 * Readium LCP is one scheme that writes it this way. Each protected resource has an `EncryptedData` naming it in
 * `CipherData/CipherReference/@URI`. An entry whose algorithm is the font obfuscation is left out: it rewrites a
 * font's first 1040 bytes and keeps the rest, and a font is not a chapter.
 */
async function encryptedResourcePaths(archive: ZipArchive): Promise<Set<string>> {
  const xml = await archive.readText("META-INF/encryption.xml");
  if (!xml) return new Set();
  const paths = new Set<string>();
  for (const encryptedData of descendantsNamed(parseXml(xml), "EncryptedData")) {
    if (attribute(descendantsNamed(encryptedData, "EncryptionMethod")[0], "Algorithm") === FONT_OBFUSCATION_ALGORITHM) continue;
    // A fragment names a part of a file, so the file is what stands before the "#".
    const uri = attribute(descendantsNamed(encryptedData, "CipherReference")[0], "URI").split("#")[0];
    if (uri) paths.add(resolvePath("", uri));
  }
  return paths;
}

/**
 * An EPUB e-book: one Markdown document per chapter of the book's reading order; headings become sections.
 *
 * An entry is read as text: its bytes are decoded as UTF-8 and the encoding a chapter's prolog declares is not
 * read, because the XML and the EPUB specs require UTF-8 or UTF-16 for a content document, and a book that
 * declares windows-1252 (or anything else outside them) is indexed as its UTF-8 decoding, mojibake and all.
 *
 * A chapter `META-INF/encryption.xml` names as encrypted holds ciphertext, and reading it would index that
 * ciphertext as text. Such a chapter is skipped: the book is refused when nothing else is left to read, and the
 * skipped chapters are a warning when some chapters could be read.
 */
export class EpubLoader extends BaseDocumentLoader {
  warnings: FileWarning[] = [];

  constructor(private readonly filePath: string) {
    super();
  }

  async load(): Promise<Document[]> {
    const archive = await loadZipFile(this.filePath);
    const encrypted = await encryptedResourcePaths(archive);
    const chapters = await chapterPaths(archive);
    const locked = chapters.filter((chapter) => encrypted.has(chapter));
    const readable = chapters.filter((chapter) => !encrypted.has(chapter));
    if (locked.length > 0 && readable.length === 0) {
      throw new Error(`This e-book's ${locked.length} ${locked.length === 1 ? "chapter is" : "chapters are"} encrypted, so its text cannot be read; nothing of it is indexed.`);
    }
    if (locked.length > 0) {
      this.warnings = [{
        code: "FILE_ENCRYPTED_PARTS",
        message: `${locked.length} of this e-book's ${chapters.length} chapters are encrypted and cannot be read; the other ${readable.length} are in the index.`,
      }];
    }
    const documents: Document[] = [];
    for (const chapterPath of readable) {
      const xml = await archive.readText(chapterPath);
      if (!xml) continue;
      const markdown = htmlToMarkdown(xml);
      if (markdown.trim().length === 0) continue;
      documents.push(new Document({ pageContent: markdown, metadata: { source: this.filePath } }));
    }
    return documents;
  }
}

export async function readEpub(filePath: string): Promise<FileReadResult> {
  const loader = new EpubLoader(filePath);
  const documents = await loader.load();
  return { documents, warnings: loader.warnings };
}
