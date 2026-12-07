import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { CONTAINER_VECTOR_STORES } from "../installer/protocol.js";
import { INSTALLABLE_VECTOR_STORE_KINDS } from "./settings.js";

/**
 * The vector database catalog, catalog/vector-stores.json: what the setup page and Settings say about each database
 * that can be installed (what it is good for, whether it is a container, how large the download is). Read from the
 * project root (the repository, /app in the image), like the model catalogs.
 */

/** Relative to the project root. */
export const VECTOR_STORE_CATALOG_PATH = path.join("catalog", "vector-stores.json");

const catalogStoreSchema = z.object({
  /** The store's id, which is its kind, and the name of its service in docker-compose.yml. */
  id: z.enum(INSTALLABLE_VECTOR_STORE_KINDS),
  label: z.string().min(1).max(100),
  /** One sentence: what it is good for. */
  description: z.string().min(1).max(300),
  /** Runs in a container of its own (false: inside RAGStation). */
  container: z.boolean(),
  /** Download size of its image; 0 when there is nothing to download. */
  downloadMb: z.number().int().nonnegative(),
  recommended: z.boolean(),
  note: z.string().max(300),
}).strict();

export type VectorStoreCatalogEntry = z.infer<typeof catalogStoreSchema>;

const catalogSchema = z.object({
  description: z.string(),
  /** Download size of the Ollama image (the `ollama` service), which the Ollama models need. */
  imageDownloadMb: z.number().int().positive(),
  vectorStores: z.array(catalogStoreSchema),
}).strict().superRefine((catalog, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["vectorStores"], message });
  for (const kind of INSTALLABLE_VECTOR_STORE_KINDS) {
    const entries = catalog.vectorStores.filter((store) => store.id === kind);
    if (entries.length !== 1) issue(`${kind} is listed ${entries.length} times, expected once.`);
    const container = (CONTAINER_VECTOR_STORES as readonly string[]).includes(kind);
    if (entries[0] && entries[0].container !== container) issue(`${kind}: container must be ${container}.`);
  }
});

export type VectorStoreCatalog = Omit<z.infer<typeof catalogSchema>, "description">;

/** Parses and validates the catalog file's text; throws with the reasons when it is not valid. */
export function parseVectorStoreCatalog(text: string): VectorStoreCatalog {
  const parsed = catalogSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    const reasons = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    throw new Error(`Invalid vector store catalog: ${reasons.join("; ")}`);
  }
  return { imageDownloadMb: parsed.data.imageDownloadMb, vectorStores: parsed.data.vectorStores };
}

const loaded = new Map<string, Promise<VectorStoreCatalog>>();

/**
 * The catalog, in the file's order. Read once per file and kept (the file ships with the server); a read that failed
 * is tried again on the next call. Rejects when the file is missing or not valid.
 */
export function loadVectorStoreCatalog(projectRoot: string): Promise<VectorStoreCatalog> {
  const file = path.resolve(projectRoot, VECTOR_STORE_CATALOG_PATH);
  let catalog = loaded.get(file);
  if (!catalog) {
    catalog = readFile(file, "utf8").then(parseVectorStoreCatalog);
    loaded.set(file, catalog);
    catalog.catch(() => { loaded.delete(file); });
  }
  return catalog;
}
