import { adminAuditLogUrl, apiRequest, normalizeError } from "../api.js";
import { switchView } from "../dashboard.js";
import { appendChildren, clearNode, createBadge, createEl, formatDateTime, getStatusColor, isRecord, renderApiErrorContent, shortId, stringifyForDisplay } from "../dom.js";
import { capitalizeWord } from "../serverInfo.js";
import { API, AUDIT_LOG_LIMIT, elements, loadTokens, state } from "../state.js";
import { collectionNameById } from "./collections.js";
import { requestCloseInspector } from "./inspector.js";

export function normalizeAuditSelectionValues(values = [], allowedValues = []) {
    const allowedSet = new Set(allowedValues);
    return [...new Set(
        (Array.isArray(values) ? values : values ? [values] : [])
            .flatMap((value) => String(value).split(","))
            .map((value) => value.trim())
            .filter((value) => value && allowedSet.has(value)),
    )];
}

export function getAuditVisibleCollections() {
    return [...state.collections]
        .filter((collection) => collection && collection.status !== "archived")
        .sort((a, b) => {
            const primaryA = isAuditCollectionPrimary(a) ? 0 : 1;
            const primaryB = isAuditCollectionPrimary(b) ? 0 : 1;
            if (primaryA !== primaryB) return primaryA - primaryB;
            const nameA = (a.displayName || a.id || "").toLowerCase();
            const nameB = (b.displayName || b.id || "").toLowerCase();
            if (nameA !== nameB) return nameA.localeCompare(nameB);
            return String(a.id || "").localeCompare(String(b.id || ""));
        });
}

export function isAuditCollectionPrimary(collection) {
    return Boolean(collection?.activePhysicalCollection) || collection?.status === "ready";
}

export function normalizeAuditCollectionValues(values = []) {
    return normalizeAuditSelectionValues(values, getAuditVisibleCollections().map((collection) => collection.id));
}

/** Readable names for a few operation names that are unclear on their own; others are shown from the name. */
const AUDIT_OPERATION_LABELS = {
    collection_create: "Create collection",
    collection_update: "Change collection settings",
    document_searchable_update: "Take a document out of search or back",
    delete: "Delete collection",
    job: "Job detail",
    job_cancel: "Cancel index job",
    access_denied: "Refused request",
    login_succeeded: "Sign-in",
    login_failed: "Failed sign-in",
    login_locked: "Sign-in locked",
    logout: "Sign-out",
};

/** A readable name for an operation; the same in the filter and in the table. */
function auditOperationLabel(value) {
    return AUDIT_OPERATION_LABELS[value] ?? capitalizeWord(String(value).replace(/_/g, " "));
}

/** The statuses a log row can have (OPERATIONAL_LOG_STATUSES on the server). */
const AUDIT_STATUSES = ["started", "succeeded", "failed", "rejected", "skipped", "cancelled"];

export function auditStatusOptions() {
    return AUDIT_STATUSES.map((value) => ({ value, label: capitalizeWord(value) }));
}

export function normalizeAuditStatusValues(values = []) {
    return normalizeAuditSelectionValues(values, AUDIT_STATUSES);
}

/** Whether a query was answered (details.answered on the server); only query rows carry it. */
const AUDIT_ANSWERS = ["true", "false"];
const AUDIT_ANSWER_LABELS = { true: "Answered", false: "No answer" };

export function auditAnswerOptions() {
    return AUDIT_ANSWERS.map((value) => ({ value, label: AUDIT_ANSWER_LABELS[value] }));
}

export function normalizeAuditAnswerValues(values = []) {
    return normalizeAuditSelectionValues(values, AUDIT_ANSWERS);
}

/**
 * Where a public request came from: AUDIT_CHANNELS on the server (src/observability/auditChannels.ts), which reads
 * it out of the row's own details and answers each row with its `channel`. The panel keeps the three names to label
 * them and to ask for them, and works out nothing itself: the rows of an assistant, of a website and of an app are
 * told apart by what the server stored, and the filter asks the server for the rows of the channels selected.
 */
const AUDIT_CHANNELS = ["mcp", "website", "app"];
const AUDIT_CHANNEL_LABELS = { mcp: "MCP", website: "Website", app: "App" };
const AUDIT_CHANNEL_TONES = { mcp: "info", website: "active", app: "muted" };

export function auditChannelOptions() {
    return AUDIT_CHANNELS.map((value) => ({ value, label: AUDIT_CHANNEL_LABELS[value] }));
}

export function normalizeAuditChannelValues(values = []) {
    return normalizeAuditSelectionValues(values, AUDIT_CHANNELS);
}

/** The access keys seen in this tenant's log (GET /v1/admin/audit-log/access-keys); deleted ones are marked. */
export function auditAccessKeyOptions() {
    const options = state.auditAccessKeys.map((key) => {
        const name = key.name || key.id;
        const collection = key.collectionId ? (collectionNameById(key.collectionId) || key.collectionId) : null;
        return {
            value: key.id,
            label: key.deleted ? `${name} (deleted)` : name,
            detail: [key.name ? key.id : null, collection].filter(Boolean).join(" · "),
        };
    });
    // A selected key that the list no longer has stays selected, shown by its id.
    const listed = new Set(options.map((option) => option.value));
    (Array.isArray(state.auditLogAccessKeyFilter) ? state.auditLogAccessKeyFilter : []).forEach((id) => {
        if (id && !listed.has(id)) {
            listed.add(id);
            options.push({ value: id, label: `${id} (unknown)`, detail: "" });
        }
    });
    return options;
}

