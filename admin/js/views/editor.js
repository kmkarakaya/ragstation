import { adminCollectionUrl, adminCollectionValidateUrl, adminMutationRequest, apiRequest, normalizeError } from "../api.js";
import { canAdminAction } from "../auth.js";
import { comboboxFor } from "../combobox.js";
import { clearNode, createEl, formatValidationFieldLabel, getStatusBadge, setButtonLoading, showErrorToast, showToast } from "../dom.js";
import { API, EDIT_FIELD_IDS, elements, loadTokens, state } from "../state.js";
import { registerForm } from "../unsavedUi.js";
import { describeChatSettings, syncChatSettingsModels } from "./chatSettings.js";
import { loadAdminCollectionDetail, loadCollections, mergeCollectionIntoState } from "./collections.js";
import { closeInspector, openInspector, renderCollectionValidation, renderReadinessData, setCollectionTabsEnabled, setInspectorActionsEnabled, syncSaveButtonAccess } from "./inspector.js";
import { sourceFolderChoiceMissing, syncSourceFields } from "./sourceFolder.js";

export function normalizeModelList(models) {
    return [...new Set(
        (Array.isArray(models) ? models : [])
            .filter((value) => typeof value === "string" && value.trim() !== "")
            .map((value) => value.trim()),
    )];
}

export function emptyModelDiscovery() {
    return {
        loaded: false,
        defaultProvider: "",
        defaultModel: "",
        builtinModels: [],
        /** Those of builtinModels an admin added (Retrieval models); the others come with RAGStation. */
        addedModels: [],
        /** GET /v1/admin/models embeddingServices: [{ id, name, reachable, authOk, models, error }]. */
        services: [],
        /** GET /v1/admin/models chatServices: the same shape, for choosing the chat model. */
        chatServices: [],
        /** GET /v1/admin/models defaultEmbeddingServiceId: what the server picks when none is sent (null: it asks). */
        defaultServiceId: null,
        /** GET /v1/admin/models rerankModels: [{ id, approxDownloadMb, source }], the rerankers a collection can choose. */
        rerankModels: [],
    };
}

/**
 * The embedding service chosen in the editor (openai-compatible only). "Default" (empty value) means the server
 * chooses; its choice comes from GET /v1/admin/models defaultEmbeddingServiceId, so its models can be suggested.
 */
export function selectedEmbeddingServiceEntry() {
    const id = elements.editEmbeddingService?.value || state.modelDiscovery.defaultServiceId || "";
    return state.modelDiscovery.services.find((service) => service.id === id) || null;
}

/** The provider the editor is about to use: the selected one, else the backend default. */
export function selectedEmbeddingProvider() {
    return elements.editEmbeddingProvider?.value || state.modelDiscovery.defaultProvider || "";
}

// Embedding provider and model are chosen per collection; the chat LLM is global (see renderChatLlmStatus).
export function getModelDiscoveryFieldConfig(_kind) {
    const provider = selectedEmbeddingProvider();
    return {
        input: elements.editEmbeddingModel,
        models: provider === "builtin" ? state.modelDiscovery.builtinModels : selectedEmbeddingServiceEntry()?.models || [],
    };
}

/** The model field's suggestions: the models of the chosen provider or service (GET /v1/admin/models). */
export function embeddingModelOptions() {
    return normalizeModelList(getModelDiscoveryFieldConfig("embedding").models);
}

/** Where a retrieval model comes from, shown after its name in the model list (external services: nothing). */
export function embeddingModelHint(model) {
    if (selectedEmbeddingProvider() !== "builtin" || !state.modelDiscovery.builtinModels.includes(model)) return "";
    return state.modelDiscovery.addedModels.includes(model) ? "added in Retrieval models" : "comes with RAGStation";
}

/** Redraws the model field's suggestion list (a combobox) when it is open; its options are embeddingModelOptions(). */
export function syncModelSelect(kind) {
    comboboxFor(getModelDiscoveryFieldConfig(kind).input)?.refresh();
}

/**
 * After the user switches the embedding provider or service: a model the new choice does not offer is cleared
 * (it would only hide the new suggestions and fail at indexing). When the server's own default (GET /v1/admin/models
 * `default`) belongs to the new choice, it is filled in. Nothing changes while the new list is unknown (the service
 * is not reachable or does not list models): the name can still be typed. Never runs when a form is filled from
 * a saved collection.
 */
export function reconcileEmbeddingModelField() {
    const input = elements.editEmbeddingModel;
    const discovery = state.modelDiscovery;
    if (!input || !discovery.loaded) return;
    const chosenProvider = elements.editEmbeddingProvider?.value || "";
    const provider = selectedEmbeddingProvider();
    let models = [];
    let source = "";
    let isServerDefault = false;
    if (provider === "builtin") {
        models = discovery.builtinModels;
        source = "built-in";
        isServerDefault = discovery.defaultProvider === "builtin";
    } else if (provider === "openai-compatible") {
        const service = selectedEmbeddingServiceEntry();
        if (!service || !service.reachable || service.authOk === false) return;
        models = service.models;
        source = service.name;
        isServerDefault = discovery.defaultProvider === "openai-compatible" && service.id === discovery.defaultServiceId;
    }
    if (models.length === 0) return;
    const current = input.value.trim();
    if (current && models.includes(current)) return;
    const serverDefault = isServerDefault && models.includes(discovery.defaultModel) ? discovery.defaultModel : "";
    // "Server default" provider (new collections): an empty model means the server's default model, as before.
    input.value = chosenProvider ? serverDefault : "";
    if (chosenProvider) input.placeholder = source === "built-in" ? "Choose a built-in model" : `Choose a model from ${source}`;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
}

export function syncModelDiscoveryPanel() {
    if (!elements.modelDiscoveryPanel) return;

    const discovery = state.modelDiscovery;
    const provider = selectedEmbeddingProvider();
    syncEmbeddingServiceField();
    const service = selectedEmbeddingServiceEntry();
    const online = provider === "builtin" ? discovery.loaded : Boolean(service?.reachable && service?.authOk !== false);

    if (elements.modelDiscoveryStatus) {
        elements.modelDiscoveryStatus.textContent = discovery.error
            ? "Unavailable"
            : online ? "Available" : provider === "builtin" ? "Loading" : service ? "Offline" : "Not configured";
        elements.modelDiscoveryStatus.className = online
            ? "rounded-full bg-emerald-100 px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-emerald-700"
            : "rounded-full bg-amber-100 px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-amber-700";
    }

    if (elements.modelDiscoverySummary) {
        const defaultText = discovery.defaultProvider
            ? `Default for new collections: ${providerName(discovery.defaultProvider)}, ${discovery.defaultModel}.`
            : "";
        let providerText;
        if (discovery.error) {
            providerText = `Model suggestions could not be loaded (${discovery.error}). You can still type a model name.`;
        } else if (provider === "builtin") {
            const added = discovery.addedModels.length;
            const shipped = discovery.builtinModels.length - added;
            providerText = `Inside RAGStation: ${discovery.builtinModels.length} model${discovery.builtinModels.length === 1 ? "" : "s"}, ${shipped} coming with RAGStation`
                + (added ? `, ${added} added in Retrieval models.` : ". Add others under Retrieval models.");
        } else if (discovery.services.length === 0) {
            providerText = EXTERNAL_EMBEDDING_SETUP_HINT;
        } else if (!service) {
            providerText = "External service: pick an embedding service.";
        } else if (!online) {
            providerText = `${service.name} is not reachable${service.error ? ` (${service.error})` : ""}.`;
        } else {
            providerText = `${service.models.length} model${service.models.length === 1 ? "" : "s"} at ${service.name}. Pick an embedding model (chat models fail at indexing).`;
        }
        elements.modelDiscoverySummary.textContent = `${providerText} ${defaultText}`.trim();
    }

    syncExternalProviderOption();
    syncModelSelect("embedding");
    syncEmbeddingReindexNote();
}

/** Settings that apply only at the next re-index (shown in the note when an existing collection changes them). */
const REINDEX_FIELDS = ["sourceFolder", "chunkSize", "chunkOverlap", "distanceMetric", "embeddingProvider", "embeddingServiceId", "embeddingModel", "ocr", "ocrLanguages"];

