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
import { cleanupRetiredPhysicalCollections, sweepOrphanKeywordTables } from "../src/indexing/cleanup.js";
import { SqliteKeywordIndex } from "../src/keywordIndex/index.js";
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
    chromaConfiguration: { hnsw: { space: "l2" } },
  });

  rawDb.prepare(`
    UPDATE physical_collections
    SET status = @status, delete_after = @deleteAfter, cleanup_error = @cleanupError
    WHERE name = @name
  `).run({
    name,
    status: options.status,
    deleteAfter: options.deleteAfter ?? null,
    cleanupError: options.cleanupError ?? null,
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

  it("does not attempt to clean up failed_build records", async () => {
    const name = await seedPhysicalRecord({
      version: "20260604t114000_000z",
      status: "failed_build",
      deleteAfter: "2026-06-04T11:00:00.000Z",
      cleanupError: "build failed",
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
    assert.equal(record?.status, "failed_build");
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
