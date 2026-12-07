import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

type Model = Record<string, unknown>;
type Defaults = { source: "stored" | "fallback"; embedding: Model };

// The panel module is plain browser JavaScript without types; loaded by URL so the test type-check does not need them.
const panelModule = pathToFileURL(path.resolve(process.cwd(), "admin", "js", "setupWizardModels.js")).href;
const { isChatModelSelectable, isSelectable, modelKey, nothingInstalled, preselectedChatModel, preselectedModelKey } = (await import(panelModule)) as {
  isChatModelSelectable: (model: Model) => boolean;
  preselectedChatModel: (chatModels?: Model[]) => string;
  isSelectable: (model: Model) => boolean;
  modelKey: (model: Model) => string;
  nothingInstalled: (models: Model[]) => boolean;
  preselectedModelKey: (models: Model[], defaults?: Defaults) => string;
};

// The models as GET /v1/admin/setup-wizard lists them: built-in, pulled Ollama models, service models, not pulled.
const builtin = (installed: boolean): Model => ({ provider: "builtin", model: "onnx-community/embeddinggemma-2-ONNX", serviceId: null, source: "builtin", downloaded: installed, installed });
const ollama = (model: string, installed: boolean, serviceId: string | null = null): Model => ({ provider: "openai-compatible", model, serviceId, source: "ollama", installed });
const service: Model = { provider: "openai-compatible", model: "text-embedding-3-small", serviceId: "openai-1", source: "service" };
const fallback = (embedding: Model): Defaults => ({ source: "fallback", embedding });

describe("setup page: which embedding model is preselected", () => {
  it("is the built-in model when it is downloaded", () => {
    const models = [builtin(true), ollama("bge-m3", true), service, ollama("nomic-embed-text", false)];
    assert.equal(preselectedModelKey(models, fallback(models[0]!)), modelKey(models[0]!));
    assert.equal(nothingInstalled(models), false);
  });

  it("is the first pulled Ollama model when the built-in one would have to be downloaded", () => {
    const models = [builtin(false), ollama("bge-m3", true), ollama("qwen3-embedding:0.6b", true), service, ollama("nomic-embed-text", false)];
    assert.equal(preselectedModelKey(models, fallback(models[1]!)), "openai-compatible||bge-m3");
    // Whatever the server's fallback says: a model that is not installed is never preselected while one is.
    assert.equal(preselectedModelKey(models, fallback(models[0]!)), "openai-compatible||bge-m3");
    assert.equal(preselectedModelKey(models), "openai-compatible||bge-m3");
    assert.equal(nothingInstalled(models), false);
  });

  it("is the built-in model, to be downloaded, only when nothing is installed", () => {
    const models = [builtin(false), service, ollama("bge-m3", false)];
    assert.equal(preselectedModelKey(models, fallback(models[0]!)), modelKey(models[0]!));
    assert.equal(nothingInstalled(models), true);
    assert.equal(preselectedModelKey([], undefined), "");
  });

  it("keeps a default an admin stored, unless it cannot be chosen any more", () => {
    const models = [builtin(true), ollama("bge-m3", true, "ollama-1"), service, ollama("nomic-embed-text", false, "ollama-1")];
    assert.equal(preselectedModelKey(models, { source: "stored", embedding: service }), modelKey(service));
    assert.equal(preselectedModelKey(models, { source: "stored", embedding: models[1]! }), "openai-compatible|ollama-1|bge-m3");
    // Stored, but not pulled (any more): the first installed model.
    assert.equal(preselectedModelKey(models, { source: "stored", embedding: models[3]! }), modelKey(models[0]!));
  });

  it("lets a built-in model that is not downloaded be chosen, and never an Ollama model that is not pulled", () => {
    assert.equal(isSelectable(builtin(false)), true);
    assert.equal(isSelectable(ollama("bge-m3", true)), true);
    assert.equal(isSelectable(service), true);
    assert.equal(isSelectable(ollama("bge-m3", false)), false);
  });
});

describe("setup page: which chat model is preselected (Answers step)", () => {
  const chat = (model: string, installed: boolean): Model => ({ model, label: model, source: "ollama", serviceId: null, installed });

  it("is the first installed chat model, never one that would have to be pulled", () => {
    assert.equal(preselectedChatModel([chat("gemma3:1b", false), chat("gemma3:4b", true), chat("mistral:latest", true)]), "gemma3:4b");
    assert.equal(isChatModelSelectable(chat("gemma3:4b", true)), true);
    assert.equal(isChatModelSelectable(chat("gemma3:1b", false)), false);
  });

  it("is \"No answers\" (the empty choice) when no chat model is installed or none is listed", () => {
    assert.equal(preselectedChatModel([chat("gemma3:4b", false)]), "");
    assert.equal(preselectedChatModel([]), "");
    assert.equal(preselectedChatModel(undefined), "");
  });
});