export function normalizeAuditAccessKeyValues(values = []) {
    // Ids are kept even when the list does not have them (yet, or any more).
    const list = Array.isArray(values) ? values : values ? [values] : [];
    return [...new Set(list.flatMap((value) => String(value).split(",")).map((value) => value.trim()).filter(Boolean))];
}

export async function loadAuditAccessKeys() {
    try {
        const data = await apiRequest(`${API.admin}/audit-log/access-keys`);
        state.auditAccessKeys = Array.isArray(data?.accessKeys) ? data.accessKeys : [];
        state.auditAccessKeysError = null;
    } catch (error) {
        state.auditAccessKeysError = normalizeError(error);
    }
    renderAuditFilterControls();
}

/** The operations in this tenant's log (GET /v1/admin/audit-log/operations), with readable labels. */
export function auditOperationOptions() {
    return state.auditOperations.map((value) => ({
        value,
        label: auditOperationLabel(value),
    }));
}

export async function loadAuditOperations() {
    try {
        const data = await apiRequest(`${API.admin}/audit-log/operations`);
        state.auditOperations = Array.isArray(data?.operations) ? data.operations : [];
    } catch (error) {
        console.warn("Could not load the audit operations", error);
    }
    renderAuditFilterControls();
}

export function normalizeAuditOperationValues(values = []) {
    // Until the operations are known, keep the selection as it is.
    if (state.auditOperations.length === 0) return normalizeAuditSelectionValues(values, values.flatMap((value) => String(value).split(",")).map((value) => value.trim()));
    return normalizeAuditSelectionValues(values, auditOperationOptions().map((option) => option.value));
}

export function getAuditCollectionFilterValues() {
    return normalizeAuditCollectionValues(state.auditLogCollectionFilter);
}

export function getAuditOperationFilterValues() {
    return normalizeAuditOperationValues(state.auditLogOperationFilter);
}

export function setAuditCollectionFilterValues(values) {
    state.auditLogCollectionFilter = normalizeAuditCollectionValues(values);
}

export function setAuditOperationFilterValues(values) {
    state.auditLogOperationFilter = normalizeAuditOperationValues(values);
}

export function getAuditAccessKeyFilterValues() {
    return normalizeAuditAccessKeyValues(state.auditLogAccessKeyFilter);
}

export function getAuditStatusFilterValues() {
    return normalizeAuditStatusValues(state.auditLogStatusFilter);
}

export function getAuditAnswerFilterValues() {
    return normalizeAuditAnswerValues(state.auditLogAnswerFilter);
}

export function getAuditChannelFilterValues() {
    return normalizeAuditChannelValues(state.auditLogChannelFilter);
}

export function setAuditChannelFilterValues(values) {
    state.auditLogChannelFilter = normalizeAuditChannelValues(values);
}

export function setAuditAnswerFilterValues(values) {
    state.auditLogAnswerFilter = normalizeAuditAnswerValues(values);
}

export function setAuditAccessKeyFilterValues(values) {
    state.auditLogAccessKeyFilter = normalizeAuditAccessKeyValues(values);
}

export function setAuditStatusFilterValues(values) {
    state.auditLogStatusFilter = normalizeAuditStatusValues(values);
}

function hasAuditFilters() {
    return getAuditCollectionFilterValues().length > 0
        || getAuditOperationFilterValues().length > 0
        || getAuditAccessKeyFilterValues().length > 0
        || getAuditStatusFilterValues().length > 0
        || getAuditAnswerFilterValues().length > 0
        || getAuditChannelFilterValues().length > 0;
}

export function getAuditAccessKeySummaryText() {
    // No selection means no filter: every row, also those without a key (panel, refused requests).
    const selectedCount = getAuditAccessKeyFilterValues().length;
    if (selectedCount === 0) return "All access keys";
    return `${selectedCount} access key${selectedCount === 1 ? "" : "s"} selected`;
}

export function getAuditAccessKeyDetailText() {
    const selectedCount = getAuditAccessKeyFilterValues().length;
    const total = auditAccessKeyOptions().length;
    if (state.auditAccessKeysError && total === 0) return "Could not load access keys";
    if (selectedCount === 0) {
        return `No filter · ${total} access key${total === 1 ? "" : "s"} in the log`;
    }
    return `${selectedCount} of ${total} selected`;
}

export function getAuditStatusSummaryText() {
    const selectedCount = getAuditStatusFilterValues().length;
    if (selectedCount === 0 || selectedCount === AUDIT_STATUSES.length) return "All statuses";
    return `${selectedCount} status${selectedCount === 1 ? "" : "es"} selected`;
}

