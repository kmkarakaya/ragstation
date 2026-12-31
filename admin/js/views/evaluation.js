import { adminCollectionFilesUrl, adminCollectionUrl, adminMutationRequest, apiRequest } from "../api.js";
import { canAdminAction } from "../auth.js";
import { confirmDialog } from "../dialog.js";
import { appendChildren, clearNode, createBadge, createButton, createEl, formatDateTime, formatValidationFieldLabel, getStatusColor, setButtonLoading, showErrorToast, showToast } from "../dom.js";
import { state } from "../state.js";
import { disposeForm, registerForm } from "../unsavedUi.js";

// ---- "Evaluation" tab: question sets, runs and the comparison of two runs, a client of
// /v1/admin/collections/:id/evaluation/... — nothing here decides what retrieval may do: the overrides' ranges
// come from server-info and the reranker models from GET /v1/admin/models, as in the collection editor; the
// server validates again. What is display — laying two runs side by side, the difference of two numbers —
// is computed here (the API-first rule: a verdict would belong in the API; a subtraction does not). ----

const el = (id) => document.getElementById(id);

/** The settings a run may override, in the order the form and the comparison show them. */
export const EVAL_SETTING_KEYS = [
    "hybridSearch", "keywordWeight", "rerankModel", "rerankCandidates", "rerankMinScore",
    "mmr", "mmrLambda", "retrievalK", "retrievalDistanceThreshold",
];

/** How one setting value reads in the runs list, the settings diff and the overrides summary. */
export function formatSettingValue(key, value) {
    if (value === null || value === undefined) {
        if (key === "rerankModel") return "off";
        return "default";
    }
    if (typeof value === "boolean") return value ? "on" : "off";
    return String(value);
}

/**
 * The overrides of a run as a short text for the runs list ("Keyword weight: 1.5, ..."), so two runs are
 * distinguishable without opening them. Null overrides — the collection's own settings — say so.
 */
export function describeRunSetup(run) {
    if (!run || run.overrides === null || run.overrides === undefined) return "collection settings";
    const parts = [];
    for (const key of EVAL_SETTING_KEYS) {
        if (run.overrides[key] === undefined) continue;
        parts.push(`${formatValidationFieldLabel(key)}: ${formatSettingValue(key, run.overrides[key])}`);
    }
    return parts.length > 0 ? parts.join(", ") : "collection settings";
}

/**
 * The keys two runs' effective settings differ in, for the head of the comparison: what this change was,
 * so the table below answers "what did this change do" at a glance. Null settings (runs written before the
 * API recorded them) give null — the panel marks the run as not comparable instead of guessing.
 */
export function diffRunSettings(settingsA, settingsB) {
    if (!settingsA || !settingsB) return null;
    const rows = [];
    for (const key of EVAL_SETTING_KEYS) {
        const a = settingsA[key];
        const b = settingsB[key];
        if (a === b) continue;
        // null and undefined both read "default"/"off" in formatSettingValue; a difference between them is not one.
        if ((a ?? null) === (b ?? null)) continue;
        rows.push({ key, label: formatValidationFieldLabel(key), a, b });
    }
    return rows;
}

/**
 * The per-question rows of one or two runs, aligned by question id: a question both runs measured is one row,
 * a question added or removed between them appears on its own side. Order: the first run's questions in their
 * order, then the questions only the second run has, in its order. `question` is the newer text when the two
 * differ (an edited question keeps its id, and the newer text is what the set says now).
 */
export function alignRunResults(runA, runB) {
    const rows = [];
    const seen = new Set();
    const resultsA = Array.isArray(runA?.results) ? runA.results : [];
    const resultsB = Array.isArray(runB?.results) ? runB.results : [];
    const byIdB = new Map(resultsB.filter((r) => r && typeof r.id === "string").map((r) => [r.id, r]));
    for (const a of resultsA) {
        if (!a || typeof a.id !== "string") continue;
        seen.add(a.id);
        const b = byIdB.get(a.id) ?? null;
        rows.push({ id: a.id, question: b?.question ?? a.question, textDiffers: Boolean(b && b.question !== a.question), a, b });
    }
    for (const b of resultsB) {
        if (!b || typeof b.id !== "string" || seen.has(b.id)) continue;
        rows.push({ id: b.id, question: b.question, textDiffers: false, a: null, b });
    }
    return rows;
}

/** "3", or an em dash for no hit — the rank cell of one question in one run. */
export function rankText(rank) {
    return Number.isFinite(rank) ? String(rank) : "—";
}

/** A share (0..1) as a percentage; null when the run measured nothing of this kind. */
export function formatShare(value) {
    if (!Number.isFinite(value)) return "—";
    return `${Math.round(value * 100)}%`;
}

/**
 * The summary rows of the comparison: every metric the API answers, with both runs' values and the delta.
 * Shares read as percentages, the delta in percentage points; meanSearchMs in milliseconds.
 */
export const SUMMARY_METRICS = [
    ["hitAt1", "Hit @1", "share"],
    ["hitAt5", "Hit @5", "share"],
    ["mrr", "MRR", "number"],
    ["hitWithinThreshold", "Hit within threshold", "share"],
    ["hitVisible", "Hit visible in a live search", "share"],
    ["correctlyRejected", "Correctly rejected", "share"],
    ["errorCount", "Errors", "count"],
    ["meanSearchMs", "Mean search time", "ms"],
];

export function formatMetricValue(kind, value) {
    if (!Number.isFinite(value)) return "—";
    if (kind === "share") return formatShare(value);
    if (kind === "ms") return `${Math.round(value)} ms`;
    if (kind === "number") return value.toFixed(3);
    return String(value);
}

