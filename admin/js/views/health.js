import { apiRequest, normalizeError } from "../api.js";
import { appendJsonDetails, appendText, clearNode, createBadge, createEl, formatCount, formatDateTime, formatDurationSeconds, getStatusColor, isRecord, showErrorToast, stringifyForDisplay } from "../dom.js";
import { loadHints, NO_LOAD_HINTS } from "../loadHints.js";
import { API, elements, state } from "../state.js";
import { chatServiceName } from "./chatSettings.js";
import { renderCollections } from "./collections.js";
import { embeddingServiceName } from "./editor.js";
import { settingValues } from "./settings.js";

/**
 * System health, top to bottom: status (what works), what needs attention, the server's checks and configuration,
 * the load right now, then collections and the server-wide settings. Each fact is shown once.
 */

const CARD = "rounded-lg border border-slate-200 bg-white p-6 shadow-sm";
const CARD_TITLE = "text-sm font-bold uppercase text-slate-500";

/** Fields that change on every call without meaning anything changed; a background refresh ignores them. */
const VOLATILE_KEYS = new Set(["uptimeSec", "timestamp", "process", "observedAt", "latencyMs", "chromaLatencyMs", "oldestActiveAgeSec"]);
const comparable = (value) => JSON.stringify(value, (key, item) => (VOLATILE_KEYS.has(key) ? undefined : item));

/** `quiet` (background refresh): no "refreshing" notice, no toasts, and no redraw when nothing changed. */
export async function loadHealth({ quiet = false } = {}) {
    if (state.isLoading.health) return;
    const hasSnapshot = Boolean(state.healthStatus || state.readiness);
    const before = comparable([state.healthStatus, state.readiness, state.runtime]);
    state.isLoading.health = true;

    if (!hasSnapshot) renderHealthLoadingState();
    else if (!quiet) renderHealth({ refreshing: true });

    try {
        // GET /ready?details=true is the whole readiness; the short GET /ready is a part of it.
        const [healthResult, readyResult, runtimeResult] = await Promise.allSettled([
            apiRequest(API.health),
            apiRequest(`${API.ready}?details=true`),
            apiRequest(`${API.admin}/runtime`),
        ]);
        state.runtime = runtimeResult.status === "fulfilled" ? runtimeResult.value : null;
        state.healthStatus = healthResult.status === "fulfilled" ? healthResult.value : state.healthStatus;
        state.readiness = readyResult.status === "fulfilled" ? readyResult.value : state.readiness;
        // The getting-started card on an empty collections view reads this readiness.
        if (state.collections.length === 0 && !state.isLoading.collections) renderCollections();
        if (healthResult.status === "fulfilled" || readyResult.status === "fulfilled") {
            state.healthLastUpdatedAt = new Date().toISOString();
        }

        const failure = [healthResult, readyResult].find((result) => result.status === "rejected");
        const unchanged = comparable([state.healthStatus, state.readiness, state.runtime]) === before;
        if (quiet && !failure && unchanged) return;
        renderHealth({ failed: failure ? normalizeError(failure.reason).message : null });

        if (!quiet) {
            if (healthResult.status === "rejected") showErrorToast(healthResult.reason, "Health check failed");
            if (readyResult.status === "rejected") showErrorToast(readyResult.reason, "Readiness failed");
        }
    } finally {
        state.isLoading.health = false;
    }
}

export function renderHealthLoadingState() {
    const grid = elements.healthGrid;
    clearNode(grid);
    const notice = createEl("div", "rounded-lg border border-sky-200 bg-sky-50 p-4 text-sm text-sky-800");
    notice.appendChild(createEl("div", "font-semibold", "Loading system health..."));
    const track = createEl("div", "mt-3 h-2 overflow-hidden rounded-full bg-slate-200");
    track.appendChild(createEl("div", "h-full w-2/3 rounded-full bg-sky-500/80 animate-pulse"));
    notice.appendChild(track);
    grid.appendChild(notice);
}

