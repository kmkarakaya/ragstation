import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { catalogModelName } from "./embeddings/catalog.js";

/**
 * The chat model catalog, catalog/chat-models.json: the chat LLMs (they write the answers of Query) the setup page
 * offers and installs. It is read from the project root (the repository, /app in the image). The embedding models have
 * their own catalog, src/embeddings/catalog.ts.
 */

/** Relative to the project root. */
export const CHAT_CATALOG_PATH = path.join("catalog", "chat-models.json");

const chatCatalogModelSchema = z.object({
  /** The entry's short name in this file. */
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
  /** Pulled into an Ollama with `ollama pull <model>`. */
  provider: z.literal("ollama"),
  model: catalogModelName,
  label: z.string().min(1).max(100),
  downloadMb: z.number().int().positive(),
  note: z.string(),
}).strict();

export type ChatCatalogModel = z.infer<typeof chatCatalogModelSchema>;

const chatCatalogSchema = z.object({
  description: z.string(),
  models: z.array(chatCatalogModelSchema).min(1),
}).strict().superRefine((catalog, ctx) => {
  const seen = new Set<string>();
  catalog.models.forEach((model, index) => {
    for (const key of [`id ${model.id}`, `model ${model.model.toLowerCase()}`]) {
      if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["models", index], message: `Listed twice: ${key}.` });
      seen.add(key);
    }
  });
});

/** Parses and validates the catalog file's text; throws with the reasons when it is not valid. */
export function parseChatCatalog(text: string): ChatCatalogModel[] {
  const parsed = chatCatalogSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    const reasons = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    throw new Error(`Invalid chat model catalog: ${reasons.join("; ")}`);
  }
  return parsed.data.models;
}

const loaded = new Map<string, Promise<ChatCatalogModel[]>>();

/**
 * The catalog's models, in the file's order. Read once per file and kept (the file ships with the server); a read
 * that failed is tried again on the next call. Rejects when the file is missing or not valid.
 */
export function loadChatCatalog(projectRoot: string): Promise<ChatCatalogModel[]> {
  const file = path.resolve(projectRoot, CHAT_CATALOG_PATH);
  let models = loaded.get(file);
  if (!models) {
    models = readFile(file, "utf8").then(parseChatCatalog);
    loaded.set(file, models);
    models.catch(() => { loaded.delete(file); });
  }
  return models;
}

export function clearChatCatalogCache(): void {
  loaded.clear();
}