export function getAuditStatusDetailText() {
    const selectedCount = getAuditStatusFilterValues().length;
    if (selectedCount === 0 || selectedCount === AUDIT_STATUSES.length) return "Select one or more statuses";
    return `${selectedCount} of ${AUDIT_STATUSES.length} selected`;
}

export function getAuditAnswerSummaryText() {
    const selected = getAuditAnswerFilterValues();
    if (selected.length === 0 || selected.length === AUDIT_ANSWERS.length) return "All answers";
    return AUDIT_ANSWER_LABELS[selected[0]];
}

export function getAuditAnswerDetailText() {
    const selectedCount = getAuditAnswerFilterValues().length;
    if (selectedCount === 0 || selectedCount === AUDIT_ANSWERS.length) return "Questions answered or not";
    return `${selectedCount} of ${AUDIT_ANSWERS.length} selected`;
}

export function getAuditChannelSummaryText() {
    const selectedCount = getAuditChannelFilterValues().length;
    if (selectedCount === 0 || selectedCount === AUDIT_CHANNELS.length) return "All channels";
    return `${selectedCount} channel${selectedCount === 1 ? "" : "s"} selected`;
}

export function getAuditChannelDetailText() {
    const selectedCount = getAuditChannelFilterValues().length;
    if (selectedCount === 0 || selectedCount === AUDIT_CHANNELS.length) return "Over MCP, from a website or from an app";
    return `${selectedCount} of ${AUDIT_CHANNELS.length} selected`;
}

export function getAuditCollectionSummaryText() {
    const visibleCount = getAuditVisibleCollections().length;
    const selectedCount = getAuditCollectionFilterValues().length;
    if (visibleCount === 0) return "No visible collections";
    if (selectedCount === 0 || selectedCount === visibleCount) return "All visible collections";
    return `${selectedCount} collection${selectedCount === 1 ? "" : "s"} selected`;
}

export function getAuditCollectionDetailText() {
    const visibleCount = getAuditVisibleCollections().length;
    const selectedCount = getAuditCollectionFilterValues().length;
    if (visibleCount === 0) {
        return "Load collections to filter audit history.";
    }
    if (selectedCount === 0 || selectedCount === visibleCount) {
        return `${visibleCount} visible collection${visibleCount === 1 ? "" : "s"}`;
    }
    return `${selectedCount} of ${visibleCount} selected`;
}

export function getAuditOperationSummaryText() {
    const selectedCount = getAuditOperationFilterValues().length;
    if (selectedCount === 0 || selectedCount === state.auditOperations.length) return "All operations";
    return `${selectedCount} operation${selectedCount === 1 ? "" : "s"} selected`;
}

export function getAuditOperationDetailText() {
    const selectedCount = getAuditOperationFilterValues().length;
    const total = state.auditOperations.length;
    if (selectedCount === 0 || selectedCount === total) {
        return `${total} operation${total === 1 ? "" : "s"} in the log`;
    }
    return `${selectedCount} of ${total} selected`;
}

export function renderAuditCollectionPickerList() {
    if (!elements.auditCollectionList) return;
    clearNode(elements.auditCollectionList);

    const search = (elements.auditCollectionSearch?.value || "").trim().toLowerCase();
    const selectedValues = new Set(getAuditCollectionFilterValues());
    const collections = getAuditVisibleCollections().filter((collection) => {
        if (!search) return true;
        return [collection.displayName, collection.id]
            .filter(Boolean)
            .some((value) => String(value).toLowerCase().includes(search));
    });

    if (elements.auditCollectionMeta) {
        const totalVisibleCount = getAuditVisibleCollections().length;
        elements.auditCollectionMeta.textContent = totalVisibleCount === 0
            ? "No visible collections are available for this tenant."
            : `${collections.length} visible collection${collections.length === 1 ? "" : "s"} match this search.`;
    }

    if (collections.length === 0) {
        elements.auditCollectionList.appendChild(createEl(
            "div",
            "rounded-xl border border-dashed border-slate-200 bg-slate-50 px-3 py-4 text-sm text-slate-500",
            getAuditVisibleCollections().length === 0 ? "No visible collections are available for this tenant." : "No collections match this search.",
        ));
        return;
    }

    collections.forEach((collection) => {
        const row = createEl(
            "label",
            `flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-3 shadow-xs transition-colors hover:bg-slate-50 ${isAuditCollectionPrimary(collection) ? "border-emerald-200 bg-emerald-50/60" : "border-slate-200 bg-white"}`,
        );
        const checkbox = createEl("input", "mt-1 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500");
        checkbox.type = "checkbox";
        checkbox.value = collection.id;
        checkbox.checked = selectedValues.has(collection.id);
        checkbox.dataset.auditCollection = collection.id;
        const content = createEl("div", "min-w-0 flex-1");
        const header = createEl("div", "flex flex-wrap items-center gap-2");
        header.appendChild(createEl("div", "break-all-words text-sm font-semibold text-slate-800", collection.displayName || "Unnamed Collection"));
        if (isAuditCollectionPrimary(collection)) {
            header.appendChild(createBadge("Active", getStatusColor("active")));
        }
        content.appendChild(header);
        content.appendChild(createEl("div", "mt-1 break-all font-mono text-xs text-slate-500", collection.id));
        row.appendChild(checkbox);
        row.appendChild(content);
        elements.auditCollectionList.appendChild(row);
    });
}

