import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { parseDocument } from "yaml";

/**
 * docs/openapi.yaml must load in the tools people open it with (Swagger UI, Redoc, client generators), which use a
 * strict YAML parser: one unquoted "key: value" inside a description makes the whole file unreadable for them.
 * openapi.routes.test.ts only reads route paths from the text, so it cannot catch that.
 */
describe("docs/openapi.yaml", () => {
  it("is valid YAML for a strict parser, with no duplicate keys", async () => {
    const text = await fs.readFile(path.resolve(process.cwd(), "docs/openapi.yaml"), "utf8");
    const document = parseDocument(text, { strict: true, uniqueKeys: true, prettyErrors: true });
    const problems = [...document.errors, ...document.warnings].map((problem) => problem.message.split("\n")[0]);
    assert.deepEqual(problems, []);
    const spec = document.toJS() as { openapi?: string; paths?: Record<string, unknown> };
    assert.match(spec.openapi ?? "", /^3\./);
    assert.ok(Object.keys(spec.paths ?? {}).length > 0);
  });

  it("has a target for every local $ref", async () => {
    const text = await fs.readFile(path.resolve(process.cwd(), "docs/openapi.yaml"), "utf8");
    const spec = parseDocument(text).toJS();
    const refs = new Set<string>();
    const walk = (node: unknown) => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          if (key === "$ref" && typeof value === "string") refs.add(value);
          else walk(value);
        }
      }
    };
    walk(spec);
    const missing = [...refs].filter((ref) => {
      if (!ref.startsWith("#/")) return false;
      let target: unknown = spec;
      for (const part of ref.slice(2).split("/")) {
        target = target && typeof target === "object" ? (target as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
      }
      return target === undefined;
    });
    assert.deepEqual(missing, []);
  });

  it("lists every location field on a context passage, which carries the same ones", async () => {
    // A context passage is a found passage merged with its neighbours, so it answers with the location fields of
    // its format too; one left out here is a field the API answers but the contract does not name.
    const text = await fs.readFile(path.resolve(process.cwd(), "docs/openapi.yaml"), "utf8");
    const schemas = (parseDocument(text).toJS() as any).components.schemas;
    const locationFields: string[] = schemas.AdminServerInfoResponse.properties.uploads.properties.formats.items.properties.locations.items.enum;
    assert.ok(locationFields.length > 0);
    const missing = locationFields.filter((field) => !(field in schemas.ContextPassage.properties));
    assert.deepEqual(missing, [], "ContextPassage is missing location fields");
  });

  it("types every latency as a whole number of milliseconds", async () => {
    const text = await fs.readFile(path.resolve(process.cwd(), "docs/openapi.yaml"), "utf8");
    const spec = parseDocument(text).toJS() as any;
    const wrong: string[] = [];
    const walk = (node: unknown, at: string) => {
      if (Array.isArray(node)) node.forEach((item, index) => walk(item, `${at}/${index}`));
      else if (node && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          if (key === "latencyMs" && value && typeof value === "object") {
            const type = String((value as { type?: unknown }).type);
            if (!type.startsWith("integer")) wrong.push(`${at}/latencyMs: ${type}`);
          }
          walk(value, `${at}/${key}`);
        }
      }
    };
    walk(spec, "");
    assert.deepEqual(wrong, []);
  });

  it("documents the OCR collection settings, index snapshot, server facts and re-index reason", async () => {
    const text = await fs.readFile(path.resolve(process.cwd(), "docs/openapi.yaml"), "utf8");
    const spec = parseDocument(text).toJS() as any;
    const schemas = spec.components.schemas;
    for (const name of ["CreateCollectionRequest", "UpdateCollectionRequest", "RagCollection", "CollectionIndexSnapshot"]) {
      assert.ok(schemas[name].properties.ocr, `${name}.ocr`);
      assert.ok(schemas[name].properties.ocrLanguages, `${name}.ocrLanguages`);
    }
    assert.ok(schemas.AdminServerInfoResponse.properties.ocr);
    assert.deepEqual(schemas.AdminServerInfoResponse.properties.ocr.required, ["defaultLanguages", "maxLanguages", "languages"]);
    assert.ok(schemas.AdminConfigDefaultsResponse.properties.collectionDefaults.properties.ocr);
    assert.ok(schemas.AdminConfigDefaultsResponse.properties.collectionDefaults.properties.ocrLanguages);
    assert.ok(schemas.IndexJob.properties.fullReason.enum.includes("ocr_changed"));
    assert.ok(schemas.RagSource.properties.ocr);
    assert.ok(schemas.RagSource.properties.ocrConfidence);
    assert.match(schemas.IndexJobEvent.properties.code.description ?? "", /FILE_OCR_INCOMPLETE/);
    assert.match(schemas.IndexJobEvent.properties.code.description ?? "", /FILE_OCR_LOW_CONFIDENCE/);
  });

  it("documents the JSON record mapping, its server facts and the record location", async () => {
    const text = await fs.readFile(path.resolve(process.cwd(), "docs/openapi.yaml"), "utf8");
    const spec = parseDocument(text).toJS() as any;
    const schemas = spec.components.schemas;
    assert.ok(schemas.JsonMappingInput);
    assert.ok(schemas.JsonMapping);
    for (const name of ["CreateCollectionRequest", "UpdateCollectionRequest", "RagCollection", "CollectionIndexSnapshot"]) {
      assert.ok(schemas[name].properties.jsonMapping, `${name}.jsonMapping`);
    }
    assert.deepEqual(schemas.AdminServerInfoResponse.properties.jsonMapping.required, ["defaultMapping", "maxFieldPathLength", "maxMetadataFields"]);
    assert.ok(schemas.AdminConfigDefaultsResponse.properties.collectionDefaults.properties.jsonMapping);
    assert.ok(schemas.RagSource.properties.recordId);
    const locationEnum = schemas.AdminServerInfoResponse.properties.uploads.properties.formats.items.properties.locations.items.enum;
    assert.ok(locationEnum.includes("recordId"));
    assert.ok(schemas.ContextPassage.properties.recordId, "a JSON context passage names its record");
    assert.match(schemas.IndexJobEvent.properties.code.description ?? "", /FILE_RECORDS_SKIPPED/);
  });
});