/** Editing an existing collection: once a setting that applies at the next re-index changes, say which. */
/** After any change of a field: the re-index note for settings that apply at the next re-index, and "Unsaved changes". */
export function syncEmbeddingReindexNote() {
    syncUnsavedNote();
    const note = elements.embeddingReindexNote;
    if (!note) return;
    const saved = state.editorInitialSnapshot;
    const current = saved ? readEditorValues() : null;
    const changed = saved
        ? REINDEX_FIELDS.filter((key) => current[key] !== saved[key]
            && !(key === "ocrLanguages" && saved.ocr !== true && current.ocr !== true))
        : [];
    if (saved && JSON.stringify(jsonMappingFromEditorValues(current)) !== JSON.stringify(jsonMappingFromEditorValues(saved))) changed.push("jsonMapping");
    note.classList.toggle("hidden", changed.length === 0);
    note.textContent = changed.length === 0
        ? ""
        : `${changed.map(formatValidationFieldLabel).join(", ")}: applies after a re-index; until then searches use the current index.`;
}

// External embedding services are managed in the "Embedding services" view.
export const EXTERNAL_EMBEDDING_SETUP_HINT = "No external embedding service yet. "
    + "Add one under Embedding services in the left menu, then pick it and its model here.";

/** Disable "openai-compatible" while there is no embedding service, unless the collection already uses it. */
export function syncExternalProviderOption() {
    const select = elements.editEmbeddingProvider;
    const option = select?.querySelector('option[value="openai-compatible"]');
    if (!option) return;
    const discovery = state.modelDiscovery;
    const unavailable = discovery.loaded && discovery.services.length === 0 && select.value !== "openai-compatible";
    option.disabled = unavailable;
    option.textContent = unavailable
        ? "External service (add one under Embedding services first)"
        : "External service (OpenAI-compatible API)";
}

/**
 * The service select only shows for openai-compatible. It lists GET /v1/admin/models embeddingServices and keeps
 * a collection's current service selectable even if it is gone (so the editor never changes it silently).
 */
export function syncEmbeddingServiceField(preferredId) {
    const select = elements.editEmbeddingService;
    if (!select) return;
    const show = selectedEmbeddingProvider() === "openai-compatible";
    elements.embeddingServiceField?.classList.toggle("hidden", !show);
    const wanted = preferredId !== undefined ? preferredId : select.value;
    const services = state.modelDiscovery.services;
    clearNode(select);
    // Empty value: send no embeddingServiceId and let the server pick (or ask, when several services exist). Only
    // offered when the server can pick: a new collection, or one switching to openai-compatible. A saved
    // openai-compatible collection keeps its service unless another one is chosen.
    const editingExternal = Boolean(elements.editId?.value) && select.dataset.savedProvider === "openai-compatible";
    if (!editingExternal) {
        const defaultId = state.modelDiscovery.defaultServiceId;
        const defaultName = defaultId ? services.find((service) => service.id === defaultId)?.name || defaultId : "";
        const defaultOption = createEl("option", "", defaultName
            ? `Default (the server chooses: ${defaultName})`
            : services.length > 1 ? "Default (the server asks you to choose one below)" : "Default (the server chooses)");
        defaultOption.value = "";
        select.appendChild(defaultOption);
    }
    services.forEach((service) => {
        const option = createEl("option", "", service.reachable === false ? `${service.name} (not reachable)` : service.name);
        option.value = service.id;
        select.appendChild(option);
    });
    if (wanted && !services.some((service) => service.id === wanted)) {
        const missing = createEl("option", "", `${wanted} (not available)`);
        missing.value = wanted;
        select.appendChild(missing);
    }
    // New collections start on "Default": the server applies its own rule (see defaultEmbeddingServiceId).
    select.value = wanted || (editingExternal ? services[0]?.id || "" : "");
}

/** " via <service name>" for an openai-compatible embedding, "" otherwise. */
export function viaEmbeddingService(id) {
    return id ? ` via ${embeddingServiceName(id)}` : "";
}

export function embeddingServiceName(id) {
    if (!id) return "";
    const known = state.modelDiscovery.services.find((service) => service.id === id)
        || state.embeddingServices.items.find((service) => service.id === id);
    return known?.name || id;
}

/** The chat LLM that answers Query for this tenant (GET /v1/admin/chat-settings), shown in the collection form. */
export function renderChatLlmStatus() {
    if (!elements.chatLlmStatus) return;
    elements.chatLlmStatus.textContent = state.chatSettings.loaded
        ? describeChatSettings(state.chatSettings.data)
        : state.chatSettings.error ? "Chat LLM status unavailable." : "Loading the chat choice...";
}

export function formatConfigDefault(value) {
    if (value === undefined || value === null || value === "") return "-";
    return String(value);
}

export function setCreateFieldDefault(field, value) {
    const helper = document.querySelector(`[data-default-for="${field}"]`);
    if (helper) helper.textContent = value;
}

/**
 * The empty option of the provider and metric selects means "let the server pick its default" and only
 * exists when creating: name the default ("Server default (built-in)"). A saved collection always has a
 * concrete value, so in edit mode the option is hidden.
 */
export function syncDefaultSelectOptions(isCreateMode, collectionDefaults, modelDefaults) {
    [
        [elements.editEmbeddingProvider, modelDefaults?.embeddingProvider],
        [elements.editDistanceMetric, collectionDefaults?.distanceMetric],
    ].forEach(([select, defaultValue]) => {
        const option = select?.querySelector('option[value=""]');
        if (!option) return;
        option.hidden = !isCreateMode;
        option.disabled = !isCreateMode;
        option.textContent = defaultValue ? `Server default (${defaultValue})` : "Server default";
    });
}

