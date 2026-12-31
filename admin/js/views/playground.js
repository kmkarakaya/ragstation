import { adminCollectionTryUrl, apiStreamRequest, collectionQueryUrl, collectionRetrieveUrl, normalizeError } from "../api.js";
import { SLOW_SERVER_TEXT, appendChildren, appendJsonDetails, clearNode, createEl, createMetaItem, formatMetric, formatValidationFieldLabel, renderErrorBox, setButtonLoading, showToast, startSlowNotice } from "../dom.js";
import { describeSearchedFiles, playgroundSearchBody } from "../playgroundFilesModel.js";
import { elements, state } from "../state.js";
import { chatServiceName } from "./chatSettings.js";
import { providerName } from "./editor.js";
import { getCapabilityState, updatePlaygroundCapabilityState } from "./inspector.js";
import { chosenPlaygroundFiles } from "./playgroundFiles.js";
import { playgroundTrialOverrides, syncPlaygroundSettingsMode } from "./playgroundSettings.js";

export function setPlaygroundMode(mode) {
    state.playgroundMode = mode;
    elements.pgModeBtns.forEach((button) => {
        const active = button.dataset.mode === mode;
        button.classList.toggle("active", active);
        button.classList.toggle("bg-indigo-600", active);
        button.classList.toggle("text-white", active);
        button.classList.toggle("bg-slate-200", !active);
        button.classList.toggle("text-slate-600", !active);
        button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    // The number of results only applies to Retrieve.
    elements.pgKField?.classList.toggle("invisible", mode !== "retrieve");
    syncPlaygroundSettingsMode();
    updatePlaygroundCapabilityState();
}

/** Text for the stage the server reports (stage events of retrieve/query); an unknown stage is shown as it is. */
const STAGE_TEXT = {
    embedding: "Embedding the question…",
    searching: "Searching the collection…",
    reranking: "Reranking the passages…",
    neighbours: "Loading the neighbouring passages…",
    generation_queued: "Waiting for the chat LLM: other answers are being generated…",
    generating: "Generating the answer…",
};
const WAITING_TEXT = {
    indexing: "Waiting: the embedding model is busy indexing a collection…",
    other_requests: "Waiting for other requests to finish…",
    model_loading: "Waiting for the embedding model to load…",
};

export function describeStage(event) {
    if (!event?.stage) return "Processing...";
    if (event.stage === "generation_queued") return STAGE_TEXT.generation_queued;
    if (event.waitingFor && WAITING_TEXT[event.waitingFor]) return WAITING_TEXT[event.waitingFor];
    if (event.stage === "queued") return "Waiting in the queue…";
    return STAGE_TEXT[event.stage] || `Processing: ${event.stage}…`;
}

/** The server's timing breakdown (ms), in its order; fields the server leaves out are not shown. */
const TIMING_LABELS = [
    ["queueMs", "queue"],
    ["embeddingMs", "embedding"],
    ["searchMs", "vector search"],
    ["keywordSearchMs", "keyword search"],
    ["mmrMs", "mmr diversity"],
    ["rerankMs", "rerank"],
    ["neighboursMs", "neighbours"],
    ["generationQueueMs", "chat queue"],
    ["generationMs", "generation"],
    ["totalMs", "total"],
];

/**
 * The timing steps the server reported, in its order, as segments of one bar: each its share of the total
 * (totalMs) or of the largest step when the server reported none. The total itself is not a segment: the
 * bar adds up to it. Colours are inline styles, so the chart needs no Tailwind classes of its own.
 */
export function timingBars(timings) {
    if (!timings || typeof timings !== "object") return null;
    const entries = TIMING_LABELS.filter(([key]) => key !== "totalMs" && Number.isFinite(timings[key]));
    if (entries.length === 0) return null;
    const values = entries.map(([key]) => timings[key]);
    const total = Number.isFinite(timings.totalMs) ? timings.totalMs : 0;
    const largest = Math.max(...values);
    const scale = total > 0 ? total : largest;
    const rows = entries.map(([key, label]) => {
        const width = scale > 0 ? Math.max(1, Math.round((timings[key] / scale) * 100)) : 0;
        return { key, label, ms: timings[key], width, color: TIMING_COLORS[key] };
    });
    return { rows, scale, isTotal: total > 0, total, widest: largest };
}

/** One colour per timing, so the same step keeps its colour in every bar chart. */
const TIMING_COLORS = {
    queueMs: "#cbd5e1",
    embeddingMs: "#6366f1",
    searchMs: "#0ea5e9",
    keywordSearchMs: "#14b8a6",
    mmrMs: "#f97316",
    rerankMs: "#8b5cf6",
    neighboursMs: "#10b981",
    generationQueueMs: "#fbbf24",
    generationMs: "#d946ef",
};

/** The Timings card: every step as one segment of a single bar, each its share of the total (or of the largest step). */
export function createTimingsItem(timings) {
    const bars = timingBars(timings);
    if (!bars) return null;
    const item = createEl("div", "rounded border border-slate-100 bg-white p-3 sm:col-span-2");
    item.appendChild(createEl("div", "text-[10px] font-bold uppercase tracking-wider text-slate-500", "Timings"));
    // One bar, the steps as segments in one line: each holds its share of the width, the colour names the step.
    const track = createEl("div", "mt-2 flex h-3 w-full gap-px overflow-hidden rounded bg-slate-100");
    bars.rows.forEach((row) => {
        const segment = createEl("div", "h-full min-w-px");
        segment.style.width = `${row.width}%`;
        segment.style.backgroundColor = row.color;
        segment.title = `${row.label} ${row.ms} ms`;
        track.appendChild(segment);
    });
    const legend = createEl("div", "mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums text-slate-600");
    bars.rows.forEach((row) => {
        const swatch = createEl("span", "inline-block h-2 w-2 shrink-0 rounded-xs");
        swatch.style.backgroundColor = row.color;
        const entry = createEl("span", "inline-flex items-center gap-1");
        entry.appendChild(swatch);
        entry.appendChild(document.createTextNode(`${row.label} ${row.ms} ms`));
        legend.appendChild(entry);
    });
    const note = bars.isTotal
        ? `The bar adds up to the total (${bars.total} ms), which counts from the request's arrival.`
        : `Share of the longest step (${bars.widest} ms); the server reported no total.`;
    return appendChildren(item, [track, legend, createEl("p", "mt-2 text-[10px] text-slate-400", note)]);
}

const RERANK_REASON_TEXT = {
    model_loading: "the reranker model is still loading",
    busy: "the reranker was busy",
    timeout: "the reranker took too long",
    failed: "the reranker failed",
};

/** "Reranked by <model>" or "Not reranked: <reason>" from the response's rerank block; null when the collection has no reranker. */
export function describeRerank(rerank) {
    if (!rerank || typeof rerank !== "object") return null;
    if (rerank.applied) return `Reranked by ${rerank.model} (${rerank.candidates} candidates)`;
    const reason = rerank.reason ? (RERANK_REASON_TEXT[rerank.reason] ?? rerank.reason) : "";
    return `Not reranked${reason ? `: ${reason}` : ""}`;
}

const KEYWORD_REASON_TEXT = {
    keyword_index_missing: "the keyword index is missing (re-index to build it)",
    no_terms: "the question has no searchable word",
    failed: "the keyword search failed",
};

/** "applied, N matches, weight W" or "not applied: <reason>" from the response's keyword block; null when the collection has no hybrid search. */
export function describeKeyword(keyword) {
    if (!keyword || typeof keyword !== "object") return null;
    if (keyword.applied) return `applied, ${keyword.matches} ${keyword.matches === 1 ? "match" : "matches"}, weight ${keyword.weight}`;
    const reason = keyword.reason ? (KEYWORD_REASON_TEXT[keyword.reason] ?? keyword.reason) : "";
    return `not applied${reason ? `: ${reason}` : ""}`;
}

/** "N added (W on each side)" or "not added: ..." from the response's neighbours block; null when the collection has them off. */
export function describeNeighbours(neighbours) {
    if (!neighbours || typeof neighbours !== "object") return null;
    if (neighbours.applied) return `${neighbours.added} chunks added (${neighbours.window} on each side)`;
    return "not added: the neighbouring chunks could not be loaded";
}

/** The documents the search read, when the answer echoes `files`; nothing when the whole collection was searched. */
function appendSearchedFiles(meta, data) {
    const searched = describeSearchedFiles(data?.files);
    if (searched) meta.appendChild(createMetaItem("Documents searched", searched, "sm:col-span-2"));
}

function appendTimings(meta, data) {
    const keyword = describeKeyword(data?.keyword);
    if (keyword) meta.appendChild(createMetaItem("Keyword search", keyword, "sm:col-span-2"));
    const rerank = describeRerank(data?.rerank);
    if (rerank) meta.appendChild(createMetaItem("Reranking", rerank, "sm:col-span-2"));
    const neighbours = describeNeighbours(data?.neighbours);
    if (neighbours) meta.appendChild(createMetaItem("Neighbouring passages", neighbours, "sm:col-span-2"));
    const timingsItem = createTimingsItem(data?.timings);
    if (timingsItem) meta.appendChild(timingsItem);
}

/** "page 3-4", "slide 7", "sheet Offices, rows 2-21", "record KB-1", "section A > B": the location fields the API returned for a source. */
export function describeSourceLocation(source) {
    const parts = [];
    if (source.pageNumber) parts.push(source.pageEnd ? `pages ${source.pageNumber}-${source.pageEnd}` : `page ${source.pageNumber}`);
    if (source.slideNumber) parts.push(`slide ${source.slideNumber}`);
    if (source.sheet) parts.push(`sheet ${source.sheet}`);
    if (source.rowStart) parts.push(source.rowEnd && source.rowEnd !== source.rowStart ? `rows ${source.rowStart}-${source.rowEnd}` : `row ${source.rowStart}`);
    if (source.recordId) parts.push(`record ${source.recordId}`);
    if (source.section) parts.push(`section ${source.section}`);
    return parts.join(", ");
}

/** The chunk number; with neighbouring passages also the chunk range of the context passage that holds it: "180 · in context 179–181". */
export function describeChunk(source) {
    if (Number.isFinite(source.contextChunkStart) && Number.isFinite(source.contextChunkEnd)) {
        return `${source.chunkIndex} · in context ${source.contextChunkStart}–${source.contextChunkEnd}`;
    }
    return source.chunkIndex;
}

export function renderSourceFields(source, index) {
    const details = createEl("details", "rounded-lg border border-slate-200 bg-white p-3");
    if (index === 0) details.open = true;
    const location = describeSourceLocation(source);
    const summaryParts = [
        source.sourcePath || source.documentId || `Source ${index + 1}`,
        location,
    ].filter(Boolean);
    const summary = createEl("summary", "cursor-pointer break-all-words text-sm font-semibold text-slate-700", summaryParts.join(" / "));
    details.appendChild(summary);

    const grid = createEl("div", "mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2");
    [
        ["Source path", source.sourcePath],
        ["Source type", source.sourceType],
        ["Location", location],
        ["Chunk", describeChunk(source)],
        ["Distance", formatMetric(source.distanceScore)],
        ["Keyword rank", source.keywordRank],
        ["Rerank score", formatMetric(source.rerankScore)],
    ].forEach(([label, value]) => {
        if (value !== undefined && value !== null && value !== "") grid.appendChild(createMetaItem(label, value));
    });
    details.appendChild(grid);

    if (source.content) {
        const preview = createEl("div", "mt-3 whitespace-pre-wrap break-all-words rounded bg-slate-50 p-3 text-xs leading-relaxed text-slate-600", source.content);
        details.appendChild(preview);
    }
    return details;
}

export function renderSourceList(parent, sources) {
    const list = Array.isArray(sources) ? sources : [];
    const section = createEl("div", "space-y-3");
    section.appendChild(createEl("h4", "text-sm font-bold text-slate-800", "Passages found"));
    section.appendChild(createEl("p", "text-xs text-slate-500",
        "The chunks the search returned for your question, best first, with their scores: the citations. Their neighbours are in the context passages below."));
    if (list.length === 0) {
        section.appendChild(createEl("p", "text-sm text-slate-500 italic", "No sources returned."));
        parent.appendChild(section);
        return;
    }
    list.forEach((source, index) => section.appendChild(renderSourceFields(source, index)));
    parent.appendChild(section);
}

/** "chunks 179–181", "chunk 180" or "" from a context passage's chunkStart / chunkEnd. */
function describeChunkRange(passage) {
    if (!Number.isFinite(passage.chunkStart) || !Number.isFinite(passage.chunkEnd)) return "";
    return passage.chunkStart === passage.chunkEnd
        ? `chunk ${passage.chunkStart}`
        : `chunks ${passage.chunkStart}–${passage.chunkEnd}`;
}

/** One context passage in the response: a found passage merged with its neighbouring chunks. */
export function renderContextPassage(passage, index) {
    const details = createEl("details", "rounded-lg border border-slate-200 bg-white p-3");
    const location = describeSourceLocation(passage);
    const place = [passage.sourcePath || passage.documentId || `Passage ${index + 1}`, location].filter(Boolean).join(" / ");
    const range = describeChunkRange(passage);
    details.appendChild(createEl("summary", "cursor-pointer break-all-words text-sm font-semibold text-slate-700", range ? `${place} · ${range}` : place));
    if (passage.content) {
        details.appendChild(createEl("div", "mt-3 whitespace-pre-wrap break-all-words rounded bg-slate-50 p-3 text-xs leading-relaxed text-slate-600", passage.content));
    }
    return details;
}

/**
 * The response's `context` (only when the collection has neighbouring passages and they were applied): context
 * passages — each one or more passages found merged with their neighbouring chunks. In Retrieve they are the
 * passages with their neighbours; in Query exactly what the chat model got. Nothing is added otherwise.
 */
export function renderContextSection(parent, data, title, explanation) {
    const passages = Array.isArray(data?.context) ? data.context : [];
    if (passages.length === 0) return;
    const chunks = passages.reduce((sum, passage) => (
        Number.isFinite(passage.chunkStart) && Number.isFinite(passage.chunkEnd) ? sum + passage.chunkEnd - passage.chunkStart + 1 : sum
    ), 0);
    const section = createEl("div", "space-y-3");
    section.appendChild(createEl("h4", "text-sm font-bold text-slate-800", title));
    section.appendChild(createEl("p", "text-xs text-slate-500",
        `${passages.length} ${passages.length === 1 ? "context passage" : "context passages"}, ${chunks} ${chunks === 1 ? "chunk" : "chunks"}. ${explanation}`));
    passages.forEach((passage, index) => section.appendChild(renderContextPassage(passage, index)));
    parent.appendChild(section);
}

// Passages the distance threshold removed: "0", "N (nearest X)", or "-" when the server did not report it.
function formatLeftOut(data) {
    const count = data?.thresholdLeftOut;
    if (typeof count !== "number") return "-";
    if (count === 0) return "0";
    return data?.nearestLeftOutDistance === undefined ? String(count) : `${count} (nearest ${formatMetric(data.nearestLeftOutDistance)})`;
}

/** The trial values of a run through the try endpoint, in words: "Hybrid search off, Results per search (K) 12". */
export function describeTrialOverrides(overrides) {
    if (!overrides || typeof overrides !== "object") return "";
    return Object.entries(overrides)
        .map(([key, value]) => `${formatValidationFieldLabel(key)} ${value === null ? "off" : value === true ? "on" : value === false ? "off" : value}`)
        .join(", ");
}

export function renderRetrieveResult(data, trialOverrides = null) {
    clearNode(elements.pgResult);
    const container = createEl("div", "space-y-4 font-sans");
    container.appendChild(createEl("h4", "text-sm font-bold text-slate-800", "Retrieve Result"));
    const meta = createEl("div", "grid grid-cols-1 gap-3 sm:grid-cols-2");
    meta.appendChild(createMetaItem("Question", data?.question || elements.pgQuestion.value.trim(), "sm:col-span-2"));
    // A trial run looks exactly like a retrieve — the settings it ran with are not the collection's own, so the
    // result says what was tried, or the numbers could be read as the collection's behaviour.
    const trial = describeTrialOverrides(trialOverrides);
    if (trial) meta.appendChild(createMetaItem("Tried settings", `${trial} — this run only, nothing saved`, "sm:col-span-2"));
    meta.appendChild(createMetaItem("K", data?.k));
    meta.appendChild(createMetaItem("Source count", data?.sourceCount ?? data?.sources?.length ?? 0));
    meta.appendChild(createMetaItem("Threshold", formatMetric(data?.distanceScoreThreshold)));
    meta.appendChild(createMetaItem("Left out by threshold", formatLeftOut(data)));
    meta.appendChild(createMetaItem("Embedding", `${providerName(data?.embeddingProvider)}, ${data?.embeddingModel || "-"}`));
    meta.appendChild(createMetaItem("Collection", data?.collectionDisplayName || data?.collectionId || state.selectedCollection?.displayName));
    meta.appendChild(createMetaItem("Active version", data?.activeVersion));
    appendSearchedFiles(meta, data);
    appendTimings(meta, data);
    container.appendChild(meta);
    renderSourceList(container, data?.sources);
    renderContextSection(container, data, "Context passages",
        "Each passage found, merged with the chunks just before and after it in the same file (the overlapping text written once). Give these, not the passages found, to your own language model.");
    appendJsonDetails(container, "Technical details (JSON)", data);
    elements.pgResult.appendChild(container);
}

export function renderQueryResult(data) {
    clearNode(elements.pgResult);
    const container = createEl("div", "space-y-4 font-sans");
    container.appendChild(createEl("h4", "text-sm font-bold text-slate-800", "Query Result"));
    const answer = createEl("div", "whitespace-pre-wrap break-all-words rounded-lg border border-indigo-100 bg-indigo-50 p-4 text-sm leading-relaxed text-slate-800", data?.answer || "No answer returned.");
    container.appendChild(answer);
    const meta = createEl("div", "grid grid-cols-1 gap-3 sm:grid-cols-2");
    meta.appendChild(createMetaItem("Threshold", formatMetric(data?.distanceScoreThreshold)));
    meta.appendChild(createMetaItem("Left out by threshold", formatLeftOut(data)));
    meta.appendChild(createMetaItem("Embedding", `${providerName(data?.embeddingProvider)}, ${data?.embeddingModel || "-"}`));
    meta.appendChild(createMetaItem("Chat model", data?.chatModel
        ? `${data.chatModel}${data.chatServiceId ? ` via ${chatServiceName(data.chatServiceId)}` : ""}`
        : "-"));
    meta.appendChild(createMetaItem("Collection", data?.collectionDisplayName || data?.collectionId || state.selectedCollection?.displayName));
    meta.appendChild(createMetaItem("Active version", data?.activeVersion));
    meta.appendChild(createMetaItem("Sources", data?.sources?.length ?? 0));
    appendSearchedFiles(meta, data);
    appendTimings(meta, data);
    container.appendChild(meta);
    renderSourceList(container, data?.sources);
    renderContextSection(container, data, "Context sent to the model",
        "Each passage found, merged with the chunks just before and after it in the same file (the overlapping text written once). This is exactly the text the chat model read.");
    appendJsonDetails(container, "Technical details (JSON)", data);
    elements.pgResult.appendChild(container);
}

export function renderPlaygroundError(error) {
    clearNode(elements.pgResult);
    const normalized = normalizeError(error);
    // 422: the question ran but there was nothing to answer from — except the trial's own 422, a reranker that
    // is not downloaded, where nothing ran at all; 503: a dependency is not available now.
    const title = normalized.code === "RERANK_MODEL_NOT_DOWNLOADED" ? "The trial cannot run"
        : normalized.status === 422 ? "No answer"
        : normalized.status === 503 ? "Not available right now" : "Request failed";
    renderErrorBox(elements.pgResult, error, title);
}

export async function runPlayground() {
    if (!state.selectedCollection) {
        showToast("Select a collection first.", "error");
        return;
    }

    const capability = getCapabilityState(state.playgroundMode);
    if (!capability.enabled) {
        showToast(capability.reason, "error");
        return;
    }

    const question = elements.pgQuestion.value.trim();
    if (!question) {
        showToast("Question is required.", "error");
        return;
    }

    const kValue = elements.pgK?.value.trim();
    const retrieveK = kValue ? Number(kValue) : undefined;

    clearNode(elements.pgResult);
    const processing = createEl("span", "text-slate-500 italic", "Processing...");
    elements.pgResult.appendChild(processing);
    setButtonLoading(elements.btnPgRun, true, "Running...");
    // The server says what it is doing (stage events); the generic notice is only for when it has said nothing yet.
    let stageSeen = false;
    const onStage = (event) => {
        stageSeen = true;
        processing.textContent = describeStage(event);
        // While an answer waits for the chat LLM, the server's own statement of that limit (the LLM runs outside
        // RAGStation; only RAGStation's queue is visible): GET /v1/admin/server-info -> generation.note.
        const note = state.serverInfo?.generation?.note;
        if (event?.stage === "generation_queued" && note && !processing.nextSibling) {
            processing.after(createEl("p", "mt-1 text-xs text-slate-500", note));
        }
    };
    const stopSlowNotice = startSlowNotice(() => {
        if (!stageSeen) processing.textContent = `Processing... ${SLOW_SERVER_TEXT}`;
    });

    // The document choice belongs to both modes: `files` narrows the search before the answer is written. An empty
    // choice leaves the field out, so the request searches the whole collection exactly as before.
    const chosenFiles = chosenPlaygroundFiles();
    try {
        if (state.playgroundMode === "retrieve") {
            const body = playgroundSearchBody({ question, k: retrieveK }, chosenFiles);
            // Values set in the search-settings row turn the run into a try: the admin endpoint runs the same
            // search with them instead of the collection's own and writes nothing. Without them the run is the
            // retrieve it always was.
            const overrides = playgroundTrialOverrides();
            const trial = Object.keys(overrides).length > 0;
            const url = trial ? adminCollectionTryUrl(state.selectedCollection.id) : collectionRetrieveUrl(state.selectedCollection);
            const data = await apiStreamRequest(url, {
                method: "POST",
                body: JSON.stringify(trial ? { ...body, overrides } : body),
                onStage,
            });
            renderRetrieveResult(data, trial ? overrides : null);
        } else {
            const body = playgroundSearchBody({ question }, chosenFiles);
            const data = await apiStreamRequest(collectionQueryUrl(state.selectedCollection), {
                method: "POST",
                body: JSON.stringify(body),
                onStage,
            });
            renderQueryResult(data);
        }
    } catch (error) {
        renderPlaygroundError(error);
    } finally {
        stopSlowNotice();
        setButtonLoading(elements.btnPgRun, false);
        updatePlaygroundCapabilityState();
    }
}
