import { adminCollectionDefaultsUrl, adminMutationRequest, adminSettingsUrl, apiRequest } from "../api.js";
import { canAdminAction } from "../auth.js";
import { clearNode, createButton, createEl, formatDateTime, setButtonLoading, showErrorToast, showToast } from "../dom.js";
import { elements, state } from "../state.js";
import { loadConfigDefaults, loadModelDiscovery } from "./editor.js";
import { createInstallationsCard, loadInstallations, renderSettingsCard as renderInstallationsCard } from "./installations.js";

// Settings: the server's settings (GET/PUT /v1/admin/settings). Every label, description, limit, default and option
// comes from the API; a saved value applies at once. Only the machine (port, Chroma address, folders, CPU threads)
// is set in .env. The defaults for new collections (vector database, embedding model) have their own API
// (GET/PUT /v1/admin/collection-defaults), first set by the setup wizard.

const CARD = "rounded-lg border border-slate-200 bg-white p-6 shadow-sm";
const CARD_TITLE = "text-sm font-bold uppercase text-slate-500";
const INPUT = "w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none disabled:bg-slate-50 disabled:text-slate-500";

export function emptySettingsState() {
    return { loaded: false, loading: false, data: null, error: null, saving: false };
}

/** The current values by key ({} until loaded), for the views that use them (load hints, access keys). */
export function settingValues() {
    const values = {};
    (state.settings.data?.groups || []).forEach((group) => group.settings.forEach((setting) => { values[setting.key] = setting.value; }));
    return values;
}

export async function loadSettings() {
    state.settings.loading = true;
    try {
        const [data] = await Promise.all([apiRequest(adminSettingsUrl()), loadCollectionDefaults(), canAdminAction("manageSettings") ? loadInstallations() : null]);
        state.settings.data = data;
        state.settings.error = null;
        state.settings.loaded = true;
    } catch (error) {
        state.settings.error = error;
    } finally {
        state.settings.loading = false;
        renderSettings();
    }
}

/** GET /v1/admin/collection-defaults; a failure only hides that card. */
async function loadCollectionDefaults() {
    try {
        state.collectionDefaults.data = await apiRequest(adminCollectionDefaultsUrl());
        state.collectionDefaults.error = null;
    } catch (error) {
        state.collectionDefaults.error = error;
    }
}

function embeddingKey(choice) {
    return `${choice.provider}|${choice.serviceId || ""}|${choice.model}`;
}

/** The models a default can be: the built-in ones and every embedding service's (GET /v1/admin/models). */
function embeddingChoices(current) {
    const discovery = state.modelDiscovery || {};
    const choices = (discovery.builtinModels || []).map((model) => ({ provider: "builtin", model, serviceId: null, label: `${model} (built in)` }));
    (discovery.services || []).forEach((service) => (service.models || []).forEach((model) => {
        choices.push({ provider: "openai-compatible", model, serviceId: service.id, label: `${model} (${service.name})` });
    }));
    if (current && !choices.some((choice) => embeddingKey(choice) === embeddingKey(current))) {
        choices.unshift({ ...current, label: `${current.model} (${current.provider === "builtin" ? "built in" : current.serviceId})` });
    }
    return choices;
}

/** A label above a select, joined by for= (never markup from data). */
function selectField(id, labelText, select) {
    const field = createEl("div", "space-y-1");
    const label = createEl("label", "text-sm font-medium text-slate-800", labelText);
    label.htmlFor = id;
    select.id = id;
    field.appendChild(label);
    field.appendChild(select);
    return field;
}

