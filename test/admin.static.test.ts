import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

async function readAdminFile(fileName: string): Promise<string> {
  return fs.readFile(path.resolve(process.cwd(), "admin", fileName), "utf8");
}

/** Every panel script (admin/js/**), joined, so the contract checks see the whole client. */
async function readAdminScripts(): Promise<string> {
  const root = path.resolve(process.cwd(), "admin", "js");
  const entries = await fs.readdir(root, { recursive: true });
  const files = entries.filter((entry) => entry.endsWith(".js")).sort();
  const sources = await Promise.all(files.map((file) => fs.readFile(path.join(root, file), "utf8")));
  return sources.join("\n");
}

describe("admin panel static contract", () => {
  it("uses only the versioned collection endpoints and no unsafe HTML injection", async () => {
    const [html, js] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
    ]);

    assert.ok(!html.includes("/rag/query"));
    assert.ok(!html.includes("/rag/retrieve"));
    assert.ok(!js.includes("/rag/query"));
    assert.ok(!js.includes("/rag/retrieve"));
    assert.ok(js.includes('rag: "/v1/rag"'));
    assert.ok(js.includes('admin: "/v1/admin"'));
    assert.ok(!js.includes(".innerHTML"));
  });

  it("manages documents through the files API in a Documents tab", async () => {
    const [html, js] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
    ]);

    // The panel is a client of the files API, like any other API client.
    assert.ok(html.includes('data-tab="files"'));
    assert.ok(html.includes('id="tab-files"'));
    assert.ok(html.includes('id="filesInput" type="file" multiple'));
    assert.ok(js.includes("`${API.admin}/collections/${id}/files`"));
    assert.ok(js.includes('adminMutationRequest(adminCollectionFilesUrl(collection.id), { method: "POST", body: form })'));
    assert.ok(js.includes('adminMutationRequest(adminCollectionFilesUrl(collection.id, fileName), { method: "DELETE" })'));
    // The removed free-form server path (sourcePath/sourceKind) never comes back; server folders are chosen with the
    // admin-only picker under RAG_SOURCE_FOLDERS_DIR instead.
    assert.ok(html.includes('id="documentsSourceChoice"') || js.includes("documentsSourceChoice"));
    assert.ok(!html.includes('name="sourceKind"'));
    assert.ok(!html.includes('id="editSourcePath"'));
    assert.ok(!html.includes('id="sourcePathField"'));
    assert.ok(!js.includes("sourceKind"));
    assert.ok(!js.includes("getSelectedSourceKind"));
    assert.ok(!js.includes('addIfText(payload, "sourcePath"'));
    // What the session may do comes from the server; the panel keeps no role table.
    assert.ok(js.includes("return state.auth.capabilities.includes(capability);"));
    assert.ok(!js.includes('"cancelJob", "manageDocuments"'));
    // Upload limits and file types come from GET /v1/admin/server-info.
    assert.ok(js.includes("const batchSize = state.serverInfo?.uploads?.maxFilesPerRequest || files.length;"));
    assert.ok(!js.includes("MAX_FILES_PER_UPLOAD"));
    assert.ok(!html.includes('accept=".txt'));
    // The external embedding provider is only selectable once the server has a service configured.
    assert.ok(js.includes("function syncExternalProviderOption()"));
    assert.ok(js.includes("Add one under Embedding services in the left menu"));
  });

  it("offers access keys and the server's generated code in a Use in your app tab", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    const view = await readAdminFile("js/views/useInApp.js");

    assert.ok(html.includes('data-tab="use"'));
    assert.ok(html.includes('id="tab-use" role="tabpanel"'));
    assert.ok(js.includes('use: "use-in-your-app"'), "the tab has its own route");
    assert.ok(js.includes("elements.playgroundTabBtn, elements.useTabBtn, elements.chatbotTabBtn]"), "hidden while a collection is being created");
    // A client of the access keys API and of the snippets API: the code comes from the server, never built here.
    assert.ok(js.includes("`${API.admin}/collections/${encodeURIComponent(id)}/access-keys`"));
    assert.ok(js.includes("`${API.admin}/access-keys/${encodeURIComponent(keyId)}`"));
    assert.ok(js.includes("`${API.admin}/collections/${encodeURIComponent(id)}/snippets`"));
    assert.ok(view.includes('adminMutationRequest(adminAccessKeyUrl(key.id), { method: "DELETE" })'));
    assert.ok(view.includes("elements.useCodeBlock.textContent = snippet?.code"));
    assert.ok(!view.includes("/v1/rag/collections/"), "the panel does not write code samples itself");
    // Only admins manage keys (capability from the server); others get the placeholder version of the code.
    assert.ok(view.includes('canAdminAction("manageAccessKeys")'));
    // The generated chatbot is never run inside the panel (it would run with the admin's session).
    assert.ok(!html.includes("<iframe"));
    assert.ok(!view.includes("srcdoc"));
    assert.ok(js.includes("navigator.clipboard.writeText(text)"));
    // The answer type is chosen in the panel and sent to the server, which writes the code.
    assert.ok(html.includes('id="useCodeMode"'));
    assert.ok(view.includes("adminCollectionSnippetsUrl(collectionId, keyId || undefined, mode || undefined)"));
    assert.ok(view.includes("query.disabled = !data?.queryAvailable;"));
  });

  it("edits the system prompt in the Chatbot tab and the Chat services card through the API", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    const tab = await readAdminFile("js/views/chatbot.js");
    const card = await readAdminFile("js/views/chatSettings.js");

    // The tab sits between "Use in your app" and Settings and has its own route and help topic.
    assert.ok(html.indexOf('data-tab="use"') < html.indexOf('data-tab="chatbot"') && html.indexOf('data-tab="chatbot"') < html.indexOf('data-tab="editor"'));
    assert.ok(html.includes('id="tab-chatbot" role="tabpanel"'));
    assert.ok(js.includes('chatbot: "chatbot"'), "the tab has its own route");
    // A client of the collection PATCH: the text shown is what the server says applies; null goes back to the default.
    assert.ok(tab.includes("effectiveSystemPrompt") && tab.includes("systemPromptSource"));
    assert.ok(tab.includes("{ systemPrompt: null }"));
    assert.ok(tab.includes('canAdminAction("updateCollection")'));
    // The default prompt card reads and writes the tenant default; signal and limit come from the API, not from the panel.
    assert.ok(js.includes("/chat-settings/system-prompt"));
    assert.ok(card.includes('canAdminAction("manageChatServices")') && card.includes('method: "DELETE"'));
    assert.ok(!js.includes("__NO_ANSWER_FROM_CONTEXT__"), "the no-answer signal comes from the API");
  });

  it("manages embedding services through the embedding services API in their own view", async () => {
    const [html, js] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
    ]);

    assert.ok(html.includes('data-view="embedding-services"'));
    assert.ok(html.includes('id="view-embedding-services"'));
    assert.ok(html.includes('id="editEmbeddingService"'));
    assert.ok(html.includes('id="esApiKey" autocomplete="new-password"'));
    // The panel is a client of the API: list, test, create/update/delete with action tokens. Embedding and
    // chat services share the same view code over the same API contract.
    assert.ok(js.includes("const base = `${API.admin}/embedding-services`;"));
    assert.ok(js.includes("url: embeddingServicesUrl,"));
    assert.ok(js.includes('apiRequest(`${view.url()}/test`, { method: "POST", body: JSON.stringify(body) })'));
    assert.ok(js.includes('await adminMutationRequest(id ? view.url(id) : view.url(), {'));
    assert.ok(js.includes('await adminMutationRequest(view.url(service.id), { method: "DELETE" });'));
    // Only admins manage services: the capability comes with the session; the warning comes from the API response.
    assert.ok(js.includes('capability: "manageEmbeddingServices",'));
    // Service presets come from GET /v1/admin/server-info.
    assert.ok(js.includes("findServicePreset("));
    assert.ok(!js.includes("SERVICE_PRESETS"));
    assert.ok(js.includes("services.warnings = Array.isArray(data?.warnings) ? data.warnings : [];"));
    // Collections send the chosen service; the model list comes from that service.
    assert.ok(js.includes('addIfText(payload, "embeddingServiceId", values.embeddingServiceId)'));
    assert.ok(!js.includes("modelDiscovery.external"));
    // The default service is the server's choice: "Default" sends no id; its name comes from the API.
    assert.ok(js.includes("Default (the server chooses: ${defaultName})"));
    assert.ok(js.includes('defaultServiceId: typeof data?.defaultEmbeddingServiceId === "string" ? data.defaultEmbeddingServiceId : null,'));
    assert.ok(!js.includes("services[0]?.id || \"\";"));
  });

  it("shows the one-time setup wizard and the defaults for new collections through their APIs", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    const wizard = await readAdminFile("js/views/setupWizard.js");

    // A page of its own in place of the dashboard, not a dashboard view (no menu entry, no help topic).
    assert.ok(html.includes('id="setupWizardShell"'));
    assert.ok(!html.includes('data-view="setup-wizard"'));
    assert.ok(html.includes('<label for="setupWizardSample"'));
    // Whether it shows and what it offers come from the server; the choice is saved only there, with an action token.
    assert.ok(js.includes("return `${API.admin}/setup-wizard`;"));
    assert.ok(js.includes("return `${API.admin}/collection-defaults`;"));
    assert.ok(wizard.includes('canAdminAction("manageSettings")'));
    assert.ok(wizard.includes("adminMutationRequest(adminSetupWizardUrl(), {"));
    assert.ok(js.includes("return openSetupWizardIfRequired("), "checked whenever the dashboard opens");
    assert.ok(js.includes("adminMutationRequest(adminCollectionDefaultsUrl(), {"), "Settings changes the defaults later");
  });

  it("manages chat services and the tenant's chat choice through the API in their own view", async () => {
    const [html, js] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
    ]);

    assert.ok(html.includes('data-view="chat-services"'));
    assert.ok(html.includes('id="view-chat-services"'));
    assert.ok(html.includes('id="csApiKey" autocomplete="new-password"'));
    assert.ok(html.includes('id="csSettingsService"'));
    assert.ok(html.includes('id="csSettingsModel"'));
    // Chat services use the shared view code; the choice is read, saved and reset only through the API.
    assert.ok(js.includes("const base = `${API.admin}/chat-services`;"));
    assert.ok(js.includes("url: chatServicesUrl,"));
    assert.ok(js.includes('capability: "manageChatServices",'));
    assert.ok(js.includes("return `${API.admin}/chat-settings`;"));
    assert.ok(js.includes('adminMutationRequest(chatSettingsUrl(), { method: "PUT", body: JSON.stringify({ serviceId, model }) })'));
    assert.ok(js.includes('adminMutationRequest(chatSettingsUrl(), { method: "DELETE" })'));
    // Model suggestions come from GET /v1/admin/models chatServices; the collection form shows the choice.
    assert.ok(js.includes("chatServices: normalizeServiceModels(data?.chatServices),"));
    assert.ok(js.includes("describeChatSettings(state.chatSettings.data)"));
  });

  it("loads full editable settings through the admin collection detail endpoint", async () => {
    const js = await readAdminScripts();

    assert.ok(js.includes("function loadAdminCollectionDetail(collectionId)"));
    assert.ok(js.includes("apiRequest(adminCollectionUrl(collectionId))"));
    assert.ok(js.includes("setupEditorTab(merged)"));
    assert.ok(js.includes("mergeCollectionIntoState(detail)"));
  });

  it("includes the admin auth shell, session bootstrap, and protected mutation helpers", async () => {
    const [html, js] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
    ]);

    assert.ok(html.includes('id="authShell"'));
    assert.ok(html.includes('id="authLoginForm"'));
    assert.ok(html.includes('id="authUsername"'));
    assert.ok(html.includes('id="authPassword"'));
    assert.ok(html.includes('id="authLoginButton"'));
    assert.ok(html.includes('id="authLogoutButton"'));
    assert.ok(html.includes('id="authSessionSummary"'));
    assert.ok(html.includes('id="authBadge"'), "the role shows in the header badge");
    assert.ok(html.includes('id="authSessionTenant"'));
    assert.ok(html.includes('id="authSessionExpiry"'));
    assert.ok(js.includes("function adminAuthSessionUrl()"));
    assert.ok(js.includes("function adminAuthLoginUrl()"));
    assert.ok(js.includes("function adminAuthLogoutUrl()"));
    assert.ok(js.includes("async function loadAdminSession()"));
    assert.ok(js.includes("async function loginAdmin(event)"));
    assert.ok(js.includes("async function logoutAdmin()"));
    assert.ok(js.includes("function syncAuthChrome()"));
    assert.ok(js.includes("async function requestAdminActionToken(method, path)"));
    assert.ok(js.includes("async function adminMutationRequest(url, options = {})"));
    assert.ok(js.includes('headers["x-admin-action-token"] = token;'));
  });

  it("shows clearer indexing language on collection cards while keeping reindex actions in the inspector", async () => {
    const [html, js] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
    ]);

    assert.ok(js.includes("function getCollectionCardStatusPresentation(status, indexState = null)"));
    assert.ok(js.includes("function getCollectionCardStatusBadge(status, indexState = null)"));
    assert.ok(js.includes("function getCollectionCardStatusNote(status, indexState = null)"));
    // Card statuses in plain words.
    assert.ok(js.includes('label: "Not indexed yet"'));
    assert.ok(js.includes('label: "Re-index needed"'));
    assert.ok(js.includes("Add documents, then re-index to make it searchable."));
    assert.ok(js.includes("Open it to see the error."));
    assert.ok(js.includes("getCollectionCardStatusBadge(collection.status, collection.indexState)"));
    assert.ok(js.includes("getCollectionCardStatusNote(collection.status, collection.indexState)"));
    assert.ok(html.includes('id="collectionIndexState"'));
    assert.ok(html.includes('id="collectionIndexStateSummary"'));
    assert.ok(html.includes('id="collectionIndexStateContent"'));
    assert.ok(html.includes('id="btnReindex"'));
    assert.ok(html.includes("Re-index collection"));
  });

  it("uses backend validation endpoints before save and re-index actions", async () => {
    const [html, js] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
    ]);

    assert.ok(html.includes('id="configDefaultsPanel"'));
    assert.ok(html.includes('id="configDefaultsSummary"'));
    assert.ok(html.includes('id="configDefaultsStatus"'));
    assert.ok(!html.includes('data-default-for="sourcePath"'));
    assert.ok(html.includes('data-default-for="distanceMetric"'));
    assert.ok(html.includes('data-default-for="embeddingModel"'));
    assert.ok(js.includes('function loadConfigDefaults()'));
    assert.ok(js.includes('function syncConfigDefaultsPanel()'));
    assert.ok(js.includes('`${API.admin}/config/defaults`'));
    assert.ok(!js.includes('elements.editDistanceMetric.value = "l2"'));
    assert.ok(html.includes('id="collectionValidation"'));
    assert.ok(html.includes('id="collectionValidationSummary"'));
    assert.ok(html.includes('id="collectionValidationContent"'));
    assert.ok(html.includes('id="modelDiscoveryPanel"'));
    assert.ok(html.includes('id="modelDiscoverySummary"'));
    assert.ok(html.includes('id="modelDiscoveryStatus"'));
    assert.ok(html.includes('id="editEmbeddingModelList"'));
    // The chat LLM is global and optional: shown read-only, never chosen per collection.
    assert.ok(html.includes('id="chatLlmStatus"'));
    assert.ok(!html.includes('id="chatModelSelect"'));
    assert.ok(!html.includes('id="editChatModel"'));
    assert.ok(!js.includes('addIfText(payload, "chatModel"'));
    assert.ok(js.includes("CHAT_NOT_CONFIGURED"));
    assert.ok(js.includes('function adminCollectionValidateUrl(id)'));
    assert.ok(js.includes('function validateCollectionOnServer(mode, collectionId, payload = buildCollectionPayload(mode))'));
    assert.ok(js.includes('adminCollectionValidateUrl()'));
    assert.ok(js.includes('adminCollectionValidateUrl(collectionId)'));
    assert.ok(js.includes('renderCollectionValidation(validation, getValidationTitle(mode))'));
    assert.ok(js.includes('renderCollectionValidation(validation, "Re-index validation")'));
    assert.ok(js.includes("function renderValidationImpact(parent, impact)"));
    assert.ok(js.includes('async function loadModelDiscovery()'));
    assert.ok(js.includes('function syncModelDiscoveryPanel()'));
    // Model suggestions are the panel's own combobox on the model field, not a separate list.
    assert.ok(js.includes('function syncModelSelect(kind)'));
    assert.ok(js.includes('`${API.admin}/models`'));
    assert.ok(js.includes("Change Impact"));
    assert.ok(js.includes("Re-index required"));
    assert.ok(js.includes("Takes effect immediately"));
    assert.ok(js.includes("function isDependencyBlocker(issue)"));
    assert.ok(js.includes('"A service is not available"'));
    assert.ok(js.includes("function renderCollectionIndexStateBanner()"));
    // The status box shows only when something needs attention; saved vs indexed settings live in Settings.
    assert.ok(js.includes('elements.collectionIndexState.classList.add("hidden");'));
    // Re-index needed lists each changed setting with the value in the index and the saved one.
    assert.ok(js.includes("export function describeIndexedValue(field, value)"));
    assert.ok(!html.includes('id="indexedSettings"'));
    assert.ok(js.includes("collectionIndexState"));
    assert.ok(js.includes("return apiRequest(url, {"));
    assert.ok(!js.includes("return adminMutationRequest(url, {"));
  });

  it("moves a collection to another vector database from its Settings tab", async () => {
    const [html, js, storeMove, editor] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
      readAdminFile(path.join("js", "storeMove.js")),
      readAdminFile(path.join("js", "views", "editor.js")),
    ]);

    // An existing collection always sees where its index is: the select, or the only installed store by name.
    for (const id of ["vectorStoreField", "vectorStoreChoice", "editVectorStore", "vectorStoreChoiceHint", "vectorStoreSingle", "vectorStoreSingleName", "vectorStoreSingleHint"]) {
      assert.ok(html.includes(`id="${id}"`), `admin/index.html has id="${id}"`);
    }
    assert.ok(js.includes("storeFieldMode({ ...shown, storesKnown: Boolean(state.serverInfo) })"));
    // The sentence under the select has one home (storeMove.js); the page's paragraph is filled on every sync.
    assert.ok(html.includes('<p id="vectorStoreChoiceHint" class="mt-1 text-xs text-slate-500"></p>'));
    assert.ok(editor.includes("elements.vectorStoreChoiceHint.textContent = storeChoiceHint(shown);"));
    // Saving another store asks first, after the server's validation, and nothing is saved on Cancel.
    const validated = js.indexOf("const validation = await validateCollectionOnServer(mode, id, payload);");
    const asked = js.indexOf("await collectionStoreMove(payload, validation)");
    const saved = js.indexOf('await adminMutationRequest(adminCollectionUrl(id), { method: "PATCH", body: JSON.stringify(payload) });');
    assert.ok(validated > 0 && validated < asked && asked < saved, "validate, then ask, then PATCH");
    assert.ok(js.includes("if (!answer) return;"));
    // Save is disabled while the validation runs and loses the focus: it is focused again before the dialog opens,
    // so Cancel or Escape puts the focus back on it.
    const planned = editor.indexOf("await collectionStoreMove(payload, validation)");
    const focused = editor.indexOf("setButtonLoading(elements.btnSave, false);\n            elements.btnSave.focus();");
    const opened = editor.indexOf("await confirmDialog({ title: move.title");
    assert.ok(planned > 0 && planned < focused && focused < opened, "Save is enabled and focused, then the dialog opens");
    // "Start now" is ticked by default (the dialog's checkbox is unticked unless asked) and starts the usual re-index
    // right after the PATCH: before the collection is loaded again, so it does not depend on that reload and the card
    // never shows the move as not started in between.
    assert.ok(js.includes("optionInput.checked = option.checked === true;"));
    const patched = editor.indexOf('await adminMutationRequest(adminCollectionUrl(id), { method: "PATCH", body: JSON.stringify(payload) });');
    const started = editor.indexOf('await startCollectionReindex(savedCollection, { mode: "auto", startedMessage: move.startedToast });');
    const reloaded = editor.indexOf("refreshed = await loadAdminCollectionDetail(id);");
    assert.ok(patched > 0 && patched < started && started < reloaded, "PATCH, then start, then reload");
    assert.equal(editor.split("loadAdminCollectionDetail(id)").length - 1, 1, "the save reloads the collection once");
    // A reload that fails after the PATCH is not a failed save: it has its own catch and its own words.
    assert.ok(editor.includes("noteSavedWithoutReload(error, payload, sentValues);"));
    assert.ok(editor.includes("Saved, but the collection could not be loaded again"));
    // What needs new vectors is the server's answer together with the panel's list (the union is in storeMove.js),
    // the validation's warnings say whether the index can be read, and the retention time is the server's setting.
    assert.ok(editor.includes("validation.impact.reindexFields"));
    assert.ok(editor.includes("reindexFields: Array.isArray(validation?.impact?.reindexFields) ? validation.impact.reindexFields : [],"));
    assert.ok(editor.includes("warnings: Array.isArray(validation?.warnings) ? validation.warnings : [],"));
    assert.ok(storeMove.includes("REINDEX_FIELDS.filter((field) => payload?.[field] !== undefined)"));
    assert.ok(!/^const REINDEX_FIELDS/m.test(editor), "one list, in storeMove.js");
    assert.ok(js.includes('item.key === "retiredIndexRetentionMinutes"'));
    // A save after which nothing waits (a pending move taken back) does not say that a re-index is required: the
    // collection as loaded again decides, and only the validation's warnings are shown.
    assert.ok(editor.includes("savedWithoutReindexToast({ impact: validation.impact, collection: refreshed, payload, stores: installedVectorStores() })"));
    assert.ok(editor.includes("renderCollectionValidation({ ...validation, impact: null }, getValidationTitle(mode));"));
    // The decisions and the sentences are in a module without DOM access or imports, so tests load it.
    assert.ok(!/\bdocument\.|\bwindow\.|^import /m.test(storeMove));
    // The status box and the finished message take the job's store from the server.
    assert.ok(js.includes("storeMoveCard({"));
    // The card calls no store "not installed" while the installed stores are not loaded, and is drawn again when they arrive.
    assert.ok(js.includes("storesKnown: Boolean(state.serverInfo),"));
    assert.ok(js.includes("if (state.selectedCollection) renderCollectionIndexStateBanner();"));
    assert.ok(js.includes("job?.targetVectorStoreId"));
    assert.ok(js.includes("movedToast({ job, sourceStoreId: watched.sourceStoreId"));
  });

  it("uses session-derived rag headers and keeps validation requests token-free", async () => {
    const js = await readAdminScripts();

    assert.ok(js.includes("function isRagRequest(url)"));
    assert.ok(js.includes("function getSessionHeadersForRequest(url)"));
    assert.ok(js.includes('"x-tenant-id": state.auth.session.tenantId'));
    assert.ok(js.includes('"x-user-id": state.auth.session.username'));
    assert.ok(js.includes("if (!state.auth.session || !isRagRequest(url))"));
    assert.ok(js.includes('const url = mode === "create" ? adminCollectionValidateUrl() : adminCollectionValidateUrl(collectionId);'));
    assert.ok(js.includes("return apiRequest(url, {"));
    assert.ok(js.includes("await adminMutationRequest(`${API.admin}/collections`, { method: \"POST\", body: JSON.stringify(payload) });"));
    assert.ok(js.includes("await adminMutationRequest(adminCollectionUrl(id), { method: \"PATCH\", body: JSON.stringify(payload) });"));
    assert.ok(js.includes("await adminMutationRequest(`${API.admin}/collections/${collection.id}/reindex`, {"));
  });

  it("keeps admin DOM id references aligned with index.html", async () => {
    const [html, js] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
    ]);

    const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
    const directIds = [...js.matchAll(/document\.getElementById\("([^"]+)"\)/g)].map((match) => match[1]);
    const editFieldBlock = js.match(/const EDIT_FIELD_IDS = \{([\s\S]*?)\};/);
    assert.ok(editFieldBlock, "EDIT_FIELD_IDS should be present");
    const editFieldIds = [...editFieldBlock[1].matchAll(/:\s*"([^"]+)"/g)].map((match) => match[1]);

    for (const id of [...directIds, ...editFieldIds]) {
      assert.ok(htmlIds.has(id), `admin/index.html is missing id="${id}" referenced by admin/js`);
    }
  });

  it("keeps job, readiness and health contracts aligned with backend response shapes", async () => {
    const [html, js] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
    ]);

    assert.ok(js.includes("data?.job"), "Job polling should read the data.job wrapper");
    assert.ok(!js.includes("data.status"), "Job polling should not read bare data.status");
    assert.ok(!js.includes("data.updatedAt"), "Job polling should not read bare data.updatedAt");
    assert.ok(!js.includes("data.chunkCount"), "Job polling should not read bare data.chunkCount");
    assert.ok(!js.includes("data.documentCount"), "Job polling should not read bare data.documentCount");
    // Job progress and counts come from the server (job.progress, indexedFileCount), not from the panel.
    assert.ok(js.includes("?.job?.progress"), "Running job progress should come from GET /jobs/:id progress");
    assert.ok(!js.includes("loadJobProgress"), "The panel should not summarize job events itself");
    assert.ok(!js.includes("/ phaseCount") && !js.includes("fraction"), "The panel should not compute progress percent from steps");
    // The server says when it last reported progress; the panel only formats that time.
    assert.ok(js.includes("progress.updatedAt") && js.includes("Last update"), "The panel should show the server's progress.updatedAt as the last update");
    assert.ok(!js.includes("itemsCompleted") && !js.includes("itemsTotal"), "The panel should not do arithmetic on progress items");
    assert.ok(!js.includes("documentCount"), "Counts shown to people are files (indexedFileCount), not loaded document parts");
    assert.ok(js.includes("indexedFileCount"), "The panel should show the indexed file count");
    assert.ok(!js.includes("completed"), "Admin UI should not expect a completed job status");
    assert.ok(!js.includes("deriveReadinessBlockers"), "Collection readiness blockers should come from backend issues");
    assert.ok(js.includes("readiness.blockers"), "Collection readiness should render backend blockers");
    assert.ok(js.includes("readiness.warnings"), "Collection readiness should render backend warnings");
    assert.ok(js.includes("item.recommendedAction"), "Readiness issue rendering should surface backend recommended actions");
    assert.ok(js.includes("operationalAlerts"), "Health dashboard should render operational alerts from backend");
    assert.ok(js.includes("operations"), "Health dashboard should render aggregate operations summary from backend");
    assert.ok(js.includes("cleanupBacklog"), "Health dashboard should surface cleanup backlog metrics");
    assert.ok(js.includes("Loading system health..."), "Health dashboard should show an initial loading state");
    assert.ok(js.includes("Refreshing system health..."), "Health dashboard should keep the last snapshot visible during refresh");
    assert.ok(js.includes("const hasSnapshot = Boolean(state.selectedReadiness);"), "Readiness refresh should preserve the last known snapshot during refresh");
    assert.ok(js.includes("if (!quiet) setReadinessRefreshNotice(\"Refreshing readiness...\""), "A refresh the user asked for shows a non-blocking notice; background refreshes show none");
    assert.ok(js.includes("if (!quiet || JSON.stringify(readinessResult.value) !== previousReadiness) renderReadinessData"), "Background refreshes redraw readiness only when it changed");
    assert.ok(!js.includes("if (state.isLoading.readiness) return { enabled: false, reason: \"Readiness is loading.\" };"), "Playground capability should not be disabled just because readiness is refreshing");
    assert.ok(!js.includes("strict=true"), "Health dashboard should not use ready?strict=true");
    assert.ok(js.includes("Promise.allSettled"), "Health dashboard should preserve summaries if details fail");
    assert.ok(html.includes('id="physicalCollectionsSection"'));
    assert.ok(html.includes('id="physicalCollectionsSummary"'));
    assert.ok(html.includes('id="physicalCollectionsActions"'));
    assert.ok(html.includes('id="physicalCollectionsList"'));
    assert.ok(js.includes("healthCollections"));
    // One readiness request: GET /ready?details=true holds the whole of the short GET /ready.
    assert.ok(!js.includes("apiRequest(API.ready)"), "The health view should not fetch the short readiness next to the detailed one");
    assert.ok(js.includes("function adminCollectionPhysicalCollectionsUrl(id)"));
    assert.ok(js.includes("data?.physicalCollections"), "Physical collection lifecycle should read the data.physicalCollections wrapper");
    assert.ok(js.includes("Could not load the index versions"));
    // User-facing text names no API paths, environment variables or CLI commands.
    for (const jargon of ["Loading GET /v1/", "npm run onboard", "Physical Collection Lifecycle", "Seeded from", "HNSW Space"]) {
      assert.ok(!js.includes(jargon) && !html.includes(jargon), `no "${jargon}" in the panel`);
    }
    assert.ok(js.includes("View cleanup backlog"));
    assert.ok(html.includes('data-view="audit"'));
    assert.ok(html.includes('id="view-audit"'));
    assert.ok(html.includes('id="auditCollectionPicker"'));
    assert.ok(html.includes('id="auditCollectionToggle"'));
    assert.ok(html.includes('id="auditCollectionSummary"'));
    assert.ok(html.includes('id="auditCollectionPanel"'));
    assert.ok(html.includes('id="auditCollectionSearch"'));
    assert.ok(html.includes('id="auditCollectionAll"'));
    assert.ok(html.includes('id="auditCollectionClear"'));
    assert.ok(html.includes('id="auditCollectionList"'));
    assert.ok(html.includes('id="auditOperationPicker"'));
    assert.ok(html.includes('id="auditOperationToggle"'));
    assert.ok(html.includes('id="auditOperationSummary"'));
    assert.ok(html.includes('id="auditOperationPanel"'));
    assert.ok(html.includes('id="auditOperationSearch"'));
    assert.ok(html.includes('id="auditOperationAll"'));
    assert.ok(html.includes('id="auditOperationClear"'));
    assert.ok(html.includes('id="auditOperationList"'));
    assert.ok(html.includes('id="auditClearFilters"'));
    assert.ok(html.includes('id="auditRefreshList"'));
    assert.ok(html.includes('id="auditPrevPage"'));
    assert.ok(html.includes('id="auditNextPage"'));
    assert.ok(html.includes('id="auditPageInfo"'));
    assert.ok(html.includes('id="auditLogTableBody"'));
    assert.ok(html.includes('id="btnViewHistory"'));
    assert.ok(html.includes("Activity log"));
    assert.ok(!html.includes("View history"), "The button opens the collection's audit log; it is named Activity log");
    assert.match(html, /<button id="btnDeleteCol"[\s\S]*?Delete collection\s*<\/button>/);
    assert.ok(html.includes("Audit log"));
    assert.ok(js.includes("function adminAuditLogUrl(options = {})"));
    assert.ok(js.includes("data?.auditLog"), "Audit log history should read the data.auditLog wrapper");
    assert.ok(js.includes("openAuditLogForCollection"));
    assert.ok(js.includes("btnViewHistory"));
    assert.ok(js.includes('params.append("collectionId", collectionId);'));
    assert.ok(js.includes('params.append("operation", operation);'));
    assert.ok(html.includes("All visible collections"));
    assert.ok(html.includes("All operations"));
    assert.ok(html.includes("Search collections"));
    assert.ok(html.includes("Search operations"));
    assert.ok(!html.includes('placeholder="Optional collectionId"'));
  });

  it("renders audit log and history shortcuts without unsafe html usage", async () => {
    const [html, js] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
    ]);

    assert.ok(html.includes('id="view-audit"'));
    assert.ok(html.includes('id="auditLogTableBody"'));
    assert.ok(js.includes("createAuditLogRow"));
    assert.ok(js.includes("renderAuditLogTable"));
    assert.ok(js.includes("renderAuditFilterControls"));
    assert.ok(js.includes('renderApiErrorContent(cell, state.auditLogError, "Could not load the audit log", { onRetry: () => refreshAuditLog() });'));
    assert.ok(js.includes('renderApiErrorContent(cell, state.auditLogError, "Could not refresh the audit log", { onRetry: () => refreshAuditLog() });'));
    assert.ok(js.includes("function getAuditLogEmptyMessage()"));
    assert.ok(js.includes("No audit log entries have been recorded since this deployment."));
    assert.ok(js.includes("No audit log entries found for the current filters."));
    assert.ok(js.includes("createAuditDetailsBlock"));
    assert.ok(!js.includes(".innerHTML"));
  });

  it("shows who sent each audit row, a summary for searches, and filters by access key and status", async () => {
    const [html, js, auditJs] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
      readAdminFile("js/views/audit.js"),
    ]);

    // The Source column sits after Operation; the table's column count and the rows' colSpan agree.
    assert.match(html, /<th class="px-4 py-4">Operation<\/th>\s*<th class="px-4 py-4">Source<\/th>\s*<th class="px-4 py-4">Status<\/th>/);
    const tableHtml = html.slice(html.indexOf('id="view-audit"'), html.indexOf('id="auditLogTableBody"'));
    assert.equal((tableHtml.match(/<th class="px-4 py-4">/g) ?? []).length, 9);
    assert.equal((auditJs.match(/cell\.colSpan = 9;/g) ?? []).length, 4);
    assert.ok(!auditJs.includes("cell.colSpan = 8;"));
    assert.ok(js.includes("export function formatAuditSource(record)"));
    assert.ok(js.includes('title: "Unknown caller"'));
    assert.ok(js.includes("export function createAuditSummary(record)"));
    assert.ok(js.includes("similar left out"));
    assert.ok(js.includes('"No answer"'));
    // Readable names for the new operations.
    for (const label of ['access_denied: "Refused request"', 'login_succeeded: "Sign-in"', 'login_failed: "Failed sign-in"', 'login_locked: "Sign-in locked"', 'logout: "Sign-out"']) {
      assert.ok(js.includes(label), label);
    }
    // The access key and status filters use the same picker pattern and the new query parameters.
    for (const id of [
      "auditAccessKeyPicker", "auditAccessKeyToggle", "auditAccessKeySummary", "auditAccessKeyPanel", "auditAccessKeySearch",
      "auditAccessKeyAll", "auditAccessKeyClear", "auditAccessKeyList",
      "auditStatusPicker", "auditStatusToggle", "auditStatusSummary", "auditStatusPanel", "auditStatusAll", "auditStatusClear", "auditStatusList",
      "auditAnswerPicker", "auditAnswerToggle", "auditAnswerSummary", "auditAnswerDetail", "auditAnswerPanel", "auditAnswerAll", "auditAnswerClear", "auditAnswerMeta", "auditAnswerList",
    ]) {
      assert.ok(html.includes(`id="${id}"`), id);
    }
    assert.ok(html.includes("All access keys") && html.includes("All statuses") && html.includes("Search access keys"));
    assert.ok(js.includes('apiRequest(`${API.admin}/audit-log/access-keys`)'));
    assert.ok(js.includes("(deleted)"));
    // "All" clears the key selection (no filter); a failed list says so; a selected id the list lacks stays, as "(unknown)".
    assert.ok(js.includes("allValues: () => [],"), "All access keys means no filter");
    assert.ok(js.includes("state.auditAccessKeysError = normalizeError(error);") && js.includes('"Could not load access keys"'));
    assert.ok(js.includes("(unknown)"));
    // The operation badge reads the label and keeps the raw name in the tooltip; header-claimed users are marked.
    assert.ok(js.includes("createBadge(auditOperationLabel(operationName)") && js.includes("operationBadge.title = operationName;"));
    assert.ok(js.includes("details.userFromHeader === true") && js.includes('createBadge("unverified"'));
    assert.ok(js.includes('params.append("accessKeyId", accessKeyId);'));
    assert.ok(js.includes('params.append("status", status);'));
    assert.ok(js.includes("state.auditLogAccessKeyFilter = [];") && js.includes("state.auditLogStatusFilter = [];"));
    // The answer filter: the same picker, one `answered` value at most (none or both is no filter).
    assert.ok(html.includes("All answers") && html.includes("Questions answered or not"));
    for (const name of ["auditAnswerOptions", "normalizeAuditAnswerValues", "getAuditAnswerFilterValues", "setAuditAnswerFilterValues", "renderAuditAnswerPickerList"]) {
      assert.ok(js.includes(`function ${name}(`), name);
    }
    assert.ok(js.includes('datasetKey: "auditAnswer"') && js.includes('attribute: "data-audit-answer"'));
    assert.ok(js.includes("answers: getAuditAnswerFilterValues(),"));
    assert.ok(js.includes('if (answerValues.length === 1) params.set("answered", answerValues[0]);'));
    assert.ok(js.includes("state.auditLogAnswerFilter = [];"));
  });

  it("asks with its own accessible dialog, never window.confirm", async () => {
    const js = await readAdminScripts();
    assert.ok(!/[^.\w]confirm\(/.test(js), "no native confirm() calls");
    assert.ok(js.includes('dialog.setAttribute("aria-modal", "true");'));
    assert.ok(js.includes("requireText: name,"), "deleting a collection asks for its name");
    assert.ok(js.includes("export async function requestCloseInspector()"), "closing with unsaved settings asks first");
  });

  it("is usable with a keyboard and a screen reader", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    assert.ok(html.includes('id="inspectorPanel" role="dialog" aria-modal="true" aria-labelledby="inspectorTitle" inert'));
    assert.ok(js.includes("elements.inspectorPanel.inert = true;"), "a closed inspector leaves the tab order");
    assert.ok(html.includes('role="tablist"') && html.includes('role="tab"') && html.includes('role="tabpanel"'));
    assert.ok(js.includes('button.setAttribute("aria-selected", active ? "true" : "false");'));
    assert.ok(html.includes('<input id="filesInput" type="file" multiple class="sr-only">'), "file upload is reachable with the keyboard");
    assert.ok(html.includes('id="toastContainer" role="status" aria-live="polite"'));
    assert.ok(html.includes('<label for="pgQuestion" class="sr-only">Question</label>'));
    // Every visible field label is tied to its field.
    const labels = [...html.matchAll(/<label class="block[^"]*"(?: for="([^"]+)")?>/g)];
    // (A label with class "block" only wraps its input, which ties them too.)
    assert.ok(labels.length > 0 && labels.every((match) => match[1] || match[0] === '<label class="block">'), "every block label has a for= attribute");
  });

  it("keeps no copies of server rules or lists and links jobs to their details", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    // Collection rules are the server's (POST .../validate); the form only reports fields that are not numbers.
    assert.ok(!js.includes('["l2", "cosine", "ip"]'));
    assert.ok(!js.includes("chunkOverlap must be less than chunkSize."));
    // The dependencies are whatever the server reports.
    assert.ok(!js.includes('["registry", "chroma", "embedding", "chat"]'));
    // A job's steps come from its events; the address names the job and the status filter.
    assert.ok(js.includes("`${API.admin}/jobs/${encodeURIComponent(jobId)}/events`"));
    assert.ok(js.includes('if (parts[0] === "jobs") return { view: "jobs", jobId: parts[1] || null, status: query.get("status") || "all" };'));
    assert.ok(html.includes('id="jobDetail"'));
    // One header action per view, shown only when the session may use it.
    assert.ok(js.includes("const HEADER_ACTIONS = {"));
    assert.ok(html.includes('id="esRoleNote"') && html.includes('id="csRoleNote"'));
    // The server's note about the one-time model download is shown.
    assert.ok(js.includes('findReadinessIssue("EMBEDDING_MODEL_NOT_DOWNLOADED")'));
    // Load errors offer to try again.
    assert.ok(js.includes('{ onRetry: () => loadCollections() }'));
  });

  it("offers re-index on a failed job from the server's flags and has no per-row Refresh", async () => {
    const js = await readAdminScripts();
    assert.ok(!js.includes("Refresh this job"), "the per-row Refresh button is gone");
    assert.ok(!js.includes("refreshJob("), "its handler is gone too");
    // The decision comes from the server's collectionExists and isLatestForCollection, not from the panel.
    assert.ok(js.includes("job.collectionExists === true"));
    assert.ok(js.includes("job.isLatestForCollection === true"));
    assert.ok(js.includes('canAdminAction("reindexCollection")'));
    assert.ok(js.includes("Re-index this collection with its current settings (does not repeat the old job)"));
    // It uses the inspector's one re-index flow (validation, confirm dialog with "Rebuild everything"), which ends in
    // the reindex call that carries the action token (adminMutationRequest).
    assert.ok(js.includes("await confirmAndReindex({"));
    assert.ok(js.includes('`${API.admin}/collections/${collection.id}/reindex`, {'));
    assert.equal(js.split("export async function confirmAndReindex(collection)").length - 1, 1, "one shared flow");
    assert.equal(js.split("await confirmAndReindex(").length - 1, 2, "the inspector button and the jobs list both use it");
    assert.equal(js.split('label: "Rebuild everything"').length - 1, 1, "the dialog exists once");
    // (A save that moves a collection to another vector database asked with its own dialog, after the server's validation.)
    assert.equal(js.split("startCollectionReindex(").length - 1, 3, "only the definition, the shared flow and the move after a save call it");
    assert.equal(js.split("validateCollectionOnServer(\"update\", collection.id, {})").length - 1, 1, "validation exists once");
    // The definition, the row and the detail view use the same check.
    assert.equal(js.split("canReindexFromJob(job)").length - 1, 3);
  });

  it("lets the user force a full rebuild and shows the job's mode and reuse counts from the server", async () => {
    const js = await readAdminScripts();
    // The re-index dialog only chooses between "auto" and "full"; the server decides incremental or full.
    assert.ok(js.includes('label: "Rebuild everything"'));
    assert.ok(js.includes('mode: choice.optionChecked ? "full" : "auto"'));
    assert.ok(js.includes("body: JSON.stringify({ mode })"));
    // The job detail shows the server's mode, full reason and counts as they are.
    assert.ok(js.includes('job?.mode === "incremental"'));
    assert.ok(js.includes("job.reusedFileCount ?? 0"));
    assert.ok(js.includes("job.reusedChunkCount ?? 0"));
    assert.ok(js.includes("job.fullReason ??"));
    // The panel never compares snapshots or hashes itself.
    assert.ok(!js.includes("formatVersion"));
    assert.ok(!js.includes("sourceHash"));
  });

  it("shows a running job's progress and a finished job's build mode in the jobs list, with the actions always in view", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    assert.ok(js.includes("export function jobProgressText(job)"));
    assert.ok(js.includes("jobProgressText(job) ?? jobModeText(job)"));
    assert.ok(html.includes('class="sticky right-0 bg-slate-50 px-4 py-4 text-right">Actions'));
    // The load card names services instead of showing their ids.
    assert.ok(js.includes("chatServiceName(entry.target.serviceId)"));
    assert.ok(js.includes("embeddingServiceName(queue.target.serviceId)"));
  });

  it("shows a waiting job's queue position and message as the server reports them", async () => {
    const js = await readAdminScripts();
    assert.ok(js.includes("`Queue position ${job.queuePosition}`"));
    assert.ok(js.includes("`Queue position ${job.queuePosition}: ${job.progress?.message"));
    // The panel never counts the jobs ahead itself.
    assert.ok(!/queuePosition\s*[-+]\s*1/.test(js));
    assert.ok(!js.includes("maxConcurrentIndexJobs -"));
  });

  it("loads each collection independently and says when the server is slow", async () => {
    const js = await readAdminScripts();
    // A slow readiness request of one collection never holds back another one: in-flight is per collection.
    assert.ok(js.includes("if (readinessInFlight?.collectionId === collectionId) {"));
    assert.ok(!js.includes("if (state.isLoading.readiness || state.isLoading.physicalCollections) {"));
    // Visible loads that take long say so, without guessing why.
    assert.ok(js.includes('export const SLOW_SERVER_TEXT = "Still waiting for the server…";'));
    for (const where of ["Loading readiness... ${SLOW_SERVER_TEXT}", "Loading documents... ${SLOW_SERVER_TEXT}", "Processing... ${SLOW_SERVER_TEXT}"]) {
      assert.ok(js.includes(where), where);
    }
  });

  it("shows the stage the server reports for retrieve/query and its timings, without computing them", async () => {
    const js = await readAdminScripts();
    const playground = await readAdminFile("js/views/playground.js");
    // The playground asks for the stage stream and shows what the server says it is doing.
    assert.ok(js.includes('requestHeaders(url, fetchInit, "text/event-stream")'), "Stream requests ask for text/event-stream");
    assert.ok(playground.includes("apiStreamRequest(collectionRetrieveUrl") && playground.includes("apiStreamRequest(collectionQueryUrl"));
    assert.ok(playground.includes("processing.textContent = describeStage(event)"));
    // The generic slow notice is only a fallback for when no stage arrived.
    assert.ok(playground.includes("if (!stageSeen) processing.textContent"));
    // Timings are shown as the server reports them: no sums or differences in the panel.
    assert.ok(playground.includes("data?.timings"));
    assert.ok(!/timings\.[a-zA-Z]+\s*[-+]/.test(js) && !/[-+]\s*timings\./.test(js), "The panel should not do arithmetic on timings");
    assert.ok(!js.includes("Date.now() - started"), "The panel should not time requests itself");
    // The health view shows the server's current load from GET /v1/admin/runtime.
    const health = await readAdminFile("js/views/health.js");
    assert.ok(health.includes("`${API.admin}/runtime`") && health.includes("renderRuntimeCard(grid, state.runtime)"));
    assert.ok(!/queued\.query\s*\+|queued\.document\s*\+/.test(health), "The panel should not add up queue counts");
  });

  it("works offline: no CDN, the Tailwind CSS is built locally", async () => {
    const html = await readAdminFile("index.html");
    assert.ok(!html.includes("cdn.tailwindcss.com"));
    assert.ok(html.includes('<link rel="stylesheet" href="/admin/tailwind.css">'));
    // Tailwind must load after admin.css (as the CDN injected it), or admin.css rules beat utilities like .hidden.
    assert.ok(html.indexOf('href="/admin/tailwind.css"') > html.indexOf('href="/admin/admin.css"'));
    assert.ok(html.includes('<script type="module" src="/admin/js/main.js"></script>'));
    const css = await readAdminFile("tailwind.css");
    assert.ok(css.includes(".translate-x-full"), "admin/tailwind.css is built (npm run build:admin-css)");
  });

  it("contains the planned playground and job monitor controls", async () => {
    const html = await readAdminFile("index.html");
    const js = await readAdminScripts();

    assert.ok(html.includes('id="pgK"'), "Retrieve K input should exist");
    assert.ok(js.includes("No jobs yet. Re-indexing a collection creates one."));
    assert.ok(!js.includes("localStorage"), "jobs come from the server only, never from a browser cache");
    assert.ok(html.includes('id="jobsBulkActionBar"'));
    assert.ok(html.includes('id="jobsBulkSelectionCount"'));
    assert.ok(html.includes('id="jobsBulkRemove"'));
    assert.ok(html.includes('id="jobsSelectAll"'));
    assert.ok(js.includes("function renderRetrieveResult"));
    assert.ok(js.includes("function renderQueryResult"));
    assert.ok(js.includes("function renderPlaygroundError"));
    assert.ok(js.includes("function renderSourceFields"));
    assert.ok(js.includes("function adminJobDeleteUrl(id)"));
    assert.ok(js.includes("function adminJobsBulkDeleteUrl()"));
    assert.ok(js.includes("async function deleteJob(jobId)"));
    assert.ok(js.includes("async function removeSelectedJobs()"));
    assert.ok(html.includes("Remove selected"));
    assert.ok(js.includes("Remove this finished job from the list"));
    assert.ok(js.includes("Remove"));
  });
  it("suggests models with its own combobox and clears a model the new provider or service does not offer", async () => {
    const [html, js, combobox] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
      readAdminFile(path.join("js", "combobox.js")),
    ]);

    // No native <datalist>: its popup cannot be styled or placed and hides non-matching suggestions.
    assert.ok(!html.includes("<datalist"));
    assert.ok(!/id="(editEmbeddingModel|csSettingsModel)"[^>]*\slist=/.test(html));
    for (const id of ["editEmbeddingModel", "csSettingsModel"]) {
      assert.ok(new RegExp(`id="${id}"[^>]*role="combobox"`).test(html), `${id} is a combobox`);
      assert.ok(html.includes(`aria-controls="${id}List"`));
      assert.ok(new RegExp(`id="${id}List" role="listbox"`).test(html), `${id}List is a listbox`);
    }
    assert.ok(combobox.includes('setAttribute("role", "option")'));
    assert.ok(combobox.includes('"aria-activedescendant"'));
    assert.ok(combobox.includes("export function filterOptions("));
    assert.ok(js.includes("createCombobox({"));
    // Switching provider or service reconciles the model field; filling the form from a saved collection does not.
    assert.ok(js.includes("export function reconcileEmbeddingModelField()"));
    assert.ok(/editEmbeddingProvider\.addEventListener\("change", \(\) => \{\s*syncModelDiscoveryPanel\(\);\s*reconcileEmbeddingModelField\(\);/.test(js));
    assert.ok(/editEmbeddingService\?\.addEventListener\("change", \(\) => \{\s*syncModelDiscoveryPanel\(\);\s*reconcileEmbeddingModelField\(\);/.test(js));
    const setup = js.slice(js.indexOf("export function setupEditorTab("), js.indexOf("export function setupEditorTab(") + 2500);
    assert.ok(!setup.includes("reconcileEmbeddingModelField"));
  });

  it("keeps Save and Cancel of the settings form in reach and says when there are unsaved changes", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    const actions = html.match(/<div id="editActions" class="([^"]+)">([\s\S]*?)<\/div>/);
    assert.ok(actions, "the settings form has its action row");
    assert.ok(actions[1].split(" ").includes("sticky") && actions[1].split(" ").includes("-bottom-6"), "the action row sticks to the bottom of the panel");
    for (const id of ["editUnsavedNote", "btnCancelEdit", "btnSave"]) assert.ok(actions[2].includes(`id="${id}"`), id);
    // Shown from the same unsaved-changes check the close dialog uses, on every field change and form reset.
    assert.ok(js.includes("export function syncUnsavedNote()") && js.includes("hasUnsavedCollectionChanges()"));
    assert.ok(/export function syncEmbeddingReindexNote\(\) \{\s*syncUnsavedNote\(\);/.test(js));
  });

  it("always signs in: a setup form for the first admin, a Users view and a password change, all through the API", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    for (const id of ["authSetupForm", "setupCode", "setupUsername", "setupPassword", "setupPasswordAgain", "authPasswordButton", "navUsers", "view-users", "usersGrid"]) {
      assert.ok(html.includes(`id="${id}"`), id);
    }
    // No auth-off mode any more.
    assert.ok(!html.includes("Auth off") && !js.includes("state.auth.enabled"));
    assert.ok(js.includes("return `${API.admin}/setup`;") && js.includes("return `${API.admin}/users`;") && js.includes("return `${API.admin}/account/password`;"));
    // Roles, password and username rules come from GET /v1/admin/users, never a list of the panel's own.
    assert.ok(js.includes("data.roles") && js.includes("data.passwordRule.minLength") && js.includes("data.usernameRule"));
    assert.ok(js.includes('adminMutationRequest(adminUserUrl(user.username), { method: "DELETE" })'));
    assert.ok(js.includes('canAdminAction("manageUsers")'));
  });

  it("links to the documentation of the running version from a Help section and help icons, with the base address from the server", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    const help = await readAdminFile("js/help.js");
    for (const id of ["helpSection", "helpLinks", "viewHelp", "tabHelp"]) assert.ok(html.includes(`id="${id}"`), id);
    // Only the base address comes from the server (release.docsUrl); the topics are one list in helpTopics.js.
    assert.ok(help.includes("state.serverInfo?.release?.docsUrl"));
    assert.ok(!js.includes("github.com/kmkarakaya/ragstation/blob"), "the panel does not write the documentation address itself");
    // New tab, no opener; titles and labels say what the icon opens.
    assert.ok(help.includes('link.setAttribute("target", "_blank")') && help.includes('"noopener noreferrer"'));
    assert.ok(html.includes('id="viewHelp" target="_blank" rel="noopener noreferrer"') && html.includes('id="tabHelp" target="_blank" rel="noopener noreferrer"'));
    assert.ok(help.includes('`Help: ${topic.label}`'));
    // Kept up to date as the view and the tab change, and when server-info arrives.
    assert.ok(js.includes("syncViewHelp();") && js.includes("syncTabHelp();") && js.includes("applyHelp();"));
  });

  it("has a Settings view that takes every label, limit, default and option from GET /v1/admin/settings", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    assert.ok(html.includes('id="view-settings"') && html.includes('id="settingsGrid"') && html.includes('data-view="settings"'));
    assert.ok(js.includes("return `${API.admin}/settings`;"));
    assert.ok(js.includes('adminMutationRequest(adminSettingsUrl(), { method: "PUT", body: JSON.stringify({ values }) })'));
    assert.ok(js.includes("setting.options") && js.includes("setting.default") && js.includes("setting.description"));
    assert.ok(js.includes('canAdminAction("manageSettings")'), "read-only for others");
    // The old read-only card with env variable names is gone; the load hints and the key form read the settings.
    assert.ok(!js.includes("serverInfo?.limits") && !js.includes("publicApi"));
    assert.ok(js.includes("loadHints(runtime, settingValues()"));
  });
});
