import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { createPhysicalCollectionName } from "../src/collections/ids.js";
import { CLEANUP_RETRY_MIN_MS, cleanupRetiredPhysicalCollections, sweepOrphanKeywordTables } from "../src/indexing/cleanup.js";
import { SqliteKeywordIndex } from "../src/keywordIndex/index.js";
import { createMemoryVectorStoreAdapter } from "../src/vectorStores/memory.js";
import { CollectionNotFoundError, VectorStoreUnreachableError } from "../src/vectorStores/types.js";
import { config, type ResolvedConfig } from "../src/config.js";
import type {
  CollectionRegistry,
  CreateCollectionInput,
  PhysicalCollectionStatus,
  RequestContext,
} from "../src/collections/types.js";
import { startServer, runStartupMaintenance } from "../src/server.js";
import type { IndexJobRunner } from "../src/indexing/jobRunner.js";
import type { OperationalLogEvent } from "../src/observability/logger.js";
import { fakeVectorStoreAdapter } from "./helpers/fakeVectorStore.js";

let tempDir: string;
let dbPath: string;
let registry: CollectionRegistry;
let rawDb: Database.Database;

const context: RequestContext = {
  requestId: "cleanup-test",
  tenantId: "default",
  userId: "local-dev",
};

const collectionInput: CreateCollectionInput = {
  displayName: "Cleanup Test Collection",
  description: "Cleanup test collection",
  embeddingModel: "bge-m3",
  distanceMetric: "l2",
  chunkSize: 500,
  chunkOverlap: 200,
  retrievalK: 5,
  retrievalDistanceThreshold: 1,
};

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "ragstation-cleanup-"));
  dbPath = path.join(tempDir, "registry.sqlite");
  registry = createSqliteCollectionRegistry({ dbPath });
  rawDb = new Database(dbPath);
  rawDb.pragma("foreign_keys = ON");
});

afterEach(async () => {
  rawDb.close();
  registry.close?.();
  await rm(tempDir, { recursive: true, force: true });
});

function createRuntimeConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    ...config,
    registryPath: dbPath,
    ...overrides,
  };
}

function createLogger() {
  const messages: string[] = [];
  const errors: string[] = [];

  return {
    messages,
    errors,
    logger: {
      log: (...args: unknown[]) => {
        messages.push(args.map((arg) => String(arg)).join(" "));
      },
      error: (...args: unknown[]) => {
        errors.push(args.map((arg) => String(arg)).join(" "));
      },
    },
  };
}

async function seedPhysicalRecord(options: {
  version: string;
  status: PhysicalCollectionStatus;
  deleteAfter?: string | null;
  cleanupError?: string | null;
  /** When the record was created (default: now). */
  createdAt?: string;
}) {
  const collection = await registry.createCollection(context, {
    ...collectionInput,
    displayName: `Cleanup ${options.version}`,
  });
  const name = createPhysicalCollectionName({
    tenantId: context.tenantId,
    collectionId: collection.id,
    version: options.version,
  });

  await registry.createPhysicalCollectionRecord({
    name,
    tenantId: context.tenantId,
    collectionId: collection.id,
    version: options.version,
    storeConfiguration: { hnsw: { space: "l2" } },
  });

  rawDb.prepare(`
    UPDATE physical_collections
    SET status = @status, delete_after = @deleteAfter, cleanup_error = @cleanupError, created_at = COALESCE(@createdAt, created_at)
    WHERE name = @name
  `).run({
    name,
    status: options.status,
    deleteAfter: options.deleteAfter ?? null,
    cleanupError: options.cleanupError ?? null,
    createdAt: options.createdAt ?? null,
  });

  return name;
}

