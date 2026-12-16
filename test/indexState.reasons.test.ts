import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCollectionIndexState } from "../src/collections/indexState.js";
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
});
