import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { HttpError } from "../http/errors.js";
import {
  SUPPORTED_EXTENSIONS,
  listSourceFilePaths,
  sourceTypeForExtension,
} from "../ingestion/pipeline.js";
import type { OcrNeedReason } from "../ingestion/ocrNeed.js";
import type { DocumentOcrNeed } from "../collections/types.js";

/**
 * Documents of a collection, managed through the files API. Every collection's documents live in
 * `<uploadsDir>/<collection id>`; the folder is worked out from the id (never stored, never given by a client)
 * and every path is checked to stay inside it.
 */

export type CollectionFile = {
  /** Path relative to the collection folder, with "/" separators (an uploaded file: just its name). */
  name: string;
  sizeBytes: number;
  modifiedAt: string;
  /** Whether the indexer reads this file type. */
  supported: boolean;
  /**
   * Whether the file needs OCR to be searchable, and why (see src/ingestion/ocrNeed.ts): `image_file`,
   * `scanned_pages` (a PDF with pages that have no text layer), `has_text`, or `null` when RAGStation has not read
   * this file, or has not read it in this form (see withOcrNeeds). Never worked out here: it comes from the job
   * that read the file, or from an image's type.
   */
  ocrNeed: OcrNeedReason | null;
};

/**
 * Adds what RAGStation knows about a file's OCR to the listing. A stored answer belongs to the file as it was when
 * the file was read: one whose size or modification time has changed since is not answered (`null`), so a document
 * replaced in a server folder is never shown with the answer of the file it replaced.
 */
export function withOcrNeeds(files: CollectionFile[], known: readonly DocumentOcrNeed[]): CollectionFile[] {
  const byName = new Map(known.map((record) => [record.fileName, record]));
  return files.map((file) => {
    const record = byName.get(file.name);
    const stillTheSameFile = record !== undefined
      && record.sizeBytes === file.sizeBytes
      && record.modifiedAt === file.modifiedAt;
    return { ...file, ocrNeed: stillTheSameFile ? record.reason : null };
  });
}

export type RejectedUpload = {
  name: string;
  code: "UNSUPPORTED_FILE" | "INVALID_FILE_NAME";
  reason: string;
};

export const MAX_FILES_PER_UPLOAD = 20;

/** Uploaded files are written under this hidden prefix first, then renamed; scans skip hidden files. */
export const UPLOAD_TEMP_PREFIX = ".upload-";

const FORBIDDEN_NAME_CHARACTERS = /[<>:"|?*\u0000-\u001f\u007f]/;
const MAX_NAME_BYTES = 255;

export function isInsideFolder(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** The folder of a collection's documents; throws if the id would lead outside the uploads root. */
export function collectionFolder(runtimeConfig: { uploadsDir: string }, collectionId: string): string {
  const folder = path.join(path.resolve(runtimeConfig.uploadsDir), collectionId);
  if (!isInsideFolder(runtimeConfig.uploadsDir, folder) || path.dirname(folder) !== path.resolve(runtimeConfig.uploadsDir)) {
    throw new Error(`Collection id ${JSON.stringify(collectionId)} does not name a folder inside ${runtimeConfig.uploadsDir}.`);
  }
  return folder;
}

/*
 * Server folders. The machine owner sets one root (RAG_SOURCE_FOLDERS_DIR, a read-only bind mount in Docker); an
 * admin points a collection at a subfolder of it. The collection stores only the relative path. Every use checks
 * it again: no absolute paths, no "..", no hidden segments, and the real path (symlinks resolved) must stay
 * inside the real root. Nothing is ever written to or deleted from these folders.
 */

export type SourceFoldersConfig = { sourceFoldersDir: string | null };

export type CollectionSource =
  | { kind: "uploads"; folder: string; writable: true }
  | { kind: "folder"; folder: string; writable: false; sourceFolder: string };

/** Normalises a client-given subfolder path ("hr/policies", "hr\\policies", "hr/policies/") or explains why not. */
export function normalizeSourceFolder(input: string):
  | { ok: true; relative: string }
  | { ok: false; reason: string } {
  const value = input.normalize("NFC").trim().replace(/\\/g, "/");
  if (!value || value === "/") return { ok: false, reason: "Choose a subfolder of the server folders root." };
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value)) {
    return { ok: false, reason: "Give the folder relative to the server folders root, not as an absolute path." };
  }
  const segments = value.replace(/\/+$/, "").split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return { ok: false, reason: "The folder path may not contain empty, \".\" or \"..\" parts." };
    }
    if (segment.startsWith(".")) {
      return { ok: false, reason: "Hidden folders (names starting with a dot) cannot be used." };
    }
    if (FORBIDDEN_NAME_CHARACTERS.test(segment) || Buffer.byteLength(segment, "utf8") > MAX_NAME_BYTES) {
      return { ok: false, reason: `The folder name ${JSON.stringify(segment)} is not allowed.` };
    }
  }
  return { ok: true, relative: segments.join("/") };
}

