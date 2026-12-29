import { stemTurkish } from "./stemming.js";

const MAX_QUERY_TOKENS = 32;
const MIN_TOKEN_LENGTH = 2;
const PREFIX_MIN_LENGTH = 3;
/** A shorter stem is more often another word than a family of inflections. */
const MIN_STEM_LENGTH = 3;
/** How many words' stems are remembered; the cache starts over when it is full. */
export const STEM_CACHE_LIMIT = 50_000;

/**
 * Index writes are synchronous on the server's main thread, and the stemmer is slow beside the folding.
 * Text repeats its words, so most are looked up.
 */
export const stemCache = new Map<string, string>();

function cachedStem(word: string): string {
  let stem = stemCache.get(word);
  if (stem === undefined) {
    stem = stemTurkish(word);
    if (stemCache.size >= STEM_CACHE_LIMIT) stemCache.clear();
    stemCache.set(word, stem);
  }
  return stem;
}

/**
 * Lower case with Turkish dotted and dotless i both as plain i first, so the Unicode default mapping is safe.
 * Composed (NFC) first: a decomposed "ö" is a letter and a combining mark, which would cut a word in two before
 * the stemmer and the tokenizer see it.
 */
function foldCase(text: string): string {
  return text.normalize("NFC").replace(/[İI]/g, "i").toLowerCase();
}

/** No diacritics and the dotless ı as plain i. This erases the vowel distinctions Turkish suffix harmony is read from. */
function foldDiacritics(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").replace(/ı/g, "i");
}

/**
 * Folds text to the form the keyword index stores and searches: lower case, no diacritics, Turkish dotted and
 * dotless i as plain i (İSTANBUL -> istanbul, çalışanları -> calisanlari).
 */
export function normalizeForKeywords(text: string): string {
  return foldDiacritics(foldCase(text));
}

/** A word, combining marks included: many scripts write vowels as marks, and cutting there would cut the word. */
const WORD = /[\p{L}\p{M}\p{N}]+/gu;

/**
 * The forms of one case-folded word that are indexed and asked for: its stem and the word as written, both
 * without diacritics; one form when they are the same. A stem under MIN_STEM_LENGTH is not used: "deniz" stems
 * to "de" and "müdür" to "mü", which are other words, and very common ones. A word that keeps a combining mark
 * after NFC is not Turkish and is not stemmed.
 */
function wordForms(word: string): string[] {
  const written = foldDiacritics(word);
  if (/\p{M}/u.test(word)) return [written];
  const stem = foldDiacritics(word.replace(/\p{L}+/gu, (letters) => {
    const candidate = cachedStem(letters);
    return candidate.length < MIN_STEM_LENGTH ? letters : candidate;
  }));
  return stem === written ? [written] : [stem, written];
}

/**
 * The form the keyword index stores: every word as its stem ("sözleşmesinde" -> "sözleşme", "kitabı" -> "kitap"),
 * folded as above ("sozlesme", "kitap"), and after it the word as written, folded, when that differs. The stem is
 * what joins the inflections; the word as written keeps every match an unstemmed index had, above all a question
 * typed without Turkish letters, whose stem cannot be worked out ("bardagi" must still find "bardağı", stored
 * stem "bardak"). Stemming runs before foldDiacritics, because its vowel-harmony checks read exactly the letters
 * folding erases (ç ğ ı ö ş ü), and after foldCase, because it expects lowercase.
 *
 * File names are folded with normalizeForKeywords instead: matching a name is a lookup, not a search — "politika"
 * and "politikalar" are two different files and must not fold into one.
 */
export function normalizeAndStemForKeywords(text: string): string {
  return foldCase(text).replace(WORD, (word) => wordForms(word).join(" "));
}

/**
 * Turns a question into an FTS5 MATCH expression: any of its words (OR), each word carried in two forms when
 * they differ — its stem and the word as typed, both folded, words of 3+ characters as prefixes. The stem is
 * what the index stores, so it is the primary signal; the word as typed is the bridge that keeps three things
 * from costing recall:
 *   - indexes built before stemming shipped, whose terms are inflected forms — a hardened stem ("kitap") is not
 *     a prefix of the soft form stored there ("kitabi"), so the stem alone would miss what used to match;
 *   - words whose stem is too short to use ("günü" stems to "g") — the word as typed still matches itself;
 *   - over-stemmed pairs the reference stemmer does not actually join.
 * The 32-word limit counts words, not their forms, so a question uses at most 64 terms.
 * The extra terms cost little: an OR term that matches nothing changes nothing, and the word as typed is longer
 * and more specific than its stem, so it matches less, not more. Returns null when no usable word is left.
 * The forms hold only letters and digits, so quoting them is safe.
 */
export function buildKeywordQuery(question: string): string | null {
  const tokens = foldCase(question).match(WORD) ?? [];
  const seen = new Set<string>();
  const parts: string[] = [];
  let words = 0;
  const push = (form: string): void => {
    if (form.length < MIN_TOKEN_LENGTH || seen.has(form)) return;
    seen.add(form);
    parts.push(form.length >= PREFIX_MIN_LENGTH ? `"${form}"*` : `"${form}"`);
  };
  for (const token of tokens) {
    const before = parts.length;
    for (const form of wordForms(token)) push(form);
    if (parts.length > before) words += 1;
    if (words >= MAX_QUERY_TOKENS) break;
  }
  return parts.length > 0 ? parts.join(" OR ") : null;
}