export function syncConfigDefaultsPanel() {
    renderChatLlmStatus();
    if (!elements.configDefaultsPanel) return;

    const isCreateMode = !elements.editId.value;
    elements.configDefaultsPanel.classList.toggle("hidden", !isCreateMode);

    // Edit mode: a saved collection has concrete values, so there is no "default" to show.
    const clearHelpers = (text = "Server default unavailable") => {
        ["distanceMetric", "chunkSize", "chunkOverlap", "retrievalK", "retrievalDistanceThreshold", "embeddingProvider", "embeddingModel"].forEach((field) => {
            setCreateFieldDefault(field, text);
        });
        if (elements.editChunkSize) elements.editChunkSize.placeholder = "";
        if (elements.editChunkOverlap) elements.editChunkOverlap.placeholder = "";
        if (elements.editRetrievalK) elements.editRetrievalK.placeholder = "";
        if (elements.editRetrievalDistanceThreshold) elements.editRetrievalDistanceThreshold.placeholder = "";
        if (elements.editEmbeddingModel) elements.editEmbeddingModel.placeholder = "";
        syncDefaultSelectOptions(isCreateMode, null, null);
    };

    if (!isCreateMode) {
        if (elements.configDefaultsStatus) {
            elements.configDefaultsStatus.textContent = "Hidden";
            elements.configDefaultsStatus.className = "rounded-full bg-slate-200 px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-slate-600";
        }
        if (elements.configDefaultsSummary) {
            elements.configDefaultsSummary.textContent = "";
        }
        clearHelpers("");
        return;
    }

    const collectionDefaults = state.configDefaults.collectionDefaults;
    const modelDefaults = state.configDefaults.modelDefaults;

    if (!state.configDefaults.loaded) {
        if (elements.configDefaultsStatus) {
            elements.configDefaultsStatus.textContent = "Loading";
            elements.configDefaultsStatus.className = "rounded-full bg-slate-200 px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-slate-600";
        }
        if (elements.configDefaultsSummary) {
            elements.configDefaultsSummary.textContent = "Loading the server defaults...";
        }
        clearHelpers("Loading server default...");
        return;
    }

    if (!collectionDefaults || !modelDefaults) {
        if (elements.configDefaultsStatus) {
            elements.configDefaultsStatus.textContent = "Unavailable";
            elements.configDefaultsStatus.className = "rounded-full bg-amber-100 px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-amber-700";
        }
        if (elements.configDefaultsSummary) {
            elements.configDefaultsSummary.textContent = "The server defaults could not be loaded right now.";
        }
        clearHelpers();
        return;
    }

    // A service + model default reads as "<model> via <service>"; an in-server one as the model alone.
    const embeddingSummary = modelDefaults.embeddingServiceName
        ? `${formatConfigDefault(modelDefaults.embeddingModel)} via ${modelDefaults.embeddingServiceName}`
        : `${formatConfigDefault(modelDefaults.embeddingProvider)} / ${formatConfigDefault(modelDefaults.embeddingModel)}`;
    const summaryParts = [
        `Distance metric: ${formatConfigDefault(collectionDefaults.distanceMetric)}`,
        `Chunk size/overlap: ${formatConfigDefault(collectionDefaults.chunkSize)}/${formatConfigDefault(collectionDefaults.chunkOverlap)}`,
        `Retrieval K: ${formatConfigDefault(collectionDefaults.retrievalK)}`,
        `Threshold: ${formatConfigDefault(collectionDefaults.retrievalDistanceThreshold)}`,
        `JSON text/id fields: ${formatConfigDefault(collectionDefaults.jsonMapping?.textField)} / ${formatConfigDefault(collectionDefaults.jsonMapping?.idField)}`,
        `Embedding: ${embeddingSummary}`,
    ];

    // A default whose target is gone refuses every creation relying on it — the warning belongs here, before the attempt.
    const missingNotes = [
        modelDefaults.embeddingDefaultMissing ? `Embedding default missing: ${modelDefaults.embeddingDefaultMissing}` : "",
        modelDefaults.rerankDefaultMissing ? `Reranker default missing: ${modelDefaults.rerankDefaultMissing}` : "",
    ].filter(Boolean);

    if (elements.configDefaultsStatus) {
        elements.configDefaultsStatus.textContent = missingNotes.length ? "Missing default" : "Loaded";
        elements.configDefaultsStatus.className = missingNotes.length
            ? "rounded-full bg-amber-100 px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-amber-700"
            : "rounded-full bg-emerald-100 px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-emerald-700";
    }
    if (elements.configDefaultsSummary) {
        elements.configDefaultsSummary.textContent = missingNotes.length
            ? `${missingNotes.join(" — ")}. Change it under Settings → New collections, or choose this collection's own. | ${summaryParts.join(" | ")}`
            : summaryParts.join(" | ");
    }

    setCreateFieldDefault("distanceMetric", `Server default: ${formatConfigDefault(collectionDefaults.distanceMetric)}`);
    setCreateFieldDefault("chunkSize", `Server default: ${formatConfigDefault(collectionDefaults.chunkSize)}`);
    setCreateFieldDefault("chunkOverlap", `Server default: ${formatConfigDefault(collectionDefaults.chunkOverlap)}`);
    setCreateFieldDefault("retrievalK", `Server default: ${formatConfigDefault(collectionDefaults.retrievalK)}`);
    setCreateFieldDefault("retrievalDistanceThreshold", `Server default: ${formatConfigDefault(collectionDefaults.retrievalDistanceThreshold)}`);
    setCreateFieldDefault("embeddingProvider", "Leave it on the server default unless this collection needs another provider.");
    setCreateFieldDefault("embeddingModel", modelDefaults.embeddingDefaultMissing
        ? `Server default missing — choose this collection's own model`
        : `Server default: ${formatConfigDefault(modelDefaults.embeddingModel)}`);

    if (elements.editChunkSize) elements.editChunkSize.placeholder = String(formatConfigDefault(collectionDefaults.chunkSize));
    if (elements.editChunkOverlap) elements.editChunkOverlap.placeholder = String(formatConfigDefault(collectionDefaults.chunkOverlap));
    if (elements.editRetrievalK) elements.editRetrievalK.placeholder = String(formatConfigDefault(collectionDefaults.retrievalK));
    if (elements.editRetrievalDistanceThreshold) elements.editRetrievalDistanceThreshold.placeholder = String(formatConfigDefault(collectionDefaults.retrievalDistanceThreshold));
    if (elements.editEmbeddingModel) elements.editEmbeddingModel.placeholder = formatConfigDefault(modelDefaults.embeddingModel);

    syncDefaultSelectOptions(isCreateMode, collectionDefaults, modelDefaults);
}

export async function loadConfigDefaults() {
    const token = ++loadTokens.configDefaults;
    try {
        const data = await apiRequest(`${API.admin}/config/defaults`);
        if (token !== loadTokens.configDefaults) return;
        state.configDefaults = {
            loaded: true,
            collectionDefaults: {
                distanceMetric: typeof data?.collectionDefaults?.distanceMetric === "string" ? data.collectionDefaults.distanceMetric : "",
                chunkSize: Number.isFinite(data?.collectionDefaults?.chunkSize) ? data.collectionDefaults.chunkSize : "",
                chunkOverlap: Number.isFinite(data?.collectionDefaults?.chunkOverlap) ? data.collectionDefaults.chunkOverlap : "",
                retrievalK: Number.isFinite(data?.collectionDefaults?.retrievalK) ? data.collectionDefaults.retrievalK : "",
                retrievalDistanceThreshold: Number.isFinite(data?.collectionDefaults?.retrievalDistanceThreshold) ? data.collectionDefaults.retrievalDistanceThreshold : "",
                hybridSearch: data?.collectionDefaults?.hybridSearch === true,
                neighbourPassages: data?.collectionDefaults?.neighbourPassages === true,
                ocr: data?.collectionDefaults?.ocr === true,
                ocrLanguages: Array.isArray(data?.collectionDefaults?.ocrLanguages) ? data.collectionDefaults.ocrLanguages : [],
                jsonMapping: data?.collectionDefaults?.jsonMapping && typeof data.collectionDefaults.jsonMapping === "object"
                    ? data.collectionDefaults.jsonMapping
                    : null,
            },
            modelDefaults: {
                embeddingProvider: typeof data?.modelDefaults?.embeddingProvider === "string" ? data.modelDefaults.embeddingProvider : "",
                embeddingModel: typeof data?.modelDefaults?.embeddingModel === "string" ? data.modelDefaults.embeddingModel : "",
                embeddingServiceId: typeof data?.modelDefaults?.embeddingServiceId === "string" ? data.modelDefaults.embeddingServiceId : "",
                embeddingServiceName: typeof data?.modelDefaults?.embeddingServiceName === "string" ? data.modelDefaults.embeddingServiceName : "",
                embeddingDefaultMissing: typeof data?.modelDefaults?.embeddingDefaultMissing === "string" ? data.modelDefaults.embeddingDefaultMissing : "",
                rerankModel: typeof data?.modelDefaults?.rerankModel === "string" ? data.modelDefaults.rerankModel : "",
                rerankDefaultMissing: typeof data?.modelDefaults?.rerankDefaultMissing === "string" ? data.modelDefaults.rerankDefaultMissing : "",
            },
        };
    } catch (_error) {
        if (token !== loadTokens.configDefaults) return;
        state.configDefaults = {
            loaded: true,
            collectionDefaults: null,
            modelDefaults: null,
        };
    }

    if (token === loadTokens.configDefaults) {
        syncHybridCreateDefault();
        syncNeighbourCreateDefault();
        syncOcrCreateDefault();
        syncJsonCreateDefault();
        syncConfigDefaultsPanel();
        forgetCreateDefaults();
        renderChatLlmStatus();
    }
}

/** The tracking of the collection form while it is on screen (admin/js/unsavedUi.js). */
let editorTracker = null;

/** Whether a create-only box is still on what the server suggested (the person did not touch it). */
function createFieldUntouched(key) {
    return document.getElementById(EDIT_FIELD_IDS[key])?.dataset.touched !== "1";
}

/** The server defaults fill a new collection's boxes when they arrive; those are not the person's changes. */
function forgetCreateDefaults() {
    if (!editorTracker || elements.editId?.value) return;
    const baseline = { ...editorTracker.baseline() };
    const current = editorTracker.read();
    ["hybridSearch", "neighbourPassages", "ocr", "ocrLanguages", "jsonTextField", "jsonIdField", "jsonMetadataMode", "jsonMetadataFields"].forEach((key) => {
        if (createFieldUntouched(key)) baseline[key] = current[key];
    });
    editorTracker.setBaseline(baseline);
}