export function renderHealth(options = {}) {
    const grid = elements.healthGrid;
    clearNode(grid);
    const health = state.healthStatus;
    const ready = state.readiness;
    if (!health && !ready) {
        grid.appendChild(createEl("div", "py-8 text-center text-slate-500 italic", "Health data unavailable."));
        return;
    }

    grid.appendChild(renderStatusCard(health, ready, options));
    const issues = renderIssuesCard(ready);
    if (issues) grid.appendChild(issues);

    const checksRow = createEl("div", "grid grid-cols-1 gap-6 lg:grid-cols-2");
    checksRow.appendChild(renderChecksCard(ready));
    checksRow.appendChild(renderConfigurationCard(ready));
    grid.appendChild(checksRow);

    renderRuntimeCard(grid, state.runtime);

    const bottomRow = createEl("div", "grid grid-cols-1 gap-6 lg:grid-cols-2");
    renderCollectionsCard(bottomRow, ready?.operations);
    renderSettingsCard(bottomRow);
    if (bottomRow.childElementCount > 0) grid.appendChild(bottomRow);
}

/** One row of a card: a label on the left, its value on the right. */
function keyValueRow(label, value) {
    const row = createEl("div", "flex items-start justify-between gap-4 rounded border border-slate-100 bg-slate-50 px-3 py-2 text-sm");
    row.appendChild(createEl("span", "min-w-0 flex-1 text-slate-600", label));
    row.appendChild(createEl("span", "min-w-0 max-w-[65%] text-right font-medium text-slate-800 break-words", stringifyForDisplay(value)));
    return row;
}

function cardWithTitle(id, title, subtitle) {
    const card = createEl("section", CARD);
    card.id = id;
    card.appendChild(createEl("h3", subtitle ? `mb-1 ${CARD_TITLE}` : `mb-3 ${CARD_TITLE}`, title));
    if (subtitle) card.appendChild(createEl("p", "mb-3 text-xs text-slate-500", subtitle));
    return card;
}

// --- Status ----------------------------------------------------------------------------------

/** The three things the server does, with the server's own sentence for each. */
const CAPABILITIES = [
    { flag: "retrieveReady", summary: "retrieveSummary", label: "Search (retrieve)" },
    { flag: "queryReady", summary: "querySummary", label: "Answers (query)" },
    { flag: "indexReady", summary: "indexSummary", label: "Indexing" },
];

function renderStatusCard(health, ready, options) {
    const card = createEl("section", CARD);
    card.id = "healthStatus";
    const head = createEl("div", "flex flex-wrap items-center gap-3");
    if (ready) head.appendChild(createBadge(ready.ready ? "Ready" : "Not fully ready", getStatusColor(ready.ready ? "ok" : "degraded")));
    head.appendChild(createEl("p", "text-base font-medium text-slate-800", ready?.overallSummary ?? "Readiness could not be loaded."));
    card.appendChild(head);

    if (ready) {
        const tiles = createEl("div", "mt-4 grid grid-cols-1 gap-3 md:grid-cols-3");
        CAPABILITIES.forEach(({ flag, summary, label }) => {
            const off = flag === "queryReady" && ready.queryEnabled === false;
            const ok = ready[flag] === true;
            const tone = off ? "border-slate-200 bg-slate-50" : ok ? "border-emerald-200 bg-emerald-50" : "border-amber-200 bg-amber-50";
            const tile = createEl("div", `rounded-lg border p-3 ${tone}`);
            const top = createEl("div", "flex items-center justify-between gap-2");
            top.appendChild(createEl("span", "text-sm font-semibold text-slate-800", label));
            top.appendChild(createBadge(off ? "Off" : ok ? "Ready" : "Not ready", getStatusColor(off ? "muted" : ok ? "ok" : "degraded")));
            tile.appendChild(top);
            if (ready[summary]) tile.appendChild(createEl("p", "mt-1 text-xs text-slate-600", ready[summary]));
            tiles.appendChild(tile);
        });
        card.appendChild(tiles);
    }

    const facts = [];
    if (health?.version) facts.push(`Version ${health.version}`);
    if (typeof health?.uptimeSec === "number") facts.push(`running for ${formatDurationSeconds(health.uptimeSec)}`);
    if (state.healthLastUpdatedAt) facts.push(`updated ${formatDateTime(state.healthLastUpdatedAt)}`);
    if (facts.length > 0) card.appendChild(createEl("p", "mt-4 text-xs text-slate-500", facts.join(" · ")));
    if (options.refreshing) card.appendChild(createEl("p", "mt-1 text-xs font-semibold text-amber-700", "Refreshing system health..."));
    if (options.failed) card.appendChild(createEl("p", "mt-1 text-xs font-semibold text-amber-700", `Could not refresh: ${options.failed} Showing the last loaded data.`));
    return card;
}

