import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { mockChromaSearch, type SearchPair } from "./helpers/chromaSearch.js";
import { ChromaVectorStore } from "../src/vectorstores/chroma.js";
import { ChromaClient } from "chromadb";
import { ChatOpenAICompletions } from "@langchain/openai";
import { config, type ResolvedConfig } from "../src/config.js";
import { BuiltinEmbeddings } from "../src/embeddings/builtin.js";
import path from "node:path";
import {
  answerQuestion,
  buildSystemPrompt,
  describeSourceLocation,
  overFetchCount,
  removeOverlappingSources,
  RagQueryError,
  retrieveSources,
  selectSourcesForGeneration,
  sourceLocation,
  stripNoAnswerSignal,
  type RagSource,
} from "../src/rag.js";
import { BUILTIN_SYSTEM_PROMPT } from "../src/systemPrompts.js";

// Query embedding is stubbed: these tests never download the built-in model.
mock.method(BuiltinEmbeddings.prototype, "embedQuery", async () => [0.1, 0.2, 0.3]);
const EMBEDDING = { embeddingProvider: "builtin" as const, embeddingModel: "onnx-community/embeddinggemma-2-ONNX" };

const chatEnabledConfig: ResolvedConfig = config;

/** The tenant's chat choice (admin panel: Chat services): a chat service and a model. */
const CHAT = {
  chatTarget: {
    source: "tenant" as const,
    serviceId: "llm-1",
    model: "test-model",
    connection: { serviceId: "llm-1", baseUrl: "http://chat.test/v1", apiKey: "secret-key-123", version: "v1" },
  },
};

describe("rag core", () => {
  it("NO_RELEVANT_CONTEXT reports the effective retrievalK in error details", async (t) => {
    const runtimeConfig = {
      ...chatEnabledConfig,
      retrievalK: 9,
      retrievalDistanceThreshold: 0.5,
    };

    t.mock.method(ChromaClient.prototype, "getCollection", async () => ({
      count: async () => 1,
    }) as any);

    mockChromaSearch(t.mock, async (_vector: number[], k: number) => {
      assert.equal(k, overFetchCount(2), "more than k, so near-copies can be replaced");

      return [[
        {
          metadata: {
            documentId: "doc-1",
          },
          pageContent: "irrelevant chunk",
        },
        0.9,
      ]] as any;
    });

    await assert.rejects(
      answerQuestion("thresholded question", {
        collectionName: "test-core-collection", ...EMBEDDING, ...CHAT,
        runtimeConfig,
        retrievalK: 2,
      }),
      (error) => {
        assert.ok(error instanceof RagQueryError);
        assert.equal(error.code, "NO_RELEVANT_CONTEXT");
        assert.equal(error.details?.retrievalK, 2);
        assert.notEqual(error.details?.retrievalK, runtimeConfig.retrievalK);
        assert.equal(error.details?.distanceScoreThreshold, 0.5);
        assert.equal(error.details?.thresholdLeftOut, 1);
        assert.equal(error.details?.nearestLeftOutDistance, 0.9);
        assert.match(error.message, /\(0\.5\)\. The nearest passage was 0\.9 away\.$/);
        return true;
      },
    );
  });
});

describe("stripNoAnswerSignal", () => {
  it("removes exact and loosely formatted no-answer markers", () => {
    assert.equal(stripNoAnswerSignal("__NO_ANSWER_FROM_CONTEXT__"), "");
    assert.equal(stripNoAnswerSignal("**NO_ANSWER_FROM_CONTEXT**"), "");
    assert.equal(stripNoAnswerSignal("`no answer from context`."), "");
  });

  it("keeps the answer when a marker is appended to it", () => {
    assert.equal(
      stripNoAnswerSignal("Murat Karakaya üniversitede hocadır.\n\n**NO_ANSWER_FROM_CONTEXT**"),
      "Murat Karakaya üniversitede hocadır.",
    );
    assert.equal(stripNoAnswerSignal("Çanakkale 1915."), "Çanakkale 1915.");
  });
});