/**
 * The collection form joins the panel's unsaved-changes tracking: the baseline is the snapshot taken when the form
 * was filled (the saved collection, or the empty form of a new one), Save is the form's own Save button, and
 * Discard fills the form again from what was loaded.
 */
function trackEditorForm(baseline) {
    editorTracker = registerForm({
        id: "collection-settings",
        name: elements.editId?.value ? `the settings of ${elements.inspectorTitle?.textContent || elements.editId.value}` : "a new collection",
        scope: "inspector",
        root: elements.colEditForm,
        read: readEditorValues,
        baseline,
        restore: () => {
            if (elements.editId.value) setupEditorTab(state.selectedCollection);
            else clearEditorForm();
        },
        save: () => saveCollection(),
        dot: { tab: "editor" },
        fields: () => Object.fromEntries(Object.entries(EDIT_FIELD_IDS).map(([key, id]) => [key, document.getElementById(id)])),
    });
}

export async function loadModelDiscovery() {
    const token = ++loadTokens.modelDiscovery;
    try {
        const data = await apiRequest(`${API.admin}/models`);
        if (token !== loadTokens.modelDiscovery) return;
        state.modelDiscovery = {
            loaded: true,
            defaultProvider: typeof data?.default?.provider === "string" ? data.default.provider : "",
            defaultModel: typeof data?.default?.model === "string" ? data.default.model : "",
            builtinModels: normalizeModelList(data?.providers?.builtin?.models),
            addedModels: normalizeModelList(data?.providers?.builtin?.addedModels),
            services: normalizeServiceModels(data?.embeddingServices),
            chatServices: normalizeServiceModels(data?.chatServices),
            defaultServiceId: typeof data?.defaultEmbeddingServiceId === "string" ? data.defaultEmbeddingServiceId : null,
            rerankModels: (Array.isArray(data?.rerankModels) ? data.rerankModels : []).filter((model) => typeof model?.id === "string"),
        };
    } catch (error) {
        if (token !== loadTokens.modelDiscovery) return;
        state.modelDiscovery = { ...emptyModelDiscovery(), error: normalizeError(error).message };
    }

    if (token === loadTokens.modelDiscovery) {
        syncModelDiscoveryPanel();
        syncChatSettingsModels();
        syncRerankOptions();
        // The status line names the model's size and source, which come with the list.
        const open = state.selectedCollection;
        if (open && elements.editId?.value === open.id) renderRerankStatus(open);
    }
}

export function normalizeServiceModels(list) {
    return (Array.isArray(list) ? list : [])
        .filter((service) => typeof service?.id === "string")
        .map((service) => ({
            id: service.id,
            name: typeof service.name === "string" ? service.name : service.id,
            reachable: service.reachable === true,
            authOk: service.authOk !== false,
            models: normalizeModelList(service.models),
            error: typeof service.error === "string" ? service.error : "",
        }));
}

export function clearEditorForm() {
    Object.values(EDIT_FIELD_IDS).forEach((id) => {
        const element = document.getElementById(id);
        if (element && element.type !== "checkbox") {
            element.value = "";
            delete element.dataset.value;
        }
    });
    elements.editId.value = "";
    syncRerankFields(null);
    syncHybridFields(null);
    syncNeighbourFields(null);
    syncMmrFields(null);
    syncOcrFields(null);
    syncJsonFields(null);
    syncSourceFields(null);

    syncModelDiscoveryPanel();
    syncConfigDefaultsPanel();
    syncUnsavedNote();
    trackEditorForm(readEditorValues());
}

const RERANK_STATE_LABELS = {
    not_downloaded: "Not downloaded",
    downloading: "Downloading",
    loading: "Loading",
    ready: "Available",
    failed: "Unavailable",
};

function rerankModelLabel(model) {
    const from = model.source === "added" ? "added in Retrieval models" : "comes with RAGStation";
    return Number.isFinite(model.approxDownloadMb) ? `${model.id} (${from}, ~${model.approxDownloadMb} MB)` : `${model.id} (${from})`;
}

function findRerankModel(id) {
    return state.modelDiscovery.rerankModels.find((model) => model.id === id);
}

/**
 * Options and limits of the reranking fields: the models from GET /v1/admin/models (rerankModels, loaded again each
 * time the editor opens, so a model added under Retrieval models shows without a page reload), the limits from
 * server-info (reranking). The panel keeps no list of models.
 */
export function syncRerankOptions() {
    const select = elements.editRerankModel;
    if (!select) return;
    const reranking = state.serverInfo?.reranking;
    // The chosen model (set when the form is filled and on every change); "" = off.
    const current = select.dataset.value ?? select.value ?? "";
    while (select.options.length > 1) select.remove(1);
    // Create mode: the empty choice inherits the server-wide default (the setting, New collections) when there is
    // one, and the first option says so; without a default it stays "no reranker" as before. Edit mode always has
    // a concrete value, so the empty choice keeps meaning off there.
    const first = select.options[0];
    if (first && first.value === "") {
        const serverDefault = state.configDefaults?.modelDefaults?.rerankModel || "";
        const createMode = !elements.editId?.value;
        // A default whose model is gone refuses the creation relying on it; the empty choice says so instead of
        // naming it as if it were usable.
        first.textContent = createMode && serverDefault
            ? (state.configDefaults?.modelDefaults?.rerankDefaultMissing
                ? `Server default missing (${serverDefault})`
                : `Server default (${serverDefault})`)
            : "Off";
    }
    for (const model of state.modelDiscovery.rerankModels) {
        const option = document.createElement("option");
        option.value = model.id;
        option.textContent = rerankModelLabel(model);
        select.appendChild(option);
    }
    // A model this server does not list (any more, or not yet loaded) must still show, so that saving does not silently turn it off.
    if (current && ![...select.options].some((option) => option.value === current)) {
        const option = document.createElement("option");
        option.value = current;
        option.textContent = current;
        select.appendChild(option);
    }
    select.value = current;
    const candidates = elements.editRerankCandidates;
    if (candidates && reranking) {
        if (Number.isFinite(reranking.minCandidates)) candidates.min = String(reranking.minCandidates);
        if (Number.isFinite(reranking.maxCandidates)) candidates.max = String(reranking.maxCandidates);
        candidates.placeholder = Number.isFinite(reranking.defaultCandidates) ? `Default: ${reranking.defaultCandidates}` : "";
    }
}

/** Fills the reranking fields from a collection (null: an empty form) and shows the state of its model. */
export function syncRerankFields(collection) {
    const select = elements.editRerankModel;
    if (!select) return;
    const model = collection?.rerankModel || "";
    select.dataset.value = model;
    select.value = model;
    syncRerankOptions();
    if (elements.editRerankCandidates) elements.editRerankCandidates.value = collection?.rerankCandidates ?? "";
    if (elements.editRerankMinScore) elements.editRerankMinScore.value = collection?.rerankMinScore ?? "";
    renderRerankStatus(collection);
}

/** The limits of the keyword weight come from GET /v1/admin/server-info (hybridSearch); the panel keeps no copy. */
export function syncHybridOptions() {
    const weight = elements.editKeywordWeight;
    const hybrid = state.serverInfo?.hybridSearch;
    if (!weight || !hybrid) return;
    if (Number.isFinite(hybrid.minKeywordWeight)) weight.min = String(hybrid.minKeywordWeight);
    if (Number.isFinite(hybrid.maxKeywordWeight)) weight.max = String(hybrid.maxKeywordWeight);
    weight.placeholder = Number.isFinite(hybrid.defaultKeywordWeight) ? `Default: ${hybrid.defaultKeywordWeight}` : "";
}

/**
 * Fills the hybrid search fields from a collection (null: a new collection, which starts from the server default
 * until the person changes it) and shows whether its index has a keyword index.
 */
