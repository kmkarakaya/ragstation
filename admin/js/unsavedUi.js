import { createEl, showToast } from "./dom.js";
import { createFormTracker, discardAll, runGuard, saveAll } from "./unsaved.js";

/**
 * What the user sees while a form holds values that differ from what was loaded (the rules: admin/js/unsaved.js):
 *
 * - a bar fixed to the bottom of the screen — "Unsaved changes" with Discard and Save — wherever they scrolled;
 * - a dot on every field that changed and on the menu item or the tab that holds the form;
 * - a question before any navigation leaves the form ("Save and continue", "Discard and continue",
 *   "Stay on this page"), and the browser's own prompt when the tab is closed or reloaded.
 *
 * A form registers with registerForm() when its fields are filled — after the values arrived, or it would look
 * dirty at once — and leaves with disposeForm() or disposeScope() when it is closed, drawn again or the session
 * ends. While nothing is dirty the panel shows nothing of this.
 */

const DOT_CLASS = "unsaved-dot";

/** Every form registered now, by id: { spec, tracker, markers, dot, root, onInput }. */
const forms = new Map();

let bar = null;
let barWhere = null;
let beforeUnloadOn = false;

// ---- Drawing ----

function ensureBar() {
    if (bar) return bar;
    bar = createEl("div", "fixed inset-x-0 bottom-0 z-[55] hidden border-t border-amber-300 bg-amber-50 shadow-lg");
    bar.id = "unsavedBar";
    const row = createEl("div", "flex flex-wrap items-center justify-end gap-3 px-6 py-3");
    const text = createEl("p", "mr-auto inline-flex items-center gap-2 text-sm font-bold text-amber-800");
    text.setAttribute("role", "status");
    const dot = createEl("span", "h-2 w-2 shrink-0 rounded-full bg-amber-500");
    dot.setAttribute("aria-hidden", "true");
    barWhere = createEl("span", "font-normal");
    text.append(dot, createEl("span", "", "Unsaved changes"), barWhere);
    const discard = createEl("button", "rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50", "Discard");
    discard.id = "unsavedDiscard";
    discard.type = "button";
    const save = createEl("button", "rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-xs hover:bg-indigo-700", "Save");
    save.id = "unsavedSave";
    save.type = "button";
    discard.addEventListener("click", () => {
        discardAll(dirtyForms());
        sync();
    });
    save.addEventListener("click", () => {
        void saveDirtyForms();
    });
    row.append(text, discard, save);
    bar.appendChild(row);
    document.body.appendChild(bar);
    return bar;
}

/** The element a changed field's dot goes into: its label when there is one, else the field's own row. */
function markerHost(field) {
    if (!field) return null;
    const label = (field.id ? document.querySelector(`label[for="${field.id}"]`) : null) || field.closest?.("label") || null;
    return label || field.parentElement || field;
}

/** The menu item or the tab a form's dot goes into (from the form's `dot`: { view } or { tab }). */
function dotTarget(spec) {
    const dot = typeof spec.dot === "function" ? spec.dot() : spec.dot;
    if (!dot) return null;
    if (dot.view) return document.querySelector(`.nav-item[data-view="${dot.view}"]`);
    if (dot.tab) return document.querySelector(`.tab-btn[data-tab="${dot.tab}"]`);
    return null;
}

function clearMarkers(entry) {
    for (const node of entry.markers.values()) node.remove();
    entry.markers.clear();
}

/** A dot on every field that differs now, and none on a field that is back to its loaded value. */
function drawMarkers(dirtyIds) {
    for (const [id, entry] of forms) {
        const keys = dirtyIds.has(id) ? entry.tracker.changed() : [];
        for (const [key, node] of [...entry.markers]) {
            if (keys.includes(key)) continue;
            node.remove();
            entry.markers.delete(key);
        }
        if (keys.length === 0) continue;
        const fields = (typeof entry.spec.fields === "function" ? entry.spec.fields() : entry.spec.fields) || {};
        for (const key of keys) {
            if (entry.markers.has(key)) continue;
            const host = markerHost(fields[key]);
            if (!host) continue;
            const node = createEl("span", DOT_CLASS);
            node.setAttribute("aria-hidden", "true");
            node.title = "Changed";
            host.appendChild(node);
            entry.markers.set(key, node);
        }
    }
}

