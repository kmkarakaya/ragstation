import assert from "node:assert/strict";
import type { Request } from "express";
import { describe, it } from "node:test";
import { resolveReadableCollection } from "../src/collections/resolveReadableCollection.js";
import type { CollectionRegistry, IndexJob, RagCollection } from "../src/collections/types.js";
import { buildErrorReply, HttpError } from "../src/http/errors.js";
import { config } from "../src/config.js";
import { OperationAbortError, OperationTimeoutError } from "../src/observability/timeout.js";
import { CollectionNotFoundError, VectorStoreUnreachableError, type VectorStoreAdapter } from "../src/vectorStores/types.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";

const context = { tenantId: "default", userId: "u", requestId: "r" };

function request(collectionId: string): Request {
  return { params: { collectionId }, res: { locals: { requestContext: context } } } as unknown as Request;
}

/** A registry stub: `reads` are returned by getVisibleCollection one after another (the last one repeats). */
function registry(reads: Array<Partial<RagCollection>>, job: Partial<IndexJob> | null | Error): CollectionRegistry {
  let read = 0;
  return {
    async getVisibleCollection() {
      const next = reads[Math.min(read, reads.length - 1)];
      read += 1;
      return { id: "c1", tenantId: "default", displayName: "C", ...next } as RagCollection;
    },
    async getActiveJobForCollection() {
      if (job instanceof Error) throw job;
      return job as IndexJob | null;
    },
    async collectionExists() { return true; },
  } as unknown as CollectionRegistry;
}

async function outcome(reg: CollectionRegistry): Promise<{ status: number; code: string; details?: any } | "readable"> {
  try {
    await resolveReadableCollection(request("c1"), { registry: reg }, config, {
      // The old assertChromaCollectionReadable seam: the adapter's readable check, always fine here.
      vectorStoreAdapter: fakeVectorStoreAdapter({ count: 1 }),
      jobQueuePosition: () => 3,
    });
    return "readable";
  } catch (error) {
    if (error instanceof HttpError) return { status: error.statusCode, code: error.code, details: error.details };
    throw error;
  }
}

describe("resolveReadableCollection without an active index", () => {
  it("answers 404 COLLECTION_NOT_READY when no job is on its way (never indexed, or the first job was cancelled)", async () => {
    assert.deepEqual(await outcome(registry([{ status: "creating" }], null)), { status: 404, code: "COLLECTION_NOT_READY", details: { collectionId: "c1" } });
  });

  it("answers 404 when the first job failed", async () => {
    assert.equal(((await outcome(registry([{ status: "failed" }], null))) as any).code, "COLLECTION_NOT_READY");
  });

  it("answers 503 COLLECTION_INDEXING while the first job runs or waits for a slot", async () => {
    assert.deepEqual(await outcome(registry([{ status: "indexing" }], { id: "j1", status: "running" })), {
      status: 503, code: "COLLECTION_INDEXING", details: { collectionId: "c1", jobStatus: "running", queuePosition: null },
    });
    assert.deepEqual(await outcome(registry([{ status: "indexing" }], { id: "j1", status: "queued" })), {
      status: 503, code: "COLLECTION_INDEXING", details: { collectionId: "c1", jobStatus: "queued", queuePosition: 3 },
    });
  });

  it("serves the collection when its first job finished between the two reads (no false 'not ready')", async () => {
    const reg = registry([{ status: "indexing" }, { status: "ready", activePhysicalCollection: "phys_1" }], null);
    assert.equal(await outcome(reg), "readable");
  });

  it("lets a registry error through instead of telling the client to re-index", async () => {
    await assert.rejects(outcome(registry([{ status: "indexing" }], new Error("SQLITE_BUSY"))), /SQLITE_BUSY/);
  });
});

describe("resolveReadableCollection and the readability check's own failures", () => {
  /** The API reply a failing readability check produces, through the central error handler. */
  async function replyOf(assertReadable: VectorStoreAdapter["assertReadable"]) {
    const adapter = fakeVectorStoreAdapter({ count: 1 });
    try {
      await resolveReadableCollection(
        request("c1"),
        { registry: registry([{ status: "ready", activePhysicalCollection: "phys_1" }], null) },
        config,
        { vectorStoreAdapter: { ...adapter, assertReadable } },
      );
      return { readable: true } as const;
    } catch (error) {
      return buildErrorReply(error);
    }
  }

  it("answers a timed-out readability check with 503 COLLECTION_STORAGE_INCONSISTENT, not 500", async () => {
    const reply = await replyOf(async () => {
      throw new OperationTimeoutError("Chroma getCollection phys_1 timed out after 5000ms.");
    });
    assert.ok(!("readable" in reply), "expected an error reply, not a readable collection");
    assert.equal(reply.statusCode, 503);
    assert.equal(reply.body.code, "COLLECTION_STORAGE_INCONSISTENT");
    assert.deepEqual(reply.body.details, { physicalCollection: "phys_1" });
  });

  it("answers an aborted readability check the same way", async () => {
    const reply = await replyOf(async () => {
      throw new OperationAbortError("Chroma count phys_1 aborted.");
    });
    assert.ok(!("readable" in reply), "expected an error reply, not a readable collection");
    assert.equal(reply.statusCode, 503);
    assert.equal(reply.body.code, "COLLECTION_STORAGE_INCONSISTENT");
    assert.deepEqual(reply.body.details, { physicalCollection: "phys_1" });
  });

  it("answers a collection missing in the store with 503 COLLECTION_STORAGE_INCONSISTENT", async () => {
    const reply = await replyOf(async () => {
      throw new CollectionNotFoundError("phys_1");
    });
    assert.ok(!("readable" in reply), "expected an error reply, not a readable collection");
    assert.equal(reply.statusCode, 503);
    assert.equal(reply.body.code, "COLLECTION_STORAGE_INCONSISTENT");
    assert.deepEqual(reply.body.details, { collectionId: "c1", physicalCollection: "phys_1" });
  });

  it("answers a store that cannot be reached 503 MODEL_BACKPRESSURE, in our words", async () => {
    // The adapter's typed error for a database that is not there: mapped in the one place every store error goes
    // through (src/rag.ts), with a message of ours and none of the database's.
    const reply = await replyOf(async () => {
      throw new VectorStoreUnreachableError("Failed to connect to chromadb.", { cause: new Error("connect ECONNREFUSED 127.0.0.1:8000") });
    });
    assert.ok(!("readable" in reply), "expected an error reply, not a readable collection");
    assert.equal(reply.statusCode, 503);
    assert.equal(reply.body.code, "MODEL_BACKPRESSURE");
    assert.equal(reply.body.message, "The vector store cannot be reached: its database is not running, refused the connection, or its address does not resolve. Try again in a moment.");
  });
});