export function compareSummaries(summaryA, summaryB) {
    return SUMMARY_METRICS.map(([key, label, kind]) => {
        const a = summaryA?.[key];
        const b = summaryB?.[key];
        let delta = null;
        if (Number.isFinite(a) && Number.isFinite(b)) {
            delta = kind === "share" ? Math.round((b - a) * 100) / 100 : b - a;
        }
        return { key, label, kind, a: a ?? null, b: b ?? null, delta };
    });
}

/**
 * The overrides object a run is started with, from the form's readings: every control at "as the collection"
 * leaves its key out (the collection's own applies), a tri-state at on/off sends the boolean, a number field
 * sends its number only when filled, and the reranker select sends null for "off" — the API's value for
 * switching the reranker off although the collection has one.
 */
export function buildOverridesPayload(readings) {
    const overrides = {};
    const boolKey = (key) => {
        if (readings[key] === "on") overrides[key] = true;
        else if (readings[key] === "off") overrides[key] = false;
    };
    boolKey("hybridSearch");
    boolKey("mmr");
    for (const key of ["keywordWeight", "rerankCandidates", "rerankMinScore", "mmrLambda", "retrievalK", "retrievalDistanceThreshold"]) {
        const value = readings[key];
        if (value === "" || value === null || value === undefined) continue;
        const number = Number(value);
        if (Number.isFinite(number)) overrides[key] = number;
    }
    if (readings.rerankModel === "off") overrides.rerankModel = null;
    else if (typeof readings.rerankModel === "string" && readings.rerankModel !== "" && readings.rerankModel !== "as") {
        overrides.rerankModel = readings.rerankModel;
    }
    return overrides;
}

/**
 * One question row as the PUT sends it: the id only when the row carries one (a question the last GET returned
 * — keeping it is what makes run comparison survive edits), expectFile and expectContains null when empty,
 * and both null for a no-answer row (the API's shape rule: there is nothing to hit).
 */
export function serializeQuestionRow(row) {
    const out = {
        question: (row.question || "").trim(),
        expectFile: row.noAnswer ? null : (row.expectFile || "").trim() || null,
        expectContains: row.noAnswer ? null : (row.expectContains || "").trim() || null,
    };
    if (row.id) out.id = row.id;
    return out;
}

/** The warning texts of PUT .../evaluation/questions, by their reason — inline on the row they name. */
export const EXPECT_FILE_WARNING_TEXT = {
    no_matching_document: "No document of the collection matches this name — a typo here counts as a miss in every run.",
    ambiguous_match: "This name matches documents in more than one folder; a run measures whichever ranks first.",
    document_out_of_search: "This document is out of search (its include-in-search switch is off), so it cannot hit.",
    document_not_supported: "This document's type is not indexed, so it cannot hit.",
};

// ---- Module state (reset when another collection opens or the inspector closes) ----

let shownCollectionId = null;
/** The question rows on screen: [{ rowId, id?, question, expectFile, expectContains, noAnswer }]. rowId is the
 *  panel's own key for the DOM row; id is the question id the API returned, kept out of the user's sight. */
let questionRows = [];
let questionWarnings = [];
let questionsLoaded = false;
let questionsSavedJson = "[]";
let filesForPicker = null;
let runsList = null;
let selectedRunIds = [];
const runDetailCache = new Map();
let pollTimer = null;
let pollingRunId = null;
let rowCounter = 0;

function canEvaluate() {
    return canAdminAction("evaluateCollection");
}

function evaluationBaseUrl(collectionId) {
    return `${adminCollectionUrl(encodeURIComponent(collectionId))}/evaluation`;
}

function stopPolling() {
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = null;
    pollingRunId = null;
}

/** Forget everything the tab shows (a different collection is opened, or the inspector closes). */
export function resetEvaluationTab() {
    shownCollectionId = null;
    questionRows = [];
    questionWarnings = [];
    questionsLoaded = false;
    questionsSavedJson = "[]";
    filesForPicker = null;
    runsList = null;
    selectedRunIds = [];
    runDetailCache.clear();
    stopPolling();
    disposeForm("evaluation-questions");
    for (const id of ["evalQuestionsEditor", "evalRunsList", "evalComparison", "evalOverridesForm"]) {
        clearNode(el(id));
    }
    el("evalRunProgress")?.classList.add("hidden");
    el("evalQuestionsError")?.classList.add("hidden");
    el("evalRunsError")?.classList.add("hidden");
    const status = el("evalQuestionsStatus");
    if (status) status.textContent = "";
}

// ---- The question set editor ----

function normalizeRowsForBaseline(rows) {
    return rows.map((row) => serializeQuestionRow(row));
}

function rowsToJson(rows) {
    return JSON.stringify(normalizeRowsForBaseline(rows));
}

function readRowsFromDom() {
    return questionRows.map((row) => {
        const root = el(row.rowId);
        if (!root) return { ...row };
        return {
            rowId: row.rowId,
            id: row.id,
            question: root.querySelector("[data-eval-q]")?.value ?? row.question,
            expectFile: root.querySelector("[data-eval-file]")?.value ?? row.expectFile,
            expectContains: root.querySelector("[data-eval-contains]")?.value ?? row.expectContains,
            noAnswer: root.querySelector("[data-eval-noanswer]")?.checked ?? row.noAnswer,
        };
    });
}

/** Syncs the rows' working copy from the DOM, then keeps the save button's state honest. */
function syncRowsFromDom() {
    questionRows = readRowsFromDom();
    refreshSaveState();
}

function rowIncomplete(row) {
    if ((row.question || "").trim() === "") return "question";
    // expectFile null is the no-answer shape: a row that neither names a document nor says so is unfinished,
    // not a silent no-answer question.
    if (!row.noAnswer && (row.expectFile || "").trim() === "") return "file";
    return null;
}

