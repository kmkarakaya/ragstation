/**
 * OCR language settings. The codes are the tesseract.js-data traineddata names; `tur` is Turkish, `eng` English.
 * They are collection settings (not machine settings): changing them changes what the same scanned file becomes,
 * so they are part of the index snapshot.
 */
export const DEFAULT_OCR_LANGUAGES = ["eng", "tur"] as const;
/**
 * What stored data that names no language means: the list every release before this one gave a new collection.
 * A registry written before the `ocr_languages` column existed reads NULL, and such a collection keeps reading
 * the list it has always read, so stored data never follows DEFAULT_OCR_LANGUAGES: changing the default of a new
 * collection must not change what an existing one reads, nor ask it to read its files again.
 */
export const LEGACY_OCR_LANGUAGES = ["eng"] as const;
export const MAX_OCR_LANGUAGES = 5;
/** The tesseract.js-data variant downloaded: LSTM-only, integer weights. Part of the index fingerprint with OCR on. */
export const OCR_LANGUAGE_DATA_VARIANT = "4.0.0_best_int";
// The codes with a 4.0.0_best_int traineddata package (the LSTM-only variant tesseract.js downloads), except
// `osd`: orientation and script detection is not an OCR language. Codes that exist only in the larger legacy
// package (for example kur and tgl) are deliberately not accepted; the download URL would 404 for them.
export const OCR_LANGUAGE_CODES = [
  "afr", "amh", "ara", "asm", "aze", "aze_cyrl", "bel", "ben", "bod", "bos", "bre", "bul", "cat", "ceb", "ces",
  "chi_sim", "chi_sim_vert", "chi_tra", "chi_tra_vert", "chr", "cos", "cym", "dan", "deu", "div", "dzo", "ell",
  "eng", "enm", "epo", "est", "eus", "fao", "fas", "fil", "fin", "fra", "frk", "frm", "fry", "gla", "gle", "glg",
  "grc", "guj", "hat", "heb", "hin", "hrv", "hun", "hye", "iku", "ind", "isl", "ita", "ita_old", "jav", "jpn",
  "jpn_vert", "kan", "kat", "kat_old", "kaz", "khm", "kir", "kmr", "kor", "kor_vert", "lao", "lat", "lav", "lit",
  "ltz", "mal", "mar", "mkd", "mlt", "mon", "mri", "msa", "mya", "nep", "nld", "nor", "oci", "ori", "pan", "pol",
  "por", "pus", "que", "ron", "rus", "san", "sin", "slk", "slv", "snd", "spa", "spa_old", "sqi", "srp", "srp_latn",
  "sun", "swa", "swe", "syr", "tam", "tat", "tel", "tgk", "tha", "tir", "ton", "tur", "uig", "ukr", "urd", "uzb",
  "uzb_cyrl", "vie", "yid", "yor",
] as const;

const VALID_LANGUAGE_CODES = new Set<string>(OCR_LANGUAGE_CODES);

export function isOcrLanguage(value: string): boolean {
  return VALID_LANGUAGE_CODES.has(value);
}

/**
 * Canonical language list: lower case, duplicates removed, sorted. Order is irrelevant to Tesseract's multi-language
 * mode; sorting makes snapshots and equality checks deterministic. Empty input means the default.
 */
export function normalizeOcrLanguages(input: readonly string[] | null | undefined): string[] {
  const values = input && input.length > 0 ? input : DEFAULT_OCR_LANGUAGES;
  const normalized = [...new Set(values.map((language) => language.trim().toLowerCase()).filter(Boolean))].sort();
  const invalid = normalized.filter((language) => !isOcrLanguage(language));
  if (invalid.length > 0) {
    throw new Error(`Unknown OCR language${invalid.length === 1 ? "" : "s"}: ${invalid.join(", ")}.`);
  }
  if (normalized.length > MAX_OCR_LANGUAGES) {
    throw new Error(`At most ${MAX_OCR_LANGUAGES} OCR languages can be chosen.`);
  }
  return normalized.length > 0 ? normalized : [...DEFAULT_OCR_LANGUAGES];
}

/**
 * The languages stored data names: the list it holds, or LEGACY_OCR_LANGUAGES when it names none. Every read of a
 * stored value (a registry row, an index snapshot) goes through this and never through the default of a new
 * collection, so a change of that default cannot reach a collection that already exists.
 */
export function storedOcrLanguages(input: readonly string[] | null | undefined): string[] {
  return input && input.length > 0 ? normalizeOcrLanguages(input) : [...LEGACY_OCR_LANGUAGES];
}

export function sameOcrLanguages(left: readonly string[] | null | undefined, right: readonly string[] | null | undefined): boolean {
  if (left == null || right == null) return left == null && right == null;
  return JSON.stringify(normalizeOcrLanguages(left)) === JSON.stringify(normalizeOcrLanguages(right));
}