export function renderAuditOperationPickerList() {
    if (!elements.auditOperationList) return;
    clearNode(elements.auditOperationList);

    const search = (elements.auditOperationSearch?.value || "").trim().toLowerCase();
    const selectedValues = new Set(getAuditOperationFilterValues());
    const operations = auditOperationOptions().filter((option) => {
        if (!search) return true;
        return [option.label, option.value]
            .filter(Boolean)
            .some((value) => String(value).toLowerCase().includes(search));
    });

    if (elements.auditOperationMeta) {
        elements.auditOperationMeta.textContent = `${operations.length} operation option${operations.length === 1 ? "" : "s"} match this search.`;
    }

    if (operations.length === 0) {
        elements.auditOperationList.appendChild(createEl("div", "rounded-xl border border-dashed border-slate-200 bg-slate-50 px-3 py-4 text-sm text-slate-500", "No operations match this search."));
        return;
    }

    operations.forEach((option) => {
        const row = createEl("label", "flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-3 shadow-xs transition-colors hover:bg-slate-50");
        const checkbox = createEl("input", "h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500");
        checkbox.type = "checkbox";
        checkbox.value = option.value;
        checkbox.checked = selectedValues.has(option.value);
        checkbox.dataset.auditOperation = option.value;
        const content = createEl("div", "min-w-0 flex-1");
        content.appendChild(createEl("div", "break-all-words text-sm font-semibold text-slate-800", option.label));
        content.appendChild(createEl("div", "mt-1 break-all font-mono text-xs text-slate-500", option.value));
        row.appendChild(checkbox);
        row.appendChild(content);
        elements.auditOperationList.appendChild(row);
    });
}

export function renderAuditAccessKeyPickerList() {
    if (!elements.auditAccessKeyList) return;
    clearNode(elements.auditAccessKeyList);

    const search = (elements.auditAccessKeySearch?.value || "").trim().toLowerCase();
    const selectedValues = new Set(getAuditAccessKeyFilterValues());
    const keys = auditAccessKeyOptions().filter((option) => {
        if (!search) return true;
        return [option.label, option.value, option.detail]
            .filter(Boolean)
            .some((value) => String(value).toLowerCase().includes(search));
    });

    if (elements.auditAccessKeyMeta) {
        elements.auditAccessKeyMeta.textContent = `${keys.length} access key${keys.length === 1 ? "" : "s"} match this search.`;
    }

    if (keys.length === 0) {
        elements.auditAccessKeyList.appendChild(createEl(
            "div",
            "rounded-xl border border-dashed border-slate-200 bg-slate-50 px-3 py-4 text-sm text-slate-500",
            state.auditAccessKeysError && state.auditAccessKeys.length === 0
                ? "Could not load access keys"
                : state.auditAccessKeys.length === 0 ? "No access key appears in the log yet." : "No access keys match this search.",
        ));
        return;
    }

    keys.forEach((option) => {
        const row = createEl("label", "flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-3 shadow-xs transition-colors hover:bg-slate-50");
        const checkbox = createEl("input", "h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500");
        checkbox.type = "checkbox";
        checkbox.value = option.value;
        checkbox.checked = selectedValues.has(option.value);
        checkbox.dataset.auditAccessKey = option.value;
        const content = createEl("div", "min-w-0 flex-1");
        content.appendChild(createEl("div", "break-all-words text-sm font-semibold text-slate-800", option.label));
        if (option.detail) {
            content.appendChild(createEl("div", "mt-1 break-all font-mono text-xs text-slate-500", option.detail));
        }
        row.appendChild(checkbox);
        row.appendChild(content);
        elements.auditAccessKeyList.appendChild(row);
    });
}

export function renderAuditStatusPickerList() {
    if (!elements.auditStatusList) return;
    clearNode(elements.auditStatusList);

    const selectedValues = new Set(getAuditStatusFilterValues());
    const statuses = auditStatusOptions();
    if (elements.auditStatusMeta) {
        elements.auditStatusMeta.textContent = `${statuses.length} statuses.`;
    }

    statuses.forEach((option) => {
        const row = createEl("label", "flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-3 shadow-xs transition-colors hover:bg-slate-50");
        const checkbox = createEl("input", "h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500");
        checkbox.type = "checkbox";
        checkbox.value = option.value;
        checkbox.checked = selectedValues.has(option.value);
        checkbox.dataset.auditStatus = option.value;
        const content = createEl("div", "min-w-0 flex-1");
        content.appendChild(createBadge(option.value, getStatusColor(getAuditStatusTone(option.value))));
        row.appendChild(checkbox);
        row.appendChild(content);
        elements.auditStatusList.appendChild(row);
    });
}