describe("retrieveSources", () => {
  it("answers 503 MODEL_BACKPRESSURE, never a 500, when the vector store cannot be reached", async () => {
    // A real Chroma adapter (and client) against a closed port: the readability check and the search both fail.
    const store = new ChromaVectorStore({ url: "http://127.0.0.1:1" });
    const unreachable = (error: unknown) => {
      assert.ok(error instanceof RagQueryError, `expected a RagQueryError, got ${String(error)}`);
      assert.equal(error.statusCode, 503);
      assert.equal(error.code, "MODEL_BACKPRESSURE");
      assert.match(error.message, /127\.0\.0\.1:1/);
      return true;
    };
    await assert.rejects(retrieveSources("q", { collectionName: "c", ...EMBEDDING, runtimeConfig: config, store }), unreachable);
    await assert.rejects(
      retrieveSources("q", { collectionName: "c", ...EMBEDDING, runtimeConfig: config, store, collectionVerified: true }),
      unreachable,
    );
  });

  it("returns source paths relative to the project root or the server folders root, never absolute", async (t) => {
    const projectRoot = path.resolve("project-root");
    const sourceFoldersDir = path.resolve("server-folders");
    const runtimeConfig = { ...config, projectRoot, sourceFoldersDir, retrievalDistanceThreshold: 1 };

    t.mock.method(ChromaClient.prototype, "getCollection", async () => ({
      count: async () => 2,
    }) as any);
    mockChromaSearch(t.mock, async () => [
      [{ metadata: { documentId: "a", sourcePath: path.join(projectRoot, "data", "docs", "a.txt") }, pageContent: "a" }, 0.1],
      [{ metadata: { documentId: "b", sourcePath: path.resolve("elsewhere", "b.txt") }, pageContent: "b" }, 0.2],
      [{ metadata: { documentId: "c", sourcePath: path.join(sourceFoldersDir, "hr", "c.txt") }, pageContent: "c" }, 0.3],
    ] as any);

    const result = await retrieveSources("question", { collectionName: "test-core-collection", ...EMBEDDING, runtimeConfig });

    assert.deepEqual(result.sources.map((source) => source.sourcePath), [
      "data/docs/a.txt",
      "b.txt",
      "hr/c.txt",
    ]);
  });

  it("returns the location fields a chunk carries, only when valid, and labels them for the LLM", async (t) => {
    const runtimeConfig = { ...config, retrievalDistanceThreshold: 1 };
    t.mock.method(ChromaClient.prototype, "getCollection", async () => ({ count: async () => 3 }) as any);
    mockChromaSearch(t.mock, async () => [
      [{ metadata: { documentId: "p", sourcePath: "data/h.pdf", sourceType: "pdf", pageNumber: 2, pageEnd: 3 }, pageContent: "pdf" }, 0.1],
      [{ metadata: { documentId: "x", sourcePath: "data/o.xlsx", sourceType: "xlsx", sheet: "Offices", rowStart: 2, rowEnd: 21, section: "  " }, pageContent: "xlsx" }, 0.2],
      // Invalid values (a page 0, an end page before the start, text pages) are dropped, not passed through.
      [{ metadata: { documentId: "t", sourcePath: "data/n.txt", sourceType: "text", pageNumber: 0, pageEnd: "4", slideNumber: 1.5 }, pageContent: "txt" }, 0.3],
    ] as any);

    const result = await retrieveSources("question", { collectionName: "c", ...EMBEDDING, runtimeConfig });
    const [pdf, xlsx, txt] = result.sources;
    assert.equal(pdf.pageNumber, 2);
    assert.equal(pdf.pageEnd, 3);
    assert.deepEqual([xlsx.sheet, xlsx.rowStart, xlsx.rowEnd, "section" in xlsx], ["Offices", 2, 21, false]);
    assert.equal("pageNumber" in txt || "pageEnd" in txt || "slideNumber" in txt, false);

    const prompt = buildSystemPrompt(result.sources);
    assert.match(prompt, /Source 1 \| file=data\/h\.pdf \| location=pages 2-3\n/);
    assert.match(prompt, /Source 2 \| file=data\/o\.xlsx \| location=sheet Offices, rows 2-21\n/);
    assert.match(prompt, /Source 3 \| file=data\/n\.txt\n/);
    // No reader type in the label: a small chat model gave "type=markdown" as the answer to a question about formats.
    assert.doesNotMatch(prompt, /type=/);
  });
});