/** A dot on the menu item or the tab of every dirty form, and none where nothing is dirty. */
function drawDots(dirtyIds) {
    for (const [id, entry] of forms) {
        if (!dirtyIds.has(id)) {
            entry.dot?.remove();
            entry.dot = null;
            continue;
        }
        const target = dotTarget(entry.spec);
        if (!target) continue;
        entry.dot?.remove();
        const node = createEl("span", `${DOT_CLASS} ${DOT_CLASS}--menu`);
        node.title = "Unsaved changes";
        target.appendChild(node);
        entry.dot = node;
    }
}

function drawBar(dirty) {
    if (!bar) return;
    bar.classList.toggle("hidden", dirty.length === 0);
    // The scrolling areas make room for the bar, so it hides nothing at the bottom of a long form.
    document.body.classList.toggle("has-unsaved-bar", dirty.length > 0);
    if (dirty.length === 0) return;
    barWhere.textContent = dirty.length === 1 ? "" : `in ${dirty.length} places`;
}

/** Closing or reloading the tab: the browser's own prompt (it shows no text of ours). */
function drawBeforeUnload(dirty) {
    const on = dirty.length > 0;
    if (on === beforeUnloadOn) return;
    beforeUnloadOn = on;
    if (on) window.addEventListener("beforeunload", onBeforeUnload);
    else window.removeEventListener("beforeunload", onBeforeUnload);
}

function onBeforeUnload(event) {
    event.preventDefault();
    event.returnValue = "";
}

/** Brings bar, markers, dots and the beforeunload prompt in line with what the forms hold now. */
export function sync() {
    ensureBar();
    const dirty = dirtyForms();
    const dirtyIds = new Set(dirty.map((form) => form.id));
    drawMarkers(dirtyIds);
    drawDots(dirtyIds);
    drawBar(dirty);
    drawBeforeUnload(dirty);
}

// ---- The question ----

/** "Save and continue", "Discard and continue" or "Stay on this page": the panel's own dialog, like the others. */
function leaveDialog(dirty) {
    return new Promise((resolve) => {
        const previousFocus = document.activeElement;
        const overlay = createEl("div", "fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4");
        // Wide enough for the three answers to sit on one line; on a narrow screen they wrap.
        const dialog = createEl("div", "w-full max-w-xl rounded-xl bg-white p-6 shadow-2xl");
        dialog.setAttribute("role", "alertdialog");
        dialog.setAttribute("aria-modal", "true");
        const titleId = `unsaved-dialog-title-${Date.now()}`;
        const messageId = `${titleId}-message`;
        dialog.setAttribute("aria-labelledby", titleId);
        dialog.setAttribute("aria-describedby", messageId);

        const heading = createEl("h2", "text-lg font-semibold text-slate-900", "Unsaved changes");
        heading.id = titleId;
        const names = dirty.map((form) => form.name);
        const body = createEl("p", "mt-2 text-sm text-slate-600",
            names.length === 1
                ? `What you changed has not been saved. Stay, save it, or throw it away and go on?`
                : `What you changed in ${names.join(", ")} has not been saved. Stay, save it, or throw it away and go on?`);
        body.id = messageId;
        dialog.append(heading, body);

        const actions = createEl("div", "mt-6 flex flex-wrap justify-end gap-3");
        const stay = createEl("button", "rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50", "Stay on this page");
        const discard = createEl("button", "rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-rose-700 hover:bg-rose-50", "Discard and continue");
        const save = createEl("button", "rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-xs hover:bg-indigo-700", "Save and continue");
        stay.type = "button";
        discard.type = "button";
        save.type = "button";
        actions.append(stay, discard, save);
        dialog.appendChild(actions);
        overlay.appendChild(dialog);

        const close = (choice) => {
            document.removeEventListener("keydown", onKeyDown, true);
            overlay.remove();
            if (previousFocus instanceof HTMLElement) previousFocus.focus();
            resolve(choice);
        };
        const onKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                close("stay");
            } else if (event.key === "Tab") {
                const items = [stay, discard, save];
                const first = items[0];
                const last = items[items.length - 1];
                if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            }
        };
        stay.addEventListener("click", () => close("stay"));
        discard.addEventListener("click", () => close("discard"));
        save.addEventListener("click", () => close("save"));
        overlay.addEventListener("click", (event) => {
            if (event.target === overlay) close("stay");
        });
        document.addEventListener("keydown", onKeyDown, true);
        document.body.appendChild(overlay);
        stay.focus();
    });
}