export function renderAuditAnswerPickerList() {
    if (!elements.auditAnswerList) return;
    clearNode(elements.auditAnswerList);

    const selectedValues = new Set(getAuditAnswerFilterValues());
    if (elements.auditAnswerMeta) {
        elements.auditAnswerMeta.textContent = "Only queries have an answer; other rows are left out when one is selected.";
    }

    auditAnswerOptions().forEach((option) => {
        const row = createEl("label", "flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-3 shadow-xs transition-colors hover:bg-slate-50");
        const checkbox = createEl("input", "h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500");
        checkbox.type = "checkbox";
        checkbox.value = option.value;
        checkbox.checked = selectedValues.has(option.value);
        checkbox.dataset.auditAnswer = option.value;
        const content = createEl("div", "min-w-0 flex-1");
        content.appendChild(createBadge(option.label, getStatusColor(option.value === "true" ? "succeeded" : "warn")));
        row.appendChild(checkbox);
        row.appendChild(content);
        elements.auditAnswerList.appendChild(row);
    });
}

export function renderAuditChannelPickerList() {
    if (!elements.auditChannelList) return;
    clearNode(elements.auditChannelList);

    const selectedValues = new Set(getAuditChannelFilterValues());
    if (elements.auditChannelMeta) {
        elements.auditChannelMeta.textContent = "Only the rows of a public request have a channel; the panel's own calls, the index jobs and the sign-ins are left out when one is selected.";
    }

    auditChannelOptions().forEach((option) => {
        const row = createEl("label", "flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-3 shadow-xs transition-colors hover:bg-slate-50");
        const checkbox = createEl("input", "h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500");
        checkbox.type = "checkbox";
        checkbox.value = option.value;
        checkbox.checked = selectedValues.has(option.value);
        checkbox.dataset.auditChannel = option.value;
        const content = createEl("div", "min-w-0 flex-1");
        content.appendChild(createBadge(option.label, getStatusColor(AUDIT_CHANNEL_TONES[option.value])));
        row.appendChild(checkbox);
        row.appendChild(content);
        elements.auditChannelList.appendChild(row);
    });
}

export function renderAuditFilterControls() {
    if (elements.auditAccessKeySummary) {
        elements.auditAccessKeySummary.textContent = getAuditAccessKeySummaryText();
    }
    if (elements.auditAccessKeyDetail) {
        elements.auditAccessKeyDetail.textContent = getAuditAccessKeyDetailText();
    }
    if (elements.auditStatusSummary) {
        elements.auditStatusSummary.textContent = getAuditStatusSummaryText();
    }
    if (elements.auditStatusDetail) {
        elements.auditStatusDetail.textContent = getAuditStatusDetailText();
    }
    if (elements.auditAnswerSummary) {
        elements.auditAnswerSummary.textContent = getAuditAnswerSummaryText();
    }
    if (elements.auditAnswerDetail) {
        elements.auditAnswerDetail.textContent = getAuditAnswerDetailText();
    }
    if (elements.auditChannelSummary) {
        elements.auditChannelSummary.textContent = getAuditChannelSummaryText();
    }
    if (elements.auditChannelDetail) {
        elements.auditChannelDetail.textContent = getAuditChannelDetailText();
    }
    if (elements.auditCollectionSummary) {
        elements.auditCollectionSummary.textContent = getAuditCollectionSummaryText();
    }
    if (elements.auditCollectionDetail) {
        elements.auditCollectionDetail.textContent = getAuditCollectionDetailText();
    }
    if (elements.auditOperationSummary) {
        elements.auditOperationSummary.textContent = getAuditOperationSummaryText();
    }
    if (elements.auditOperationDetail) {
        elements.auditOperationDetail.textContent = getAuditOperationDetailText();
    }

    renderAuditCollectionPickerList();
    renderAuditOperationPickerList();
    renderAuditAccessKeyPickerList();
    renderAuditStatusPickerList();
    renderAuditAnswerPickerList();
    renderAuditChannelPickerList();
    updateAuditLogControls();
}

export function openAuditPicker(panelElement, triggerElement) {
    if (!panelElement || !triggerElement) return;
    panelElement.classList.remove("hidden");
    triggerElement.setAttribute("aria-expanded", "true");
}

export function closeAuditPicker(panelElement, triggerElement) {
    if (!panelElement || !triggerElement) return;
    panelElement.classList.add("hidden");
    triggerElement.setAttribute("aria-expanded", "false");
}

/** Every filter picker: its panel and the button that opens it. */
function auditPickerPairs() {
    return [
        [elements.auditCollectionPanel, elements.auditCollectionToggle],
        [elements.auditOperationPanel, elements.auditOperationToggle],
        [elements.auditAccessKeyPanel, elements.auditAccessKeyToggle],
        [elements.auditStatusPanel, elements.auditStatusToggle],
        [elements.auditAnswerPanel, elements.auditAnswerToggle],
        [elements.auditChannelPanel, elements.auditChannelToggle],
    ];
}

export function toggleAuditPicker(panelElement, triggerElement) {
    if (!panelElement || !triggerElement) return;
    if (panelElement.classList.contains("hidden")) {
        // One picker open at a time.
        auditPickerPairs().forEach(([panel, toggle]) => {
            if (panel !== panelElement) closeAuditPicker(panel, toggle);
        });
        openAuditPicker(panelElement, triggerElement);
    } else {
        closeAuditPicker(panelElement, triggerElement);
    }
}

