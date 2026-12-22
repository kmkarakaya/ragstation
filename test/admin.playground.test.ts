import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { before, describe, it } from "node:test";

// The panel module is plain browser JavaScript; loaded by URL so the TypeScript check does not need
// declarations for it. state.js looks up the page's elements at import time, so a minimal `document`
// stands in for the browser while loading it.
type TimingBars = { rows: Array<{ key: string; label: string; ms: number; width: number; color: string }>; scale: number; isTotal: boolean; total: number; widest: number };
let timingBars: (timings: unknown) => TimingBars | null;
let describeSourceLocation: (source: Record<string, unknown>) => string;

before(async () => {
  const stub = () => null;
  (globalThis as Record<string, unknown>).document = { getElementById: stub, querySelector: stub, querySelectorAll: () => [] };
  const url = pathToFileURL(path.resolve(process.cwd(), "admin", "js", "views", "playground.js")).href;
  ({ timingBars, describeSourceLocation } = await import(url) as {
    timingBars: (timings: unknown) => TimingBars | null;
    describeSourceLocation: (source: Record<string, unknown>) => string;
  });
});

const TIMINGS = {
  queueMs: 0,
  embeddingMs: 3068,
  searchMs: 673,
  keywordSearchMs: 818,
  rerankMs: 8290,
  neighboursMs: 580,
  totalMs: 13446,
};

describe("playground timingBars", () => {
  it("keeps the server's order, only the steps it reported, each as a share of the total; the total itself is no segment", () => {
    const bars = timingBars(TIMINGS)!;
    assert.ok(bars.isTotal);
    assert.equal(bars.scale, 13446);
    assert.equal(bars.total, 13446);
    assert.deepEqual(bars.rows.map((row) => [row.key, row.ms]), [
      ["queueMs", 0],
      ["embeddingMs", 3068],
      ["searchMs", 673],
      ["keywordSearchMs", 818],
      ["rerankMs", 8290],
      ["neighboursMs", 580],
    ]);
    assert.ok(!bars.rows.some((row) => row.key === "totalMs"), "the bar adds up to the total, no segment for it");
    assert.equal(bars.rows[0]!.width, 1, "a 0 ms step is still a visible sliver");
    assert.ok(bars.rows[1]!.width < bars.rows[4]!.width, "embedding is narrower than the longer rerank");
  });

  it("falls back to the largest step when the server reported no total", () => {
    const bars = timingBars({ embeddingMs: 100, searchMs: 50 })!;
    assert.equal(bars.isTotal, false);
    assert.equal(bars.scale, 100);
    assert.equal(bars.widest, 100);
    assert.equal(bars.rows[0]!.width, 100);
    assert.equal(bars.rows[1]!.width, 50);
  });

  it("gives every step its own colour", () => {
    const colors = timingBars(TIMINGS)!.rows.map((row) => row.color);
    assert.equal(new Set(colors).size, colors.length, "one colour per step");
    assert.ok(colors.every((color) => /^#[0-9a-f]{6}$/i.test(color)));
  });

  it("gives nothing without usable timings", () => {
    assert.equal(timingBars(null), null);
    assert.equal(timingBars(undefined), null);
    assert.equal(timingBars({}), null);
  });
});

describe("playground describeSourceLocation", () => {
  it("says where a passage is, every location field the API returns included", () => {
    assert.equal(describeSourceLocation({ pageNumber: 3, pageEnd: 4 }), "pages 3-4");
    assert.equal(describeSourceLocation({ slideNumber: 7 }), "slide 7");
    assert.equal(describeSourceLocation({ sheet: "Offices", rowStart: 2, rowEnd: 21 }), "sheet Offices, rows 2-21");
    assert.equal(describeSourceLocation({ section: "A > B" }), "section A > B");
    // The location of a JSON / JSON Lines passage: without it a record's citation is missing from the answers.
    assert.equal(describeSourceLocation({ recordId: "alert-temperature" }), "record alert-temperature");
    assert.equal(describeSourceLocation({ recordId: "7" }), "record 7", "a position used as a record id");
    assert.equal(describeSourceLocation({ rowStart: 5, recordId: "KB-001", section: "Intro" }), "row 5, record KB-001, section Intro");
    assert.equal(describeSourceLocation({}), "");
  });
});