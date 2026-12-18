import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isChromaCollectionMissingError } from "../src/vectorStores/chroma.js";
import { CollectionNotFoundError, isCollectionNotFoundError } from "../src/vectorStores/types.js";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { config, MIN_CLEANUP_RETENTION_MS } from "../src/config.js";
import { applySettings, effectiveSettings, validateSettingsChange } from "../src/settings.js";
import { CLEANUP_RETRY_MAX_MS, CLEANUP_RETRY_MIN_MS, nextCleanupAttempt } from "../src/indexing/cleanup.js";
import { createMaintenanceCycle } from "../src/server.js";
import { waitFor } from "./helpers/waitFor.js";

describe("cleanup hardening", () => {
  it("counts only a typed not-found error as already deleted: outside the adapter a message is not an error", () => {
    // The adapter raises `CollectionNotFoundError`; a caller (the cleanup) checks the type and nothing else, so a
    // plain error that only says "does not exist" — the registry throws one for an unknown collection id — is not
    // "already deleted" and is retried.
    assert.equal(isCollectionNotFoundError(new CollectionNotFoundError("kmk_v1")), true);
    const chromaNotFound = new Error("The requested resource could not be found");
    chromaNotFound.name = "ChromaNotFoundError";
    assert.equal(isCollectionNotFoundError(chromaNotFound), false, "an unwrapped Chroma error is not the adapter's");
    assert.equal(isCollectionNotFoundError(new Error("Collection [kmk_v1] does not exist.")), false);
    assert.equal(isCollectionNotFoundError(new Error("collection not found")), false);
    assert.equal(isCollectionNotFoundError(new Error("Collection not found: abc")), false);
    assert.equal(isCollectionNotFoundError(new Error("Timeout deleting kmk_20261121t140412_404a")), false);
    assert.equal(isCollectionNotFoundError(new Error("connect ECONNREFUSED 127.0.0.1:8000 (status 404)")), false);
  });

  it("the Chroma adapter still recognises every shape Chroma sends for a collection that is gone", () => {
    // The message knowledge did not disappear, it moved into src/vectorStores/chroma.ts (its only home now).
    const chromaNotFound = new Error("The requested resource could not be found");
    chromaNotFound.name = "ChromaNotFoundError";
    assert.equal(isChromaCollectionMissingError(chromaNotFound), true, "HTTP 404");
    assert.equal(isChromaCollectionMissingError(new Error("Collection [kmk_v1] does not exist.")), true);
    assert.equal(isChromaCollectionMissingError(new Error("collection not found")), true);
    assert.equal(
      isChromaCollectionMissingError(new Error("Bad request to http://localhost:8000/api/v2/.../query with status: Collection [kmk_v1] does not exist.")),
      true,
      "a 400 or 422 the client quotes",
    );
    // Never a bare "404" substring: a physical collection name holds digits.
    assert.equal(isChromaCollectionMissingError(new Error("Timeout deleting kmk_20261121t140412_404a")), false);
    assert.equal(isChromaCollectionMissingError(new Error("connect ECONNREFUSED 127.0.0.1:8000 (status 404)")), false);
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
    assert.throws(() => validateSettingsChange(current, { retiredIndexRetentionMinutes: 0 }), /Keep replaced indexes: .*\b5\b/);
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
      // The second tick may only start once the first run is inside the cleanup, and that is a fact about the
      // machine's speed, not something a sleep can promise: the fake says when it got there.
      let cleanupEntered = false;
      const cycle = createMaintenanceCycle({
        registry,
        jobRunner: { resumeQueued: async () => 0 },
        runtimeConfig: structuredClone(config),
        log: { log: () => {}, error: () => {} },
        cleanupRetiredPhysicalCollectionsFn: async () => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          cleanupEntered = true;
          await new Promise<void>((resolve) => { release = resolve; });
          running -= 1;
          return 0;
        },
      });
      const first = cycle();
      // Bounded: if the cycle never reaches the cleanup the test fails in 5 s instead of hanging the whole suite.
      await waitFor(() => cleanupEntered, "the first maintenance run to enter the cleanup");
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
