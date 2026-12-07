import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CATALOG_TURKISH_RATINGS,
  EMBEDDING_CATALOG_PATH,
  loadEmbeddingCatalog,
  parseEmbeddingCatalog,
} from "../src/embeddings/catalog.js";
import { BUILTIN_EMBEDDING_MODELS, DEFAULT_BUILTIN_EMBEDDING_MODEL } from "../src/embeddings/models.js";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("embedding model catalog (catalog/embedding-models.json)", () => {
  it("is valid, with every model on a line of its own", async () => {
    const models = await loadEmbeddingCatalog(root);
    const text = await readFile(path.join(root, EMBEDDING_CATALOG_PATH), "utf8");
    const lines = text.split("\n").filter((line) => line.includes('"id":'));
    assert.deepEqual(lines.map((line) => JSON.parse(line.trim().replace(/,$/, ""))), models);

    assert.equal(models[0]?.provider, "builtin", "the setup page proposes the first model");
    assert.ok(models.some((model) => model.provider === "ollama"));
    for (const model of models) {
      assert.ok(model.dimensions && model.dimensions > 0, `${model.id}: dimensions`);
      assert.ok(CATALOG_TURKISH_RATINGS.includes(model.turkish), `${model.id}: turkish`);
      assert.equal(typeof model.queryPrefix, "string", `${model.id}: queryPrefix`);
      assert.equal(typeof model.documentPrefix, "string", `${model.id}: documentPrefix`);
    }
  });

  it("describes the built-in model as the backend runs it (id, dimensions, prefixes, size)", async () => {
    const builtin = (await loadEmbeddingCatalog(root)).filter((model) => model.provider === "builtin");
    assert.deepEqual(builtin.map((model) => model.model).sort(), Object.keys(BUILTIN_EMBEDDING_MODELS).sort());
    assert.equal(builtin[0]?.model, DEFAULT_BUILTIN_EMBEDDING_MODEL);
    for (const entry of builtin) {
      const spec = BUILTIN_EMBEDDING_MODELS[entry.model]!;
      assert.deepEqual(
        [entry.model, entry.dimensions, entry.queryPrefix, entry.documentPrefix, entry.downloadMb],
        [spec.id, spec.dimensions, spec.queryPrefix, spec.documentPrefix, spec.approxDownloadMb],
      );
    }
  });

  it("refuses unknown fields, a model listed twice and a name that breaks the command to copy", () => {
    const model = {
      id: "one", provider: "ollama", model: "one", label: "One", downloadMb: 10, contextTokens: 512, dimensions: 8,
      languages: "English", turkish: "no", license: "MIT", note: "",
    };
    const catalog = (models: unknown[]) => JSON.stringify({ description: "", models });
    assert.deepEqual(parseEmbeddingCatalog(catalog([model])), [model]);
    assert.throws(() => parseEmbeddingCatalog(catalog([{ ...model, sourcePath: "/etc" }])), /Invalid embedding model catalog/);
    assert.throws(() => parseEmbeddingCatalog(catalog([model, { ...model, model: "ONE", id: "two" }])), /Listed twice: model ollama one/);
    assert.throws(() => parseEmbeddingCatalog(catalog([model, { ...model, model: "two" }])), /Listed twice: id one/);
    assert.throws(() => parseEmbeddingCatalog(catalog([{ ...model, model: 'one"; rm' }])), /models\.0\.model/);
    assert.throws(() => parseEmbeddingCatalog(catalog([{ ...model, turkish: "great" }])), /models\.0\.turkish/);
    assert.throws(() => parseEmbeddingCatalog(catalog([])), /models/);
  });

  it("reads a file once, and tries a missing one again", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rag-catalog-"));
    try {
      await assert.rejects(loadEmbeddingCatalog(dir), /ENOENT/);
      await mkdir(path.join(dir, "catalog"));
      const file = path.join(dir, EMBEDDING_CATALOG_PATH);
      await writeFile(file, await readFile(path.join(root, EMBEDDING_CATALOG_PATH), "utf8"));
      const first = await loadEmbeddingCatalog(dir);
      await writeFile(file, "not json");
      assert.equal(await loadEmbeddingCatalog(dir), first);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
