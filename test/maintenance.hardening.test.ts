import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isChromaNotFoundError } from "../src/vectorstores/chroma.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { config, MIN_CLEANUP_RETENTION_MS } from "../src/config.js";
import { applySettings, effectiveSettings, validateSettingsChange } from "../src/settings.js";
import { CLEANUP_RETRY_MAX_MS, CLEANUP_RETRY_MIN_MS, nextCleanupAttempt } from "../src/indexing/cleanup.js";
import { createMaintenanceCycle } from "../src/server.js";

describe("cleanup hardening", () => {
  it("counts only a real 'does not exist' from Chroma as already deleted, never a stray 404 in a name", () => {
    const notFound = new Error("The requested resource could not be found");
    notFound.name = "ChromaNotFoundError";
    assert.equal(isChromaNotFoundError(notFound), true);
    assert.equal(isChromaNotFoundError(new Error("Collection [kmk_v1] does not exist.")), true);
    assert.equal(isChromaNotFoundError(new Error("collection not found")), true);
    assert.equal(isChromaNotFoundError(new Error("Timeout deleting kmk_20261121t140412_404a")), false);
    assert.equal(isChromaNotFoundError(new Error("connect ECONNREFUSED 127.0.0.1:8000 (status 404)")), false);
  });

  it("postpones the next cleanup attempt after a failure: at least 10 minutes, growing with age, at most 6 hours", () => {
    const now = new Date("2026-11-23T12:00:00.000Z");
    const at = (retiredAgoMs: number | null) => Date.parse(nextCleanupAttempt(now, retiredAgoMs === null
      ? undefined
      : new Date(now.getTime() - retiredAgoMs).toISOString())) - now.getTime();
    assert.equal(at(null), CLEANUP_RETRY_MIN_MS);
    assert.equal(at(60_000), CLEANUP_RETRY_MIN_MS);
    assert.equal(at(2 * 60 * 60_000), 2 * 60 * 60_000, "roughly doubles the record's age");
    assert.equal(at(30 * 24 * 60 * 60_000), CLEANUP_RETRY_MAX_MS);
  });

  it("a failed cleanup moves delete_after, so the record is not due again at the next tick", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      const anyRegistry = registry as any;
      // Only the physical_collections row matters here.
      anyRegistry.db.pragma("foreign_keys = OFF");
      anyRegistry.db.prepare(`INSERT INTO physical_collections (name, tenant_id, collection_id, version, status, chroma_configuration_json,
        created_at, retired_at, delete_after) VALUES ('p1','t','c1','v1','delete_pending','{}','2026-11-23T00:00:00.000Z',
        '2026-11-23T10:00:00.000Z','2026-11-23T11:00:00.000Z')`).run();
      const retryAt = "2026-11-23T14:00:00.000Z";
      await registry.markPhysicalCollectionCleanupFailed("p1", "chroma down", retryAt);
      assert.deepEqual(await registry.listDuePhysicalCollectionsForCleanup("2026-11-23T12:01:00.000Z", 10), []);
      assert.equal((await registry.listDuePhysicalCollectionsForCleanup("2026-11-23T14:00:00.000Z", 10)).length, 1);
    } finally {
      registry.close?.();
    }
  });

  it("keeping replaced indexes for less than 5 minutes is rejected", () => {
    const current = effectiveSettings([]);
    assert.throws(() => validateSettingsChange(current, { retiredIndexRetentionMinutes: 0 }), /Keep replaced indexes: Number must be greater than or equal to 5/);
    const runtimeConfig = structuredClone(config);
    applySettings(runtimeConfig, effectiveSettings([{ key: "retiredIndexRetentionMinutes", value: MIN_CLEANUP_RETENTION_MS / 60_000, updatedAt: "", updatedBy: "" }]));
    assert.equal(runtimeConfig.cleanupRetentionMs, MIN_CLEANUP_RETENTION_MS);
  });

  it("a maintenance run that is still busy makes the next tick skip instead of overlapping it", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      let running = 0;
      let maxRunning = 0;
      let release: () => void = () => {};
      const cycle = createMaintenanceCycle({
        registry,
        jobRunner: { resumeQueued: async () => 0 },
        runtimeConfig: structuredClone(config),
        log: { log: () => {}, error: () => {} },
        cleanupRetiredPhysicalCollectionsFn: async () => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          await new Promise<void>((resolve) => { release = resolve; });
          running -= 1;
          return 0;
        },
      });
      const first = cycle();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await cycle(); // a tick while the first run is busy: returns at once
      release();
      await first;
      assert.equal(maxRunning, 1);
    } finally {
      registry.close?.();
    }
  });

  it("a synchronous throw of resumeQueued is caught by the maintenance cycle", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      const errors: unknown[][] = [];
      const cycle = createMaintenanceCycle({
        registry,
        jobRunner: { resumeQueued: (() => { throw new Error("sync boom"); }) as any },
        runtimeConfig: structuredClone(config),
        log: { log: () => {}, error: (...args: unknown[]) => { errors.push(args); } },
        cleanupRetiredPhysicalCollectionsFn: async () => 0,
      });
      await cycle();
      assert.equal(errors.some((args) => String(args[0]).includes("Resuming orphaned")), true);
    } finally {
      registry.close?.();
    }
  });
});

describe("index snapshot without a service id", () => {
  it("reads an openai-compatible snapshot without embeddingServiceId as naming no service (there is no server service)", async () => {
    const { parseCollectionIndexSnapshot } = await import("../src/collections/indexState.js");
    const base = { distanceMetric: "l2", chunkSize: 500, chunkOverlap: 200, embeddingModel: "bge-m3" };
    assert.equal(parseCollectionIndexSnapshot({ ...base, embeddingProvider: "openai-compatible" })?.embeddingServiceId, null);
    assert.equal(parseCollectionIndexSnapshot({ ...base, embeddingProvider: "openai-compatible", embeddingServiceId: "svc" })?.embeddingServiceId, "svc");
    assert.equal(parseCollectionIndexSnapshot({ ...base, embeddingProvider: "builtin" })?.embeddingServiceId, null);
  });
});