describe("retention cleanup", () => {
  it("does not call delete when there are no due collections", async () => {
    const deletedNames: string[] = [];

    const count = await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      deletePhysicalCollection: async ({ name }) => {
        deletedNames.push(name);
      },
    });

    assert.equal(count, 0);
    assert.deepEqual(deletedNames, []);
  });

  it("skips records whose delete_after is in the future", async () => {
    const name = await seedPhysicalRecord({
      version: "20260604t120000_000z",
      status: "delete_pending",
      deleteAfter: "2099-01-01T00:00:00.000Z",
    });
    const deletedNames: string[] = [];

    const count = await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      now: new Date("2026-06-04T12:00:00.000Z"),
      deletePhysicalCollection: async ({ name: recordName }) => {
        deletedNames.push(recordName);
      },
    });

    const record = await registry.getPhysicalCollection(name);
    assert.equal(count, 0);
    assert.deepEqual(deletedNames, []);
    assert.equal(record?.status, "delete_pending");
  });

  it("deletes due physical collections and marks them deleted", async () => {
    const name = await seedPhysicalRecord({
      version: "20260604t110000_000z",
      status: "delete_pending",
      deleteAfter: "2026-06-04T11:00:00.000Z",
      cleanupError: "old cleanup error",
    });
    const deletedNames: string[] = [];
    const logEvents: OperationalLogEvent[] = [];

    const count = await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      now: new Date("2026-06-04T12:00:00.000Z"),
      deletePhysicalCollection: async ({ name: recordName }) => {
        deletedNames.push(recordName);
      },
      logEvent: (event) => {
        logEvents.push(event);
      },
    });

    const record = await registry.getPhysicalCollection(name);
    assert.equal(count, 1);
    assert.deepEqual(deletedNames, [name]);
    assert.equal(record?.status, "deleted");
    assert.ok(record?.deletedAt);
    assert.equal(record?.cleanupError, undefined);
    const event = logEvents.find((item) => item.operation === "cleanup" && item.status === "succeeded");
    assert.ok(event);
    assert.equal(event.collectionId, record?.collectionId);
    assert.equal(event.physicalCollection, name);
    assert.equal(event.details?.idempotentStorageMissing, false);
    assert.equal(typeof event.latencyMs, "number");
  });

  it("drops a retired collection on the vector store adapter it was given", async () => {
    const name = await seedPhysicalRecord({
      version: "20260604t110500_000z",
      status: "delete_pending",
      deleteAfter: "2026-06-04T11:00:00.000Z",
    });
    const deletedNames: string[] = [];

    const count = await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      now: new Date("2026-06-04T12:00:00.000Z"),
      vectorStoreAdapter: {
        ...fakeVectorStoreAdapter(),
        deleteCollection: async ({ name: recordName }) => {
          deletedNames.push(recordName);
        },
      },
    });

    const record = await registry.getPhysicalCollection(name);
    assert.equal(count, 1);
    assert.deepEqual(deletedNames, [name]);
    assert.equal(record?.status, "deleted");
  });

  it("marks cleanup failures as cleanup_failed and stores the error", async () => {
    const name = await seedPhysicalRecord({
      version: "20260604t111000_000z",
      status: "delete_pending",
      deleteAfter: "2026-06-04T11:00:00.000Z",
    });

    const logEvents: OperationalLogEvent[] = [];

    const count = await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      now: new Date("2026-06-04T12:00:00.000Z"),
      deletePhysicalCollection: async () => {
        throw new Error("delete boom");
      },
      logEvent: (event) => {
        logEvents.push(event);
      },
    });

    const record = await registry.getPhysicalCollection(name);
    assert.equal(count, 0);
    assert.equal(record?.status, "cleanup_failed");
    assert.equal(record?.cleanupError, "delete boom");
    const event = logEvents.find((item) => item.operation === "cleanup" && item.status === "failed");
    assert.ok(event);
    assert.equal(event.errorCode, "PHYSICAL_CLEANUP_FAILED");
    assert.equal(event.physicalCollection, name);
    assert.equal(event.message, "delete boom");
  });

  it("retries due cleanup_failed records", async () => {
    const name = await seedPhysicalRecord({
      version: "20260604t112000_000z",
      status: "cleanup_failed",
      deleteAfter: "2026-06-04T11:00:00.000Z",
      cleanupError: "first failure",
    });
    const deletedNames: string[] = [];

    const count = await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      now: new Date("2026-06-04T12:00:00.000Z"),
      deletePhysicalCollection: async ({ name: recordName }) => {
        deletedNames.push(recordName);
      },
    });

    const record = await registry.getPhysicalCollection(name);
    assert.equal(count, 1);
    assert.deepEqual(deletedNames, [name]);
    assert.equal(record?.status, "deleted");
    assert.equal(record?.cleanupError, undefined);
  });

  it("treats storage-level not found deletes as idempotent success", async () => {
    const name = await seedPhysicalRecord({
      version: "20260604t113000_000z",
      status: "delete_pending",
      deleteAfter: "2026-06-04T11:00:00.000Z",
    });

    const count = await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      now: new Date("2026-06-04T12:00:00.000Z"),
      deletePhysicalCollection: async ({ name: deleted }) => {
        // The typed error the adapter raises for a collection the store has already lost.
        throw new CollectionNotFoundError(deleted);
      },
    });

    const record = await registry.getPhysicalCollection(name);
    assert.equal(count, 1);
    assert.equal(record?.status, "deleted");
    assert.ok(record?.deletedAt);
  });

  it("deletes what a due failed build left and never lists it again", async () => {
    const name = await seedPhysicalRecord({
      version: "20260604t114000_000z",
      status: "failed_build",
      deleteAfter: "2026-06-04T11:00:00.000Z",
      cleanupError: "build failed",
    });
    // The half-built index the job could not remove (its vector store did not answer at that moment).
    const adapter = createMemoryVectorStoreAdapter();
    await adapter.createCollection({ name, distanceMetric: "l2", storeConfiguration: { hnsw: { space: "l2" } } });
    const messages: string[] = [];
    const logEvents: OperationalLogEvent[] = [];
    const run = (now: string) => cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      vectorStoreAdapter: adapter,
      now: new Date(now),
      log: (message) => messages.push(message),
      logEvent: (event) => {
        logEvents.push(event);
      },
    });

    assert.equal(await run("2026-06-04T12:00:00.000Z"), 1);

    await assert.rejects(() => adapter.assertReadable({ name }), CollectionNotFoundError);
    // The record still tells what happened to the job; it only has no cleanup ahead any more.
    const record = await registry.getPhysicalCollection(name);
    assert.equal(record?.status, "failed_build");
    assert.equal(record?.cleanupError, "build failed");
    assert.equal(record?.deleteAfter, undefined);
    assert.equal(record?.deletedAt, undefined);
    const event = logEvents.find((item) => item.operation === "cleanup" && item.status === "succeeded");
    assert.equal(event?.physicalCollection, name);
    assert.deepEqual(event?.details, { previousStatus: "failed_build", idempotentStorageMissing: false });
    assert.ok(messages.some((message) => message.includes("what a failed build left") && message.includes(name)));
    assert.equal(messages.some((message) => message.includes("retired")), false, "a failed build was never retired");

    // Not due again, however late: no second pass.
    messages.length = 0;
    assert.equal(await run("2099-01-01T00:00:00.000Z"), 0);
    assert.deepEqual(messages, []);
  });

  it("makes the pass over a failed build that removed its index itself without an error", async () => {
    const dropped = await seedPhysicalRecord({
      version: "20260604t114100_000z",
      status: "failed_build",
      deleteAfter: "2026-06-04T11:00:00.000Z",
      cleanupError: "build failed",
    });
    const reportedMissing = await seedPhysicalRecord({
      version: "20260604t114200_000z",
      status: "failed_build",
      deleteAfter: "2026-06-04T11:00:01.000Z",
      cleanupError: "Cancelled by user",
    });
    const messages: string[] = [];

    // The store has no such index (the build removed it): the adapter's delete counts a missing index as deleted.
    assert.equal(await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      vectorStoreAdapter: createMemoryVectorStoreAdapter(),
      now: new Date("2026-06-04T12:00:00.000Z"),
      log: (message) => messages.push(message),
      limit: 1,
    }), 1);
    // A delete may also report the index as missing: the same result.
    assert.equal(await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      now: new Date("2026-06-04T12:00:00.000Z"),
      log: (message) => messages.push(message),
      deletePhysicalCollection: async ({ name }) => {
        throw new CollectionNotFoundError(name);
      },
    }), 1);

    for (const [name, error] of [[dropped, "build failed"], [reportedMissing, "Cancelled by user"]] as const) {
      const record = await registry.getPhysicalCollection(name);
      assert.equal(record?.status, "failed_build");
      assert.equal(record?.cleanupError, error);
      assert.equal(record?.deleteAfter, undefined);
    }
    assert.ok(messages.some((message) => message.includes(reportedMissing) && message.includes("already missing in storage")));
    assert.equal(messages.some((message) => message.includes("Marking as deleted")), false);
  });

  it("tries a failed pass over a failed build again later; the record stays failed_build with the job's error", async () => {
    // Built two hours ago: the wait until the next attempt grows with the record's age (it was never retired).
    const createdAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const name = await seedPhysicalRecord({
      version: "20260604t114300_000z",
      status: "failed_build",
      deleteAfter: createdAt,
      cleanupError: "The vector store is not reachable.",
      createdAt,
    });
    const young = await seedPhysicalRecord({
      version: "20260604t114400_000z",
      status: "failed_build",
      deleteAfter: createdAt,
      cleanupError: "The vector store is not reachable.",
    });
    const memory = createMemoryVectorStoreAdapter();
    for (const index of [name, young]) {
      await memory.createCollection({ name: index, distanceMetric: "l2", storeConfiguration: { hnsw: { space: "l2" } } });
    }
    let reachable = false;
    const attempts: string[] = [];
    const adapter = {
      ...memory,
      deleteCollection: async (input: { name: string }) => {
        attempts.push(input.name);
        if (!reachable) throw new VectorStoreUnreachableError("connect ECONNREFUSED");
        await memory.deleteCollection(input);
      },
    };
    const logEvents: OperationalLogEvent[] = [];
    const run = (now: Date) => cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      vectorStoreAdapter: adapter,
      now,
      log: () => {},
      logEvent: (event) => {
        logEvents.push(event);
      },
    });

    const before = Date.now();
    assert.equal(await run(new Date()), 0);
    const after = Date.now();

    assert.deepEqual(attempts.sort(), [name, young].sort());
    assert.deepEqual(await memory.assertReadable({ name }), { count: 0 });
    const failed = await registry.getPhysicalCollection(name);
    assert.equal(failed?.status, "failed_build");
    assert.equal(failed?.cleanupError, "The vector store is not reachable.");
    const event = logEvents.find((item) => item.status === "failed" && item.physicalCollection === name);
    assert.equal(event?.errorCode, "PHYSICAL_CLEANUP_FAILED");
    assert.equal(event?.message, "connect ECONNREFUSED");
    assert.equal(event?.details?.previousStatus, "failed_build");
    // The wait is the record's age (about two hours) for the old record and ten minutes for the new one: never the
    // next tick, and not ten minutes for ever.
    const created = Date.parse(createdAt);
    const nextAttempt = Date.parse(failed?.deleteAfter ?? "");
    assert.ok(nextAttempt >= 2 * before - created && nextAttempt <= 2 * after - created, failed?.deleteAfter);
    const youngAttempt = Date.parse((await registry.getPhysicalCollection(young))?.deleteAfter ?? "");
    assert.ok(youngAttempt >= before + CLEANUP_RETRY_MIN_MS && youngAttempt <= after + CLEANUP_RETRY_MIN_MS);

    // The store answers again, but nothing is due before the next attempt.
    reachable = true;
    attempts.length = 0;
    assert.equal(await run(new Date(Date.now() + 60_000)), 0);
    assert.deepEqual(attempts, []);

    assert.equal(await run(new Date(nextAttempt)), 2);
    for (const index of [name, young]) {
      await assert.rejects(() => memory.assertReadable({ name: index }), CollectionNotFoundError);
    }
    const cleaned = await registry.getPhysicalCollection(name);
    assert.equal(cleaned?.status, "failed_build");
    assert.equal(cleaned?.cleanupError, "The vector store is not reachable.");
    assert.equal(cleaned?.deleteAfter, undefined);
  });

  it("does not attempt to clean up active physical records even if delete_after is due", async () => {
    const name = await seedPhysicalRecord({
      version: "20260604t115000_000z",
      status: "active",
      deleteAfter: "2026-06-04T11:00:00.000Z",
    });
    const deletedNames: string[] = [];

    const count = await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      now: new Date("2026-06-04T12:00:00.000Z"),
      deletePhysicalCollection: async ({ name: recordName }) => {
        deletedNames.push(recordName);
      },
    });

    const record = await registry.getPhysicalCollection(name);
    assert.equal(count, 0);
    assert.deepEqual(deletedNames, []);
    assert.equal(record?.status, "active");
  });
});