// ---- What the views call ----

/** The forms registered now, in the order they registered. */
export function trackedForms() {
    return [...forms.values()].map((entry) => entry.tracker);
}

/** The dirty forms registered now. */
export function dirtyForms() {
    return trackedForms().filter((form) => form.isDirty());
}

export function hasUnsavedChanges() {
    return dirtyForms().length > 0;
}

/**
 * Registers one form. `spec` is what admin/js/unsaved.js needs (id, name, read, restore, save, baseline) and
 * `root` (the element whose input and change events redraw the bar and the markers), `fields` (the element of each
 * key, for the field dots), `dot` (the menu item or the tab, { view } or { tab }) and `scope` (what a view
 * disposes at once: "inspector", "view" or "session"). Registering the same id again replaces the form.
 */
export function registerForm(spec) {
    disposeForm(spec.id);
    const entry = { spec, tracker: null, markers: new Map(), dot: null, root: null, onInput: null };
    entry.tracker = createFormTracker({
        id: spec.id,
        name: spec.name,
        read: spec.read,
        restore: spec.restore,
        save: spec.save,
        baseline: spec.baseline,
    });
    forms.set(spec.id, entry);
    if (spec.root?.addEventListener) {
        entry.root = spec.root;
        entry.onInput = () => sync();
        spec.root.addEventListener("input", entry.onInput);
        spec.root.addEventListener("change", entry.onInput);
    }
    sync();
    return entry.tracker;
}

/** Forgets one form: its listeners, its field dots and the menu or tab dot. */
export function disposeForm(id) {
    const entry = forms.get(id);
    if (!entry) return;
    forms.delete(id);
    entry.tracker.dispose();
    if (entry.root && entry.onInput) {
        entry.root.removeEventListener("input", entry.onInput);
        entry.root.removeEventListener("change", entry.onInput);
    }
    clearMarkers(entry);
    entry.dot?.remove();
    sync();
}

/** Forgets every form of one scope ("inspector", "view", "session"); "*" forgets all of them (sign-out). */
export function disposeScope(scope) {
    for (const [id, entry] of [...forms]) {
        if (scope === "*" || entry.spec.scope === scope) disposeForm(id);
    }
}

/**
 * A form a save never reached has no error of its own to show: another save closed or redrew the view it lives
 * in. Say which ones were left behind, or the person reads the quiet as "all saved".
 */
function reportUnsaved(result) {
    if (!result || result.lost.length === 0) return;
    showToast(`Not saved: ${result.lost.join(", ")}. Another save closed the place ${result.lost.length === 1 ? "it was" : "they were"} in.`, "error", { durationMs: 12000 });
}

/** Saves what is dirty; false when one save did not go through (the form shows why). */
export async function saveDirtyForms() {
    const result = await saveAll(trackedForms());
    reportUnsaved(result);
    sync();
    return result.saved;
}

/**
 * Saves one form through its tracking, the way the bar's Save does: a form's own Save button and the bar must
 * take the same path, or the two drift apart — one takes the saved values as the baseline and the other leaves
 * the old ones, and the bar, the markers and the question stay on screen after a save that went through.
 */
export async function saveTrackedForm(id) {
    const tracker = forms.get(id)?.tracker;
    if (!tracker) return false;
    const saved = await tracker.save();
    sync();
    return saved;
}

/**
 * What leaving does to the forms that hold unsaved changes: "Save and continue" saves them all and reports
 * "failed" when one refuses (the user stays and sees that form's error), "Discard and continue" puts the loaded
 * values back, "Stay on this page" does nothing. Returns "done", "stay" or "failed".
 */
export function leaveUnsavedChanges() {
    return runGuard({
        forms: trackedForms(),
        decide: leaveDialog,
        report: reportUnsaved,
        proceed: async () => {
            sync();
        },
    });
}

/**
 * Runs `action` unless leaving would lose a change. With unsaved changes it asks first (leaveUnsavedChanges) and
 * only then does what the user asked for. Returns what leaveUnsavedChanges returned.
 */
export async function guardNavigation(action) {
    const outcome = await leaveUnsavedChanges();
    if (outcome !== "done") return outcome;
    await action();
    sync();
    return outcome;
}