export function syncHybridFields(collection) {
    const checkbox = elements.editHybridSearch;
    if (!checkbox) return;
    syncHybridOptions();
    if (collection) {
        checkbox.checked = collection.hybridSearch === true;
        delete checkbox.dataset.touched;
    } else {
        delete checkbox.dataset.touched;
        checkbox.checked = state.configDefaults?.collectionDefaults?.hybridSearch === true;
    }
    if (elements.editKeywordWeight) elements.editKeywordWeight.value = collection?.keywordWeight ?? "";
    renderKeywordIndexStatus(collection);
}

/** A new collection shows the server default until the person touches the box (the defaults may arrive late). */
export function syncHybridCreateDefault() {
    const checkbox = elements.editHybridSearch;
    if (!checkbox || elements.editId?.value || checkbox.dataset.touched === "1") return;
    checkbox.checked = state.configDefaults?.collectionDefaults?.hybridSearch === true;
}

/** The limits of the neighbour window come from GET /v1/admin/server-info (neighbourPassages); the panel keeps no copy. */
export function syncNeighbourOptions() {
    const window = elements.editNeighbourWindow;
    const neighbours = state.serverInfo?.neighbourPassages;
    if (!window || !neighbours) return;
    if (Number.isFinite(neighbours.minWindow)) window.min = String(neighbours.minWindow);
    if (Number.isFinite(neighbours.maxWindow)) window.max = String(neighbours.maxWindow);
    window.placeholder = Number.isFinite(neighbours.defaultWindow) ? `Default: ${neighbours.defaultWindow}` : "";
}

/** Fills the neighbouring passages fields from a collection (null: a new collection, which starts from the server default until the person changes it). */
export function syncNeighbourFields(collection) {
    const checkbox = elements.editNeighbourPassages;
    if (!checkbox) return;
    syncNeighbourOptions();
    if (collection) {
        checkbox.checked = collection.neighbourPassages === true;
        delete checkbox.dataset.touched;
    } else {
        delete checkbox.dataset.touched;
        checkbox.checked = state.configDefaults?.collectionDefaults?.neighbourPassages === true;
    }
    if (elements.editNeighbourWindow) elements.editNeighbourWindow.value = collection?.neighbourWindow ?? "";
}

/** A new collection shows the server default until the person touches the box (the defaults may arrive late). */
export function syncNeighbourCreateDefault() {
    const checkbox = elements.editNeighbourPassages;
    if (!checkbox || elements.editId?.value || checkbox.dataset.touched === "1") return;
    checkbox.checked = state.configDefaults?.collectionDefaults?.neighbourPassages === true;
}

/** The limits of the MMR lambda come from GET /v1/admin/server-info (mmr); the panel keeps no copy. */
export function syncMmrOptions() {
    const lambda = elements.editMmrLambda;
    const mmr = state.serverInfo?.mmr;
    if (!lambda || !mmr) return;
    if (Number.isFinite(mmr.minLambda)) lambda.min = String(mmr.minLambda);
    if (Number.isFinite(mmr.maxLambda)) lambda.max = String(mmr.maxLambda);
    lambda.placeholder = Number.isFinite(mmr.defaultLambda) ? `Default: ${mmr.defaultLambda}` : "";
}

/**
 * Fills the MMR fields from a collection (null: a new collection). There is no server-wide default for the
 * switch itself — a collection that names nothing starts without MMR — so a new collection's box starts
 * unchecked and untouched means exactly that.
 */
export function syncMmrFields(collection) {
    const checkbox = elements.editMmr;
    if (!checkbox) return;
    syncMmrOptions();
    checkbox.checked = collection?.mmr === true;
    if (elements.editMmrLambda) elements.editMmrLambda.value = collection?.mmrLambda ?? "";
}

/** Canonical form of the language input: comma/space separated, lower case, duplicates removed, sorted like the server. */
export function parseOcrLanguageInput(value) {
    return [...new Set(String(value || "").split(/[,\s]+/).map((language) => language.trim().toLowerCase()).filter(Boolean))].sort();
}

export function formatOcrLanguages(languages) {
    return (Array.isArray(languages) ? languages : []).join(", ");
}

/** The supported codes and defaults come from GET /v1/admin/server-info and /config/defaults; the panel keeps no copy. */
export function syncOcrOptions() {
    const input = elements.editOcrLanguages;
    const ocr = state.serverInfo?.ocr;
    if (input && Array.isArray(ocr?.defaultLanguages) && !input.value.trim()) input.placeholder = ocr.defaultLanguages.join(", ");
    if (elements.editOcrLanguageList) {
        elements.editOcrLanguageList.textContent = Array.isArray(ocr?.languages) && ocr.languages.length > 0
            ? ocr.languages.join(", ")
            : "Unavailable";
    }
}

/** Fills the OCR fields from a collection (null: a new collection, which starts from the server defaults). */
export function syncOcrFields(collection) {
    const checkbox = elements.editOcr;
    if (!checkbox) return;
    syncOcrOptions();
    if (collection) {
        checkbox.checked = collection.ocr === true;
        delete checkbox.dataset.touched;
        if (elements.editOcrLanguages) {
            delete elements.editOcrLanguages.dataset.touched;
            elements.editOcrLanguages.value = formatOcrLanguages(collection.ocrLanguages);
        }
    } else {
        delete checkbox.dataset.touched;
        checkbox.checked = state.configDefaults?.collectionDefaults?.ocr === true;
        if (elements.editOcrLanguages) {
            delete elements.editOcrLanguages.dataset.touched;
            elements.editOcrLanguages.value = formatOcrLanguages(state.configDefaults?.collectionDefaults?.ocrLanguages);
        }
    }
}

/** A new collection shows the server defaults until the person changes them (the defaults may arrive late). */
export function syncOcrCreateDefault() {
    const checkbox = elements.editOcr;
    if (!checkbox || elements.editId?.value || checkbox.dataset.touched === "1") return;
    checkbox.checked = state.configDefaults?.collectionDefaults?.ocr === true;
    if (elements.editOcrLanguages && elements.editOcrLanguages.dataset.touched !== "1") {
        elements.editOcrLanguages.value = formatOcrLanguages(state.configDefaults?.collectionDefaults?.ocrLanguages);
    }
}

/** Canonical form of the metadata input: comma-separated paths, duplicates removed and sorted like the server. */
export function parseJsonMetadataInput(value) {
    return [...new Set(String(value || "").split(",").map((field) => field.trim()).filter(Boolean))].sort();
}

export function formatJsonMetadataFields(fields) {
    return (Array.isArray(fields) ? fields.filter((field) => typeof field === "string") : []).join(", ");
}

/** The default mapping from the API: the collection defaults first, server-info as the same server's fallback. */
function defaultJsonMapping() {
    return state.configDefaults?.collectionDefaults?.jsonMapping ?? state.serverInfo?.jsonMapping?.defaultMapping ?? null;
}

function normalizeJsonMappingForForm(mapping) {
    const source = mapping && typeof mapping === "object" ? mapping : {};
    const metadataFields = Array.isArray(source.metadataFields)
        ? source.metadataFields.filter((field) => typeof field === "string")
        : null;
    return {
        textField: typeof source.textField === "string" ? source.textField : "",
        idField: typeof source.idField === "string" ? source.idField : "",
        metadataMode: metadataFields === null ? "all" : metadataFields.length === 0 ? "none" : "custom",
        metadataFields: formatJsonMetadataFields(metadataFields),
    };
}

/** The bounds come from GET /v1/admin/server-info (jsonMapping); the panel keeps no copy. */
export function syncJsonOptions() {
    const facts = state.serverInfo?.jsonMapping;
    const maxPath = Number.isFinite(facts?.maxFieldPathLength) ? facts.maxFieldPathLength : null;
    for (const input of [elements.editJsonTextField, elements.editJsonIdField]) {
        if (input && maxPath !== null) input.maxLength = maxPath;
    }
    if (elements.editJsonMappingLimits) {
        const pathText = maxPath === null ? "Field paths have the server's length limit" : `Each field path may be up to ${maxPath} characters`;
        const countText = Number.isFinite(facts?.maxMetadataFields) ? `; at most ${facts.maxMetadataFields} metadata fields` : "";
        elements.editJsonMappingLimits.textContent = `Comma-separated field paths. ${pathText}${countText}. Arrays inside records are not traversed.`;
    }
    syncJsonMetadataInputState();
}

