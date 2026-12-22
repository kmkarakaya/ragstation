import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCollectionIndexSnapshot, buildCollectionIndexState, parseCollectionIndexSnapshot } from "../src/collections/indexState.js";
import type { CollectionIndexSnapshot } from "../src/collections/types.js";

const collection = {
  distanceMetric: "l2" as const,
  chunkSize: 500,
  chunkOverlap: 100,
  embeddingProvider: "builtin" as const,
  embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
  embeddingServiceId: null,
  activePhysicalCollection: "rag_v1",
};
const snapshot = (overrides: Partial<CollectionIndexSnapshot> = {}): CollectionIndexSnapshot => ({
  distanceMetric: "l2",
  chunkSize: 500,
  chunkOverlap: 100,
  embeddingProvider: "builtin",
  embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
  embeddingServiceId: null,
  formatVersion: 2,
  ...overrides,
});

describe("indexState.reasons", () => {
  it("is empty when the index is in sync", () => {
    const state = buildCollectionIndexState(collection, snapshot(), 2);
    assert.equal(state.status, "synced");
    assert.deepEqual(state.reasons, []);
  });

  it("names a newer way of reading documents, and keeps the index searchable until a re-index", () => {
    const state = buildCollectionIndexState(collection, snapshot({ formatVersion: 1 }), 2);
    assert.equal(state.status, "reindex_required");
    assert.deepEqual(state.reasons, ["reading_improved"]);
    assert.match(state.note, /improved way of reading documents/);
    assert.deepEqual(state.changedFields, []);
  });

  it("lists every reason, the note explaining the first", () => {
    const state = buildCollectionIndexState({ ...collection, chunkSize: 900, documentsChanged: true }, snapshot({ formatVersion: 1 }), 2);
    assert.deepEqual(state.reasons, ["settings_changed", "documents_changed", "reading_improved"]);
    assert.deepEqual(state.changedFields, ["chunkSize"]);
    assert.match(state.note, /saved settings differ/);
  });

  it("covers a collection without an index and an index with unknown settings", () => {
    assert.deepEqual(buildCollectionIndexState({ ...collection, activePhysicalCollection: undefined }, null, 2).reasons, ["no_active_index"]);
    assert.deepEqual(buildCollectionIndexState(collection, null, 2).reasons, ["settings_changed"]);
  });

  it("leaves an index without a recorded format version alone (its next re-index is full anyway)", () => {
    const { formatVersion: _omit, ...withoutVersion } = snapshot();
    assert.deepEqual(buildCollectionIndexState(collection, withoutVersion, 2).reasons, []);
  });

  it("treats a changed source folder as a settings change, and a missing one as null (uploads)", () => {
    const folder = buildCollectionIndexState({ ...collection, sourceFolder: "team/docs" }, snapshot(), 2);
    assert.deepEqual(folder.reasons, ["settings_changed"]);
    assert.deepEqual(folder.changedFields, ["sourceFolder"]);

    const moved = buildCollectionIndexState({ ...collection, sourceFolder: "b" }, snapshot({ sourceFolder: "a" }), 2);
    assert.deepEqual(moved.changedFields, ["sourceFolder"]);

    assert.equal(buildCollectionIndexState({ ...collection, sourceFolder: "a" }, snapshot({ sourceFolder: "a" }), 2).status, "synced");
    // An old snapshot has no sourceFolder; an uploads collection is in sync with it.
    assert.equal(buildCollectionIndexState({ ...collection, sourceFolder: null }, snapshot(), 2).status, "synced");
  });

  it("records the vector database: another one than the server's needs a re-index, a missing one is chroma", () => {
    // A server switched to pgvector (RAG_VECTOR_STORE): every index built in Chroma, recorded or not, needs a re-index.
    const switched = buildCollectionIndexState({ ...collection, vectorStore: "pgvector" }, snapshot(), 2);
    assert.equal(switched.status, "reindex_required");
    assert.deepEqual(switched.reasons, ["settings_changed"]);
    assert.deepEqual(switched.changedFields, ["vectorStore"]);
    assert.equal(buildCollectionIndexState({ ...collection, vectorStore: "pgvector" }, snapshot({ vectorStore: "chroma" }), 2).status, "reindex_required");

    assert.equal(buildCollectionIndexState({ ...collection, vectorStore: "pgvector" }, snapshot({ vectorStore: "pgvector" }), 2).status, "synced");
    // A snapshot from before the field, on a Chroma server (the default), is in sync.
    assert.equal(buildCollectionIndexState(collection, snapshot(), 2).status, "synced");
    assert.equal(buildCollectionIndexState({ ...collection, vectorStore: "chroma" }, snapshot(), 2).status, "synced");
  });

  it("reads a stored snapshot without a vector database as chroma, and keeps the one it names", () => {
    const stored = { ...snapshot(), sourceFolder: null };
    assert.equal(parseCollectionIndexSnapshot(stored)?.vectorStore, "chroma");
    assert.equal(parseCollectionIndexSnapshot({ ...stored, vectorStore: "pgvector" })?.vectorStore, "pgvector");
    assert.equal(buildCollectionIndexSnapshot({ ...collection, vectorStore: "pgvector" }).vectorStore, "pgvector");
    assert.equal(buildCollectionIndexSnapshot(collection).vectorStore, "chroma");
  });

  it("names OCR and its languages as changed index settings, but ignores inactive languages", () => {
    const ocrOn = buildCollectionIndexState({ ...collection, ocr: true, ocrLanguages: ["eng"] }, snapshot(), 2);
    assert.deepEqual(ocrOn.changedFields, ["ocr", "ocrLanguages"]);

    const languages = buildCollectionIndexState(
      { ...collection, ocr: true, ocrLanguages: ["tur"] },
      snapshot({ ocr: true, ocrLanguages: ["eng"] }),
      2,
    );
    assert.deepEqual(languages.changedFields, ["ocrLanguages"]);

    const inactive = buildCollectionIndexState(
      { ...collection, ocr: false, ocrLanguages: ["tur"] },
      snapshot({ ocr: false, ocrLanguages: ["eng"] }),
      2,
    );
    assert.equal(inactive.status, "synced");
  });

  it("names a changed JSON record mapping as an index setting, with the default for old indexes", () => {
    const customMapping = { textField: "body", idField: "key", metadataFields: ["category"] };
    const changed = buildCollectionIndexState({ ...collection, jsonMapping: customMapping }, snapshot(), 2);
    assert.deepEqual(changed.changedFields, ["jsonMapping"]);
    assert.deepEqual(changed.reasons, ["settings_changed"]);

    // An index from before the setting existed used the default mapping.
    assert.equal(buildCollectionIndexState({ ...collection, jsonMapping: null }, snapshot(), 2).status, "synced");
    assert.equal(buildCollectionIndexState(
      { ...collection, jsonMapping: customMapping },
      snapshot({ jsonMapping: customMapping }),
      2,
    ).status, "synced");
    assert.equal(parseCollectionIndexSnapshot(snapshot({ jsonMapping: { textField: 42 } as never })), null);
  });

  describe("during a switch to another vector database", () => {
    const moving = { ...collection, vectorStore: "pgvector" };

    it("says searches read the previous database until the collection is re-indexed", () => {
      const state = buildCollectionIndexState(moving, snapshot({ vectorStore: "chroma" }), 2, "chroma");
      assert.equal(state.status, "reindex_required");
      assert.deepEqual(state.reasons, ["settings_changed"]);
      assert.deepEqual(state.changedFields, ["vectorStore"]);
      assert.equal(state.readsPreviousVectorStore, true);
      assert.match(state.note, /switching to another vector database \(pgvector\)/);
      assert.match(state.note, /searches read its current index in the previous one \(chroma\)/);
      assert.doesNotMatch(state.note, /searches use the current index/);
    });

    it("keeps the switch note when other reasons come first or with it", () => {
      const state = buildCollectionIndexState(
        { ...moving, chunkSize: 800, documentsChanged: true },
        snapshot({ vectorStore: "chroma", formatVersion: 1 }),
        2,
        "chroma",
      );
      assert.deepEqual(state.reasons, ["settings_changed", "documents_changed", "reading_improved"]);
      assert.equal(state.readsPreviousVectorStore, true);
      assert.match(state.note, /previous one \(chroma\)/);
    });

    it("gives the usual note to a collection that has already moved", () => {
      const state = buildCollectionIndexState(
        { ...moving, chunkSize: 800 },
        snapshot({ vectorStore: "pgvector" }),
        2,
        "chroma",
      );
      assert.equal(state.readsPreviousVectorStore, false);
      assert.match(state.note, /searches use the current index/);
    });

    it("leaves readsPreviousVectorStore out when no switch is under way", () => {
      const state = buildCollectionIndexState(collection, snapshot(), 2);
      assert.equal("readsPreviousVectorStore" in state, false);
    });
  });
});