/** Settings card: the vector database, embedding model and reranker new collections get (GET/PUT /v1/admin/collection-defaults). */
function renderCollectionDefaultsCard(canChange) {
    const card = createEl("section", CARD);
    card.appendChild(createEl("h3", `mb-1 ${CARD_TITLE}`, "Defaults for new collections"));
    card.appendChild(createEl("p", "mb-4 text-xs text-slate-500",
        "The vector database, embedding model and reranker a new collection uses when it names none (first chosen in the setup wizard). "
        + "Each collection can still choose another installed database or model; existing collections keep theirs."));
    const data = state.collectionDefaults.data;
    if (!data?.defaults) {
        card.appendChild(createEl("p", "text-sm text-slate-500", state.collectionDefaults.error ? "Could not load the defaults for new collections." : "Loading the defaults..."));
        return card;
    }
    const defaults = data.defaults;
    const form = createEl("form", "grid grid-cols-1 gap-4 md:grid-cols-2");

    const storeSelect = createEl("select", INPUT);
    (Array.isArray(data.vectorStores) ? data.vectorStores : []).forEach((store) => {
        const option = createEl("option", "", `${store.label} (${store.id})`);
        option.value = store.id;
        storeSelect.appendChild(option);
    });
    storeSelect.value = defaults.vectorStoreId;
    storeSelect.disabled = !canChange;
    form.appendChild(selectField("defaultsVectorStore", "Vector database", storeSelect));

    const choices = embeddingChoices(defaults.embedding);
    const modelSelect = createEl("select", INPUT);
    choices.forEach((choice) => {
        const option = createEl("option", "", choice.label);
        option.value = embeddingKey(choice);
        modelSelect.appendChild(option);
    });
    modelSelect.value = embeddingKey(defaults.embedding);
    modelSelect.disabled = !canChange;
    form.appendChild(selectField("defaultsEmbeddingModel", "Embedding model", modelSelect));

    const rerankSelect = createEl("select", INPUT);
    const rerankers = (state.modelDiscovery?.rerankModels || []).map((model) => model.id);
    if (defaults.rerankModel && !rerankers.includes(defaults.rerankModel)) rerankers.unshift(defaults.rerankModel);
    ["", ...rerankers].forEach((id) => {
        const option = createEl("option", "", id || "None");
        option.value = id;
        rerankSelect.appendChild(option);
    });
    rerankSelect.value = defaults.rerankModel || "";
    rerankSelect.disabled = !canChange;
    form.appendChild(selectField("defaultsRerankModel", "Reranker", rerankSelect));

    const meta = defaults.source === "stored" && defaults.updatedBy
        ? `Chosen by ${defaults.updatedBy} on ${formatDateTime(defaults.updatedAt)}.`
        : "Not chosen yet: the built-in model and the first installed vector database.";
    form.appendChild(createEl("p", "text-xs text-slate-400 md:col-span-2", meta));

    if (canChange) {
        const actions = createEl("div", "flex justify-end md:col-span-2");
        const save = createEl("button", "rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-indigo-700", "Save defaults");
        save.type = "submit";
        actions.appendChild(save);
        form.appendChild(actions);
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            const choice = choices.find((entry) => embeddingKey(entry) === modelSelect.value);
            if (!choice) return;
            void saveCollectionDefaults(storeSelect.value, choice, rerankSelect.value || null, save);
        });
    }
    card.appendChild(form);
    return card;
}

async function saveCollectionDefaults(vectorStoreId, choice, rerankModel, button) {
    if (state.collectionDefaults.saving) return;
    state.collectionDefaults.saving = true;
    setButtonLoading(button, true, "Saving...");
    try {
        state.collectionDefaults.data = await adminMutationRequest(adminCollectionDefaultsUrl(), {
            method: "PUT",
            body: JSON.stringify({
                vectorStoreId,
                embedding: { provider: choice.provider, model: choice.model, ...(choice.serviceId ? { serviceId: choice.serviceId } : {}) },
                rerankModel,
            }),
        });
        showToast("Saved: new collections use these defaults.", "success");
        renderSettings();
        // The collection form and its model suggestions show the new defaults.
        loadConfigDefaults();
        loadModelDiscovery();
    } catch (error) {
        showErrorToast(error, "Could not save the defaults");
    } finally {
        state.collectionDefaults.saving = false;
        setButtonLoading(button, false, "Save defaults");
    }
}

/** The input of one setting, by the type the API gives. */
function inputFor(setting, disabled) {
    if (setting.type === "boolean") {
        const input = createEl("input", "h-4 w-4");
        input.type = "checkbox";
        input.checked = setting.value === true;
        input.disabled = disabled;
        return input;
    }
    if (setting.type === "choice") {
        const select = createEl("select", INPUT);
        (setting.options || []).forEach((option) => {
            const item = createEl("option", "", option);
            item.value = option;
            select.appendChild(item);
        });
        select.value = setting.value;
        select.disabled = disabled;
        return select;
    }
    const input = createEl("input", INPUT);
    if (setting.type === "integer" || setting.type === "number") {
        input.type = "number";
        input.step = setting.type === "integer" ? "1" : "any";
        if (setting.min !== undefined) input.min = String(setting.min);
        if (setting.max !== undefined) input.max = String(setting.max);
    } else {
        input.type = "text";
    }
    input.value = setting.value === null || setting.value === undefined ? "" : String(setting.value);
    if (setting.optional) input.placeholder = "Empty: the default";
    input.disabled = disabled;
    return input;
}

/** The value an input holds, in the setting's type; null for an empty optional field. */
function valueOf(setting, input) {
    if (setting.type === "boolean") return input.checked;
    if (setting.type === "choice" || setting.type === "string") return input.value.trim();
    const raw = input.value.trim();
    if (raw === "") return null;
    // Not a number: sent as it is, the server says what is wrong.
    const number = Number(raw);
    return Number.isFinite(number) ? number : raw;
}

