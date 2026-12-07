// What the setup page and the Settings card install. Pure (no DOM), so tests import it.
// The rule behind it: only what was chosen is downloaded; what is installed already is never asked again.

/** "512 MB" or "3.4 GB". */
export function formatSize(mb) {
    if (!Number.isFinite(mb)) return "";
    return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** The size of a model download in MB (catalog models say downloadMb, the built-in ones approxDownloadMb). */
export function modelSizeMb(model) {
    if (Number.isFinite(model?.downloadMb)) return model.downloadMb;
    return Number.isFinite(model?.approxDownloadMb) ? model.approxDownloadMb : null;
}

export function isOllamaModel(model) {
    return model?.source === "ollama";
}

/** The installer's name of an embedding model's provider: builtin, or ollama. */
export function embeddingInstallProvider(model) {
    return model?.provider === "builtin" ? "builtin" : "ollama";
}

export function isModelInstalled(model) {
    return model?.installed === true || (model?.provider === "builtin" && model.downloaded === true);
}

/**
 * Which documents a reranker is for. One made for another language does not only help less: it puts worse passages
 * first than the search without it, so the page says it plainly.
 */
export function rerankerLanguageNote(model) {
    if (model?.turkish === "focused") return { text: "Only for Turkish documents: with other languages it can make the results worse.", warning: true };
    if (model?.turkish === "no") return { text: `Only for ${model.languages || "English"} documents: with Turkish and other languages it can make the results worse.`, warning: true };
    if (model?.turkish === "supported") return { text: "For documents in many languages, Turkish and English too.", warning: false };
    return null;
}

/** An Ollama model is chosen while the server has no Ollama: the page has to ask where it runs. */
export function needsOllamaQuestion(data, embeddings, chats) {
    if (data?.ollama?.configured) return false;
    return embeddings.some(isOllamaModel) || chats.length > 0;
}

/** The list with a key added or taken away, and its default: kept while it is chosen, else the first one ("" = none). */
export function toggleChoice(chosen, defaultKey, key, checked) {
    const next = checked ? [...new Set([...chosen, key])] : chosen.filter((entry) => entry !== key);
    return { chosen: next, defaultKey: next.includes(defaultKey) ? defaultKey : next[0] || "" };
}

/** The preselected place of an Ollama: this computer when the server reaches it, else Docker. */
export function defaultOllamaWhere(data) {
    return data?.ollama?.hostAvailable ? "host" : "docker";
}

/**
 * The plan of a choice: what is downloaded (with sizes), what is there already, the body of
 * POST /v1/admin/installations and the answers to keep with it (`choices`).
 * `selection`: { stores: ids, defaultStore, embeddings (models of the list), embedding (the default one of them),
 * chats (chat models, none = search only), chat (the one that writes the answers, or null), rerankers (none = no
 * reranking), reranker (the one of new collections, or null), ollamaWhere, createSample }.
 */
export function buildPlan(data, selection) {
    const stores = (data?.vectorStores || []).filter((store) => selection.stores.includes(store.id));
    const downloads = [];
    const present = [];
    const notes = [];
    const body = { vectorStores: [], embeddingModels: [], chatModels: [], rerankModels: [] };
    let containerNeeded = false;

    stores.forEach((store) => {
        if (store.installed) {
            present.push({ kind: "vector-store", label: store.label || store.id });
            return;
        }
        body.vectorStores.push(store.id);
        if (store.container) containerNeeded = true;
        downloads.push({ kind: "vector-store", label: store.label || store.id, mb: Number.isFinite(store.downloadMb) ? store.downloadMb : 0, note: store.container ? "" : "runs inside RAGStation, no container" });
    });

    const { embedding, chat, embeddings, chats } = selection;
    const askOllama = needsOllamaQuestion(data, embeddings, chats);
    if (askOllama) {
        body.ollama = selection.ollamaWhere === "host" ? "host" : "docker";
        if (body.ollama === "docker") {
            containerNeeded = true;
            downloads.push({ kind: "ollama", label: "Ollama in Docker", mb: Number.isFinite(data?.ollama?.imageDownloadMb) ? data.ollama.imageDownloadMb : 0, note: "runs on the CPU" });
        } else {
            notes.push("Ollama on this computer is used as it is: nothing to download for it.");
        }
    } else if (data?.ollama?.configured && (embeddings.some(isOllamaModel) || chats.length > 0)) {
        present.push({ kind: "ollama", label: "Ollama" });
    }

    const labelOf = (model) => (model.label && model.label !== model.model ? model.label : model.model);
    embeddings.forEach((model) => {
        // A model of an embedding service runs elsewhere: nothing to install for it.
        const there = isModelInstalled(model) || model.source === "service";
        if (there) present.push({ kind: "embedding-model", label: labelOf(model) });
        else downloads.push({ kind: "embedding-model", label: labelOf(model), mb: modelSizeMb(model) ?? 0 });
        // One that is pulled already is sent too while its Ollama is no embedding service yet: the server adds that
        // service, and without it no collection could choose the model (the default's is added with the defaults).
        if (!there || (isOllamaModel(model) && !model.serviceId && model !== embedding)) {
            body.embeddingModels.push({ provider: embeddingInstallProvider(model), model: model.model });
        }
    });
    chats.forEach((model) => {
        if (isModelInstalled(model)) {
            present.push({ kind: "chat-model", label: labelOf(model) });
        } else {
            body.chatModels.push(model.model);
            downloads.push({ kind: "chat-model", label: labelOf(model), mb: modelSizeMb(model) ?? 0 });
        }
    });

    (selection.rerankers || []).forEach((model) => {
        if (isModelInstalled(model)) {
            present.push({ kind: "rerank-model", label: labelOf(model) });
        } else {
            body.rerankModels.push(model.model);
            downloads.push({ kind: "rerank-model", label: labelOf(model), mb: modelSizeMb(model) ?? 0 });
        }
    });

    const choices = {
        vectorStoreId: selection.defaultStore,
        embedding: embedding
            ? {
                provider: embedding.provider === "builtin" ? "builtin" : embedding.serviceId ? embedding.provider : "ollama",
                model: embedding.model,
                ...(embedding.serviceId ? { serviceId: embedding.serviceId } : {}),
            }
            : null,
        chat: chat ? { model: chat.model } : null,
        rerankModel: selection.reranker?.model || null,
        createSample: Boolean(selection.createSample),
    };
    body.choices = choices;
    return {
        downloads,
        present,
        notes,
        totalMb: downloads.reduce((sum, entry) => sum + entry.mb, 0),
        hasWork: downloads.length > 0 || body.embeddingModels.length > 0 || body.ollama === "host",
        containerNeeded,
        body,
        choices,
    };
}

/** The body of POST /v1/admin/setup-wizard from the answers kept with an installation. */
export function setupWizardBody(choices) {
    const embedding = choices.embedding;
    return {
        vectorStoreId: choices.vectorStoreId,
        embedding: embedding.provider === "builtin"
            ? { provider: "builtin", model: embedding.model }
            : embedding.serviceId
                ? { provider: embedding.provider, model: embedding.model, serviceId: embedding.serviceId }
                : { provider: "openai-compatible", model: embedding.model, source: "ollama" },
        chat: choices.chat ? { model: choices.chat.model, source: "ollama" } : null,
        rerankModel: choices.rerankModel || null,
        createSample: Boolean(choices.createSample),
    };
}

/** The same request again from what an installation lists (a reloaded page has no selection, only the items). */
export function bodyFromInstallation(installation, data) {
    const items = installation?.items || [];
    const body = { vectorStores: [], embeddingModels: [], chatModels: [], rerankModels: [] };
    items.forEach((item) => {
        if (item.kind === "vector-store") body.vectorStores.push(item.id.replace(/^store:/, ""));
        if (item.kind === "embedding-model") {
            const [, provider, ...model] = item.id.split(":");
            body.embeddingModels.push({ provider, model: model.join(":") });
        }
        if (item.kind === "chat-model") body.chatModels.push(item.id.replace(/^chat:/, ""));
        if (item.kind === "rerank-model") body.rerankModels.push(item.id.replace(/^rerank:/, ""));
        if (item.kind === "ollama") body.ollama = ["docker", "host"].includes(data?.ollama?.where) ? data.ollama.where : defaultOllamaWhere(data);
    });
    if (installation?.choices) body.choices = installation.choices;
    return body;
}
