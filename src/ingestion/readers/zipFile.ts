import fs from "node:fs/promises";
import JSZip from "jszip";

/**
 * The zip readers (EPUB, DOCX, PPTX, XLSX) open an archive an unknown person uploaded, and JSZip inflates an entry
 * when it is read: a 100 kB file whose chapters inflate to gigabytes would otherwise be indexed until the parsing
 * worker runs out of memory. An archive is therefore refused before anything is inflated when it has more entries
 * than `ZIP_MAX_ENTRIES`, or when the sizes its own central directory declares add up to more than
 * `ZIP_MAX_UNCOMPRESSED_BYTES` — the same idea as [src/ocr/imageSize.ts], which refuses a small PNG that declares a
 * huge image before decoding it.
 *
 * The declared sizes are read from the archive, so a file that lies about them is only stopped when its entry is
 * read; the limits are here to keep the ordinary case (one small file, a huge declared expansion) from costing
 * memory, not to be a sandbox.
 */
export const ZIP_MAX_ENTRIES = 2_000;
export const ZIP_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

/** JSZip keeps what it parsed from the central directory in a private field (its own typings call it that). */
function declaredUncompressedSize(entry: JSZip.JSZipObject): number {
  const data = (entry as unknown as { _data?: { uncompressedSize?: unknown } })._data;
  return typeof data?.uncompressedSize === "number" ? data.uncompressedSize : 0;
}

/** Reads and checks an archive: how many entries it has, and how many bytes it declares it inflates to. */
export async function loadZipFile(filePath: string): Promise<JSZip> {
  const zip = await JSZip.loadAsync(await fs.readFile(filePath));
  const entries = Object.values(zip.files).filter((entry) => !entry.dir);
  if (entries.length > ZIP_MAX_ENTRIES) {
    throw new Error(`This archive has ${entries.length} entries, more than the limit of ${ZIP_MAX_ENTRIES}; it is not read.`);
  }
  let declared = 0;
  for (const entry of entries) declared += declaredUncompressedSize(entry);
  if (declared > ZIP_MAX_UNCOMPRESSED_BYTES) {
    throw new Error(`This archive holds more than ${ZIP_MAX_UNCOMPRESSED_BYTES / (1024 * 1024)} MB of text once unpacked; it is not read.`);
  }
  return zip;
}