// --- Needs attention -------------------------------------------------------------------------

const ISSUE_TONES = {
    blocker: "border-rose-200 bg-rose-50 text-rose-800",
    warn: "border-amber-200 bg-amber-50 text-amber-800",
    info: "border-sky-200 bg-sky-50 text-sky-800",
};

/** Blockers, warnings and operational alerts in one list, each with what to do; nothing when there is none. */
function renderIssuesCard(ready) {
    if (!ready) return null;
    const issues = [
        ...(Array.isArray(ready.blockers) ? ready.blockers.map((issue) => ({ ...issue, tone: "blocker" })) : []),
        ...(Array.isArray(ready.warnings) ? ready.warnings.map((issue) => ({ ...issue, tone: "warn" })) : []),
        ...(Array.isArray(ready.operationalAlerts) ? ready.operationalAlerts.map((alert) => ({ ...alert, tone: alert.severity === "info" ? "info" : "warn" })) : []),
    ];
    if (issues.length === 0) return null;
    const card = cardWithTitle("healthIssues", "Needs attention");
    const list = createEl("div", "space-y-2");
    issues.forEach((issue) => {
        const row = createEl("div", `rounded-lg border px-3 py-2 text-sm ${ISSUE_TONES[issue.tone]}`);
        if (issue.code) row.title = issue.code;
        const top = createEl("div", "flex flex-wrap items-start justify-between gap-2");
        top.appendChild(createEl("span", "font-semibold break-words", issue.message));
        if (issue.tone === "blocker" && Array.isArray(issue.capabilities) && issue.capabilities.length > 0) {
            top.appendChild(createEl("span", "shrink-0 text-xs font-semibold uppercase", `Blocks ${issue.capabilities.join(", ")}`));
        }
        row.appendChild(top);
        if (issue.recommendedAction) row.appendChild(createEl("div", "mt-1 text-xs break-words", `What to do: ${issue.recommendedAction}`));
        list.appendChild(row);
    });
    card.appendChild(list);
    return card;
}

// --- Checks and configuration ----------------------------------------------------------------

/** A check's status in words, and its badge colour. */
const CHECK_STATUS = {
    pass: ["OK", "ok"],
    warn: ["Warning", "warn"],
    fail: ["Failed", "fail"],
    skip: ["Off", "muted"],
};

function renderChecksCard(ready) {
    const card = cardWithTitle("healthChecks", "Checks", "What the server tested just now.");
    const checks = Array.isArray(ready?.checks) ? ready.checks : [];
    if (checks.length === 0) {
        card.appendChild(createEl("p", "text-sm italic text-slate-500", "No checks available."));
        return card;
    }
    const list = createEl("div", "space-y-2");
    checks.forEach((check) => {
        const [word, color] = CHECK_STATUS[check.status] ?? [check.status || "unknown", check.status];
        const row = createEl("div", "rounded border border-slate-100 bg-slate-50 px-3 py-2 text-sm");
        if (check.code) row.title = check.code;
        const top = createEl("div", "flex items-center justify-between gap-2");
        top.appendChild(createEl("span", "font-medium text-slate-800", check.name || check.code || "Check"));
        top.appendChild(createBadge(word, getStatusColor(color)));
        row.appendChild(top);
        if (check.message) row.appendChild(createEl("div", "mt-1 text-xs text-slate-600 break-words", check.message));
        // Details only where something is wrong; a passing check needs no more than its sentence.
        if (check.details && check.status !== "pass" && check.status !== "skip") appendJsonDetails(row, "Technical details", check.details);
        list.appendChild(row);
    });
    card.appendChild(list);
    return card;
}