export function closeAuditPickers() {
    auditPickerPairs().forEach(([panel, toggle]) => closeAuditPicker(panel, toggle));
}

export function syncAuditLogFilterInputs() {
    renderAuditFilterControls();
}

export function getAuditStatusTone(status) {
    const tones = {
        succeeded: "active",
        started: "info",
        failed: "failed",
        rejected: "fail",
        skipped: "muted",
        cancelled: "muted",
    };
    return tones[status] || "muted";
}

export function formatAuditCollection(record) {
    if (!record?.collectionId) return "-";
    const name = collectionNameById(record.collectionId);
    return name ? `${name} (${record.collectionId})` : record.collectionId;
}

export function formatAuditCorrelation(record) {
    const parts = [];
    if (record?.requestId) parts.push(`Request ${shortId(record.requestId)}`);
    if (record?.jobId) parts.push(`Job ${shortId(record.jobId)}`);
    if (record?.physicalCollection) parts.push(`Index ${shortId(record.physicalCollection)}`);
    return parts.length > 0 ? parts.join(", ") : "-";
}

function auditText(value) {
    return typeof value === "string" && value.trim() ? value : null;
}

function auditNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Who sent the request: the access key, the signed-in user, or an unknown caller. Values come from clients, so only text is set. */
export function formatAuditSource(record) {
    const details = isRecord(record?.details) ? record.details : {};
    const origin = auditText(details.origin);
    const clientIp = auditText(record?.clientIp);
    // Where the public request came from: the server reads it out of the row's details and answers it as `channel`.
    const channel = AUDIT_CHANNEL_LABELS[record?.channel] ? record.channel : null;
    if (record?.accessKeyId) {
        return {
            title: auditText(details.accessKeyName) || record.accessKeyId,
            lines: [origin, clientIp].filter(Boolean),
            channel,
        };
    }
    if (record?.userId) {
        // On public rows the name may come from the caller's x-user-id header: nobody checked it.
        return { title: record.userId, lines: [clientIp].filter(Boolean), unverified: details.userFromHeader === true, channel };
    }
    if (record?.operation === "access_denied") {
        const fingerprint = auditText(details.keyFingerprint);
        return {
            title: "Unknown caller",
            lines: [fingerprint ? `key …${fingerprint}` : null, origin, clientIp].filter(Boolean),
            channel,
        };
    }
    return { title: null, lines: [], channel };
}