async function realRoot(config: SourceFoldersConfig): Promise<{ root: string; real: string }> {
  if (!config.sourceFoldersDir) {
    throw new HttpError(422, "SOURCE_FOLDERS_NOT_CONFIGURED", "Server folders are not set up: set RAG_SOURCE_FOLDERS_DIR in the server's .env.");
  }
  const root = path.resolve(config.sourceFoldersDir);
  try {
    return { root, real: await fs.realpath(root) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new HttpError(422, "SOURCE_FOLDERS_NOT_CONFIGURED", "The server folders root (RAG_SOURCE_FOLDERS_DIR) does not exist.");
    }
    throw error;
  }
}

/**
 * The absolute folder of a subfolder of the root, after every check; throws HttpError 400 INVALID_SOURCE_FOLDER
 * or 422 SOURCE_FOLDERS_NOT_CONFIGURED. `allowRoot` is only for listing the root's subfolders.
 */
export async function resolveSourceFolder(
  config: SourceFoldersConfig,
  input: string,
  options: { allowRoot?: boolean } = {},
): Promise<{ relative: string; folder: string }> {
  const { root, real } = await realRoot(config);
  let relative = "";
  if (!(options.allowRoot && input.trim().replace(/[\\/]+/g, "") === "")) {
    const normalized = normalizeSourceFolder(input);
    if (!normalized.ok) throw new HttpError(400, "INVALID_SOURCE_FOLDER", normalized.reason);
    relative = normalized.relative;
  }
  const folder = relative ? path.join(root, ...relative.split("/")) : root;
  let realFolder: string;
  try {
    realFolder = await fs.realpath(folder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new HttpError(400, "INVALID_SOURCE_FOLDER", `The folder ${JSON.stringify(relative)} does not exist in the server folders root.`);
    }
    throw error;
  }
  if (relative && !isInsideFolder(real, realFolder)) {
    throw new HttpError(400, "INVALID_SOURCE_FOLDER", `The folder ${JSON.stringify(relative)} leads outside the server folders root.`);
  }
  if (!(await fs.stat(realFolder)).isDirectory()) {
    throw new HttpError(400, "INVALID_SOURCE_FOLDER", `${JSON.stringify(relative)} is not a folder.`);
  }
  return { relative, folder };
}