/** The metadata path box only edits something in "Only the fields below" mode. */
export function syncJsonMetadataInputState() {
    const mode = elements.editJsonMetadataMode?.value || "all";
    const input = elements.editJsonMetadataFields;
    if (!input) return;
    const custom = mode === "custom";
    input.disabled = !custom;
    input.classList.toggle("bg-slate-50", !custom);
    input.classList.toggle("text-slate-500", !custom);
    input.placeholder = custom
        ? "status, severity, author.name"
        : mode === "none"
            ? "No record metadata is kept"
            : "Every primitive top-level field is kept";
}

function fillJsonMappingFields(mapping) {
    const values = normalizeJsonMappingForForm(mapping);
    if (elements.editJsonTextField) {
        delete elements.editJsonTextField.dataset.touched;
        elements.editJsonTextField.value = values.textField;
    }
    if (elements.editJsonIdField) {
        delete elements.editJsonIdField.dataset.touched;
        elements.editJsonIdField.value = values.idField;
    }
    if (elements.editJsonMetadataMode) {
        delete elements.editJsonMetadataMode.dataset.touched;
        elements.editJsonMetadataMode.value = values.metadataMode;
    }
    if (elements.editJsonMetadataFields) {
        delete elements.editJsonMetadataFields.dataset.touched;
        elements.editJsonMetadataFields.value = values.metadataFields;
    }
    syncJsonMetadataInputState();
}

/** Fills the JSON record mapping fields from a collection (null: a new collection, from the server defaults). */
export function syncJsonFields(collection) {
    syncJsonOptions();
    fillJsonMappingFields(collection?.jsonMapping ?? defaultJsonMapping());
}

/** A new collection shows the server defaults until the person changes them (the defaults may arrive late). */
export function syncJsonCreateDefault() {
    if (elements.editId?.value) return;
    const values = normalizeJsonMappingForForm(defaultJsonMapping());
    if (elements.editJsonTextField && elements.editJsonTextField.dataset.touched !== "1") elements.editJsonTextField.value = values.textField;
    if (elements.editJsonIdField && elements.editJsonIdField.dataset.touched !== "1") elements.editJsonIdField.value = values.idField;
    if (elements.editJsonMetadataMode && elements.editJsonMetadataMode.dataset.touched !== "1") elements.editJsonMetadataMode.value = values.metadataMode;
    if (elements.editJsonMetadataFields && elements.editJsonMetadataFields.dataset.touched !== "1") elements.editJsonMetadataFields.value = values.metadataFields;
    syncJsonMetadataInputState();
}

/** The API object the visible mapping fields describe (metadata paths canonicalized, an empty id field = null). */
export function jsonMappingFromEditorValues(values) {
    const metadataMode = values.jsonMetadataMode || "all";
    return {
        textField: values.jsonTextField,
        idField: values.jsonIdField || null,
        metadataFields: metadataMode === "all"
            ? null
            : metadataMode === "none"
                ? []
                : parseJsonMetadataInput(values.jsonMetadataFields),
    };
}

function jsonMappingTouched() {
    return ["jsonTextField", "jsonIdField", "jsonMetadataMode", "jsonMetadataFields"]
        .some((key) => document.getElementById(EDIT_FIELD_IDS[key])?.dataset.touched === "1");
}

/** Same box as the reranker's: what it means on the left, a badge on the right. Only a collection with an index has one. */
function renderKeywordIndexStatus(collection) {
    const box = elements.editKeywordIndexStatus;
    if (!box) return;
    const keywordIndex = collection?.keywordIndex;
    if (keywordIndex !== "ready" && keywordIndex !== "missing") {
        clearNode(box);
        box.classList.add("hidden");
        return;
    }
    const ready = keywordIndex === "ready";
    const tone = ready ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700";
    const text = ready
        ? "Keyword index ready"
        : "Keyword index missing: re-index to build it (incremental, no re-embedding). Until then searches use the search by meaning only.";
    clearNode(box);
    box.classList.remove("hidden");
    box.append(createEl("p", "text-xs text-slate-600", text), createEl("span", `shrink-0 rounded-full px-2 py-1 text-[11px] font-bold uppercase tracking-wider ${tone}`, ready ? "Ready" : "Missing"));
}

/** While the reranker downloads or loads, the status line asks the server again every few seconds. */
const RERANK_STATUS_POLL_MS = 5000;
let rerankStatusTimer = null;

function renderRerankStatus(collection) {
    clearTimeout(rerankStatusTimer);
    rerankStatusTimer = null;
    if (!elements.editRerankStatus) return;
    const modelState = collection?.rerankModelState;
    if (!collection?.rerankModel || !modelState) {
        clearNode(elements.editRerankStatus);
        elements.editRerankStatus.classList.add("hidden");
        return;
    }
    const size = findRerankModel(collection.rerankModel)?.approxDownloadMb;
    const label = RERANK_STATE_LABELS[modelState.state] ?? modelState.state;
    // The same box as the embedding model's: what it means on the left, the "Available" badge on the right.
    const tone = modelState.state === "ready" ? "bg-emerald-100 text-emerald-700"
        : modelState.state === "failed" ? "bg-red-100 text-red-700" : "bg-amber-100 text-amber-700";
    const badge = createEl("span", `shrink-0 rounded-full px-2 py-1 text-[11px] font-bold uppercase tracking-wider ${tone}`, label);
    let text = "";
    if (modelState.state === "ready") {
        const added = findRerankModel(collection.rerankModel)?.source === "added";
        text = `Runs inside RAGStation, ${added ? "added in Retrieval models" : "comes with RAGStation"}. Searches of this collection are reranked.`;
    }
    if (modelState.state === "downloading" && Number.isFinite(size)) text = `~${size} MB. `;
    if (modelState.state === "downloading" || modelState.state === "loading") text += "Searches work in the usual order until it is ready.";
    if (modelState.state === "not_downloaded") text = "It downloads when the collection is saved.";
    if (modelState.state === "failed" && modelState.error) text = modelState.error;
    clearNode(elements.editRerankStatus);
    elements.editRerankStatus.classList.remove("hidden");
    elements.editRerankStatus.append(createEl("p", "text-xs text-slate-600", text), badge);
    if (modelState.state === "downloading" || modelState.state === "loading") {
        rerankStatusTimer = setTimeout(() => void refreshRerankStatus(collection.id, collection.rerankModel), RERANK_STATUS_POLL_MS);
    }
}

async function refreshRerankStatus(collectionId, rerankModel) {
    // Only while the same collection is open and its saved reranker is unchanged.
    const stillOpen = () => state.selectedCollection?.id === collectionId && !elements.inspectorOverlay?.classList.contains("hidden");
    if (!stillOpen()) return;
    try {
        const refreshed = await loadAdminCollectionDetail(collectionId);
        if (!stillOpen() || refreshed.rerankModel !== rerankModel) return;
        state.selectedCollection = { ...state.selectedCollection, rerankModelState: refreshed.rerankModelState };
        if (state.selectedReadiness) renderReadinessData(state.selectedReadiness);
        renderRerankStatus(refreshed);
    } catch {
        // A failed check is retried with the next render; the line keeps its last text.
    }
}

export function fieldValueFromCollection(collection, field) {
    if (!Object.prototype.hasOwnProperty.call(collection, field)) return "";
    return collection[field] ?? "";
}

/** "Unsaved changes" next to Save, while an existing collection's settings differ from the saved ones. */
export function syncUnsavedNote() {
    elements.editUnsavedNote?.classList.toggle("hidden", !(state.editorInitialSnapshot && hasUnsavedCollectionChanges()));
}

export function hasUnsavedCollectionChanges() {
    if (!state.editorInitialSnapshot) return false;
    const current = readEditorValues();
    return Object.keys({ ...state.editorInitialSnapshot, ...current }).some((key) => current[key] !== state.editorInitialSnapshot[key]);
}