describe("keyword index lifecycle (hybrid search)", () => {
  const chunk = { id: "d:0", sourcePath: "/a.txt", title: "a", text: "hello world" };

  it("cleanup drops the keyword table with the Chroma collection", async () => {
    const name = await seedPhysicalRecord({ version: "20260604t110000_000z", status: "delete_pending", deleteAfter: "2026-06-04T11:00:00.000Z" });
    const keywordIndex = new SqliteKeywordIndex(":memory:");
    try {
      keywordIndex.addChunks(name, [chunk]);
      const count = await cleanupRetiredPhysicalCollections({
        registry,
        runtimeConfig: createRuntimeConfig(),
        now: new Date("2026-06-04T12:00:00.000Z"),
        keywordIndex,
        log: () => {},
        deletePhysicalCollection: async () => {},
      });
      assert.equal(count, 1);
      assert.equal(keywordIndex.hasTable(name), false);
      assert.equal((await registry.getPhysicalCollection(name))?.status, "deleted");
    } finally {
      keywordIndex.close();
    }
  });

  it("cleanup also drops it when Chroma reports the collection missing, and keeps it when the Chroma delete fails", async () => {
    const missing = await seedPhysicalRecord({ version: "20260604t110000_001z", status: "delete_pending", deleteAfter: "2026-06-04T11:00:00.000Z" });
    const failing = await seedPhysicalRecord({ version: "20260604t110000_002z", status: "delete_pending", deleteAfter: "2026-06-04T11:00:01.000Z" });
    const keywordIndex = new SqliteKeywordIndex(":memory:");
    try {
      keywordIndex.addChunks(missing, [chunk]);
      keywordIndex.addChunks(failing, [chunk]);
      // What the vector store adapter raises when Chroma says the collection is gone. The cleanup checks the type,
      // so a raw Chroma error — which no adapter lets through any more — would be a failure and a retry.
      const notFound = new CollectionNotFoundError(missing);
      await cleanupRetiredPhysicalCollections({
        registry,
        runtimeConfig: createRuntimeConfig(),
        now: new Date("2026-06-04T12:00:00.000Z"),
        keywordIndex,
        log: () => {},
        deletePhysicalCollection: async ({ name }) => {
          // And what it raises when Chroma is not there at all: the typed unreachable error, not a raw one.
          throw name === missing ? notFound : new VectorStoreUnreachableError("Failed to connect to chromadb.");
        },
      });
      assert.equal(keywordIndex.hasTable(missing), false);
      assert.equal((await registry.getPhysicalCollection(missing))?.status, "deleted");
      // Chroma still holds the failing one and it is retried later: its keyword table stays with it.
      assert.equal(keywordIndex.hasTable(failing), true);
      assert.equal((await registry.getPhysicalCollection(failing))?.status, "cleanup_failed");
    } finally {
      keywordIndex.close();
    }
  });

  it("a keyword index error does not block the Chroma cleanup bookkeeping", async () => {
    const name = await seedPhysicalRecord({ version: "20260604t110000_003z", status: "delete_pending", deleteAfter: "2026-06-04T11:00:00.000Z" });
    const messages: string[] = [];
    const count = await cleanupRetiredPhysicalCollections({
      registry,
      runtimeConfig: createRuntimeConfig(),
      now: new Date("2026-06-04T12:00:00.000Z"),
      keywordIndex: { dropTable: () => { throw new Error("database is locked"); } } as any,
      log: (message) => messages.push(message),
      deletePhysicalCollection: async () => {},
    });
    assert.equal(count, 1);
    assert.equal((await registry.getPhysicalCollection(name))?.status, "deleted");
    assert.ok(messages.some((message) => message.includes("database is locked")));
  });

  it("lists the live physical collections: everything except deleted and failed_build", async () => {
    const statuses: PhysicalCollectionStatus[] = ["building", "active", "retired", "delete_pending", "cleanup_failed", "deleted", "failed_build"];
    const names = new Map<PhysicalCollectionStatus, string>();
    for (const [index, status] of statuses.entries()) {
      names.set(status, await seedPhysicalRecord({ version: `20260604t13${index}000_000z`, status }));
    }
    const live = await registry.listLivePhysicalCollectionNames();
    assert.deepEqual(
      live.sort(),
      (["building", "active", "retired", "delete_pending", "cleanup_failed"] as PhysicalCollectionStatus[]).map((status) => names.get(status)!).sort(),
    );
  });

  it("the orphan sweep keeps live and building tables and drops all others", async () => {
    const building = await seedPhysicalRecord({ version: "20260604t140000_000z", status: "building" });
    const active = await seedPhysicalRecord({ version: "20260604t140000_001z", status: "active" });
    const pending = await seedPhysicalRecord({ version: "20260604t140000_002z", status: "delete_pending", deleteAfter: "2099-01-01T00:00:00.000Z" });
    const deleted = await seedPhysicalRecord({ version: "20260604t140000_003z", status: "deleted" });
    const failedBuild = await seedPhysicalRecord({ version: "20260604t140000_004z", status: "failed_build" });
    const keywordIndex = new SqliteKeywordIndex(":memory:");
    try {
      for (const name of [building, active, pending, deleted, failedBuild, "rag_unknown"]) keywordIndex.addChunks(name, [chunk]);
      const messages: string[] = [];
      const dropped = await sweepOrphanKeywordTables({ registry, keywordIndex, log: (message) => messages.push(message) });
      assert.equal(dropped, 3);
      assert.deepEqual(keywordIndex.listTables().sort(), [building, active, pending].sort());
      assert.ok(messages.some((message) => message.includes("3 orphaned")));
      // Nothing left to drop the second time, and nothing is logged.
      assert.equal(await sweepOrphanKeywordTables({ registry, keywordIndex, log: (message) => messages.push(message) }), 0);
      assert.equal(messages.length, 1);
    } finally {
      keywordIndex.close();
    }
  });

  it("startup maintenance sweeps orphan tables and never throws; no keyword index is a no-op", async () => {
    const active = await seedPhysicalRecord({ version: "20260604t150000_000z", status: "active" });
    const keywordIndex = new SqliteKeywordIndex(":memory:");
    try {
      keywordIndex.addChunks(active, [chunk]);
      keywordIndex.addChunks("rag_orphan", [chunk]);
      const { logger } = createLogger();
      await runStartupMaintenance({ registry, runtimeConfig: createRuntimeConfig(), log: logger, keywordIndex });
      assert.deepEqual(keywordIndex.listTables(), [active]);
      await runStartupMaintenance({ registry, runtimeConfig: createRuntimeConfig(), log: logger });
      assert.equal(await sweepOrphanKeywordTables({ registry, keywordIndex: undefined }), 0);
      // A registry that fails is logged, not thrown.
      const failing = { listLivePhysicalCollectionNames: async () => { throw new Error("registry down"); } };
      assert.equal(await sweepOrphanKeywordTables({ registry: failing, keywordIndex, log: () => {} }), 0);
      assert.deepEqual(keywordIndex.listTables(), [active]);
    } finally {
      keywordIndex.close();
    }
  });
});