function refreshSaveState() {
    const dirty = rowsToJson(questionRows) !== questionsSavedJson;
    const incomplete = questionRows.map(rowIncomplete);
    const valid = incomplete.every((item) => item === null);
    const saveButton = el("evalSaveQuestions");
    if (saveButton) {
        saveButton.disabled = !dirty || !canEvaluate() || !valid;
    }
    const hint = el("evalQuestionsHint");
    if (hint) {
        if (!canEvaluate()) hint.textContent = "";
        else if (incomplete.includes("question")) hint.textContent = "Every row needs a question text before saving.";
        else if (incomplete.includes("file")) hint.textContent = "Every row needs its document chosen, or the no-answer toggle.";
        else hint.textContent = dirty ? "Unsaved changes" : "";
    }
}

function trackQuestionForm() {
    registerForm({
        id: "evaluation-questions",
        name: "the evaluation question set",
        scope: "inspector",
        root: el("evalQuestionsEditor"),
        read: () => ({ questions: rowsToJson(readRowsFromDom()) }),
        baseline: { questions: questionsSavedJson },
        restore: () => {
            const rows = JSON.parse(questionsSavedJson).map((row) => ({
                id: row.id, question: row.question, expectFile: row.expectFile ?? "", expectContains: row.expectContains ?? "",
                noAnswer: row.expectFile === null,
            }));
            renderQuestionRows(rows);
        },
        save: () => saveQuestionSet(),
        dot: { tab: "evaluation" },
        fields: () => ({ questions: el("evalQuestionsEditor") }),
    });
}

function filePickerOptions() {
    const files = Array.isArray(filesForPicker?.files) ? filesForPicker.files : [];
    return files.map((file) => {
        const marks = [];
        if (file.supported === false) marks.push("not indexed");
        if (file.includeInSearch === false) marks.push("out of search");
        return { name: file.name, label: marks.length > 0 ? `${file.name} (${marks.join(", ")})` : file.name };
    });
}

function renderQuestionRows(rows) {
    questionRows = rows.map((row) => ({
        rowId: row.rowId ?? `evalq-${++rowCounter}`,
        id: row.id,
        question: row.question ?? "",
        expectFile: row.expectFile ?? "",
        expectContains: row.expectContains ?? "",
        noAnswer: row.noAnswer === true,
    }));
    const container = el("evalQuestionsEditor");
    if (!container) return;
    clearNode(container);
    if (questionRows.length === 0 && questionsLoaded) {
        container.appendChild(createEl("p", "rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-500",
            "No questions yet. Add what a user would ask, name the document the answer is in, and a run measures whether search finds it."));
    }
    const fileOptions = filePickerOptions();
    questionRows.forEach((row, index) => {
        container.appendChild(createQuestionRow(row, index, fileOptions));
    });
    refreshSaveState();
}

function createQuestionRow(row, index, fileOptions) {
    const root = createEl("div", "space-y-2 rounded-lg border border-slate-200 bg-white p-3");
    root.id = row.rowId;

    const head = createEl("div", "flex items-start gap-2");
    const questionInput = createEl("textarea", "w-full rounded-lg border border-slate-200 p-2 text-sm focus:ring-2 focus:ring-indigo-500");
    questionInput.rows = 1;
    questionInput.placeholder = "What a user would ask…";
    questionInput.value = row.question;
    questionInput.setAttribute("data-eval-q", "");
    questionInput.setAttribute("aria-label", `Question ${index + 1}`);
    questionInput.addEventListener("input", syncRowsFromDom);
    head.appendChild(questionInput);
    const remove = createButton("Remove", "shrink-0 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-semibold text-slate-500 hover:bg-slate-50", () => {
        syncRowsFromDom();
        questionRows = questionRows.filter((item) => item.rowId !== row.rowId);
        renderQuestionRows(questionRows);
    });
    head.appendChild(remove);
    root.appendChild(head);

    const body = createEl("div", "grid grid-cols-1 gap-2 sm:grid-cols-2");
    const fileSelect = createEl("select", "w-full rounded-lg border border-slate-200 p-2 text-sm");
    fileSelect.setAttribute("data-eval-file", "");
    fileSelect.setAttribute("aria-label", "The document the answer is in");
    const empty = createEl("option", "", "(choose the document)");
    empty.value = "";
    fileSelect.appendChild(empty);
    for (const option of fileOptions) {
        const item = createEl("option", "", option.label);
        item.value = option.name;
        if (option.name === row.expectFile) item.selected = true;
        fileSelect.appendChild(item);
    }
    // A name the documents list no longer has (renamed, deleted) stays selectable: removing it would hide the problem.
    if (row.expectFile && !fileOptions.some((option) => option.name === row.expectFile)) {
        const missing = createEl("option", "", `${row.expectFile} (not in the collection)`);
        missing.value = row.expectFile;
        missing.selected = true;
        fileSelect.appendChild(missing);
    }
    fileSelect.addEventListener("change", syncRowsFromDom);
    body.appendChild(fileSelect);

    const containsInput = createEl("input", "w-full rounded-lg border border-slate-200 p-2 text-sm");
    containsInput.type = "text";
    containsInput.placeholder = "A passage the answer must contain (optional)";
    containsInput.value = row.expectContains;
    containsInput.setAttribute("data-eval-contains", "");
    containsInput.setAttribute("aria-label", "A passage the answer must contain");
    containsInput.addEventListener("input", syncRowsFromDom);
    body.appendChild(containsInput);
    root.appendChild(body);

    const foot = createEl("div", "flex items-center gap-2");
    const noAnswer = createEl("input", "rounded border-slate-300");
    noAnswer.type = "checkbox";
    noAnswer.checked = row.noAnswer;
    noAnswer.setAttribute("data-eval-noanswer", "");
    noAnswer.id = `${row.rowId}-noanswer`;
    noAnswer.addEventListener("change", () => {
        fileSelect.disabled = noAnswer.checked;
        containsInput.disabled = noAnswer.checked;
        syncRowsFromDom();
    });
    foot.appendChild(noAnswer);
    const noAnswerLabel = createEl("label", "text-xs text-slate-600", "No-answer question: the documents hold no answer; the run measures whether search correctly finds nothing");
    noAnswerLabel.htmlFor = noAnswer.id;
    foot.appendChild(noAnswerLabel);
    root.appendChild(foot);
    fileSelect.disabled = row.noAnswer;
    containsInput.disabled = row.noAnswer;

    // The PUT's warnings, inline on the row they name: the one thing the user must see (a mistyped expectFile
    // is a silent miss in every future run).
    const warning = questionWarnings.find((item) => item.questionIndex === index);
    if (warning) {
        const note = createEl("div", "rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800",
            EXPECT_FILE_WARNING_TEXT[warning.reason] || warning.reason);
        root.appendChild(note);
    }
    return root;
}

