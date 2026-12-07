import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";
import { ChromaClient } from "chromadb";
import { config } from "../../src/config.js";
import {
  CHUNK_DISTANCE_KEY,
  createPhysicalChromaCollection,
  deletePhysicalChromaCollection,
  queryChunksByIds,
} from "../../src/collections/chromaCollections.js";

// Hybrid search loads keyword-only hits by id and computes their distance from the stored vector, so that each passage
// has its real vector distance and the threshold means the same for every passage. This checks it on the real server.
const url = new URL(config.chromaUrl);
const client = new ChromaClient({ host: url.hostname, port: Number(url.port || 80), ssl: url.protocol === "https:" });

const records = {
  ids: ["doc-a:0", "doc-a:1", "doc-b:0", "doc-c:0"],
  embeddings: [[1, 0, 0], [0.8, 0.6, 0], [0, 1, 0], [0, 0, 1]],
  documents: ["alpha text", "alpha beta text", "beta text", "gamma text"],
  metadatas: [
    { documentId: "doc-a", chunkIndex: 0, sourcePath: "/x/a.txt" },
    { documentId: "doc-a", chunkIndex: 1, sourcePath: "/x/a.txt" },
    { documentId: "doc-b", chunkIndex: 0, sourcePath: "/x/b.txt" },
    { documentId: "doc-c", chunkIndex: 0, sourcePath: "/x/c.txt" },
  ],
};
const queryVector = [0.6, 0.8, 0];
const created: string[] = [];

after(async () => {
  for (const name of created) await deletePhysicalChromaCollection({ name, runtimeConfig: config });
});

for (const metric of ["l2", "cosine", "ip"] as const) {
  describe(`queryChunksByIds on Chroma (${metric})`, () => {
    it("returns exactly the asked chunks with the same distance a plain vector search gives", async () => {
      const name = `test_hybrid_${metric}_${randomUUID().slice(0, 8)}`;
      await createPhysicalChromaCollection({ name, distanceMetric: metric, runtimeConfig: config });
      created.push(name);
      const collection = await client.getCollection({ name });
      await collection.add(records);

      const plain = await collection.query({ queryEmbeddings: [queryVector], nResults: 4, include: ["distances"] as any });
      const plainDistance = new Map(plain.ids[0].map((id, index) => [id, plain.distances![0][index] as number]));

      const docs = await queryChunksByIds({
        collectionName: name,
        queryVector,
        distanceMetric: metric,
        ids: ["doc-b:0", "doc-c:0"],
        runtimeConfig: config,
      });
      assert.deepEqual(docs.map((doc) => doc.id).sort(), ["doc-b:0", "doc-c:0"]);
      for (const doc of docs) {
        assert.equal(doc.pageContent, records.documents[records.ids.indexOf(doc.id!)]);
        assert.equal(doc.metadata.sourcePath, records.metadatas[records.ids.indexOf(doc.id!)].sourcePath);
        const distance = doc.metadata[CHUNK_DISTANCE_KEY] as number;
        assert.ok(Math.abs(distance - plainDistance.get(doc.id!)!) < 1e-6, `${doc.id}: ${distance} vs ${plainDistance.get(doc.id!)}`);
      }
    });
  });
}

describe("queryChunksByIds with an id that is not in the collection", () => {
  it("leaves the unknown id out and returns the others", async () => {
    const name = `test_hybrid_unknown_${randomUUID().slice(0, 8)}`;
    await createPhysicalChromaCollection({ name, distanceMetric: "l2", runtimeConfig: config });
    created.push(name);
    await (await client.getCollection({ name })).add(records);

    const docs = await queryChunksByIds({
      collectionName: name,
      queryVector,
      distanceMetric: "l2",
      ids: ["doc-a:0", "gone:7"],
      runtimeConfig: config,
    });
    assert.deepEqual(docs.map((doc) => doc.id), ["doc-a:0"]);
  });
});
