import { createEl } from "./dom.js";

/**
 * An accessible confirmation dialog (instead of window.confirm): focus moves into it and stays there,
 * Escape or Cancel resolves false, and focus returns to where it was. With `requireText`, the confirm
 * button is enabled only after that exact text is typed (for actions that cannot be undone).
 */
/**
 * `option` ({ label, hint, checked }) adds a checkbox (unticked unless `checked` is true); then the dialog resolves
 * false (cancelled) or { optionChecked }. Without it, it resolves true or false.
 */
export function confirmDialog({ title, message, confirmLabel = "Confirm", cancelLabel = "Cancel", danger = false, requireText = null, option = null }) {
    return new Promise((resolve) => {
        const previousFocus = document.activeElement;
        const overlay = createEl("div", "fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4");
        const dialog = createEl("div", "w-full max-w-md rounded-xl bg-white p-6 shadow-2xl");
        dialog.setAttribute("role", "alertdialog");
        dialog.setAttribute("aria-modal", "true");
        const titleId = `dialog-title-${Date.now()}`;
        const messageId = `${titleId}-message`;
        dialog.setAttribute("aria-labelledby", titleId);
        dialog.setAttribute("aria-describedby", messageId);

        const heading = createEl("h2", "text-lg font-semibold text-slate-900", title);
        heading.id = titleId;
        const body = createEl("p", "mt-2 text-sm text-slate-600", message);
        body.id = messageId;
        dialog.append(heading, body);

        let input = null;
        if (requireText) {
            const label = createEl("label", "mt-4 block text-sm text-slate-700");
            label.append(createEl("span", "", "Type "), createEl("strong", "font-semibold", requireText), createEl("span", "", " to confirm."));
            input = createEl("input", "mt-2 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none");
            input.type = "text";
            input.autocomplete = "off";
            label.appendChild(input);
            dialog.appendChild(label);
        }

        let optionInput = null;
        if (option) {
            const label = createEl("label", "mt-4 flex items-start gap-2 text-sm text-slate-700");
            optionInput = createEl("input", "mt-0.5");
            optionInput.type = "checkbox";
            optionInput.checked = option.checked === true;
            const text = createEl("span", "");
            text.appendChild(createEl("span", "font-medium", option.label));
            if (option.hint) text.appendChild(createEl("span", "block text-xs text-slate-500", option.hint));
            label.append(optionInput, text);
            dialog.appendChild(label);
        }

        const actions = createEl("div", "mt-6 flex justify-end gap-3");
        const cancel = createEl("button", "rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50", cancelLabel);
        cancel.type = "button";
        const confirm = createEl("button", `rounded-lg px-4 py-2 text-sm font-semibold text-white shadow-sm disabled:cursor-not-allowed disabled:opacity-50 ${danger ? "bg-rose-600 hover:bg-rose-700" : "bg-indigo-600 hover:bg-indigo-700"}`, confirmLabel);
        confirm.type = "button";
        confirm.disabled = Boolean(requireText);
        actions.append(cancel, confirm);
        dialog.appendChild(actions);
        overlay.appendChild(dialog);

        const close = (result) => {
            document.removeEventListener("keydown", onKeyDown, true);
            overlay.remove();
            if (previousFocus instanceof HTMLElement) previousFocus.focus();
            resolve(result && optionInput ? { optionChecked: optionInput.checked } : result);
        };
        const focusables = () => [...dialog.querySelectorAll("button, input")].filter((element) => !element.disabled);
        const onKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                close(false);
            } else if (event.key === "Tab") {
                const items = focusables();
                const first = items[0];
                const last = items[items.length - 1];
                if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            } else if (event.key === "Enter" && document.activeElement === input && !confirm.disabled) {
                event.preventDefault();
                close(true);
            }
        };

        input?.addEventListener("input", () => {
            confirm.disabled = input.value.trim() !== requireText;
        });
        cancel.addEventListener("click", () => close(false));
        confirm.addEventListener("click", () => close(true));
        overlay.addEventListener("click", (event) => {
            if (event.target === overlay) close(false);
        });
        document.addEventListener("keydown", onKeyDown, true);
        document.body.appendChild(overlay);
        (input ?? cancel).focus();
    });
}

/**
 * An accessible information dialog with content built by the caller (DOM nodes): same overlay, focus handling and
 * Escape / backdrop / close button as the others; resolves when closed.
 */