describe("startup maintenance", () => {
  it("logs cleanup failures without rejecting startup maintenance", async () => {
    const { errors, logger } = createLogger();

    await runStartupMaintenance({
      registry,
      runtimeConfig: createRuntimeConfig(),
      log: logger,
      cleanupRetiredPhysicalCollectionsFn: async () => {
        throw new Error("cleanup startup boom");
      },
    });

    assert.ok(errors.some((message) => message.includes("Failed to run startup cleanup:")));
  });

  it("logs startup maintenance failure without blocking server startup", async () => {
    const serverRegistry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const jobRunner: IndexJobRunner = {
      start: () => {},
      drain: async () => {},
      shutdown: async () => {},
      abort: async () => {},
    };
    const { errors, logger } = createLogger();
    const runtimeConfig = createRuntimeConfig({ port: 0 });

    let server: Server | undefined;
    try {
      const started = await startServer({
        registry: serverRegistry,
        jobRunner,
        runtimeConfig,
        log: logger,
        startupMaintenance: async () => {
          throw new Error("startup maintenance boom");
        },
        startupSampleCollection: async () => undefined,
        staleJobCheckIntervalMs: 0,
      });
      server = started.server;

      await started.startupMaintenancePromise;

      const address = server.address();
      assert.ok(address && typeof address !== "string");
      assert.ok(((address as AddressInfo).port) > 0);
      assert.ok(errors.some((message) => message.includes("Startup maintenance crashed unexpectedly:")));
    } finally {
      await jobRunner.shutdown();
      serverRegistry.close?.();
      if (server) {
        await new Promise<void>((resolve, reject) => {
          server!.close((error) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          });
        });
      }
    }
  });
});

