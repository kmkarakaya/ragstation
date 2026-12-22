import { adminChatSystemPromptUrl, apiRequest } from "../api.js";
import { state } from "../state.js";

// ---- Shared by the two system prompt editors: the Chat services card (tenant default) and the collection's
// Chatbot prompt tab. The text, the no-answer signal, the length limit and the built-in prompt all come from
// GET /v1/admin/chat-settings/system-prompt; nothing about them is kept here. ----

export function emptyDefaultPromptState() {
    return { loaded: false, loading: false, data: null, error: null };
}

/** Loads the tenant's default prompt (with signal, limit and built-in text) into state.defaultPrompt. */
export async function loadDefaultPrompt() {
    const prompt = state.defaultPrompt;
    prompt.loading = true;
    try {
        prompt.data = await apiRequest(adminChatSystemPromptUrl());
        prompt.error = null;
        prompt.loaded = true;
    } catch (error) {
        prompt.error = error;
    } finally {
        prompt.loading = false;
    }
    return prompt.data;
}

/** What the server would store: the text trimmed. */
export function promptText(textarea) {
    return textarea.value.trim();
}

/** Whether the text in the editor differs from the saved one (whitespace at the ends does not count). */
export function isPromptDirty(textarea, saved) {
    return Boolean(textarea) && promptText(textarea) !== String(saved ?? "").trim();
}

/** Counter, no-answer warning and unsaved note of one editor, from what is in the textarea now. */
export function syncPromptMeta({ textarea, counter, warning, unsaved, saved }) {
    const info = state.defaultPrompt.data;
    const length = textarea.value.length;
    if (counter) {
        counter.textContent = info?.maxLength ? `${length} / ${info.maxLength}` : `${length}`;
        counter.classList.toggle("text-rose-600", Boolean(info?.maxLength) && length > info.maxLength);
        counter.classList.toggle("text-slate-500", !(info?.maxLength && length > info.maxLength));
    }
    if (info?.maxLength) textarea.maxLength = info.maxLength;
    if (warning) {
        const signal = info?.noAnswerSignal;
        const missing = Boolean(signal) && !textarea.value.includes(signal);
        warning.classList.toggle("hidden", !missing);
        if (missing) {
            warning.textContent = `This prompt does not contain ${signal}. It is accepted, but RAGStation can then not detect when the documents hold no answer, so a reply without support is shown as a normal answer.`;
        }
    }
    if (unsaved) unsaved.classList.toggle("hidden", !isPromptDirty(textarea, saved));
}

/** A badge's text and colour: tone "custom" stands out, "default" is quiet. */
export function setPromptBadge(badge, label, tone) {
    if (!badge) return;
    badge.textContent = label;
    badge.className = `rounded-full px-2 py-0.5 text-xs font-semibold ${tone === "custom" ? "bg-indigo-50 text-indigo-700" : "bg-slate-100 text-slate-600"}`;
}