async function saveQuestionSet() {
    const collection = state.selectedCollection;
    if (!collection) return;
    syncRowsFromDom();
    const button = el("evalSaveQuestions");
    setButtonLoading(button, true, "Saving...");
    try {
        const questions = normalizeRowsForBaseline(questionRows);
        const data = await adminMutationRequest(`${evaluationBaseUrl(collection.id)}/questions`, {
            method: "PUT",
            body: JSON.stringify({ questions }),
        });
        questionWarnings = Array.isArray(data?.warnings) ? data.warnings : [];
        const saved = (Array.isArray(data?.questions) ? data.questions : []).map((row) => ({
            id: row.id, question: row.question, expectFile: row.expectFile ?? "", expectContains: row.expectContains ?? "",
            noAnswer: row.expectFile === null,
        }));
        questionsSavedJson = JSON.stringify(saved.map((row) => serializeQuestionRow(row)));
        renderQuestionRows(saved);
        trackQuestionForm();
        showToast("Question set saved.", "success");
    } catch (error) {
        showErrorToast(error, "Failed to save the question set");
    } finally {
        setButtonLoading(button, false);
    }
}

// ---- The overrides form of a new run ----

function triStateSelect(key, label) {
    const wrap = createEl("div", "");
    const id = `evalOverride-${key}`;
    const lab = createEl("label", "mb-1 block text-xs font-bold uppercase text-slate-500", label);
    lab.htmlFor = id;
    wrap.appendChild(lab);
    const select = createEl("select", "w-full rounded-lg border border-slate-200 p-2 text-sm");
    select.id = id;
    select.setAttribute("data-override-key", key);
    for (const [value, text] of [["as", "As the collection"], ["on", "On"], ["off", "Off"]]) {
        const option = createEl("option", "", text);
        option.value = value;
        select.appendChild(option);
    }
    wrap.appendChild(select);
    return wrap;
}

function numberField(key, label, { min, max, step } = {}) {
    const wrap = createEl("div", "");
    const id = `evalOverride-${key}`;
    const lab = createEl("label", "mb-1 block text-xs font-bold uppercase text-slate-500", label);
    lab.htmlFor = id;
    wrap.appendChild(lab);
    const input = createEl("input", "w-full rounded-lg border border-slate-200 p-2 text-sm");
    input.type = "number";
    input.id = id;
    input.placeholder = "As the collection";
    input.setAttribute("data-override-key", key);
    if (min !== undefined) input.min = String(min);
    if (max !== undefined) input.max = String(max);
    if (step !== undefined) input.step = String(step);
    wrap.appendChild(input);
    return wrap;
}

function rerankModelField() {
    const wrap = createEl("div", "");
    const id = "evalOverride-rerankModel";
    const lab = createEl("label", "mb-1 block text-xs font-bold uppercase text-slate-500", formatValidationFieldLabel("rerankModel"));
    lab.htmlFor = id;
    wrap.appendChild(lab);
    const select = createEl("select", "w-full rounded-lg border border-slate-200 p-2 text-sm");
    select.id = id;
    select.setAttribute("data-override-key", "rerankModel");
    const as = createEl("option", "", "As the collection");
    as.value = "as";
    select.appendChild(as);
    const off = createEl("option", "", "Off (no reranker)");
    off.value = "off";
    select.appendChild(off);
    // The same list the collection editor offers: GET /v1/admin/models, no copy in the panel.
    for (const model of state.modelDiscovery?.rerankModels ?? []) {
        const option = createEl("option", "", model.id);
        option.value = model.id;
        select.appendChild(option);
    }
    wrap.appendChild(select);
    return wrap;
}

function renderOverridesForm() {
    const form = el("evalOverridesForm");
    if (!form) return;
    clearNode(form);
    const reranking = state.serverInfo?.reranking;
    const hybrid = state.serverInfo?.hybridSearch;
    const mmr = state.serverInfo?.mmr;
    appendChildren(form, [
        triStateSelect("hybridSearch", formatValidationFieldLabel("hybridSearch")),
        numberField("keywordWeight", formatValidationFieldLabel("keywordWeight"), {
            min: hybrid?.minKeywordWeight, max: hybrid?.maxKeywordWeight, step: "any",
        }),
        rerankModelField(),
        numberField("rerankCandidates", formatValidationFieldLabel("rerankCandidates"), {
            min: reranking?.minCandidates, max: reranking?.maxCandidates, step: 1,
        }),
        numberField("rerankMinScore", formatValidationFieldLabel("rerankMinScore"), { min: 0, max: 1, step: "any" }),
        triStateSelect("mmr", formatValidationFieldLabel("mmr")),
        numberField("mmrLambda", formatValidationFieldLabel("mmrLambda"), {
            min: mmr?.minLambda, max: mmr?.maxLambda, step: "any",
        }),
        numberField("retrievalK", formatValidationFieldLabel("retrievalK"), { min: 1, step: 1 }),
        numberField("retrievalDistanceThreshold", formatValidationFieldLabel("retrievalDistanceThreshold"), { min: 0, step: "any" }),
    ]);
}