function renderConfigurationCard(ready) {
    const card = cardWithTitle("healthConfiguration", "Configuration");
    const list = createEl("div", "space-y-2");
    list.appendChild(keyValueRow("Chat LLM", ready?.chatModel ?? "not configured (search only)"));
    // /ready does not report the embedding of new collections; GET /v1/admin/config/defaults does (modelDefaults).
    const modelDefaults = state.configDefaults?.modelDefaults;
    const embedding = modelDefaults?.embeddingProvider ? `${modelDefaults.embeddingProvider} / ${modelDefaults.embeddingModel || "-"}` : "-";
    list.appendChild(keyValueRow("Embedding for new collections", embedding));
    // Every installed vector database (GET /ready vectorStores); the first is the default of new collections.
    const stores = Array.isArray(ready?.vectorStores) ? ready.vectorStores : [];
    if (stores.length === 0) list.appendChild(keyValueRow("Vector store", ready?.chromaUrl ?? "-"));
    stores.forEach((store, index) => {
        const where = store.url ? `${store.url}, ` : "";
        const reach = store.reachable ? "reachable" : "not reachable";
        const active = `${formatCount(store.activeCollections ?? 0)} active ${Number(store.activeCollections) === 1 ? "index" : "indexes"}`;
        list.appendChild(keyValueRow(
            `Vector DB: ${store.label || store.id}${index === 0 ? " (default)" : ""}`,
            `${where}${reach}, ${active}`,
        ));
    });
    list.appendChild(keyValueRow("Port", ready?.port ?? "-"));
    card.appendChild(list);
    return card;
}

// --- Collections and index versions ----------------------------------------------------------

/** "3 ready, 1 failed": the non-zero counts in words, or `none`. */
function countsInWords(pairs, none = "none") {
    const parts = pairs.filter(([, count]) => Number(count) > 0).map(([label, count]) => `${formatCount(count)} ${label}`);
    return parts.length > 0 ? parts.join(", ") : none;
}

/** GET /ready?details=true -> operations: collections, the job history and index versions, once. */
function renderCollectionsCard(grid, operations) {
    if (!operations) return;
    const card = cardWithTitle("healthCollections", "Collections and index versions");
    const list = createEl("div", "space-y-2");
    const collections = operations.collections ?? {};
    list.appendChild(keyValueRow("Collections", `${formatCount(collections.total)} in total${Number(collections.total) > 0 ? `: ${countsInWords([
        ["ready", collections.ready], ["creating", collections.creating], ["indexing", collections.indexing],
        ["failed", collections.failed], ["archived", collections.archived],
    ])}` : ""}`));
    const jobs = operations.jobs ?? {};
    const lastFailure = jobs.newestFailureAt ? `; last failure ${formatDateTime(jobs.newestFailureAt)}` : "";
    list.appendChild(keyValueRow("Finished index jobs", `${countsInWords([
        ["succeeded", jobs.succeeded], ["failed", jobs.failed], ["cancelled", jobs.cancelled],
    ])}${lastFailure}`));
    const versions = operations.physicalCollections ?? {};
    list.appendChild(keyValueRow("Index versions", countsInWords([
        ["in use", versions.active], ["being built", versions.building], ["waiting to be deleted", versions.deletePending],
        ["cleanup failed", versions.cleanupFailed], ["failed builds", versions.failedBuild],
    ])));
    list.appendChild(keyValueRow("Due for cleanup now", Number(versions.cleanupBacklog) > 0
        ? `${formatCount(versions.cleanupBacklog)} (oldest due ${formatDateTime(versions.oldestDueDeleteAt)})`
        : "none"));
    card.appendChild(list);
    grid.appendChild(card);
}

// --- Settings ----------------------------------------------------------------------------------