export function setupEditorTab(collection) {
    elements.editId.value = collection.id || "";
    elements.editDisplayName.value = fieldValueFromCollection(collection, "displayName");
    elements.editDescription.value = fieldValueFromCollection(collection, "description");
    elements.editDistanceMetric.value = collection.distanceMetric || "";
    elements.editDistanceMetric.dataset.value = collection.distanceMetric || "";
    elements.editChunkSize.value = collection.chunkSize ?? "";
    elements.editChunkOverlap.value = collection.chunkOverlap ?? "";
    elements.editRetrievalK.value = collection.retrievalK ?? "";
    elements.editRetrievalDistanceThreshold.value = collection.retrievalDistanceThreshold ?? "";
    syncRerankFields(collection);
    syncHybridFields(collection);
    syncNeighbourFields(collection);
    syncMmrFields(collection);
    syncOcrFields(collection);
    syncJsonFields(collection);
    syncSourceFields(collection);
    if (elements.editEmbeddingProvider) {
        elements.editEmbeddingProvider.value = collection.embeddingProvider || "";
        elements.editEmbeddingProvider.dataset.value = collection.embeddingProvider || "";
    }
    if (elements.editEmbeddingService) elements.editEmbeddingService.dataset.savedProvider = collection.embeddingProvider || "";
    syncEmbeddingServiceField(collection.embeddingProvider === "openai-compatible" ? collection.embeddingServiceId || "" : "");
    elements.editEmbeddingModel.value = fieldValueFromCollection(collection, "embeddingModel");
    state.editorInitialSnapshot = readEditorValues();
    syncUnsavedNote();
    syncModelDiscoveryPanel();
    syncConfigDefaultsPanel();
    syncSaveButtonAccess();
    trackEditorForm(state.editorInitialSnapshot);
}

export function readTrimmed(id) {
    return document.getElementById(id)?.value.trim() || "";
}

export function readOptionalInteger(id) {
    const value = document.getElementById(id)?.value.trim() || "";
    if (value === "") return undefined;
    const number = Number(value);
    // Not a number: NaN (reported by the form). Whether it must be a whole number is the server's rule.
    return Number.isFinite(number) ? number : NaN;
}

export function readOptionalNumber(id) {
    const value = document.getElementById(id)?.value.trim() || "";
    if (value === "") return undefined;
    const number = Number(value);
    return Number.isFinite(number) ? number : NaN;
}

export function readEditorValues() {
    return {
        displayName: readTrimmed(EDIT_FIELD_IDS.displayName),
        description: readTrimmed(EDIT_FIELD_IDS.description),
        sourceFolder: readTrimmed(EDIT_FIELD_IDS.sourceFolder),
        distanceMetric: readTrimmed(EDIT_FIELD_IDS.distanceMetric),
        chunkSize: readOptionalInteger(EDIT_FIELD_IDS.chunkSize),
        chunkOverlap: readOptionalInteger(EDIT_FIELD_IDS.chunkOverlap),
        retrievalK: readOptionalInteger(EDIT_FIELD_IDS.retrievalK),
        retrievalDistanceThreshold: readOptionalNumber(EDIT_FIELD_IDS.retrievalDistanceThreshold),
        rerankModel: readTrimmed(EDIT_FIELD_IDS.rerankModel),
        rerankCandidates: readOptionalInteger(EDIT_FIELD_IDS.rerankCandidates),
        rerankMinScore: readOptionalNumber(EDIT_FIELD_IDS.rerankMinScore),
        hybridSearch: document.getElementById(EDIT_FIELD_IDS.hybridSearch)?.checked === true,
        keywordWeight: readOptionalNumber(EDIT_FIELD_IDS.keywordWeight),
        neighbourPassages: document.getElementById(EDIT_FIELD_IDS.neighbourPassages)?.checked === true,
        neighbourWindow: readOptionalNumber(EDIT_FIELD_IDS.neighbourWindow),
        mmr: document.getElementById(EDIT_FIELD_IDS.mmr)?.checked === true,
        mmrLambda: readOptionalNumber(EDIT_FIELD_IDS.mmrLambda),
        ocr: document.getElementById(EDIT_FIELD_IDS.ocr)?.checked === true,
        ocrLanguages: parseOcrLanguageInput(document.getElementById(EDIT_FIELD_IDS.ocrLanguages)?.value).join(", "),
        jsonTextField: readTrimmed(EDIT_FIELD_IDS.jsonTextField),
        jsonIdField: readTrimmed(EDIT_FIELD_IDS.jsonIdField),
        jsonMetadataMode: document.getElementById(EDIT_FIELD_IDS.jsonMetadataMode)?.value || "all",
        jsonMetadataFields: (document.getElementById(EDIT_FIELD_IDS.jsonMetadataMode)?.value || "all") === "custom"
            ? parseJsonMetadataInput(document.getElementById(EDIT_FIELD_IDS.jsonMetadataFields)?.value).join(", ")
            : "",
        embeddingProvider: readTrimmed(EDIT_FIELD_IDS.embeddingProvider),
        embeddingServiceId: readTrimmed(EDIT_FIELD_IDS.embeddingServiceId),
        embeddingModel: readTrimmed(EDIT_FIELD_IDS.embeddingModel),
    };
}

/**
 * Only what the panel must know to build the request: a number field that is not a number. Every rule (ranges, overlap < chunk size, allowed metrics...) is the
 * server's: it checks the request (POST /v1/admin/collections/validate) and its issues are shown.
 */
export function validateCollectionForm(mode) {
    const values = readEditorValues();
    const errors = [];
    if (mode === "create" && sourceFolderChoiceMissing()) {
        errors.push("Choose the server folder, or choose Upload documents.");
    }
    for (const field of ["chunkSize", "chunkOverlap", "retrievalK", "retrievalDistanceThreshold", "rerankCandidates", "rerankMinScore", "keywordWeight", "neighbourWindow", "mmrLambda"]) {
        if (Number.isNaN(values[field])) errors.push(`${formatValidationFieldLabel(field)} must be a number.`);
    }
    return errors;
}

export function addIfText(payload, key, value) {
    if (value) payload[key] = value;
}

export function addIfNumber(payload, key, value) {
    if (value !== undefined && Number.isFinite(value)) payload[key] = value;
}

