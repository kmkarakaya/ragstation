import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { stemTurkish } from "../src/keywordIndex/stemming.js";
import { GOLDEN_PAIRS } from "./turkishStemming.golden.js";

describe("stemTurkish", () => {
  it("carries the Snowball licence notice its BSD licence asks for", () => {
    // Source and compiled output (tsc keeps comments) must both carry the notice, conditions and disclaimer.
    const source = readFileSync(new URL("../src/keywordIndex/stemming.ts", import.meta.url), "utf8");
    for (const part of ["Copyright (c) 2001, Dr Martin Porter", "Redistributions in binary form must reproduce", "THIS SOFTWARE IS PROVIDED"]) {
      assert.ok(source.includes(part), part);
    }
  });

  it("stems the golden sample exactly as the Snowball reference does", () => {
    // The full reference vocabulary (96,325 pairs) was verified in development: 99.30% exact, every deviation a
    // word the unconditional reference postlude rewrites without stripping anything (see stemming.ts).
    // This sample pins the reference behaviour in the repo, spread across the suffix types.
    for (const [word, expected] of GOLDEN_PAIRS) assert.equal(stemTurkish(word), expected, word);
  });

  it("reduces inflected forms to one stem so they meet in the index", () => {
    // The roadmap case: a question about the contract must find the contract whatever its ending.
    assert.equal(stemTurkish("sözleşmesinde"), stemTurkish("sözleşme"));
    assert.equal(stemTurkish("sözleşmenin"), stemTurkish("sözleşme"));
    // Consonant hardening: the soft form of the accusative and the bare noun share one stem.
    assert.equal(stemTurkish("kitabı"), stemTurkish("kitap"));
    assert.equal(stemTurkish("kitabı"), "kitap");
  });

  it("repairs a stripped stem ending in d or g, as long as something was stripped", () => {
    // kedim is kedi + m: stripping leaves ked, the appended vowel gives back the bare noun.
    assert.equal(stemTurkish("kedim"), "kedi");
    assert.equal(stemTurkish("kedi"), "kedi");
  });

  it("leaves words it stripped nothing from unchanged (the one deliberate deviation)", () => {
    // The reference postlude is unconditional and would append a vowel or harden the last consonant of these
    // without having stripped anything, which harms a multilingual index: "passwords" and
    // "password" would no longer share a prefix family. Measured on the reference vocabulary: 675 of
    // 96,325 words change this way, most of them foreign.
    for (const word of ["password", "added", "according", "accelerated", "abdulhamid"]) {
      assert.equal(stemTurkish(word), word, word);
    }
    // What the reference would have done, for the record: password -> passwordu, added -> addedi.
  });

  it("passes non-Turkish text through when no harmony fits, and never strips one syllable", () => {
    assert.equal(stemTurkish("hello"), "hello");
    assert.equal(stemTurkish("the"), "the");
    assert.equal(stemTurkish("ev"), "ev");
    assert.equal(stemTurkish("a"), "a");
  });

  it("joins the families the feature exists for, both directions of the measured pairs", () => {
    // Measured misses before stemming shipped (the morph-tr eval pairs): the inflected word and the bare word
    // now reduce to one stem, whichever of the two the question carries.
    const families: string[][] = [
      ["sözleşme", "sözleşmesinde"],
      ["kitap", "kitabı"],
      ["envanter", "envanterde"],
      ["ağaç", "ağacı"],
      ["ev", "evler"],
    ];
    for (const family of families) {
      const stems = family.map((w) => stemTurkish(w));
      assert.ok(stems.every((s) => s === stems[0]), `${family.join("/")} -> ${stems.join("/")}`);
    }
  });
});
