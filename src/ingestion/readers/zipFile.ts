import fs from "node:fs/promises";
import JSZip from "jszip";

/**
 * The two readers that open a zip with JSZip — EPUB and PPTX; DOCX goes through mammoth and XLSX through
 * read-excel-file, which read the archive themselves — open an archive an unknown person uploaded, and JSZip
 * inflates an entry when it is read: a 100 kB file whose chapters inflate to gigabytes would otherwise be indexed
 * until the parsing worker runs out of memory. Two limits keep that from happening, both on the same idea as
 * [src/ocr/imageSize.ts], which refuses a small PNG that declares a huge image before decoding it:
 *
 * - every entry is counted, because JSZip keeps an object for each one whatever its size;
 * - the entries a reader reads are counted before they are inflated, because those are the only ones JSZip
 *   inflates: an e-book's illustrations and fonts and a presentation's media are never read, so they are not
 *   counted, and an ordinary illustrated book is read.
 *
 * The sizes are read from the archive, so a file that lies about them is only stopped when its entry is read; the
 * limits are here to keep the ordinary case (one small file, a huge declared expansion) from costing memory, not to
 * be a sandbox.
 */
export const ZIP_MAX_ENTRIES = 2_000;
export const ZIP_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

/** An opened archive, and the only way a reader gets its entries out. */
export type ZipArchive = {
  /** The entries as JSZip parsed them: names, folders and what each declares. */
  readonly zip: JSZip;
  /** Whether the archive holds this entry, without reading it. */
  has(name: string): boolean;
  /**
   * One entry as text, or null when the archive has no such entry. Refuses before inflating it when the entry
   * declares more than is left of `ZIP_MAX_UNCOMPRESSED_BYTES`, so one read never costs more than the limit.
   */
  readText(name: string): Promise<string | null>;
};

/**
 * What an entry declares it unpacks to. JSZip keeps that in a private field (its own typings call it that); a JSZip
 * that no longer has it would make the size limit count nothing at all, so a missing size is an error, not 0.
 */
function declaredUncompressedSize(entry: JSZip.JSZipObject, name: string): number {
  const data = (entry as unknown as { _data?: { uncompressedSize?: unknown } })._data;
  if (typeof data?.uncompressedSize !== "number") {
    throw new Error(`JSZip does not say how large "${name}" unpacks to, so the archive size limit cannot be checked; the file is not read.`);
  }
  return data.uncompressedSize;
}

/** Opens an archive and checks how many entries it has, before anything in it is inflated. */
export async function loadZipFile(filePath: string): Promise<ZipArchive> {
  const zip = await JSZip.loadAsync(await fs.readFile(filePath));
  const entries = Object.values(zip.files).filter((entry) => !entry.dir);
  if (entries.length > ZIP_MAX_ENTRIES) {
    throw new Error(`This archive has ${entries.length} entries, more than the limit of ${ZIP_MAX_ENTRIES}; it is not read.`);
  }
  let unpacked = 0;
  return {
    zip,
    has: (name) => zip.file(name) !== null,
    readText: async (name) => {
      const entry = zip.file(name);
      if (!entry) return null;
      const declared = declaredUncompressedSize(entry, name);
      if (unpacked + declared > ZIP_MAX_UNCOMPRESSED_BYTES) {
        throw new Error(`Reading this archive would unpack more than ${ZIP_MAX_UNCOMPRESSED_BYTES / (1024 * 1024)} MB; it is not read.`);
      }
      unpacked += declared;
      return entry.async("string");
    },
  };
}
