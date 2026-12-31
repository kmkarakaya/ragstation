/**
 * The server-wide default embedding of new collections (the setting `defaultEmbeddingModel`, New collections) is
 * one string encoding three kinds of target:
 *
 *   `""`                       no default: a collection that names no embedding resolves exactly as without the
 *                              setting (the built-in model).
 *   `"<modelId>"`              an in-server model: the built-in one or one added under Retrieval models.
 *   `"service:<id>:<model>"`   an embedding service (admin panel: Embedding services) with a model on it — the
 *                              organisation running its own embedding service, which gains most from the default.
 *
 * Service ids never contain a colon (a slug plus a hex suffix, src/collections/ids.ts), so the id ends at the
 * first colon after the prefix and the rest is the model, which may itself contain colons.
 */
export type DefaultEmbeddingSetting =
  | { kind: "none" }
  | { kind: "local"; model: string }
  | { kind: "service"; serviceId: string; model: string };

export const SERVICE_DEFAULT_PREFIX = "service:";

/** Parses the setting value; null = malformed (neither a bare model id nor a well-formed service pair). */
export function parseDefaultEmbeddingSetting(value: string): DefaultEmbeddingSetting | null {
  if (value === "") return { kind: "none" };
  if (!value.startsWith(SERVICE_DEFAULT_PREFIX)) {
    return value.trim().length > 0 ? { kind: "local", model: value } : null;
  }
  const rest = value.slice(SERVICE_DEFAULT_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator < 1) return null;
  const serviceId = rest.slice(0, separator);
  const model = rest.slice(separator + 1);
  if (serviceId.trim().length === 0 || model.trim().length === 0) return null;
  return { kind: "service", serviceId, model };
}

/** The setting value for an embedding service with a model (the inverse of the parse above). */
export function formatServiceEmbeddingDefault(serviceId: string, model: string): string {
  return `${SERVICE_DEFAULT_PREFIX}${serviceId}:${model}`;
}