/** The settings are changed in the Settings view; here only where to find them (and the machine's CPU threads). */
export function renderSettingsCard(grid) {
    const card = cardWithTitle("healthSettings", "Settings", "Limits, the public address, the access key requirement and the defaults are in Settings (admins change them; they apply at once).");
    const threads = state.serverInfo?.builtinThreads;
    if (Number.isFinite(threads)) {
        const row = keyValueRow("Built-in model CPU threads", formatCount(threads));
        row.lastChild.appendChild(createEl("span", "block whitespace-nowrap text-xs font-normal text-slate-500", ".env · RAG_EMBEDDING_BUILTIN_THREADS (machine)"));
        card.appendChild(row);
    }
    const link = createEl("a", "mt-3 inline-block text-sm font-medium text-indigo-600 hover:text-indigo-800", "Open Settings");
    link.href = "#/settings";
    card.appendChild(link);
    grid.appendChild(card);
}

// --- Load right now --------------------------------------------------------------------------

/** Readable names for what an embedding queue is doing; an unknown value is shown as it is. */
const BUSY_LABELS = { query: "a search", document: "indexing" };

const plural = (count, one, many) => `${formatCount(count)} ${Number(count) === 1 ? one : many}`;

/** "3 searches waiting · 8 index batches waiting (from 2 jobs)", or "nothing waiting". */
function waitingInWords(queue) {
    const parts = [];
    if (Number(queue.queued?.query) > 0) parts.push(`${plural(queue.queued.query, "search", "searches")} waiting`);
    if (Number(queue.queued?.document) > 0) {
        const jobs = queue.waitingJobs ? ` (from ${plural(queue.waitingJobs, "job", "jobs")})` : "";
        parts.push(`${plural(queue.queued.document, "index batch", "index batches")} waiting${jobs}`);
    }
    return parts.length > 0 ? parts.join(" · ") : "nothing waiting";
}