describe("passages the distance threshold left out", () => {
  const found = (id: string, distance: number, text = `text ${id}`) =>
    [{ metadata: { documentId: id, sourcePath: `data/${id}.md` }, pageContent: text }, distance];

  function mockHits(t: any, hits: unknown[]) {
    t.mock.method(ChromaClient.prototype, "getCollection", async () => ({ count: async () => hits.length }) as any);
    mockChromaSearch(t.mock, () => hits as SearchPair[]);
  }

  it("is 0, with no nearestLeftOutDistance, when the threshold removed nothing", async (t) => {
    mockHits(t, [found("a", 0.1), found("b", 0.2)]);
    const result = await retrieveSources("q", {
      collectionName: "c", ...EMBEDDING, runtimeConfig: { ...config, retrievalDistanceThreshold: 0.5 }, k: 3,
    });
    assert.equal(result.thresholdLeftOut, 0);
    assert.equal("nearestLeftOutDistance" in result, false);
    assert.equal(result.sources.length, 2);
  });

  it("counts the passages within the first k that were farther than the threshold", async (t) => {
    mockHits(t, [found("e", 0.9), found("a", 0.2), found("c", 0.5), found("b", 0.7), found("d", 0.6)]);
    const audit: Record<string, unknown> = {};
    const result = await retrieveSources("q", {
      collectionName: "c", ...EMBEDDING, runtimeConfig: { ...config, retrievalDistanceThreshold: 0.3 }, k: 3, audit,
    });
    assert.deepEqual(result.sources.map((source) => source.documentId), ["a"]);
    assert.equal(result.thresholdLeftOut, 2, "k is 3: one within the threshold, the next two left out");
    assert.equal(result.nearestLeftOutDistance, 0.5);
    assert.equal(audit.thresholdLeftOut, 2);
  });

  it("counts a repeated text once", async (t) => {
    mockHits(t, [
      found("a", 0.1),
      found("b", 0.5, "the same words, twice"),
      found("c", 0.6, "the same words, twice"),
      found("d", 0.8),
    ]);
    const result = await retrieveSources("q", {
      collectionName: "c", ...EMBEDDING, runtimeConfig: { ...config, retrievalDistanceThreshold: 0.3 }, k: 3,
    });
    assert.equal(result.thresholdLeftOut, 2, "b and d; c repeats b");
    assert.equal(result.nearestLeftOutDistance, 0.5);
  });

  it("counts up to the reranker's candidates instead of k", async (t) => {
    mockHits(t, ["a", "b", "c", "d", "e", "f", "g"].map((id, index) => found(id, (index + 1) / 10)));
    const options = {
      collectionName: "c", ...EMBEDDING, runtimeConfig: { ...config, retrievalDistanceThreshold: 0.25 }, k: 2,
    };
    const plain = await retrieveSources("q", options);
    assert.equal(plain.thresholdLeftOut, 0, "k is 2 and both fit under the threshold");

    const reranked = await retrieveSources("q", {
      ...options,
      rerank: { model: "any-model", candidates: 5 },
      rerankRunner: async (req) => ({ applied: true, scores: req.texts.map(() => 0.5) }),
    });
    assert.equal(reranked.thresholdLeftOut, 3, "pool of 5: two within the threshold, c, d, e left out");
    assert.equal(reranked.nearestLeftOutDistance, 0.3);
  });
});