function formatAuditDuration(ms) {
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/**
 * The MCP tool a row came from, or null: the tool's own name as the server writes it in `details.tool` of its call
 * to POST /v1/rag/mcp, and only on such a row (`details.transport: "mcp"`). Every MCP call is a retrieval in the
 * log's operation column, so this is what tells the tools apart there; the panel keeps no list of tool names and
 * shows the name it is given.
 */
export function auditMcpTool(record) {
    const details = isRecord(record?.details) ? record.details : {};
    if (details.transport !== "mcp") return null;
    return typeof details.tool === "string" && details.tool.trim() !== "" ? details.tool : null;
}

/** One line for a query/retrieve row: the sources, whether it was answered, the time and the tokens. */
export function createAuditSummary(record) {
    const details = isRecord(record?.details) ? record.details : {};
    const items = [];
    if (record?.operation === "query" && typeof details.answered === "boolean") {
        items.push(details.answered
            ? createBadge("Answered", getStatusColor("succeeded"))
            : createBadge("No answer", getStatusColor("warn")));
    }
    if (record?.operation === "query" || record?.operation === "retrieve") {
        const sources = auditNumber(details.sourceCount);
        if (sources !== null) items.push(createEl("span", "", `${sources} source${sources === 1 ? "" : "s"}`));
        const totalMs = auditNumber(isRecord(details.timings) ? details.timings.totalMs : null);
        if (totalMs !== null) items.push(createEl("span", "", formatAuditDuration(totalMs)));
        const tokens = auditNumber(isRecord(details.tokens) ? details.tokens.total : null);
        if (tokens !== null) items.push(createEl("span", "", `${tokens} tokens`));
    }
    const suppressed = auditNumber(details.suppressed);
    if (suppressed !== null && suppressed > 0) items.push(createEl("span", "italic", `+${suppressed} similar left out`));
    if (items.length === 0) return null;
    const line = createEl("div", "mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500");
    items.forEach((item) => line.appendChild(item));
    return line;
}

export function createAuditDetailsBlock(details) {
    const wrapper = createEl("details", "rounded-lg border border-slate-200 bg-white p-3");
    const summary = createEl("summary", "cursor-pointer text-xs font-bold text-slate-500", "View details");
    const pre = createEl("pre", "mt-3 max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs text-slate-600");
    try {
        pre.textContent = JSON.stringify(details, null, 2);
    } catch {
        pre.textContent = stringifyForDisplay(details);
    }
    appendChildren(wrapper, [summary, pre]);
    return wrapper;
}

export function createAuditLogRow(record) {
    const isError = ["failed", "rejected"].includes(record?.status);
    const row = createEl("tr", isError ? "bg-rose-50/60" : "");
    const cells = [];

    const timeCell = createEl("td", "px-4 py-4 align-top");
    timeCell.appendChild(createEl("div", "font-medium text-slate-700", formatDateTime(record?.timestamp)));
    timeCell.appendChild(createEl("div", "mt-1 text-xs text-slate-500", record?.timestamp || "-"));
    cells.push(timeCell);

    const collectionCell = createEl("td", "px-4 py-4 align-top");
    collectionCell.appendChild(createEl("div", "break-all-words font-medium text-slate-700", formatAuditCollection(record)));
    if (record?.collectionId) {
        collectionCell.appendChild(createEl("div", "mt-1 text-xs text-slate-500 break-all-words", record.collectionId));
    }
    cells.push(collectionCell);

    const operationCell = createEl("td", "px-4 py-4 align-top");
    const operationName = record?.operation || "unknown";
    const operationBadge = createBadge(auditOperationLabel(operationName), "bg-slate-100 text-slate-700");
    operationBadge.title = operationName;
    operationCell.appendChild(operationBadge);
    // An MCP call is a retrieval like any other; the tool it was makes the difference, and the server names it.
    const mcpTool = auditMcpTool(record);
    if (mcpTool) operationCell.appendChild(createEl("div", "mt-1 break-all font-mono text-xs text-slate-500", mcpTool));
    cells.push(operationCell);

    const source = formatAuditSource(record);
    const sourceCell = createEl("td", "px-4 py-4 align-top");
    if (source.title) {
        const titleLine = createEl("div", "flex flex-wrap items-center gap-2");
        titleLine.appendChild(createEl("span", "break-all-words font-medium text-slate-700", source.title));
        // Where the public request came from, next to the key: over MCP, from a website or from an app.
        if (source.channel) titleLine.appendChild(createBadge(AUDIT_CHANNEL_LABELS[source.channel], getStatusColor(AUDIT_CHANNEL_TONES[source.channel])));
        if (source.unverified) titleLine.appendChild(createBadge("unverified", getStatusColor("warn")));
        sourceCell.appendChild(titleLine);
        source.lines.forEach((line) => sourceCell.appendChild(createEl("div", "mt-1 break-all-words text-xs text-slate-500", line)));
    } else {
        sourceCell.appendChild(createEl("span", "text-xs text-slate-500", "-"));
    }
    cells.push(sourceCell);

    const statusCell = createEl("td", "px-4 py-4 align-top");
    statusCell.appendChild(createBadge(record?.status || "unknown", getStatusColor(getAuditStatusTone(record?.status))));
    cells.push(statusCell);

    const correlationCell = createEl("td", "px-4 py-4 align-top text-xs text-slate-600");
    correlationCell.appendChild(createEl("div", "break-all-words", formatAuditCorrelation(record)));
    cells.push(correlationCell);

    const errorCell = createEl("td", "px-4 py-4 align-top text-xs text-slate-700");
    errorCell.appendChild(createEl("div", "break-all-words", record?.errorCode || "-"));
    cells.push(errorCell);

    const messageCell = createEl("td", "px-4 py-4 align-top text-xs text-slate-700");
    messageCell.appendChild(createEl("div", `break-all-words ${isError ? "font-semibold text-rose-700" : "text-slate-700"}`, record?.message || "-"));
    const summary = createAuditSummary(record);
    if (summary) messageCell.appendChild(summary);
    cells.push(messageCell);

    const detailsCell = createEl("td", "px-4 py-4 align-top");
    if (record?.details && isRecord(record.details)) {
        detailsCell.appendChild(createAuditDetailsBlock(record.details));
    } else {
        detailsCell.appendChild(createEl("span", "text-xs text-slate-500", "-"));
    }
    cells.push(detailsCell);

    cells.forEach((cell) => row.appendChild(cell));
    return row;
}

export function updateAuditLogControls() {
    if (elements.auditPageInfo) {
        const pageNumber = state.auditLogCursorStack.length + 1;
        const suffix = state.auditLog.length > 0 ? ` · ${state.auditLog.length} rows` : "";
        elements.auditPageInfo.textContent = `Page ${pageNumber}${suffix}`;
    }

    if (elements.auditPrevPage) {
        elements.auditPrevPage.disabled = state.isLoading.auditLog || state.auditLogCursorStack.length === 0;
    }

    if (elements.auditNextPage) {
        elements.auditNextPage.disabled = state.isLoading.auditLog || !state.auditLogNextCursor;
    }

    if (elements.auditClearFilters) {
        elements.auditClearFilters.disabled = state.isLoading.auditLog || !hasAuditFilters();
    }

    if (elements.auditRefreshList) {
        elements.auditRefreshList.disabled = state.isLoading.auditLog;
    }
}

export function getAuditLogEmptyMessage() {
    if (hasAuditFilters()) {
        return "No audit log entries found for the current filters.";
    }
    return "No audit log entries have been recorded since this deployment.";
}

export function renderAuditLogTable() {
    if (!elements.auditLogTableBody) return;
    clearNode(elements.auditLogTableBody);

    updateAuditLogControls();
    syncAuditLogFilterInputs();

    if (state.isLoading.auditLog) {
        const row = createEl("tr");
        const cell = createEl("td", "px-4 py-8 text-center text-sm text-slate-500", "Loading audit log...");
        cell.colSpan = 9;
        row.appendChild(cell);
        elements.auditLogTableBody.appendChild(row);
        return;
    }

    if (state.auditLogError && state.auditLog.length === 0) {
        const row = createEl("tr");
        const cell = createEl("td", "px-4 py-4");
        cell.colSpan = 9;
        renderApiErrorContent(cell, state.auditLogError, "Could not load the audit log", { onRetry: () => refreshAuditLog() });
        row.appendChild(cell);
        elements.auditLogTableBody.appendChild(row);
        return;
    }

    if (state.auditLogError) {
        const row = createEl("tr");
        const cell = createEl("td", "px-4 py-4");
        cell.colSpan = 9;
        renderApiErrorContent(cell, state.auditLogError, "Could not refresh the audit log", { onRetry: () => refreshAuditLog() });
        row.appendChild(cell);
        elements.auditLogTableBody.appendChild(row);
    }

    if (!state.auditLog || state.auditLog.length === 0) {
        const row = createEl("tr");
        const cell = createEl("td", "px-4 py-8 text-center text-sm text-slate-500 italic", getAuditLogEmptyMessage());
        cell.colSpan = 9;
        row.appendChild(cell);
        elements.auditLogTableBody.appendChild(row);
        return;
    }

    state.auditLog.forEach((record) => {
        elements.auditLogTableBody.appendChild(createAuditLogRow(record));
    });
}

export async function loadAuditLog(options = {}) {
    const token = ++loadTokens.auditLog;
    const cursor = Object.prototype.hasOwnProperty.call(options, "cursor") ? options.cursor : state.auditLogCursor;
    const resetHistory = options.resetHistory !== false;

    if (resetHistory) {
        state.auditLogCursorStack = [];
        state.auditLog = [];
        state.auditLogNextCursor = null;
    }

    state.auditLogCursor = cursor ?? null;
    state.isLoading.auditLog = true;
    state.auditLogError = null;
    renderAuditLogTable();

    try {
        const data = await apiRequest(adminAuditLogUrl({
            limit: AUDIT_LOG_LIMIT,
            cursor: state.auditLogCursor || undefined,
            collectionIds: getAuditCollectionFilterValues(),
            operations: getAuditOperationFilterValues(),
            accessKeyIds: getAuditAccessKeyFilterValues(),
            statuses: getAuditStatusFilterValues(),
            answers: getAuditAnswerFilterValues(),
            channels: getAuditChannelFilterValues(),
        }));

        if (token !== loadTokens.auditLog) return;
        state.auditLog = Array.isArray(data?.auditLog) ? data.auditLog : [];
        state.auditLogNextCursor = typeof data?.nextCursor === "string" && data.nextCursor ? data.nextCursor : null;
    } catch (error) {
        if (token !== loadTokens.auditLog) return;
        state.auditLogError = normalizeError(error);
    } finally {
        if (token !== loadTokens.auditLog) return;
        state.isLoading.auditLog = false;
        renderAuditLogTable();
    }
}

export async function refreshAuditLog() {
    await loadAuditLog({ cursor: state.auditLogCursor, resetHistory: false });
}

export async function applyAuditLogFilters() {
    await loadAuditLog({ cursor: null, resetHistory: true });
}

export async function clearAuditLogFilters() {
    setAuditCollectionFilterValues([]);
    setAuditOperationFilterValues([]);
    setAuditAccessKeyFilterValues([]);
    setAuditStatusFilterValues([]);
    setAuditAnswerFilterValues([]);
    setAuditChannelFilterValues([]);
    syncAuditLogFilterInputs();
    await loadAuditLog({ cursor: null, resetHistory: true });
}

export async function goToNextAuditLogPage() {
    if (!state.auditLogNextCursor) return;
    state.auditLogCursorStack.push(state.auditLogCursor);
    await loadAuditLog({ cursor: state.auditLogNextCursor, resetHistory: false });
}

export async function goToPreviousAuditLogPage() {
    if (state.auditLogCursorStack.length === 0) return;
    const previousCursor = state.auditLogCursorStack.pop() ?? null;
    await loadAuditLog({ cursor: previousCursor, resetHistory: false });
}

export async function openAuditLogForCollection(collectionId) {
    if (!collectionId) return;
    if (!(await requestCloseInspector())) return;
    setAuditCollectionFilterValues([collectionId]);
    setAuditOperationFilterValues([]);
    setAuditAccessKeyFilterValues([]);
    setAuditStatusFilterValues([]);
    setAuditAnswerFilterValues([]);
    setAuditChannelFilterValues([]);
    state.auditLogCursor = null;
    state.auditLogCursorStack = [];
    syncAuditLogFilterInputs();
    closeAuditPickers();
    switchView("audit");
}
