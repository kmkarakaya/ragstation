// Which embedding model the setup page preselects and which ones can be chosen. Pure (no DOM), so tests import it.
// The rule behind it: a model nobody selected is never downloaded. "Installed" is the server's word (`installed` in
// GET /v1/admin/setup-wizard): a built-in model whose files are in the model cache, an Ollama model that is pulled.

/** A model's key in the radio list: provider, service and model together. */
export function modelKey(choice) {
    if (!choice?.provider || !choice?.model) return "";
    return `${choice.provider}|${choice.serviceId || ""}|${choice.model}`;
}

/** On the machine already: choosing it downloads nothing. */
export function isInstalled(model) {
    return Boolean(model) && model.installed === true;
}

/**
 * Everything can be chosen except an Ollama model that is not pulled yet (the server refuses it). A built-in model
 * that is not downloaded can: its option says that choosing it downloads it.
 */
export function isSelectable(model) {
    return Boolean(model) && !(model.source === "ollama" && model.installed === false);
}

/** True when no model is on the machine: whatever is chosen has to be downloaded first. */
export function nothingInstalled(models) {
    return !(Array.isArray(models) ? models : []).some(isInstalled);
}

/**
 * The key of the preselected model: the default an admin stored, when it can be chosen; else the first installed
 * model in the server's order (the built-in one, then Ollama's); only when nothing is installed the built-in model,
 * which is then downloaded on its first use.
 */
export function preselectedModelKey(models, defaults) {
    const list = Array.isArray(models) ? models : [];
    const storedKey = defaults?.source === "stored" ? modelKey(defaults.embedding) : "";
    const stored = storedKey ? list.find((model) => isSelectable(model) && modelKey(model) === storedKey) : null;
    return modelKey(stored
        || list.find(isInstalled)
        || list.find((model) => model.provider === "builtin")
        || list.find(isSelectable));
}

/** A chat model of the "Answers" step can be chosen when it is pulled into the server's Ollama. */
export function isChatModelSelectable(model) {
    return Boolean(model?.model) && model.installed === true;
}

/**
 * The preselected option of the "Answers" step: the first installed chat model in the server's order, else ""
 * ("No answers (search only)"). A chat model that is not pulled is never preselected: nothing nobody chose downloads.
 */
export function preselectedChatModel(chatModels) {
    return (Array.isArray(chatModels) ? chatModels : []).find(isChatModelSelectable)?.model || "";
}