describe("repeated passages in search results", () => {
  it("leaves out a passage whose text repeats a better-ranked one, keeping neighbours that only share overlap", () => {
    const sources: RagSource[] = [
      { sourcePath: "f.md", chunkIndex: 4, content: "Parental leave is 16 weeks.", distanceScore: 0.1 },
      { sourcePath: "f.md", chunkIndex: 5, content: "16 weeks. It can be split.", distanceScore: 0.2 },
      { sourcePath: "copy.md", chunkIndex: 9, content: "Parental leave  is 16 weeks.\n", distanceScore: 0.3 },
    ];
    assert.deepEqual(removeOverlappingSources(sources).map((source) => source.distanceScore), [0.1, 0.2]);
  });

  it("retrieve: over-fetches, drops repeats and passages beyond the threshold, then returns exactly k, best first", async (t) => {
    const runtimeConfig = { ...config, retrievalDistanceThreshold: 0.5 };
    let asked = 0;
    t.mock.method(ChromaClient.prototype, "getCollection", async () => ({ count: async () => 8 }) as any);
    mockChromaSearch(t.mock, async (_vector: number[], k: number) => {
      asked = k;
      const doc = (id: string, text: string) => ({ metadata: { documentId: id, sourcePath: `data/${id}.md` }, pageContent: text });
      // Unsorted on purpose; "a" and "a-copy" have the same text; "far" is beyond the threshold.
      return [
        [doc("c", "C"), 0.3], [doc("a", "A"), 0.1], [doc("a-copy", "A"), 0.15], [doc("far", "F"), 0.9],
        [doc("b", "B"), 0.2], [doc("d", "D"), 0.4], [doc("e", "E"), 0.45],
      ] as any;
    });
    const result = await retrieveSources("q", { collectionName: "c", ...EMBEDDING, runtimeConfig, k: 3 });
    assert.equal(asked, overFetchCount(3));
    assert.deepEqual(result.sources.map((source) => source.documentId), ["a", "b", "c"]);
  });

  it("asks for three times k, at most 150, never less than k", () => {
    assert.deepEqual([overFetchCount(5), overFetchCount(50), overFetchCount(60)], [15, 150, 150]);
  });
});

describe("source locations", () => {
  it("keeps valid fields and describes them", () => {
    assert.deepEqual(sourceLocation({ pageNumber: 4, pageEnd: 4, slideNumber: 2, section: " A > B ", sheet: "", rowStart: 5, rowEnd: 5 }), {
      pageNumber: 4, slideNumber: 2, section: "A > B", rowStart: 5, rowEnd: 5,
    });
    assert.equal(describeSourceLocation({ pageNumber: 4 }), "page 4");
    assert.equal(describeSourceLocation({ slideNumber: 7, section: "Intro" }), "slide 7, section Intro");
    assert.equal(describeSourceLocation({ rowStart: 5, rowEnd: 5 }), "row 5");
    assert.equal(describeSourceLocation({}), undefined);
  });
});