export function buildCollectionPayload(mode) {
    const values = readEditorValues();
    const payload = {};

    if (mode === "create") {
        payload.displayName = values.displayName;
        addIfText(payload, "description", values.description);
        // No sourceFolder = the collection keeps uploaded documents.
        addIfText(payload, "sourceFolder", values.sourceFolder);
        if (values.distanceMetric) payload.distanceMetric = values.distanceMetric;
        addIfNumber(payload, "chunkSize", values.chunkSize);
        addIfNumber(payload, "chunkOverlap", values.chunkOverlap);
        addIfNumber(payload, "retrievalK", values.retrievalK);
        addIfNumber(payload, "retrievalDistanceThreshold", values.retrievalDistanceThreshold);
        addIfText(payload, "rerankModel", values.rerankModel);
        addIfNumber(payload, "rerankCandidates", values.rerankCandidates);
        addIfNumber(payload, "rerankMinScore", values.rerankMinScore);
        // Left untouched, a new collection takes the server default (the setting Hybrid search).
        if (elements.editHybridSearch?.dataset.touched === "1") payload.hybridSearch = values.hybridSearch;
        addIfNumber(payload, "keywordWeight", values.keywordWeight);
        // Same for neighbouring passages: left untouched, the new collection takes the server default.
        if (elements.editNeighbourPassages?.dataset.touched === "1") payload.neighbourPassages = values.neighbourPassages;
        addIfNumber(payload, "neighbourWindow", values.neighbourWindow);
        // MMR has no server-wide default: unchecked is the same as the field never sent, so only a ticked box goes.
        if (values.mmr) payload.mmr = true;
        addIfNumber(payload, "mmrLambda", values.mmrLambda);
        if (elements.editOcr?.dataset.touched === "1") payload.ocr = values.ocr;
        const createOcrLanguages = parseOcrLanguageInput(values.ocrLanguages);
        if (values.ocr && createOcrLanguages.length > 0) payload.ocrLanguages = createOcrLanguages;
        // The mapping is one object on the API: when any of its fields is chosen, send all the visible ones.
        if (jsonMappingTouched()) payload.jsonMapping = jsonMappingFromEditorValues(values);
        addIfText(payload, "embeddingProvider", values.embeddingProvider);
        addIfText(payload, "embeddingModel", values.embeddingModel);
        if (selectedEmbeddingProvider() === "openai-compatible") addIfText(payload, "embeddingServiceId", values.embeddingServiceId);
        return payload;
    }

    const initial = state.editorInitialSnapshot || {};
    if (values.displayName && values.displayName !== initial.displayName) payload.displayName = values.displayName;

    if (values.description !== initial.description) {
        if (values.description) payload.description = values.description;
        else if (initial.description) payload.description = null;
    }

    // Only a folder collection has a folder to change (uploads and a folder are fixed at creation).
    ["sourceFolder", "embeddingProvider", "embeddingModel"].forEach((key) => {
        if (values[key] && values[key] !== initial[key]) payload[key] = values[key];
    });
    if (selectedEmbeddingProvider() === "openai-compatible"
        && values.embeddingServiceId && values.embeddingServiceId !== initial.embeddingServiceId) {
        payload.embeddingServiceId = values.embeddingServiceId;
    }

    if (values.distanceMetric && values.distanceMetric !== initial.distanceMetric) payload.distanceMetric = values.distanceMetric;

    ["chunkSize", "chunkOverlap", "retrievalK", "retrievalDistanceThreshold"].forEach((key) => {
        if (values[key] !== undefined && Number.isFinite(values[key]) && values[key] !== initial[key]) payload[key] = values[key];
    });

    // Reranking can be switched off or reset to its default: an emptied field is sent as null.
    if (values.rerankModel !== (initial.rerankModel ?? "")) payload.rerankModel = values.rerankModel || null;
    ["rerankCandidates", "rerankMinScore"].forEach((key) => {
        if (Number.isNaN(values[key]) || values[key] === initial[key]) return;
        payload[key] = values[key] ?? null;
    });

    // Hybrid search: a changed box is sent as it is; an emptied weight goes back to the default (null).
    if (values.hybridSearch !== initial.hybridSearch) payload.hybridSearch = values.hybridSearch;
    if (!Number.isNaN(values.keywordWeight) && values.keywordWeight !== initial.keywordWeight) payload.keywordWeight = values.keywordWeight ?? null;
    // Neighbouring passages: same; an emptied window goes back to the default (null).
    if (values.neighbourPassages !== initial.neighbourPassages) payload.neighbourPassages = values.neighbourPassages;
    if (!Number.isNaN(values.neighbourWindow) && values.neighbourWindow !== initial.neighbourWindow) payload.neighbourWindow = values.neighbourWindow ?? null;
    // MMR diversity: same; an emptied lambda goes back to the default (null).
    if (values.mmr !== initial.mmr) payload.mmr = values.mmr;
    if (!Number.isNaN(values.mmrLambda) && values.mmrLambda !== initial.mmrLambda) payload.mmrLambda = values.mmrLambda ?? null;

    // OCR and its languages shape the files that need OCR; the next incremental re-index reads those files again.
    if (values.ocr !== initial.ocr) payload.ocr = values.ocr;
    if (values.ocrLanguages !== initial.ocrLanguages) {
        const languages = parseOcrLanguageInput(values.ocrLanguages);
        payload.ocrLanguages = languages.length > 0 ? languages : null;
    }

    // The mapping is replaced as a whole on the API, so any visible difference sends the whole visible object.
    const jsonMapping = jsonMappingFromEditorValues(values);
    if (JSON.stringify(jsonMapping) !== JSON.stringify(jsonMappingFromEditorValues(initial))) payload.jsonMapping = jsonMapping;

    return payload;
}

export function getValidationTitle(mode) {
    return mode === "create" ? "Create validation" : "Update validation";
}

export function hasValidationBlockers(validation) {
    return Array.isArray(validation?.blockers) && validation.blockers.length > 0;
}

export function hasValidationWarnings(validation) {
    return Array.isArray(validation?.warnings) && validation.warnings.length > 0;
}

export function validateCollectionOnServer(mode, collectionId, payload = buildCollectionPayload(mode)) {
    const url = mode === "create" ? adminCollectionValidateUrl() : adminCollectionValidateUrl(collectionId);
    return apiRequest(url, {
        method: "POST",
        body: JSON.stringify(payload),
    });
}

/** True when the collection was saved, so a guard knows whether it may go on. */
export async function saveCollection() {
    const id = elements.editId.value;
    const mode = id ? "update" : "create";
    if (mode === "create" && !canAdminAction("createCollection")) {
        showToast("Your role cannot create collections.", "error");
        return false;
    }
    if (mode === "update" && !canAdminAction("updateCollection")) {
        showToast("Your role cannot change collections.", "error");
        return false;
    }
    const errors = validateCollectionForm(mode);
    if (errors.length > 0) {
        showToast(errors.join(" "), "error", { durationMs: 7000 });
        return false;
    }

    const payload = buildCollectionPayload(mode);
    if (mode === "update" && Object.keys(payload).length === 0) {
        showToast("No changes to save.", "info");
        return true;
    }

    try {
        setButtonLoading(elements.btnSave, true, "Saving...");
        const validation = await validateCollectionOnServer(mode, id, payload);
        if (hasValidationBlockers(validation)) {
            renderCollectionValidation(validation, getValidationTitle(mode));
            showToast("Validation blocked the save.", "error", {
                issues: validation.blockers,
            });
            return false;
        }
        const hasWarnings = hasValidationWarnings(validation);
        const hasImpact = Boolean(validation?.impact?.reindexRequired) ||
            (Array.isArray(validation?.impact?.immediateFields) && validation.impact.immediateFields.length > 0) ||
            (Array.isArray(validation?.impact?.reindexFields) && validation.impact.reindexFields.length > 0);
        const shouldKeepOpen = hasWarnings || hasImpact;
        if (mode === "create") {
            const data = await adminMutationRequest(`${API.admin}/collections`, { method: "POST", body: JSON.stringify(payload) });
            const createdId = data?.collection?.id;
            await loadCollections();
            if (createdId) {
                // Open the new collection on its next step: uploading documents, or indexing its folder.
                await openInspector(createdId, { tab: payload.sourceFolder ? "ready" : "files" });
                if (hasWarnings) renderCollectionValidation(validation, getValidationTitle(mode));
                showToast(payload.sourceFolder
                    ? "Collection created. Re-index it to make its folder searchable."
                    : "Collection created. Add documents here, then re-index.", "success");
                return true;
            }
            showToast("Collection created.", "success");
        } else {
            await adminMutationRequest(adminCollectionUrl(id), { method: "PATCH", body: JSON.stringify(payload) });
            showToast("Collection updated.", "success");
            await loadCollections();
            if (shouldKeepOpen) {
                const refreshed = await loadAdminCollectionDetail(id);
                state.selectedCollection = mergeCollectionIntoState(refreshed);
                elements.inspectorTitle.textContent = refreshed.displayName || refreshed.id;
                clearNode(elements.inspectorStatusBadge);
                elements.inspectorStatusBadge.classList.remove("hidden");
                elements.inspectorStatusBadge.appendChild(getStatusBadge(refreshed.status));
                setInspectorActionsEnabled(true);
                setCollectionTabsEnabled(true);
                setupEditorTab(refreshed);
                renderCollectionValidation(validation, getValidationTitle(mode));
                showToast(validation.impact?.reindexRequired
                    ? "Collection saved. Re-index is required to apply indexed settings."
                    : "Collection saved. Immediate settings are now active. Review warnings if present.", "info");
                return true;
            }
        }
        closeInspector();
        return true;
    } catch (error) {
        showErrorToast(error, "Save failed");
        return false;
    } finally {
        setButtonLoading(elements.btnSave, false);
        syncSaveButtonAccess();
    }
}

/** A provider value from the API in words ("builtin" -> "Inside RAGStation"). */
export function providerName(provider) {
    if (provider === "builtin") return "Inside RAGStation";
    if (provider === "openai-compatible") return "External service";
    return provider || "-";
}