function readOverridesForm() {
    const readings = {};
    document.querySelectorAll("#evalOverridesForm [data-override-key]").forEach((input) => {
        readings[input.getAttribute("data-override-key")] = input.value;
    });
    return readings;
}

// ---- Starting and watching a run ----

async function startRun() {
    const collection = state.selectedCollection;
    if (!collection) return;
    const errorSlot = el("evalStartError");
    if (errorSlot) errorSlot.textContent = "";
    const button = el("evalStartRun");
    setButtonLoading(button, true, "Starting...");
    try {
        const overrides = buildOverridesPayload(readOverridesForm());
        const body = Object.keys(overrides).length > 0 ? { overrides } : {};
        const data = await adminMutationRequest(`${evaluationBaseUrl(collection.id)}/runs`, {
            method: "POST",
            body: JSON.stringify(body),
        });
        if (data?.run) {
            upsertRun(data.run);
            renderRunsList();
            if (data.run.status === "running") pollRun(data.run.id);
        }
    } catch (error) {
        // The 409s of a refused start are the answers a user acts on: no questions yet, never indexed,
        // a run already going. They read inline, not as a toast.
        const message = error?.message || "The run could not be started.";
        if (errorSlot) errorSlot.textContent = message;
        else showErrorToast(error, "Failed to start the run");
    } finally {
        setButtonLoading(button, false);
    }
}

function pollRun(runId) {
    stopPolling();
    pollingRunId = runId;
    const tick = async () => {
        const collection = state.selectedCollection;
        if (!collection || pollingRunId !== runId) return;
        if (!state.inspectorOpen) {
            // The run goes on without the panel; the next opening of the tab picks it up again.
            stopPolling();
            return;
        }
        try {
            const data = await apiRequest(`${evaluationBaseUrl(collection.id)}/runs/${encodeURIComponent(runId)}`);
            if (pollingRunId !== runId) return;
            if (data?.run) {
                upsertRun(data.run);
                renderRunsList();
                renderRunProgress(data.run);
                if (data.run.status !== "running") {
                    stopPolling();
                    el("evalRunProgress")?.classList.add("hidden");
                    // A finished run's detail is fresh: refresh the comparison if it is on screen.
                    runDetailCache.delete(runId);
                    void renderComparison();
                } else {
                    pollTimer = setTimeout(tick, 2000);
                    return;
                }
            }
        } catch {
            // A lost poll is retried silently; the run itself is the server's, not the panel's.
            pollTimer = setTimeout(tick, 4000);
            return;
        }
        stopPolling();
    };
    pollTimer = setTimeout(tick, 1200);
}

function renderRunProgress(run) {
    const box = el("evalRunProgress");
    if (!box) return;
    if (run.status !== "running") {
        box.classList.add("hidden");
        return;
    }
    box.classList.remove("hidden");
    clearNode(box);
    const done = run.progress?.done ?? 0;
    const total = run.progress?.total ?? 0;
    const bar = createEl("div", "h-2 w-full overflow-hidden rounded-full bg-sky-100");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", "Evaluation progress");
    const fill = createEl("div", "h-full rounded-full bg-sky-500 transition-all");
    fill.style.width = total > 0 ? `${Math.max(3, Math.round((done / total) * 100))}%` : "10%";
    bar.appendChild(fill);
    box.appendChild(bar);
    const row = createEl("div", "mt-2 flex items-center justify-between gap-2");
    row.appendChild(createEl("span", "", `Question ${done} of ${total}`));
    const cancel = createButton("Cancel run", "rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50", () => void cancelRun(run.id));
    row.appendChild(cancel);
    box.appendChild(row);
}