describe("answer generation with the optional chat LLM", () => {
  function mockRetrieval(t: { mock: { method: (...args: any[]) => unknown } }) {
    t.mock.method(ChromaClient.prototype, "getCollection", async () => ({ count: async () => 1 }) as any);
    mockChromaSearch(t.mock, async () => [
      [{ metadata: { documentId: "doc-1", sourcePath: "data/a.txt" }, pageContent: "Murat Karakaya is a professor." }, 0.1],
    ] as any);
  }

  it("rejects /query with CHAT_NOT_CONFIGURED when no chat LLM is configured", async () => {
    await assert.rejects(
      answerQuestion("q", { collectionName: "c", ...EMBEDDING, runtimeConfig: config }),
      (error) => {
        assert.ok(error instanceof RagQueryError);
        assert.equal(error.code, "CHAT_NOT_CONFIGURED");
        assert.equal(error.statusCode, 503);
        return true;
      },
    );
  });

  it("fills the request's audit row: counts, best distance, chat model, timings, tokens and answered", async (t) => {
    mockRetrieval(t);
    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({
      content: "He is a professor.",
      usage_metadata: { input_tokens: 120, output_tokens: 8, total_tokens: 128 },
    }) as any);
    const audit: Record<string, unknown> = {};
    await answerQuestion("Who is he?", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig, audit });
    assert.deepEqual(
      [audit.answered, audit.retrievedCount, audit.sourceCount, audit.topDistance, audit.chatServiceId, audit.chatModel],
      [true, 1, 1, 0.1, "llm-1", "test-model"],
    );
    assert.deepEqual(audit.tokens, { input: 120, output: 8, total: 128 });
    assert.equal(typeof (audit.timings as any)?.generationMs, "number");
    assert.equal(JSON.stringify(audit).includes("Who is he?"), false, "no question text without the setting");
    assert.equal(JSON.stringify(audit).includes("professor"), false, "no answer text");
  });

  it("a model without usage reports no tokens; a no-answer is answered: false and still counts its tokens", async (t) => {
    mockRetrieval(t);
    let reply: any = { content: "He is a professor." };
    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => reply);
    const plain: Record<string, unknown> = {};
    await answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig, audit: plain });
    assert.equal("tokens" in plain, false);

    reply = { content: "__NO_ANSWER_FROM_CONTEXT__", usage_metadata: { input_tokens: 50, output_tokens: 5 } };
    const noAnswer: Record<string, unknown> = {};
    await assert.rejects(
      answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig, audit: noAnswer }),
      (error) => error instanceof RagQueryError && error.code === "ANSWER_NOT_IN_RETRIEVED_CONTEXT",
    );
    assert.equal(noAnswer.answered, false);
    assert.deepEqual(noAnswer.tokens, { input: 50, output: 5, total: 55 });
  });

  it("returns the generated answer and the global chat model", async (t) => {
    mockRetrieval(t);
    t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "He is a professor." }) as any);

    const result = await answerQuestion("Who is Murat Karakaya?", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig });
    assert.equal(result.answer, "He is a professor.");
    assert.equal(result.chatModel, "test-model");
    assert.equal(result.sources.length, 1);
  });

  it("sends the collection's system prompt first, then the retrieved context; the built-in one by default", async (t) => {
    mockRetrieval(t);
    const invoke = t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => ({ content: "Arr, he is a professor." }) as any);

    await answerQuestion("Who is Murat Karakaya?", {
      collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig,
      systemPrompt: "You are a pirate. Always answer like one.",
    });
    const custom = (invoke.mock.calls[0]!.arguments[0] as Array<{ constructor: { name: string }; content: string }>)[0]!;
    assert.equal(custom.constructor.name, "SystemMessage");
    assert.ok(custom.content.startsWith("You are a pirate. Always answer like one."));
    assert.match(custom.content, /# Retrieved context\n[\s\S]*Murat Karakaya is a professor\./);

    await answerQuestion("Who is Murat Karakaya?", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig });
    const builtin = (invoke.mock.calls[1]!.arguments[0] as Array<{ content: string }>)[0]!;
    assert.ok(builtin.content.startsWith(BUILTIN_SYSTEM_PROMPT));
  });

  it("maps provider and connection failures to clear errors without leaking the API key", async (t) => {
    mockRetrieval(t);
    const invoke = t.mock.method(ChatOpenAICompletions.prototype, "invoke", async () => {
      throw Object.assign(new Error("Incorrect API key provided: secret-key-123"), { status: 401 });
    });

    await assert.rejects(answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig }), (error) => {
      assert.ok(error instanceof RagQueryError);
      assert.equal(error.code, "CHAT_PROVIDER_ERROR");
      assert.equal(error.statusCode, 502);
      assert.equal(error.details?.upstreamStatus, 401);
      assert.ok(!JSON.stringify({ message: error.message, details: error.details }).includes("secret-key-123"));
      return true;
    });

    invoke.mock.mockImplementation(async () => {
      throw Object.assign(new Error("Connection error."), { name: "APIConnectionError" });
    });
    await assert.rejects(answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig }), (error) => {
      assert.ok(error instanceof RagQueryError);
      assert.equal(error.code, "CHAT_PROVIDER_UNREACHABLE");
      assert.equal(error.statusCode, 503);
      return true;
    });
  });
});