function formatDefault(setting) {
    if (setting.default === null) return "empty";
    if (setting.type === "boolean") return setting.default ? "on" : "off";
    if (setting.default === "") return "empty";
    return `${setting.default}${setting.unit ? ` ${setting.unit}` : ""}`;
}

export function renderSettings() {
    const grid = elements.settingsGrid;
    if (!grid) return;
    clearNode(grid);
    const data = state.settings.data;
    if (!data) {
        grid.appendChild(createEl("p", "text-sm text-slate-500", state.settings.error ? "Could not load the settings." : "Loading the settings..."));
        return;
    }
    const canChange = canAdminAction("manageSettings");
    const intro = createEl("p", "text-sm text-slate-600",
        canChange
            ? "Server settings for everyone who uses this server. A saved change applies at once; no restart. Only the machine (port, Chroma address, folders, CPU threads) is set in .env."
            : "Server settings for everyone who uses this server. Only admins change them.");
    grid.appendChild(intro);
    grid.appendChild(renderCollectionDefaultsCard(canChange));
    if (canChange) {
        grid.appendChild(createInstallationsCard());
        renderInstallationsCard();
    }

    const form = createEl("form", "space-y-6");
    const fields = [];
    data.groups.forEach((group) => {
        const card = createEl("section", CARD);
        card.appendChild(createEl("h3", `mb-1 ${CARD_TITLE}`, group.title));
        card.appendChild(createEl("p", "mb-4 text-xs text-slate-500", group.description));
        const list = createEl("div", "space-y-4");
        group.settings.forEach((setting) => {
            const row = createEl("div", "grid grid-cols-1 gap-2 md:grid-cols-3 md:gap-6");
            const text = createEl("div", "md:col-span-2");
            const inputId = `setting-${setting.key}`;
            const label = createEl("label", "text-sm font-medium text-slate-800", setting.label);
            label.htmlFor = inputId;
            text.appendChild(label);
            text.appendChild(createEl("p", "mt-1 text-xs text-slate-500", setting.description));
            const meta = setting.isDefault
                ? `Default (${formatDefault(setting)}).`
                : `Default: ${formatDefault(setting)}.${setting.updatedBy ? ` Changed by ${setting.updatedBy} on ${formatDateTime(setting.updatedAt)}.` : ""}`;
            text.appendChild(createEl("p", "mt-1 text-xs text-slate-400", meta));
            row.appendChild(text);

            const control = createEl("div", "flex items-center gap-2");
            const input = inputFor(setting, !canChange);
            input.id = inputId;
            control.appendChild(input);
            if (setting.unit) control.appendChild(createEl("span", "text-xs text-slate-500 whitespace-nowrap", setting.unit));
            if (canChange && !setting.isDefault) {
                control.appendChild(createButton("Reset", "text-xs font-medium text-indigo-600 hover:text-indigo-800 whitespace-nowrap", () => void saveSettings({ [setting.key]: null }), { title: "Back to the default" }));
            }
            row.appendChild(control);
            list.appendChild(row);
            fields.push({ setting, input });
        });
        card.appendChild(list);
        form.appendChild(card);
    });

    if (canChange) {
        const actions = createEl("div", "flex justify-end");
        const save = createEl("button", "rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-indigo-700", "Save settings");
        save.type = "submit";
        save.id = "btnSettingsSave";
        actions.appendChild(save);
        form.appendChild(actions);
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            // Only what changed is sent; the server checks the whole result.
            const changed = {};
            fields.forEach(({ setting, input }) => {
                const value = valueOf(setting, input);
                if (JSON.stringify(value) !== JSON.stringify(setting.value)) changed[setting.key] = value;
            });
            if (Object.keys(changed).length === 0) {
                showToast("Nothing changed.", "info");
                return;
            }
            void saveSettings(changed, save);
        });
    }
    grid.appendChild(form);
}

async function saveSettings(values, button = null) {
    if (state.settings.saving) return;
    state.settings.saving = true;
    if (button) setButtonLoading(button, true, "Saving...");
    try {
        const data = await adminMutationRequest(adminSettingsUrl(), { method: "PUT", body: JSON.stringify({ values }) });
        state.settings.data = data;
        showToast(`Saved: ${(data.changed || []).length} setting${(data.changed || []).length === 1 ? "" : "s"}. It applies at once.`, "success");
        renderSettings();
    } catch (error) {
        showErrorToast(error, "Could not save the settings");
    } finally {
        state.settings.saving = false;
        if (button) setButtonLoading(button, false, "Save settings");
    }
}
