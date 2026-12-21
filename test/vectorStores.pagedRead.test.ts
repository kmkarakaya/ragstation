import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readAllPages } from "../src/vectorStores/pagedRead.js";

// What the paged reads of the adapters that have no distinct aggregation of their own share: the loop over the
// pages and one deadline for the whole read (the stored-path check of a search that found no chunk). The reads
// themselves are the adapters' own and the conformance suite checks them against a live database.
describe("vectorStores: the page-by-page read", () => {
  /** Pages of two items each, three of them; every one names the cursor it was read from. */
  const threePages = (calls: number[]) => ({
    readPage: async (cursor: number | null) => {
      const offset = cursor ?? 0;
      calls.push(offset);
      return { items: [offset, offset + 1], next: offset + 2 >= 4 ? null : offset + 2 };
    },
  });

  it("reads every page in order and stops at the last", async () => {
    const calls: number[] = [];
    assert.deepEqual(await readAllPages(threePages(calls)), [0, 1, 2, 3]);
    assert.deepEqual(calls, [0, 2], "each page is read from the cursor the page before it named");
  });

  it("gives the pages one deadline, not one each", async () => {
    // A collection too large to read in the budget stops the read: pages that each answer well inside it must not
    // each get the whole budget again, and the read must not carry on through the collection afterwards.
    const asked: number[] = [];
    const started = Date.now();
    await assert.rejects(
      () => readAllPages<number, number>({
        readPage: async (cursor) => {
          const offset = cursor ?? 0;
          await new Promise((resolve) => setTimeout(resolve, 40));
          asked.push(offset);
          return { items: [offset], next: offset + 1 };
        },
        timeoutMs: 100,
        label: "stored paths",
      }),
      /stored paths timed out after 100ms/,
    );
    assert.ok(Date.now() - started < 500, `the read ended at its deadline, in ${Date.now() - started} ms`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const stopped = asked.length;
    assert.ok(stopped <= 4, `the read stopped near its deadline, not at the end of the collection: ${stopped} pages`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(asked.length, stopped, "no page is asked for once the read has stopped");
  });

  it("stops on the caller's abort", async () => {
    const controller = new AbortController();
    const asked: number[] = [];
    await assert.rejects(
      () => readAllPages<number, number>({
        readPage: async (cursor) => {
          asked.push(cursor ?? 0);
          controller.abort();
          return { items: [cursor ?? 0], next: (cursor ?? 0) + 1 };
        },
        timeoutMs: 10_000,
        abortSignal: controller.signal,
      }),
      /aborted/,
    );
    assert.deepEqual(asked, [0], "one page, then the abort");
  });

  it("runs to the last page when the caller names no deadline", async () => {
    const calls: number[] = [];
    assert.deepEqual(await readAllPages(threePages(calls)), [0, 1, 2, 3]);
  });
});