describe("generation context and prompt", () => {
  const sources: RagSource[] = Array.from({ length: 5 }, (_, index) => ({
    documentId: `doc-${index}`,
    content: "x".repeat(400),
  }));

  it("sends every retrieved source unless chat.maxContextTokens caps it", () => {
    assert.equal(selectSourcesForGeneration(sources, chatEnabledConfig).length, 5);

    const capped = { ...chatEnabledConfig, chat: { ...chatEnabledConfig.chat, maxContextTokens: 700 } };
    const selected = selectSourcesForGeneration(sources, capped);
    assert.ok(selected.length >= 1 && selected.length < 5);
  });

  it("builds the system message from custom instructions followed by the retrieved context", () => {
    const prompt = buildSystemPrompt(sources.slice(0, 1), "  You are a pirate.  ");
    assert.ok(prompt.startsWith("You are a pirate.\n\n# Retrieved context\n"));
    assert.ok(prompt.endsWith("x".repeat(400)));
    assert.doesNotMatch(prompt, /__NO_ANSWER_FROM_CONTEXT__/, "the signal belongs to the prompt text, not the builder");
  });

  it("a long custom prompt leaves room for fewer sources than the built-in one", () => {
    const capped = { ...chatEnabledConfig, chat: { ...chatEnabledConfig.chat, maxContextTokens: 1500 } };
    const builtin = selectSourcesForGeneration(sources, capped);
    const long = selectSourcesForGeneration(sources, capped, "y".repeat(2500));
    assert.ok(long.length < builtin.length, `${long.length} < ${builtin.length}`);
    assert.ok(long.length >= 1, "the best source is always kept");
  });

  it("uses a domain-neutral grounding prompt", () => {
    const prompt = buildSystemPrompt(sources.slice(0, 1));
    assert.doesNotMatch(prompt, /tax|ruling|Turkish/i);
    assert.match(prompt, /__NO_ANSWER_FROM_CONTEXT__/);
    assert.match(prompt, /language of the question/);
  });

  describe("why an answer stopped (logged as details.cause)", () => {
    const failing = (t: any, invoke: (options: any) => Promise<unknown>) => {
      t.mock.method(ChromaClient.prototype, "getCollection", async () => ({ count: async () => 1 }) as any);
      mockChromaSearch(t.mock, async () => [
        [{ metadata: { documentId: "doc-1", sourcePath: "data/a.txt" }, pageContent: "A passage." }, 0.1],
      ] as any);
      t.mock.method(ChatOpenAICompletions.prototype, "invoke", async (_messages: unknown, options: any) => invoke(options));
    };
    const waitForAbort = (options: any) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("Request was aborted."), { name: "AbortError" })), { once: true });
    });

    it("the client closed the connection: CLIENT_CLOSED_REQUEST, not a timeout", async (t) => {
      failing(t, waitForAbort);
      const client = new AbortController();
      setTimeout(() => client.abort(), 30);
      const audit: Record<string, unknown> = {};
      await assert.rejects(
        answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig, abortSignal: client.signal, audit }),
        (error) => error instanceof RagQueryError && error.code === "CLIENT_CLOSED_REQUEST" && error.statusCode === 499 && error.details?.cause === "client_closed",
      );
      assert.equal(audit.cause, "client_closed", "the audit row says who stopped it");
      assert.equal(audit.answered, undefined, "not a no-answer");
      assert.equal(audit.retrievedCount, 1);
    });

    it("RAGStation's step timeout: says so and names the setting", async (t) => {
      failing(t, waitForAbort);
      await assert.rejects(
        answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: { ...chatEnabledConfig, ragTimeoutMs: 40 } }),
        (error) => error instanceof RagQueryError && error.code === "MODEL_BACKPRESSURE" && error.details?.cause === "step_timeout"
          && /step timeout .*Settings > Load > Step timeout/.test(error.message),
      );
    });

    it("the model's service stopped it: provider_timeout", async (t) => {
      failing(t, async () => { throw Object.assign(new Error("Request timed out."), { name: "TimeoutError" }); });
      await assert.rejects(
        answerQuestion("q", { collectionName: "c", ...EMBEDDING, ...CHAT, runtimeConfig: chatEnabledConfig }),
        (error) => error instanceof RagQueryError && error.code === "MODEL_BACKPRESSURE" && error.details?.cause === "provider_timeout"
          && /cut off by the model's service/.test(error.message),
      );
    });
  });
});