async function cancelRun(runId) {
    const collection = state.selectedCollection;
    if (!collection) return;
    try {
        const data = await adminMutationRequest(`${evaluationBaseUrl(collection.id)}/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
        if (data?.run) {
            upsertRun(data.run);
            renderRunsList();
        }
        stopPolling();
        el("evalRunProgress")?.classList.add("hidden");
    } catch (error) {
        showErrorToast(error, "Failed to cancel the run");
    }
}

async function deleteRun(run) {
    const collection = state.selectedCollection;
    if (!collection) return;
    const confirmed = await confirmDialog({
        title: "Delete this run?",
        message: "Its per-question results are removed. Runs it was compared with keep their own results.",
        confirmLabel: "Delete run",
        danger: true,
    });
    if (!confirmed) return;
    try {
        await adminMutationRequest(`${evaluationBaseUrl(collection.id)}/runs/${encodeURIComponent(run.id)}`, { method: "DELETE" });
        runsList = (runsList ?? []).filter((item) => item.id !== run.id);
        selectedRunIds = selectedRunIds.filter((id) => id !== run.id);
        runDetailCache.delete(run.id);
        renderRunsList();
        void renderComparison();
        showToast("Run deleted.", "success");
    } catch (error) {
        showErrorToast(error, "Failed to delete the run");
    }
}

// ---- The runs list ----

function upsertRun(run) {
    const list = runsList ?? [];
    const index = list.findIndex((item) => item.id === run.id);
    if (index >= 0) list[index] = { ...list[index], ...run };
    else list.unshift(run);
    runsList = list;
}

const RUN_STATUS_TONE = {
    running: "building",
    done: "active",
    failed: "failed_build",
    interrupted: "delete_pending",
    cancelled: "muted",
};

function renderRunsList() {
    const container = el("evalRunsList");
    if (!container) return;
    clearNode(container);
    const hint = el("evalRunsHint");
    if (!runsList || runsList.length === 0) {
        container.appendChild(createEl("p", "rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-500", "No runs yet."));
        if (hint) hint.textContent = "";
        return;
    }
    if (hint) hint.textContent = "Check up to two runs to compare them.";
    for (const run of runsList) {
        container.appendChild(createRunRow(run));
    }
}

function createRunRow(run) {
    const root = createEl("div", "rounded-lg border border-slate-200 bg-white p-3");
    const head = createEl("div", "flex flex-wrap items-center gap-2");

    const check = createEl("input", "rounded border-slate-300");
    check.type = "checkbox";
    check.checked = selectedRunIds.includes(run.id);
    check.setAttribute("aria-label", "Choose this run for the comparison");
    // Results exist only for a finished run; a running or failed one has nothing to compare yet.
    check.disabled = run.status === "running" || !run.summary;
    check.addEventListener("change", () => {
        if (check.checked) {
            selectedRunIds = [...selectedRunIds.filter((id) => id !== run.id), run.id].slice(-2);
        } else {
            selectedRunIds = selectedRunIds.filter((id) => id !== run.id);
        }
        renderRunsList();
        void renderComparison();
    });
    head.appendChild(check);

    head.appendChild(createBadge(run.status, getStatusColor(RUN_STATUS_TONE[run.status] || "muted")));
    head.appendChild(createEl("span", "text-xs font-semibold text-slate-700", formatDateTime(run.startedAt)));
    if (run.summary) {
        const numbers = createEl("span", "text-xs text-slate-500",
            `hit@1 ${formatShare(run.summary.hitAt1)} · hit@5 ${formatShare(run.summary.hitAt5)} · visible ${formatShare(run.summary.hitVisible)}`);
        head.appendChild(numbers);
    } else if (run.status === "running") {
        head.appendChild(createEl("span", "text-xs text-slate-500", `${run.progress?.done ?? 0}/${run.progress?.total ?? 0} questions`));
    } else if (run.error) {
        head.appendChild(createEl("span", "text-xs text-rose-700", run.error));
    }
    if (!run.settings && run.status === "done") {
        head.appendChild(createBadge("not comparable", getStatusColor("muted")));
    }
    if (canEvaluate() && run.status !== "running") {
        const spacer = createEl("span", "flex-1");
        head.appendChild(spacer);
        head.appendChild(createButton("Delete", "rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-slate-500 hover:bg-slate-50", () => void deleteRun(run)));
    }
    root.appendChild(head);
    root.appendChild(createEl("div", "mt-1 text-xs text-slate-500", describeRunSetup(run)));
    return root;
}

// ---- The detail view and the comparison: one component, one or two columns ----

async function loadRunDetail(runId) {
    const collection = state.selectedCollection;
    if (!collection) return null;
    if (runDetailCache.has(runId)) return runDetailCache.get(runId);
    try {
        const data = await apiRequest(`${evaluationBaseUrl(collection.id)}/runs/${encodeURIComponent(runId)}`);
        if (data?.run) {
            runDetailCache.set(runId, data.run);
            return data.run;
        }
    } catch (error) {
        showErrorToast(error, "Failed to load the run");
    }
    return null;
}

async function renderComparison() {
    const container = el("evalComparison");
    if (!container) return;
    clearNode(container);
    const ids = selectedRunIds.slice(-2);
    if (ids.length === 0) return;
    const runs = [];
    for (const id of ids) {
        const run = await loadRunDetail(id);
        if (run) runs.push(run);
    }
    // The panel may have moved on while the details loaded.
    if (!state.selectedCollection || selectedRunIds.length === 0) return;
    if (runs.length === 0) return;
    clearNode(container);

    // Older on the left, newer on the right: an improvement reads left to right.
    runs.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
    const [runA, runB] = runs;

    if (runB) appendSettingsDiff(container, runA, runB);
    else appendRunSettingsLine(container, runA);
    appendSummaryTable(container, runA, runB ?? null);
    appendQuestionsTable(container, runA, runB ?? null);
}

/** The effective settings one run searched with, as the detail view's head — recorded on the run by the API,
 *  so it is true even when the collection was edited since. Null settings (a pre-release run) say so. */
function appendRunSettingsLine(container, run) {
    const section = createEl("div", "rounded-lg border border-slate-200 bg-white p-3");
    section.appendChild(createEl("h4", "text-xs font-bold uppercase text-slate-500", "The settings this run searched with"));
    if (!run.settings) {
        section.appendChild(createEl("p", "mt-2 text-xs text-slate-500",
            "This run was written before the API recorded the settings a run searched with."));
    } else {
        const parts = EVAL_SETTING_KEYS.map((key) => `${formatValidationFieldLabel(key)}: ${formatSettingValue(key, run.settings[key])}`);
        section.appendChild(createEl("p", "mt-2 text-xs text-slate-600", parts.join(" · ")));
    }
    container.appendChild(section);
}

function appendSettingsDiff(container, runA, runB) {
    const diff = diffRunSettings(runA.settings, runB.settings);
    const section = createEl("div", "rounded-lg border border-slate-200 bg-white p-3");
    section.appendChild(createEl("h4", "text-xs font-bold uppercase text-slate-500", "What changed between the two runs"));
    if (diff === null) {
        section.appendChild(createEl("p", "mt-2 text-xs text-slate-500",
            "One of these runs was written before the API recorded the settings a run searched with, so the difference cannot be shown. The per-question comparison below still applies."));
    } else if (diff.length === 0) {
        section.appendChild(createEl("p", "mt-2 text-xs text-slate-500", "The two runs searched with the same effective settings — the difference below is the documents or the index, not the settings."));
    } else {
        const table = createEl("table", "mt-2 w-full text-xs");
        const head = createEl("thead", "");
        const headRow = createEl("tr", "text-left text-slate-500");
        for (const label of ["Setting", "Older run", "Newer run"]) {
            headRow.appendChild(createEl("th", "pb-1 pr-3 font-semibold", label));
        }
        head.appendChild(headRow);
        table.appendChild(head);
        const body = createEl("tbody", "");
        for (const row of diff) {
            const tr = createEl("tr", "border-t border-slate-100");
            tr.appendChild(createEl("td", "py-1 pr-3 font-semibold text-slate-700", row.label));
            tr.appendChild(createEl("td", "py-1 pr-3 text-slate-600", formatSettingValue(row.key, row.a)));
            tr.appendChild(createEl("td", "py-1 pr-3 font-semibold text-indigo-700", formatSettingValue(row.key, row.b)));
            body.appendChild(tr);
        }
        table.appendChild(body);
        section.appendChild(table);
    }
    container.appendChild(section);
}

function appendSummaryTable(container, runA, runB) {
    const rows = compareSummaries(runA.summary, runB?.summary ?? null);
    const section = createEl("div", "rounded-lg border border-slate-200 bg-white p-3");
    section.appendChild(createEl("h4", "text-xs font-bold uppercase text-slate-500", "Summary"));
    const table = createEl("table", "mt-2 w-full text-xs");
    const head = createEl("thead", "");
    const headRow = createEl("tr", "text-left text-slate-500");
    headRow.appendChild(createEl("th", "pb-1 pr-3 font-semibold", "Metric"));
    headRow.appendChild(createEl("th", "pb-1 pr-3 font-semibold", runB ? "Older" : "This run"));
    if (runB) {
        headRow.appendChild(createEl("th", "pb-1 pr-3 font-semibold", "Newer"));
        headRow.appendChild(createEl("th", "pb-1 font-semibold", "Change"));
    }
    head.appendChild(headRow);
    table.appendChild(head);
    const body = createEl("tbody", "");
    for (const row of rows) {
        const tr = createEl("tr", "border-t border-slate-100");
        tr.appendChild(createEl("td", "py-1 pr-3 font-semibold text-slate-700", row.label));
        tr.appendChild(createEl("td", "py-1 pr-3 tabular-nums text-slate-600", formatMetricValue(row.kind, row.a)));
        if (runB) {
            tr.appendChild(createEl("td", "py-1 pr-3 tabular-nums text-slate-600", formatMetricValue(row.kind, row.b)));
            const delta = createEl("td", "py-1 tabular-nums", "");
            if (row.delta !== null) {
                // Errors and milliseconds are better when they shrink; every share and the MRR when it grows.
                const inverse = row.key === "errorCount" || row.key === "meanSearchMs";
                const better = inverse ? row.delta < 0 : row.delta > 0;
                const worse = inverse ? row.delta > 0 : row.delta < 0;
                const text = row.kind === "share"
                    ? `${row.delta > 0 ? "+" : ""}${Math.round(row.delta * 100)} pts`
                    : row.kind === "ms"
                        ? `${row.delta > 0 ? "+" : ""}${Math.round(row.delta)} ms`
                        : `${row.delta > 0 ? "+" : ""}${row.kind === "number" ? row.delta.toFixed(3) : row.delta}`;
                delta.textContent = row.delta === 0 ? "0" : text;
                delta.className = `py-1 tabular-nums font-semibold ${row.delta === 0 ? "text-slate-400" : better ? "text-emerald-700" : worse ? "text-rose-700" : "text-slate-400"}`;
            } else {
                delta.textContent = "—";
                delta.className = "py-1 tabular-nums text-slate-400";
            }
            tr.appendChild(delta);
        }
        body.appendChild(tr);
    }
    table.appendChild(body);
    section.appendChild(table);
    container.appendChild(section);
}

function outcomeCell(result) {
    if (!result) return { text: "—", tone: "text-slate-300", title: "Not in this run" };
    if (result.error) return { text: "error", tone: "text-rose-700", title: result.error };
    if (result.correctlyRejected === true) return { text: "correctly rejected", tone: "text-emerald-700", title: "Every passage stayed beyond the threshold" };
    if (result.correctlyRejected === false) return { text: "not rejected", tone: "text-rose-700", title: "A passage passed the threshold although the documents hold no answer" };
    return { text: rankText(result.firstHitRank), tone: Number.isFinite(result.firstHitRank) ? "text-slate-700" : "text-slate-400", title: Number.isFinite(result.firstHitRank) ? `First hit at rank ${result.firstHitRank}` : "No hit" };
}

function appendQuestionsTable(container, runA, runB) {
    const rows = alignRunResults(runA, runB);
    const section = createEl("div", "rounded-lg border border-slate-200 bg-white p-3");
    section.appendChild(createEl("h4", "text-xs font-bold uppercase text-slate-500", "Per question"));
    if (rows.length === 0) {
        section.appendChild(createEl("p", "mt-2 text-xs text-slate-500", "No per-question results."));
        container.appendChild(section);
        return;
    }
    const table = createEl("table", "mt-2 w-full text-xs");
    const head = createEl("thead", "");
    const headRow = createEl("tr", "text-left text-slate-500");
    headRow.appendChild(createEl("th", "pb-1 pr-3 font-semibold", "Question"));
    headRow.appendChild(createEl("th", "pb-1 pr-3 font-semibold", runB ? "Older" : "Rank"));
    if (runB) headRow.appendChild(createEl("th", "pb-1 font-semibold", "Newer"));
    head.appendChild(headRow);
    table.appendChild(head);
    const body = createEl("tbody", "");
    for (const row of rows) {
        const tr = createEl("tr", "border-t border-slate-100 align-top");
        const question = createEl("td", "max-w-64 py-1.5 pr-3 text-slate-700", "");
        question.appendChild(createEl("div", "break-all-words", row.question ?? ""));
        const marks = [];
        if (row.textDiffers) marks.push("edited between the runs");
        if ((row.a ?? row.b)?.expectFile === null) marks.push("no-answer");
        if ((row.a && !row.b) || (!row.a && row.b)) marks.push(row.a ? "only in the older run" : "only in the newer run");
        if (marks.length > 0) question.appendChild(createEl("div", "mt-0.5 text-[10px] uppercase tracking-wide text-slate-400", marks.join(" · ")));
        tr.appendChild(question);
        for (const side of [row.a, row.b].slice(0, runB ? 2 : 1)) {
            const outcome = outcomeCell(side);
            const td = createEl("td", `py-1.5 pr-3 font-semibold ${outcome.tone}`, outcome.text);
            td.title = outcome.title;
            // hitVisible: what a user of these settings would have seen — next to the rank, small.
            if (side && !side.error && side.expectFile !== null) {
                td.appendChild(createEl("span", "ml-1 text-[10px] font-normal", side.hitVisible ? "(visible)" : "(not visible)"));
            }
            tr.appendChild(td);
        }
        body.appendChild(tr);
    }
    table.appendChild(body);
    section.appendChild(table);
    container.appendChild(section);
}

// ---- Loading ----

function syncRoleState() {
    const note = el("evalRoleNote");
    const allowed = canEvaluate();
    if (note) {
        note.classList.toggle("hidden", allowed);
        note.textContent = allowed ? "" : "Your role can read the evaluation, but cannot change the question set or start, cancel or delete runs.";
    }
    for (const id of ["evalAddQuestion", "evalSaveQuestions", "evalStartRun"]) {
        const button = el(id);
        if (!button) continue;
        button.disabled = !allowed;
        button.title = allowed ? "" : "Your role cannot evaluate collections.";
    }
    refreshSaveState();
}

/**
 * Loads what the tab shows: the question set, the files the expectFile picker offers, and the runs.
 * Independent loads — one failure never blanks the rest.
 */
export async function loadEvaluationTab() {
    const collection = state.selectedCollection;
    if (!collection) return;
    const id = collection.id;
    if (shownCollectionId !== id) {
        resetEvaluationTab();
        shownCollectionId = id;
    }
    syncRoleState();
    renderOverridesForm();

    // The question set is a form: it loads once per opening of the collection. Re-activating the tab refreshes
    // the runs and the picker, but never re-reads the questions over what the user is editing (the same rule
    // the chatbot prompt's text follows).
    if (!questionsLoaded) {
        const status = el("evalQuestionsStatus");
        if (status) status.textContent = "Loading…";
        try {
            const data = await apiRequest(`${evaluationBaseUrl(id)}/questions`);
            if (state.selectedCollection?.id !== id) return;
            const rows = (Array.isArray(data?.questions) ? data.questions : []).map((row) => ({
                id: row.id, question: row.question, expectFile: row.expectFile ?? "", expectContains: row.expectContains ?? "",
                noAnswer: row.expectFile === null,
            }));
            questionsSavedJson = JSON.stringify(rows.map((row) => serializeQuestionRow(row)));
            questionWarnings = [];
            questionsLoaded = true;
            renderQuestionRows(rows);
            trackQuestionForm();
            if (status) status.textContent = rows.length === 0 ? "" : `${rows.length} question${rows.length === 1 ? "" : "s"}`;
        } catch (error) {
            const box = el("evalQuestionsError");
            if (box) {
                box.classList.remove("hidden");
                box.textContent = error?.message || "The question set could not be loaded.";
            }
            if (status) status.textContent = "";
        }
    }

    try {
        const files = await apiRequest(adminCollectionFilesUrl(id));
        if (state.selectedCollection?.id !== id) return;
        filesForPicker = files;
        // The picker options of rows already on screen refresh with the list that just arrived.
        renderQuestionRows(readRowsFromDom());
    } catch {
        filesForPicker = null;
    }

    try {
        const data = await apiRequest(`${evaluationBaseUrl(id)}/runs`);
        if (state.selectedCollection?.id !== id) return;
        runsList = Array.isArray(data?.runs) ? data.runs : [];
        renderRunsList();
        const running = runsList.find((run) => run.status === "running");
        if (running) pollRun(running.id);
    } catch (error) {
        const box = el("evalRunsError");
        if (box) {
            box.classList.remove("hidden");
            box.textContent = error?.message || "The runs could not be loaded.";
        }
    }
}

/** Click wiring, once at startup. */
export function setupEvaluationTab() {
    el("evalAddQuestion")?.addEventListener("click", () => {
        syncRowsFromDom();
        questionRows = [...questionRows, { rowId: `evalq-${++rowCounter}`, question: "", expectFile: "", expectContains: "", noAnswer: false }];
        renderQuestionRows(questionRows);
    });
    el("evalSaveQuestions")?.addEventListener("click", () => void saveQuestionSet());
    el("evalStartRun")?.addEventListener("click", () => void startRun());
}