/** GET /v1/admin/runtime as the server reports it, in groups: embedding, indexing, answers, the server process. */
export function renderRuntimeCard(grid, runtime) {
    if (!runtime) return;
    const card = cardWithTitle("healthRuntime", "Load right now");

    // What the numbers below mean right now, and who can change the setting behind each bottleneck.
    const hints = loadHints(runtime, settingValues(), { embedding: embeddingServiceName, chat: chatServiceName });
    const hintBox = createEl("div", hints.length > 0
        ? "mb-4 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
        : "mb-4 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800");
    hintBox.id = "healthLoadHints";
    hintBox.appendChild(createEl("div", "mb-1 font-semibold", "What this means"));
    if (hints.length > 0) {
        const hintList = createEl("ul", "list-disc space-y-1 pl-4");
        hints.forEach((hint) => hintList.appendChild(createEl("li", "", hint)));
        hintBox.appendChild(hintList);
    } else {
        hintBox.appendChild(createEl("div", "", NO_LOAD_HINTS));
    }
    card.appendChild(hintBox);

    const group = (title) => {
        const section = createEl("div", "mb-4 last:mb-0");
        section.appendChild(createEl("h4", "mb-2 text-xs font-bold uppercase tracking-wider text-slate-400", title));
        const list = createEl("div", "space-y-2");
        section.appendChild(list);
        card.appendChild(section);
        return list;
    };

    const embedding = group("Embedding");
    const queues = Array.isArray(runtime.embeddingQueues) ? runtime.embeddingQueues : [];
    if (queues.length === 0) embedding.appendChild(keyValueRow("Built-in models", "none started yet"));
    queues.forEach((queue) => {
        const model = queue.target?.model ?? "-";
        const label = queue.target?.serviceId ? `${embeddingServiceName(queue.target.serviceId)} · ${model}` : `Built-in · ${model}`;
        const parts = [];
        if (queue.state && queue.state !== "ready") parts.push(queue.state);
        // External services: index calls in use of the service's maxParallelRequests (the search call goes beside).
        if (queue.maxParallelRequests) parts.push(`${formatCount(queue.inFlight?.document)} of ${formatCount(queue.maxParallelRequests)} index calls in use`);
        else parts.push(queue.busyWith ? `busy with ${BUSY_LABELS[queue.busyWith] ?? queue.busyWith}` : "idle");
        parts.push(waitingInWords(queue));
        if (queue.threads) parts.push(`${formatCount(queue.threads)} CPU threads`);
        embedding.appendChild(keyValueRow(label, parts.join(" · ")));
    });

    // Rerank models (one request at a time each); only those a collection uses are listed.
    (Array.isArray(runtime.rerankModels) ? runtime.rerankModels : []).forEach((entry) => {
        const parts = [entry.state ?? "-", entry.inUse ? "scoring" : "idle"];
        if (Number(entry.waiting) > 0) parts.push(`${plural(entry.waiting, "search", "searches")} waiting`);
        if (entry.threads) parts.push(`${formatCount(entry.threads)} CPU threads`);
        embedding.appendChild(keyValueRow(`Reranker · ${entry.model ?? "-"}`, parts.join(" · ")));
    });

    const jobs = runtime.indexJobs;
    if (jobs) {
        const limit = jobs.maxConcurrent === null || jobs.maxConcurrent === undefined ? "no limit" : `at most ${formatCount(jobs.maxConcurrent)} at once`;
        group("Indexing").appendChild(keyValueRow("Index jobs", `${formatCount(jobs.running)} running · ${formatCount(jobs.queued)} waiting · ${limit}`));
    }

    const generation = Array.isArray(runtime.generation) ? runtime.generation : [];
    if (generation.length > 0) {
        const answers = group("Answers");
        generation.forEach((entry) => {
            const name = entry.target?.serviceId ? chatServiceName(entry.target.serviceId) : "-";
            answers.appendChild(keyValueRow(name, `${formatCount(entry.inFlight)} of ${formatCount(entry.maxParallelRequests)} answering · ${formatCount(entry.waiting)} waiting`));
        });
    }

    const proc = runtime.process;
    if (proc) {
        const lag = proc.eventLoopLagMs ?? {};
        group("Server process").appendChild(keyValueRow(
            `${formatCount(proc.cores)} CPU cores`,
            `CPU ${proc.cpuPercent}% of one core · memory ${proc.rssMb} MB · event loop lag ${lag.p99} ms (p99), ${lag.max} ms (max)`,
        ));
    }

    // The LLM runs outside RAGStation: the server's own statement of that limit (server-info generation.note).
    const note = state.serverInfo?.generation?.note;
    if (note) card.appendChild(createEl("p", "mt-4 text-xs text-slate-500", note));
    grid.appendChild(card);
}

// --- Shared with the collection inspector ----------------------------------------------------

export function appendIssueSection(container, title, items, emptyText, colorClass) {
    const section = createEl("section", "mb-6");
    section.appendChild(createEl("h4", `mb-3 text-sm font-bold uppercase ${colorClass}`, title));
    if (!Array.isArray(items) || items.length === 0) {
        section.appendChild(createEl("p", "text-xs italic text-slate-500", emptyText));
        container.appendChild(section);
        return;
    }
    const list = createEl("div", "space-y-2");
    items.forEach((item) => {
        const row = createEl("div", "rounded-lg border border-slate-100 bg-slate-50 p-3 text-xs text-slate-700");
        if (isRecord(item)) {
            if (item.code) row.title = item.code;
            const header = createEl("div", "flex flex-wrap items-center justify-between gap-2");
            header.appendChild(createEl("div", "font-semibold break-all-words", item.message || item.name || stringifyForDisplay(item)));
            if (item.severity) {
                header.appendChild(createBadge(item.severity, getStatusColor(item.severity)));
            }
            row.appendChild(header);
            if (item.recommendedAction) row.appendChild(createEl("div", "mt-1 break-all-words text-slate-500", item.recommendedAction));
        } else {
            appendText(row, item);
        }
        list.appendChild(row);
    });
    section.appendChild(list);
    container.appendChild(section);
}
