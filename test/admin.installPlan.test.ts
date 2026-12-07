import assert from "node:assert/strict";
import { describe, it } from "node:test";
// @ts-expect-error The admin panel is plain JavaScript without types.
import { buildPlan, needsOllamaQuestion, rerankerLanguageNote, setupWizardBody, toggleChoice } from "../admin/js/installPlan.js";

/** What the setup page installs for a choice of several databases, embedding models and chat models. */
const builtin = { provider: "builtin", model: "gemma", label: "Gemma", source: "builtin", approxDownloadMb: 346, installed: false };
const bge = { provider: "openai-compatible", model: "bge-m3", label: "bge-m3", source: "ollama", downloadMb: 1158, installed: false, serviceId: null };
const service = { provider: "openai-compatible", model: "text-embed", source: "service", serviceId: "svc-1" };
const chatA = { model: "gemma3:1b", label: "Gemma 3 1B", source: "ollama", downloadMb: 806, installed: false };
const chatB = { model: "qwen3:4b", label: "Qwen3 4B", source: "ollama", downloadMb: 2497, installed: false };
const data = {
  vectorStores: [{ id: "chroma", label: "Chroma", container: true, downloadMb: 176, installed: false }],
  ollama: { configured: false, imageDownloadMb: 3435 },
};
const select = (over: Record<string, unknown>) => ({
  stores: ["chroma"], defaultStore: "chroma", embeddings: [builtin], embedding: builtin, chats: [], chat: null, ollamaWhere: "docker", createSample: true, ...over,
});

describe("choosing several things", () => {
  it("keeps the default while it is chosen and moves it to the first one left", () => {
    assert.deepEqual(toggleChoice([], "", "a", true), { chosen: ["a"], defaultKey: "a" });
    assert.deepEqual(toggleChoice(["a"], "a", "b", true), { chosen: ["a", "b"], defaultKey: "a" });
    assert.deepEqual(toggleChoice(["a", "b"], "a", "a", false), { chosen: ["b"], defaultKey: "b" });
    assert.deepEqual(toggleChoice(["b"], "b", "b", false), { chosen: [], defaultKey: "" });
  });
});

describe("a reranker's language", () => {
  it("warns about every model that is not multilingual", () => {
    assert.deepEqual(rerankerLanguageNote({ turkish: "supported" })?.warning, false);
    assert.match(rerankerLanguageNote({ turkish: "focused" })!.text, /^Only for Turkish documents/);
    assert.match(rerankerLanguageNote({ turkish: "no", languages: "English and Chinese" })!.text, /^Only for English and Chinese documents.*Turkish/);
    assert.equal(rerankerLanguageNote({ model: "added/one" }), null);
  });
});

describe("the plan", () => {
  it("installs every chosen model and keeps one default of each kind", () => {
    const plan = buildPlan(data, select({ embeddings: [builtin, bge], chats: [chatA, chatB], chat: chatB }));
    assert.deepEqual(plan.body.embeddingModels, [{ provider: "builtin", model: "gemma" }, { provider: "ollama", model: "bge-m3" }]);
    assert.deepEqual(plan.body.chatModels, ["gemma3:1b", "qwen3:4b"]);
    assert.equal(plan.body.ollama, "docker");
    assert.deepEqual(plan.downloads.map((entry: { label: string }) => entry.label), ["Chroma", "Ollama in Docker", "Gemma", "bge-m3", "Gemma 3 1B", "Qwen3 4B"]);
    assert.equal(plan.totalMb, 176 + 3435 + 346 + 1158 + 806 + 2497);
    assert.deepEqual(plan.choices.embedding, { provider: "builtin", model: "gemma" });
    assert.deepEqual(setupWizardBody(plan.choices).chat, { model: "qwen3:4b", source: "ollama" });
  });

  it("asks for an Ollama when any chosen model runs in it, not only the default", () => {
    assert.equal(needsOllamaQuestion(data, [builtin], []), false);
    assert.equal(needsOllamaQuestion(data, [builtin, bge], []), true);
    assert.equal(needsOllamaQuestion(data, [builtin], [chatA]), true);
    assert.equal(needsOllamaQuestion({ ollama: { configured: true } }, [bge], [chatA]), false);
  });

  it("is search only without a chat model", () => {
    const plan = buildPlan(data, select({}));
    assert.deepEqual(plan.body.chatModels, []);
    assert.equal(plan.choices.chat, null);
    assert.equal(plan.body.ollama, undefined);
  });

  it("installs nothing for a model of an embedding service, and sends a pulled extra model so its Ollama becomes a service", () => {
    const present = { vectorStores: [{ id: "chroma", label: "Chroma", installed: true }], ollama: { configured: true } };
    const own = buildPlan(present, select({ embeddings: [service], embedding: service }));
    assert.deepEqual(own.body.embeddingModels, []);
    assert.equal(own.hasWork, false);
    const there = { ...bge, installed: true };
    const gemma = { ...builtin, installed: true };
    const extra = buildPlan(present, select({ embeddings: [gemma, there], embedding: gemma }));
    assert.deepEqual(extra.body.embeddingModels, [{ provider: "ollama", model: "bge-m3" }]);
    assert.deepEqual(extra.downloads, []);
    assert.equal(extra.hasWork, true);
    assert.equal(buildPlan(present, select({ embeddings: [gemma, { ...there, serviceId: "svc-2" }], embedding: gemma })).hasWork, false);
  });
});
