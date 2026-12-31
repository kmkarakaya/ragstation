import { adminMutationRequest, adminSettingsUrl, apiRequest } from "../api.js";
import { canAdminAction } from "../auth.js";
import { clearNode, createButton, createEl, formatDateTime, setButtonLoading, showErrorToast, showToast } from "../dom.js";
import { elements, state } from "../state.js";
import { registerForm } from "../unsavedUi.js";

// Settings: the server's settings (GET/PUT /v1/admin/settings). Every label, description, limit, default and option
// comes from the API; a saved value applies at once. Only the machine (port, vector database address, folders, CPU
// threads) is set in .env.

const CARD = "rounded-lg border border-slate-200 bg-white p-6 shadow-xs";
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
        state.settings.data = await apiRequest(adminSettingsUrl());
        state.settings.error = null;
        state.settings.loaded = true;
    } catch (error) {
        state.settings.error = error;
    } finally {
        state.settings.loading = false;
        renderSettings();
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
            // The empty option carries a meaning of its own ("No reranker"), named by the server; an option the
            // user could not read (a service id inside a service + model pair) carries a label of its own.
            const label = option === ""
                ? (setting.emptyOptionLabel || option)
                : (setting.optionLabels?.[option] || option);
            const item = createEl("option", "", label);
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

/** Puts a value back into an input (Discard), in the setting's type. */
function setControlValue(input, setting, value) {
    if (setting.type === "boolean") {
        input.checked = value === true;
        return;
    }
    input.value = value === null || value === undefined ? "" : String(value);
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
            ? "Server settings for everyone who uses this server. A saved change applies at once; no restart. Only the machine (port, vector database address, folders, CPU threads) is set in .env."
            : "Server settings for everyone who uses this server. Only admins change them.");
    grid.appendChild(intro);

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
        const save = createEl("button", "rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-xs hover:bg-indigo-700", "Save settings");
        save.type = "submit";
        save.id = "btnSettingsSave";
        actions.appendChild(save);
        form.appendChild(actions);
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            const changed = changedSettings(fields);
            if (Object.keys(changed).length === 0) {
                showToast("Nothing changed.", "info");
                return;
            }
            void saveSettings(changed, save);
        });
        trackSettingsForm(form, fields);
    }
    grid.appendChild(form);
}

/**
 * The bottom bar, the field dots and the question before leaving, for the settings on screen (admin/js/unsavedUi.js).
 * The baseline is what the inputs hold just after they were drawn, so a form nobody touched is never dirty; the
 * redraw after a save registers the new inputs the same way, which makes the saved values the new baseline.
 */
function trackSettingsForm(form, fields) {
    const read = () => Object.fromEntries(fields.map(({ setting, input }) => [setting.key, valueOf(setting, input)]));
    registerForm({
        id: "server-settings",
        name: "the server settings",
        scope: "session",
        root: form,
        read,
        baseline: read(),
        restore: (values) => fields.forEach(({ setting, input }) => setControlValue(input, setting, values[setting.key])),
        save: async () => {
            const changed = changedSettings(fields);
            return Object.keys(changed).length === 0 ? true : saveSettings(changed);
        },
        dot: { view: "settings" },
        fields: () => Object.fromEntries(fields.map(({ setting, input }) => [setting.key, input])),
    });
}

/** Only what differs from what the server holds is sent; the server checks the whole result. */
function changedSettings(fields) {
    const changed = {};
    fields.forEach(({ setting, input }) => {
        const value = valueOf(setting, input);
        if (JSON.stringify(value) !== JSON.stringify(setting.value)) changed[setting.key] = value;
    });
    return changed;
}

/** True when the save went through, so a guard knows whether to go on. */
async function saveSettings(values, button = null) {
    if (state.settings.saving) return false;
    state.settings.saving = true;
    if (button) setButtonLoading(button, true, "Saving...");
    try {
        const data = await adminMutationRequest(adminSettingsUrl(), { method: "PUT", body: JSON.stringify({ values }) });
        state.settings.data = data;
        showToast(`Saved: ${(data.changed || []).length} setting${(data.changed || []).length === 1 ? "" : "s"}. It applies at once.`, "success");
        renderSettings();
        return true;
    } catch (error) {
        showErrorToast(error, "Could not save the settings");
        return false;
    } finally {
        state.settings.saving = false;
        if (button) setButtonLoading(button, false, "Save settings");
    }
}