export function contentDialog({ title, content, closeLabel = "Close" }) {
    return new Promise((resolve) => {
        const previousFocus = document.activeElement;
        const overlay = createEl("div", "fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4");
        const dialog = createEl("div", "max-h-full w-full max-w-2xl overflow-y-auto rounded-xl bg-white p-6 shadow-2xl");
        dialog.setAttribute("role", "dialog");
        dialog.setAttribute("aria-modal", "true");
        const titleId = `content-dialog-${Date.now()}`;
        dialog.setAttribute("aria-labelledby", titleId);
        const heading = createEl("h2", "text-lg font-semibold text-slate-900", title);
        heading.id = titleId;
        dialog.append(heading, content);

        const actions = createEl("div", "mt-6 flex justify-end gap-3");
        const closeButton = createEl("button", "rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50", closeLabel);
        closeButton.type = "button";
        actions.appendChild(closeButton);
        dialog.appendChild(actions);
        overlay.appendChild(dialog);

        const close = () => {
            document.removeEventListener("keydown", onKeyDown, true);
            overlay.remove();
            if (previousFocus instanceof HTMLElement) previousFocus.focus();
            resolve();
        };
        const onKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                close();
            } else if (event.key === "Tab") {
                const items = [...dialog.querySelectorAll("a[href], button")].filter((element) => !element.disabled);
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
        closeButton.addEventListener("click", close);
        overlay.addEventListener("click", (event) => {
            if (event.target === overlay) close();
        });
        document.addEventListener("keydown", onKeyDown, true);
        document.body.appendChild(overlay);
        closeButton.focus();
    });
}

/**
 * An accessible form dialog: fields ({ name, label, type, autocomplete }) with labels, focus kept inside, Escape or
 * Cancel resolves false, Submit resolves { [name]: value }. `validate(values)` may return a message that keeps it open.
 */
export function formDialog({ title, message = "", fields, confirmLabel = "Save", cancelLabel = "Cancel", validate = null }) {
    return new Promise((resolve) => {
        const previousFocus = document.activeElement;
        const overlay = createEl("div", "fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4");
        const form = createEl("form", "w-full max-w-md rounded-xl bg-white p-6 shadow-2xl");
        form.setAttribute("role", "dialog");
        form.setAttribute("aria-modal", "true");
        const titleId = `form-dialog-${Date.now()}`;
        form.setAttribute("aria-labelledby", titleId);
        const heading = createEl("h2", "text-lg font-semibold text-slate-900", title);
        heading.id = titleId;
        form.appendChild(heading);
        if (message) form.appendChild(createEl("p", "mt-2 text-sm text-slate-600", message));

        const inputs = fields.map((field) => {
            const label = createEl("label", "mt-4 block text-sm text-slate-700");
            label.appendChild(createEl("span", "mb-1 block text-xs font-semibold uppercase tracking-wider text-slate-500", field.label));
            const input = createEl("input", "w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none");
            input.type = field.type || "text";
            input.name = field.name;
            input.autocomplete = field.autocomplete || "off";
            label.appendChild(input);
            form.appendChild(label);
            return input;
        });
        const error = createEl("p", "mt-3 hidden rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700");
        error.setAttribute("role", "alert");
        form.appendChild(error);

        const actions = createEl("div", "mt-6 flex justify-end gap-3");
        const cancel = createEl("button", "rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50", cancelLabel);
        cancel.type = "button";
        const submit = createEl("button", "rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-indigo-700", confirmLabel);
        submit.type = "submit";
        actions.append(cancel, submit);
        form.appendChild(actions);
        overlay.appendChild(form);

        const close = (result) => {
            document.removeEventListener("keydown", onKeyDown, true);
            overlay.remove();
            if (previousFocus instanceof HTMLElement) previousFocus.focus();
            resolve(result);
        };
        const onKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                close(false);
            } else if (event.key === "Tab") {
                const items = [...inputs, cancel, submit];
                if (event.shiftKey && document.activeElement === items[0]) {
                    event.preventDefault();
                    items[items.length - 1].focus();
                } else if (!event.shiftKey && document.activeElement === items[items.length - 1]) {
                    event.preventDefault();
                    items[0].focus();
                }
            }
        };
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            const values = Object.fromEntries(inputs.map((input) => [input.name, input.value]));
            const problem = validate ? validate(values) : null;
            if (problem) {
                error.textContent = problem;
                error.classList.remove("hidden");
                return;
            }
            close(values);
        });
        cancel.addEventListener("click", () => close(false));
        overlay.addEventListener("click", (event) => {
            if (event.target === overlay) close(false);
        });
        document.addEventListener("keydown", onKeyDown, true);
        document.body.appendChild(overlay);
        inputs[0]?.focus();
    });
}