describe("evaluation runs at startup", () => {
  it("interrupts the runs a stopped process left, before the server takes requests", async () => {
    const serverRegistry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    const collection = await serverRegistry.createCollection(context, {
      displayName: "Docs",
      embeddingModel: "onnx-community/embeddinggemma-2-ONNX",
      distanceMetric: "l2",
      chunkSize: 500,
      chunkOverlap: 100,
      retrievalK: 5,
      retrievalDistanceThreshold: 1,
    });
    await serverRegistry.createEvalRun({
      id: "left-over", collectionId: collection.id, tenantId: context.tenantId, status: "running", overrides: null,
      questions: [], progressDone: 0, progressTotal: 0, summary: null, results: null, error: null,
      startedAt: new Date().toISOString(), finishedAt: null,
    });
    const jobRunner: IndexJobRunner = { start: () => {}, drain: async () => {}, shutdown: async () => {}, abort: async () => {} };
    const started = await startServer({
      registry: serverRegistry,
      jobRunner,
      runtimeConfig: createRuntimeConfig({ port: 0 }),
      log: createLogger().logger,
      // Never finishes: the runs must be interrupted without it (it runs while the server already serves).
      startupMaintenance: () => new Promise<void>(() => {}),
      startupSampleCollection: async () => undefined,
      staleJobCheckIntervalMs: 0,
    });
    try {
      assert.equal((await serverRegistry.getEvalRun(context, collection.id, "left-over"))?.status, "interrupted");
    } finally {
      started.stopBackgroundChecks();
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      serverRegistry.close?.();
    }
  });
});
