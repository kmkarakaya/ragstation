import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_BUILTIN_RERANK_MODEL, isCatalogRerankModel } from "./models.js";

/**
 * The reranker catalog, catalog/reranker-models.json: the rerankers the setup page and Settings offer and install. All of
 * them run inside RAGStation on the CPU. The one that comes with RAGStation (models.ts) is downloaded as it is; the
 * others are added like a model an admin adds under Retrieval models (checked, downloaded and tested from Hugging Face).
 * Read from the project root (the repository, /app in the image), like the other catalogs.
 */

/** Relative to the project root. */
export const RERANKER_CATALOG_PATH = path.join("catalog", "reranker-models.json");

const catalogModelSchema = z.object({
  /** The Hugging Face id. */
  model: z.string().regex(/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/),
  label: z.string().min(1).max(100),
  downloadMb: z.number().int().positive(),
  languages: z.string().min(1).max(100),
  /** How it fits Turkish: made for it, one of its languages, or not. */
  turkish: z.enum(["focused", "supported", "no"]),
  license: z.string().min(1).max(60),
  note: z.string().max(300),
  recommended: z.boolean(),
}).strict();

export type RerankerCatalogModel = z.infer<typeof catalogModelSchema>;

const catalogSchema = z.object({
  description: z.string(),
  models: z.array(catalogModelSchema).min(1),
}).strict().superRefine((catalog, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["models"], message });
  const ids = catalog.models.map((model) => model.model.toLowerCase());
  if (new Set(ids).size !== ids.length) issue("A model is listed twice.");
  if (!catalog.models.some((model) => isCatalogRerankModel(model.model))) issue("The reranker that comes with RAGStation is missing.");
});

/** Parses and validates the catalog file's text; throws with the reasons when it is not valid. */
export function parseRerankerCatalog(text: string): RerankerCatalogModel[] {
  const parsed = catalogSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    const reasons = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    throw new Error(`Invalid reranker catalog: ${reasons.join("; ")}`);
  }
  return parsed.data.models;
}

/** What is offered when the file cannot be read: the reranker that comes with RAGStation. */
export const RERANKERS_WITHOUT_CATALOG = [{ model: DEFAULT_BUILTIN_RERANK_MODEL, label: DEFAULT_BUILTIN_RERANK_MODEL, recommended: true }];

const loaded = new Map<string, Promise<RerankerCatalogModel[]>>();

/**
 * The catalog's models, in the file's order. Read once per file and kept (the file ships with the server); a read that
 * failed is tried again on the next call. Rejects when the file is missing or not valid.
 */
export function loadRerankerCatalog(projectRoot: string): Promise<RerankerCatalogModel[]> {
  const file = path.resolve(projectRoot, RERANKER_CATALOG_PATH);
  let models = loaded.get(file);
  if (!models) {
    models = readFile(file, "utf8").then(parseRerankerCatalog);
    loaded.set(file, models);
    models.catch(() => { loaded.delete(file); });
  }
  return models;
}