/** Direct subfolders of a folder under the root (hidden ones and symlinks left out), for the panel's picker. */
export async function listSourceSubfolders(
  config: SourceFoldersConfig,
  input: string,
): Promise<{ path: string; folders: Array<{ name: string; path: string }> }> {
  const { relative, folder } = await resolveSourceFolder(config, input, { allowRoot: true });
  const entries = await fs.readdir(folder, { withFileTypes: true });
  const folders = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && normalizeSourceFolder(entry.name).ok)
    .map((entry) => ({ name: entry.name, path: relative ? `${relative}/${entry.name}` : entry.name }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return { path: relative, folders };
}

/** Where a collection's documents are: its own uploads folder, or the server folder it reads (checked again). */
export async function resolveCollectionSource(
  runtimeConfig: { uploadsDir: string } & SourceFoldersConfig,
  collection: { id: string; sourceFolder?: string | null },
): Promise<CollectionSource> {
  if (!collection.sourceFolder) {
    return { kind: "uploads", folder: collectionFolder(runtimeConfig, collection.id), writable: true };
  }
  const { relative, folder } = await resolveSourceFolder(runtimeConfig, collection.sourceFolder);
  return { kind: "folder", folder, writable: false, sourceFolder: relative };
}

/** One indexable file as the file system shows it (no content read). */
export type SourceFileStamp = { name: string; sizeBytes: number; modifiedAt: string };

/**
 * A cheap snapshot of a folder's indexable files (relative name, size, modification time; no file is read): the
 * supported files sorted by name, and a fingerprint of them. Equal fingerprints mean nothing was added, changed
 * or removed as far as the file system tells.
 */
export async function sourceSnapshot(folder: string): Promise<{ fingerprint: string; files: SourceFileStamp[] }> {
  const files: SourceFileStamp[] = (await listCollectionFiles(folder))
    .filter((file) => file.supported)
    .map(({ name, sizeBytes, modifiedAt }) => ({ name, sizeBytes, modifiedAt }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file.name}\u0000${file.sizeBytes}\u0000${file.modifiedAt}\n`);
  return { fingerprint: hash.digest("hex"), files };
}

export async function sourceFingerprint(folder: string): Promise<string> {
  return (await sourceSnapshot(folder)).fingerprint;
}

/**
 * Accepts a plain file name with a supported extension. Rejects paths, hidden names (the indexer skips
 * them), characters that are invalid on common file systems and over-long names.
 */
export function checkUploadName(original: string):
  | { ok: true; name: string }
  | { ok: false; code: RejectedUpload["code"]; reason: string } {
  const name = original.normalize("NFC").trim();
  if (!name || name === "." || name === "..") {
    return { ok: false, code: "INVALID_FILE_NAME", reason: "The file name is empty." };
  }
  if (name.includes("/") || name.includes("\\")) {
    return { ok: false, code: "INVALID_FILE_NAME", reason: "Send a file name, not a path." };
  }
  if (name.startsWith(".")) {
    return { ok: false, code: "INVALID_FILE_NAME", reason: "Hidden files (names starting with a dot) are not indexed." };
  }
  if (FORBIDDEN_NAME_CHARACTERS.test(name)) {
    return { ok: false, code: "INVALID_FILE_NAME", reason: "The file name contains characters that are not allowed: < > : \" | ? * or control characters." };
  }
  if (Buffer.byteLength(name, "utf8") > MAX_NAME_BYTES) {
    return { ok: false, code: "INVALID_FILE_NAME", reason: `The file name is longer than ${MAX_NAME_BYTES} bytes.` };
  }
  if (!sourceTypeForExtension(path.extname(name).toLowerCase())) {
    return {
      ok: false,
      code: "UNSUPPORTED_FILE",
      reason: `Unsupported file type. Supported: ${SUPPORTED_EXTENSIONS.join(", ")}.`,
    };
  }
  return { ok: true, name };
}

/**
 * Files of a collection folder, as the indexer would see them (nothing is read, so no file's OCR is known here:
 * `ocrNeed` is null until the caller adds what the registry knows, see withOcrNeeds). A missing folder has no
 * files yet.
 */
export async function listCollectionFiles(folder: string): Promise<CollectionFile[]> {
  let filePaths: string[];
  try {
    filePaths = await listSourceFilePaths(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const files: CollectionFile[] = [];
  for (const filePath of filePaths) {
    try {
      const stats = await fs.stat(filePath);
      const relative = path.relative(folder, filePath);
      files.push({
        name: (relative || path.basename(filePath)).split(path.sep).join("/"),
        sizeBytes: stats.size,
        modifiedAt: stats.mtime.toISOString(),
        supported: Boolean(sourceTypeForExtension(path.extname(filePath).toLowerCase())),
        ocrNeed: null,
      });
    } catch {
      // Deleted between the scan and the stat; skip it.
    }
  }
  return files;
}

/**
 * Absolute path of an uploaded document, or null when there is no such file. The path is exactly what
 * the indexer stored in each chunk's metadata.sourcePath (folder + name).
 */
export async function findCollectionFile(folder: string, fileName: string): Promise<string | null> {
  const checked = checkUploadName(fileName);
  // Unsupported names cannot have been uploaded; invalid names could point outside the folder.
  if (!checked.ok) return null;
  const target = path.join(folder, checked.name);
  if (!isInsideFolder(folder, target)) return null;
  try {
    const stats = await fs.stat(target);
    return stats.isFile() ? target : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The absolute path and size of a document the files API can open: exactly one the collection's file listing
 * would show — the same walk, so hidden files, node_modules and symlinks are not in it — of a supported type.
 * The requested name is compared to the listing's own names; no path is ever built from it, so a name that is
 * unknown, hidden, unsupported, a folder, a symlink or an escape (`../`, an absolute path) is null: a 404.
 */
export async function findOpenableDocument(
  folder: string,
  name: string,
): Promise<{ filePath: string; sizeBytes: number } | null> {
  if (!name) return null;
  let filePaths: string[];
  try {
    filePaths = await listSourceFilePaths(folder);
  } catch (error) {
    // A collection without a folder yet has no files to open (the listing answers []).
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  for (const filePath of filePaths) {
    const relative = (path.relative(folder, filePath) || path.basename(filePath)).split(path.sep).join("/");
    if (relative !== name) continue;
    if (!sourceTypeForExtension(path.extname(filePath).toLowerCase())) return null;
    const stats = await fs.stat(filePath);
    if (!stats.isFile()) return null;
    // Defence in depth for a server folder: even if the walk ever changed to follow links, the real path
    // (symlinks resolved) must stay inside the real folder.
    const [realFile, realFolder] = await Promise.all([fs.realpath(filePath), fs.realpath(folder)]);
    if (!isInsideFolder(realFolder, realFile)) return null;
    return { filePath, sizeBytes: stats.size };
  }
  return null;
}

/** Moves an uploaded temp file to its final name, replacing an existing file with that name. */
export async function placeUploadedFile(folder: string, tempPath: string, name: string): Promise<void> {
  const target = path.join(folder, name);
  if (!isInsideFolder(folder, target) || !isInsideFolder(folder, tempPath)) {
    throw new Error(`Refusing to write outside the collection folder: ${name}`);
  }
  await fs.rename(tempPath, target);
}

/** Removes the folder of a deleted collection; never touches anything outside the uploads root. */
export async function removeCollectionFolder(runtimeConfig: { uploadsDir: string }, collectionId: string): Promise<void> {
  await fs.rm(collectionFolder(runtimeConfig, collectionId), { recursive: true, force: true });
}
