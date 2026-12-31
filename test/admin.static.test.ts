import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

async function readAdminFile(fileName: string): Promise<string> {
  return fs.readFile(path.resolve(process.cwd(), "admin", fileName), "utf8");
}

/**
 * The selectors of a stylesheet, with the rules that sit inside `@layer admin { … }` (or inside a
 * block that does) kept apart from the ones outside every layer. At-rules such as @media and
 * @keyframes are walked through, not reported.
 */
function layerMap(css: string): { layered: string[]; unlayered: string[] } {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const layered: string[] = [];
  const unlayered: string[] = [];
  const stack: { name: string; inKeyframes: boolean; layered: boolean }[] = [];
  let prelude = "";
  for (const char of clean) {
    if (char === "{") {
      const name = prelude.trim().replace(/\s+/g, " ");
      prelude = "";
      const entry = {
        name,
        inKeyframes: stack.some((open) => open.inKeyframes) || /^@keyframes\b/.test(name),
        layered: stack.some((open) => open.layered) || /^@layer\s+admin\b/.test(name),
      };
      stack.push(entry);
      if (!entry.name.startsWith("@") && !entry.inKeyframes) (entry.layered ? layered : unlayered).push(entry.name);
    } else if (char === "}") {
      stack.pop();
    } else if (char === ";") {
      prelude = ""; // an at-rule statement, e.g. `@layer theme, base, components, admin;`
    } else {
      prelude += char;
    }
  }
  return { layered, unlayered };
}

/** The selectors a stylesheet leaves outside `@layer admin`, i.e. the ones that beat any utility. */
function rulesOutsideLayer(css: string): string[] {
  return layerMap(css).unlayered;
}

/** The selectors a stylesheet keeps inside `@layer admin`, i.e. the ones a utility may override. */
function layeredSelectors(css: string): string[] {
  return layerMap(css).layered;
}

/** Every panel script (admin/js/**), joined, so the contract checks see the whole client. */
/** Every panel script (admin/js/**) by path, so a check can name the file it failed in. */
async function readAdminScriptFiles(): Promise<Array<{ file: string; source: string }>> {
  const root = path.resolve(process.cwd(), "admin", "js");
  const entries = await fs.readdir(root, { recursive: true });
  const files = entries.filter((entry) => entry.endsWith(".js")).sort();
  return Promise.all(files.map(async (file) => ({ file: String(file), source: await fs.readFile(path.join(root, file), "utf8") })));
}

async function readAdminScripts(): Promise<string> {
  return (await readAdminScriptFiles()).map((entry) => entry.source).join("\n");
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
    // The bases in state.js are the only place a route path is spelled out: every other request is built from them,
    // so a renamed route cannot leave a second copy of the old path behind in the panel.
    const files = (await readAdminScriptFiles()).filter((entry) => entry.file !== "state.js");
    const spelledOut = files.flatMap((entry) =>
      [...entry.source.matchAll(/["'`]\/v1\/(rag|admin)\//g)].map(() => `${entry.file} spells a /v1/rag/… or /v1/admin/… path`));
    assert.deepEqual(spelledOut, [], "the panel builds its URLs from API.rag and API.admin");
    assert.ok(!js.includes(".innerHTML"));
  });

  it("manages documents through the files API in a Documents tab", async () => {
    const [html, js, documents, dashboard] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
      readAdminFile("js/views/documents.js"),
      readAdminFile("js/dashboard.js"),
    ]);

    // The panel is a client of the files API, like any other API client.
    assert.ok(html.includes('data-tab="files"'));
    assert.ok(html.includes('id="tab-files"'));
    assert.ok(html.includes('id="filesInput" type="file" multiple'));
    assert.ok(js.includes("`${API.admin}/collections/${id}/files`"));
    // Uploads go in batches of up to the server's per-request limit through XMLHttpRequest, so one request carries
    // several files and each file's progress is derived from the request's byte offsets. The bookkeeping itself
    // lives in admin/js/uploads.js and has its own tests (test/admin.uploads.test.ts); here only the wiring.
    // The batch size is the server's, not a number the panel keeps: no fallback of its own, and no limit
    // printed in the panel's own words either (the size comes from the API, formatted with formatBytes).
    assert.ok(js.includes("const maxPerRequest = Number(state.serverInfo?.uploads?.maxFilesPerRequest);"));
    assert.ok(!js.includes("Math.round(maxBytes / (1024 * 1024))"));
    assert.ok(js.includes("const batches = planUploadBatches(pending, maxPerRequest);"));
    assert.ok(js.includes("form.append(\"files\", entry.file, entry.file.name);"));
    // The requests go to the collection the upload was started in, not to whatever is selected when the next
    // batch is due: the loop runs in admin/js/uploads.js and is given the collection's URL by the tab.
    assert.ok(js.includes("return adminUploadRequest(adminCollectionFilesUrl(upload.collectionId), form, {"));
    assert.ok(js.includes("onProgress: (loaded, total) => {"));
    assert.ok(js.includes("applyRequestProgress(batch, loaded, total);"));
    assert.ok(js.includes("applyUploadAnswer(batch,"), "the server's answer is applied to the batch's entries");
    assert.ok(html.includes('id="filesUploadProgress"'), "the upload progress panel exists");
    assert.ok(js.includes("export function renderUploadProgress()"));
    // The uploads in flight are tracked outside state.files, which a collection switch replaces, so an upload
    // keeps sending to the collection it was started in and only the tab that still shows it draws or reports.
    // A sign-out is what stops one, and it reaches all of them.
    assert.ok(js.includes("const uploads = new Set();"));
    assert.ok(js.includes("return state.files.upload?.entries === upload.entries;"));
    // The sign-out empties the list of the session's uploads as well as stopping them: nothing can show a
    // stopped upload again, and keeping it would hold its files and its report for the next session.
    const stopUploads = documents.slice(documents.indexOf("export function stopUploadsInFlight()"), documents.indexOf("export function resetFilesTab()"));
    assert.ok(stopUploads.includes("upload.stopped = true;"), "every upload of the session is stopped");
    assert.ok(stopUploads.includes("uploads.clear();"), "and none of them is kept for the session that follows");
    // The set is emptied over a copy, so what dropping an entry does to a loop over the set cannot matter.
    assert.ok(stopUploads.includes("const session = [...uploads];"), "every upload is marked, not only the ones still in the set");
    assert.ok(!js.includes("abandonActiveUpload"));
    // Opening another collection is not the end of an upload: its remaining batches still go to the collection
    // the files were picked for, and opening that collection again puts the upload back on screen. Only the
    // sign-out stops them, and the dashboard is where that happens.
    const resetFilesTab = documents.slice(documents.indexOf("export function resetFilesTab()"), documents.indexOf("export function setFilesUploadStatus"));
    assert.ok(resetFilesTab.includes("stopUploadsInFlight") === false, "a collection switch must not stop the upload in flight");
    assert.ok(resetFilesTab.includes("showUploadOf(state.selectedCollection?.id);"), "the collection opened again shows its upload again");
    assert.ok(dashboard.includes("stopUploadsInFlight();"), "signing out stops every upload in flight");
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
    // Upload limits and file types come from GET /v1/admin/server-info (the drop zone's hint).
    assert.ok(js.includes("elements.filesDropHint.textContent = describeUploadLimits();"));
    assert.ok(!js.includes("MAX_FILES_PER_UPLOAD"));
    assert.ok(!html.includes('accept=".txt'));
    // The external embedding provider is only selectable once the server has a service configured.
    assert.ok(js.includes("function syncExternalProviderOption()"));
    assert.ok(js.includes("Add one under Embedding services in the left menu"));
  });

  it("names the collection's nine tabs in order, and the bar wraps instead of scrolling", async () => {
    const html = await readAdminFile("index.html");
    const bar = html.slice(html.indexOf('<div role="tablist"'), html.indexOf("</div>", html.indexOf('data-tab="editor"')));
    const buttons = [...bar.matchAll(/<button[^>]*data-tab="([^"]+)"[^>]*>([^<]+)<\/button>/g)].map((match) => ({
      tab: match[1],
      label: match[2].trim(),
      controls: /aria-controls="([^"]+)"/.exec(match[0])?.[1],
    }));

    assert.deepEqual(buttons.map((button) => button.label),
      ["Status", "Documents", "Try it", "Evaluation", "Access keys", "Code samples", "MCP", "Chatbot prompt", "Settings"],
      "the tabs, in the order the bar shows them");
    // The ids are the panel's own, and the names behind the addresses in admin/js/router.js.
    assert.deepEqual(buttons.map((button) => button.tab),
      ["ready", "files", "playground", "evaluation", "keys", "use", "assistants", "chatbot", "editor"]);
    for (const button of buttons) {
      assert.equal(button.controls, `tab-${button.tab}`, `the ${button.label} tab selects its own panel`);
      assert.ok(html.includes(`id="tab-${button.tab}" role="tabpanel"`), `the ${button.label} panel is in the page`);
    }
    // The bar wraps, so a tab that does not fit on the first line goes to the next and none is scrolled out of
    // sight (the inspector is full width under `md`); the arrow keys walk `elements.tabBtns` whatever its shape.
    assert.match(bar, /role="tablist"[^>]*class="[^"]*\bflex-wrap\b/);
    assert.doesNotMatch(bar, /overflow-x-auto/, "and it does not scroll sideways");
  });

  it("offers the collection's access keys in their own tab and the server's generated code in another", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    const view = await readAdminFile("js/views/useInApp.js");

    // Two tabs of their own: the keys (where one is made and deleted) and the code that carries one.
    assert.ok(html.includes('data-tab="keys"'));
    assert.ok(html.includes('id="tab-keys" role="tabpanel"'));
    assert.ok(html.includes('data-tab="use"'));
    assert.ok(html.includes('id="tab-use" role="tabpanel"'));
    assert.ok(js.includes('keys: "access-keys"'), "the keys tab has its own route");
    assert.ok(js.includes('use: "use-in-your-app"'), "and the code tab keeps the route the API tab had");
    assert.ok(js.includes("elements.playgroundTabBtn, elements.evaluationTabBtn, elements.keysTabBtn, elements.useTabBtn, elements.assistantsTabBtn, elements.chatbotTabBtn]"), "hidden while a collection is being created");
    // One key list for both tabs and for the MCP tab's picker: the fetch of the keys is one function, called by
    // whichever tab is opened, and the access key form's dot marks the tab the form now sits in.
    assert.ok(view.includes("export async function loadAccessKeysTab()"), "the keys tab has its own loader");
    assert.ok(view.includes("export async function loadCodeTab()"), "and so has the code tab");
    assert.equal(view.match(/apiRequest\(adminCollectionAccessKeysUrl\(collectionId\)\)/g)?.length, 1, "the keys are fetched by one function");
    assert.ok(view.includes('dot: { tab: "keys" }'), "an unsaved key form marks the Access keys tab");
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
    // The picker offers the samples whose audience is "app": the AI assistant's samples have a tab of their own.
    assert.ok(view.includes('snippet.audience === "app"'), "the Code picker lists the app samples the server marks as such");
    assert.ok(view.includes("appSnippets(data).forEach"), "and nothing else");
  });

  it("edits the system prompt in the Chatbot prompt tab and the Chat services card through the API", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    const tab = await readAdminFile("js/views/chatbot.js");
    const card = await readAdminFile("js/views/chatSettings.js");

    // The tab sits after the MCP tab and before Settings and has its own route and help topic.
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

  it("measures retrieval in the Evaluation tab through the evaluation API", async () => {
    const [html, js] = await Promise.all([readAdminFile("index.html"), readAdminScripts()]);
    const tab = await readAdminFile("js/views/evaluation.js");

    // The tab sits right after Try it, as the design review settled, and has its own route and help topic.
    assert.ok(html.indexOf('data-tab="playground"') < html.indexOf('data-tab="evaluation"') && html.indexOf('data-tab="evaluation"') < html.indexOf('data-tab="keys"'));
    assert.ok(html.includes('id="tab-evaluation" role="tabpanel"'));
    assert.ok(js.includes('evaluation: "evaluation"'), "the tab has its own route");
    assert.ok(js.includes('evaluation: { label: "Evaluation"'), "and its own help topic");
    // A client of the evaluation API alone: the question set read and replaced, the run started, polled,
    // cancelled and deleted — every write with an action token, as everywhere in the panel.
    assert.ok(tab.includes('/evaluation`') || tab.includes("/evaluation"), "the routes are the collection's evaluation routes");
    assert.ok(tab.includes('`${evaluationBaseUrl(collection.id)}/questions`'));
    assert.ok(tab.includes('method: "PUT"'), "the question set is replaced as one set");
    assert.ok(tab.includes('`${evaluationBaseUrl(collection.id)}/runs`'));
    assert.ok(tab.includes("cancel"), "a run can be cancelled");
    assert.ok((tab.match(/adminMutationRequest/g) ?? []).length >= 4, "questions, start, cancel and delete all go through the action-token mutation");
    // The capability is the API's own: reads stay open to every role, the writes follow evaluateCollection.
    assert.ok(tab.includes('canAdminAction("evaluateCollection")'));
    // Nothing is copied into the panel: the reranker models come from the model discovery, the ranges from
    // server-info, the field labels are the form's own list.
    assert.ok(tab.includes("state.modelDiscovery?.rerankModels"), "reranker models come from GET /v1/admin/models");
    assert.ok(tab.includes("state.serverInfo?.reranking") && tab.includes("state.serverInfo?.hybridSearch") && tab.includes("state.serverInfo?.mmr"), "ranges come from server-info");
    assert.ok(!tab.includes("jina-reranker") && !tab.includes("bge-reranker"), "no model id is hard-coded");
    // The question set joins the unsaved-changes tracking of the panel, its dot on the Evaluation tab.
    assert.ok(tab.includes('id: "evaluation-questions"'));
    assert.ok(tab.includes('dot: { tab: "evaluation" }'));
    assert.ok(tab.includes('scope: "inspector"'));
    // The comparison is display, not a verdict: aligned by the question id the API keeps stable, and the
    // settings diff is read from the runs' own recorded settings — a run without them is marked, never guessed.
    assert.ok(tab.includes("alignRunResults"));
    assert.ok(tab.includes("diffRunSettings"));
    assert.ok(tab.includes("not comparable"));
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
    // A server switching vector databases: the collection is still searched in the previous one (indexState).
    assert.ok(js.includes("normalizedIndexState?.readsPreviousVectorStore === true"));
    assert.ok(js.includes('label: "In previous vector store"'));
    assert.ok(js.includes("indexState.readsPreviousVectorStore === true"));
    assert.ok(js.includes("ready?.dependencies?.previousVectorStore"));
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
    assert.ok(html.includes('id="editOcr"'));
    assert.ok(html.includes('id="editOcrLanguages"'));
    assert.ok(html.includes('id="editOcrLanguageList"'));
    assert.ok(js.includes('"ocr", "ocrLanguages"'));
    assert.ok(js.includes('state.serverInfo?.ocr'));
    assert.ok(js.includes('syncOcrOptions();'));
    assert.ok(js.includes('elements.editOcrLanguages?.addEventListener("input"'));
    assert.ok(js.includes('payload.ocrLanguages = createOcrLanguages'));
    assert.ok(js.includes('payload.ocrLanguages = languages.length > 0 ? languages : null'));
    assert.ok(html.includes('id="editJsonTextField"'));
    assert.ok(html.includes('id="editJsonIdField"'));
    assert.ok(html.includes('id="editJsonMetadataMode"'));
    assert.ok(html.includes('id="editJsonMetadataFields"'));
    assert.ok(js.includes('state.serverInfo?.jsonMapping'));
    assert.ok(js.includes('syncJsonOptions();'));
    assert.ok(js.includes('elements.editJsonTextField?.addEventListener("input"'));
    assert.ok(js.includes('payload.jsonMapping = jsonMappingFromEditorValues(values)'));
    assert.ok(js.includes('payload.jsonMapping = jsonMapping;'));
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
    assert.ok(!js.includes("if (state.isLoading.readiness) return { enabled: false, reason: \"Readiness is loading.\" };"), "the Try it tab's capability should not be disabled just because readiness is refreshing");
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
    // An MCP call is a retrieval in the operation column, so the tool the server names in details.tool is what
    // tells the tools apart in the table — shown as it comes, with no list of tool names in the panel.
    assert.ok(auditJs.includes("export function auditMcpTool(record)"));
    assert.ok(auditJs.includes('if (details.transport !== "mcp") return null;'));
    assert.ok(auditJs.includes("typeof details.tool === \"string\""));
    assert.ok(auditJs.includes("const mcpTool = auditMcpTool(record);"), "the Operation cell shows it");
    assert.ok(auditJs.includes('operationCell.appendChild(createEl("div", "mt-1 break-all font-mono text-xs text-slate-500", mcpTool))'));
    assert.ok(!/ragstation_(search|read_around|list_collections|list_documents)/.test(auditJs), "and names no tool of its own");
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
    assert.ok(!js.includes('["registry", "vectorStore", "embedding", "chat"]'));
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
    assert.equal(js.split("startCollectionReindex(").length - 1, 2, "only the definition and the shared flow call it");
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
    // Both stylesheets are linked (admin.css first, as the CDN script was injected last); which one
    // wins is decided by the cascade layers, see the next test, not by this order.
    assert.ok(html.indexOf('href="/admin/tailwind.css"') > html.indexOf('href="/admin/admin.css"'));
    assert.ok(html.includes('<script type="module" src="/admin/js/main.js"></script>'));
    const css = await readAdminFile("tailwind.css");
    assert.ok(css.includes(".translate-x-full"), "admin/tailwind.css is built (npm run build:admin-css)");
  });

  it("puts the panel's own CSS in a layer Tailwind orders before its utilities, so .hidden still hides", async () => {
    const [css, html, built] = await Promise.all([
      readAdminFile("admin.css"),
      readAdminFile("index.html"),
      readAdminFile("tailwind.css"),
    ]);

    // Tailwind v4 generates everything inside @layer theme, base, components, utilities, and a rule
    // outside every layer beats a layered one whatever its specificity. admin.css therefore declares
    // the layer order and keeps its rules in `admin`, which sits after Tailwind's own layers and
    // before the utilities: there a utility wins as it did on v3, by source order and specificity.
    assert.match(css, /@layer theme, base, components, admin;/, "admin.css declares the layer order");
    assert.ok(built.includes("@layer utilities{"), "the built Tailwind CSS puts its utilities in a layer");
    assert.ok(html.includes("@layer admin"), "the panel's inline <style> joins the same layer");

    // Everything the utilities may override is in the layer. Only the overrides that have to win over
    // a utility on the same element stay outside it: the id and body overrides (an id already
    // outranked every utility on v3, so leaving it unlayered changes nothing), and the dark screen's
    // `[data-theme="dark"]` rules, which exist precisely to restyle a utility (keyed on its class
    // name) and would lose to it in the `admin` layer whatever their specificity.
    const rules = rulesOutsideLayer(css);
    assert.ok(rules.length > 0, "there are overrides outside the layer");
    for (const selector of rules) {
      assert.match(selector, /\[data-theme="dark"\]|#[\w-]+|\bbody\b/, `"${selector}" must be in @layer admin: a utility it competes with has to win, as on v3`);
    }
    // The case that broke: `.auth-shell` sets display, and admin/js/auth.js hides the sign-in screen
    // by adding `hidden`. Outside the layer that display beat `.hidden` and the screen stayed up.
    assert.ok(layeredSelectors(css).includes(".auth-shell"), ".auth-shell must stay in @layer admin so .hidden hides the sign-in screen");
  });

  it("keeps the keyboard focus ring: a control only cancels it with the prefixed utility", async () => {
    const [css, html, js] = await Promise.all([
      readAdminFile("admin.css"),
      readAdminFile("index.html"),
      readAdminScripts(),
    ]);

    // admin.css draws a 2px indigo ring on keyboard focus. A utility of @layer utilities beats a rule
    // of @layer admin whatever its specificity, so the unprefixed `outline-none` cancels that ring for
    // good, while `focus:outline-none` cancels it only while the control is focused. On v3 the element
    // selector of admin.css (input:focus-visible, 0,1,1) still outranked `.outline-none` (0,1,0), so a
    // control carrying the bare class showed the ring; #pgQuestion, #editDisplayName and
    // #editDescription lost it when their classes moved into the layer.
    assert.match(css, /input:focus-visible/, "admin.css still draws the focus ring");
    for (const id of ["pgQuestion", "editDisplayName", "editDescription"]) {
      assert.ok(new RegExp(`id="${id}"[^>]*focus:ring-2`).test(html), `${id} keeps its focus styling`);
    }

    const bare = (classAttribute: string) => classAttribute.split(/\s+/).filter((token) => token === "outline-none");
    for (const match of html.matchAll(/class="([^"]*)"/g)) {
      assert.deepEqual(bare(match[1]), [], `"${match[1]}" uses outline-none: it cancels the focus ring of admin.css, use focus:outline-none`);
    }
    // The class lists the scripts build follow the same rule.
    assert.ok(!/(^|[\s"'`])outline-none(?![\w-])/.test(js), "a script builds a class list with the unprefixed outline-none");
  });

  it("keeps .hidden above the display utility of the same element, whatever order v4 lists them in", async () => {
    const [built, input, html] = await Promise.all([
      readAdminFile("tailwind.css"),
      readAdminFile("tailwind.input.css"),
      readAdminFile("index.html"),
    ]);

    // v3's build listed .hidden after .inline-flex, so an element carrying both stayed hidden. v4 lists
    // them the other way round, so the three "unsaved changes" notes showed. The last word of the
    // utilities layer settles it, and inside the layer, so a utility still beats every other layer.
    assert.match(built, /\.hidden\.inline-flex\{display:none\}/, "the built CSS keeps .hidden above .inline-flex");
    assert.match(input, /@layer utilities\s*\{\s*\.hidden\.inline-flex/, "the input CSS asks for it in the utilities layer");
    const utilities = built.slice(built.indexOf("@layer utilities{"));
    assert.ok(utilities.includes(".hidden.inline-flex{display:none}"), "the rule is in @layer utilities");
    assert.ok(utilities.indexOf(".hidden.inline-flex") > utilities.indexOf(".inline-flex{"), "and it comes after .inline-flex");

    // The pattern it protects is real: these notes carry `hidden` and `inline-flex`, and a script
    // toggles `hidden` to show them.
    for (const id of ["dpUnsaved", "cbUnsaved", "editUnsavedNote"]) {
      const element = html.match(new RegExp(`<[^>]*id="${id}"[^>]*>`))?.[0];
      assert.ok(element, `${id} exists`);
      assert.match(element ?? "", /class="[^"]*\bhidden\b[^"]*"/, `${id} starts hidden`);
      assert.match(element ?? "", /class="[^"]*\binline-flex\b[^"]*"/, `${id} shows as inline-flex`);
    }
  });

  it("gives the form controls back the background and the opacity the browser gives them, as v3 did", async () => {
    const [built, input] = await Promise.all([
      readAdminFile("tailwind.css"),
      readAdminFile("tailwind.input.css"),
    ]);

    // v4's preflight pins `background-color: #0000` and `opacity: 1` on every form control; v3's preflight
    // pinned neither, so the controls had the browser's own opaque background and a disabled <select> was
    // drawn at 0.7. On v4 the fields showed the panel behind them and a disabled <select> looked enabled.
    const preflight = built.match(/button,input,select,optgroup,textarea\{[^}]*\}/)?.[0];
    assert.ok(preflight, "the built CSS carries v4's preflight rule for the form controls");
    assert.match(preflight ?? "", /background-color:#0000/, "and it makes the controls transparent");
    assert.match(preflight ?? "", /opacity:1/, "and it pins their opacity");

    // `revert` hands the two properties back to the browser, which is what v3 did by saying nothing, so no
    // value has to be kept in step with the browser. It has to sit in @layer base after that rule, and a
    // utility (bg-white, disabled:bg-slate-50, opacity-50) still wins over it, as it did on v3.
    assert.match(input, /input,\s*select,\s*textarea\s*\{\s*background-color:\s*revert;\s*opacity:\s*revert;\s*\}/, "the input CSS reverts the background and the opacity");
    const base = built.slice(built.indexOf("@layer base{"), built.indexOf("@layer components;"));
    assert.ok(base.includes("input,select,textarea{background-color:revert;opacity:revert}"), "the built CSS reverts them in @layer base");
    assert.ok(
      base.indexOf("input,select,textarea{background-color:revert") > (base.indexOf(preflight ?? "") ?? -1),
      "and it comes after the preflight rule it undoes, in the same layer",
    );
  });

  it("keeps a search field the plain text field v3's preflight made it", async () => {
    const [built, input, html] = await Promise.all([
      readAdminFile("tailwind.css"),
      readAdminFile("tailwind.input.css"),
      readAdminFile("index.html"),
    ]);

    // v3's preflight carried [type="search"] { -webkit-appearance: textfield; outline-offset: -2px }; v4
    // dropped it, so the audit filters were drawn as the browser's own search field, with the focus outline
    // offset outside the box instead of inside it.
    assert.match(input, /\[type="search"\]\s*\{\s*-webkit-appearance:\s*textfield;\s*outline-offset:\s*-2px;\s*\}/, "the input CSS restores v3's rule");
    const base = built.slice(built.indexOf("@layer base{"), built.indexOf("@layer components;"));
    assert.ok(base.includes("[type=search]{-webkit-appearance:textfield;outline-offset:-2px}"), "the built CSS carries it in @layer base");

    // The three fields it is for are the audit log's filters.
    for (const id of ["auditCollectionSearch", "auditOperationSearch", "auditAccessKeySearch"]) {
      assert.match(html, new RegExp(`id="${id}" type="search"`), `${id} is a search field`);
    }
  });

  it("contains the planned playground and job monitor controls", async () => {
    const html = await readAdminFile("index.html");
    const js = await readAdminScripts();

    assert.ok(html.includes('id="pgK"'), "Retrieve K input should exist");
    assert.ok(js.includes("No jobs yet. Re-indexing a collection creates one."));
    // Jobs come from the server only, never from a browser cache. The one browser-side storage is
    // the display preference of the dark screen (admin/js/theme.js): a display choice of this
    // browser, not a copy of the API's data, which the panel keeps none of.
    const files = await readAdminScriptFiles();
    const storageUsers = files.filter((entry) => entry.source.includes("localStorage"));
    assert.deepEqual(storageUsers.map((entry) => entry.file), ["theme.js"], "the only browser-side storage is the display preference");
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

  it("gives every colour utility the panel uses a dark-screen rule or an always-dark exemption", async () => {
    const [html, js, css] = await Promise.all([
      readAdminFile("index.html"),
      readAdminScripts(),
      readAdminFile("admin.css"),
    ]);

    // Every colour utility token the panel writes, with its variant prefix and its /opacity modifier.
    const COLOR_UTILITY = /\b(?:[a-z-]+:)*(?:bg|text|border|ring|divide|stroke|fill|placeholder|decoration|shadow|accent|outline)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black|transparent)(?:-\d{2,3})?(?:\/\d{1,3})?\b/g;
    const used = new Set([...(html + "\n" + js).matchAll(COLOR_UTILITY)].map((match) => match[0]));

    // The selectors of the dark block in admin.css (outside every layer, keyed on the attribute),
    // with the CSS escapes undone, so `.hover\:bg-slate-50:hover` reads as the utility it names.
    const darkSelectors = [...css.matchAll(/\[data-theme="dark"\][^\{\}]*/g)].map((match) => match[0].replace(/\\(.)/g, "$1"));
    const covered = new Set(darkSelectors.flatMap((selector) => [...selector.matchAll(COLOR_UTILITY)].map((match) => match[0])));

    // Areas that are dark in both screens and no rule may touch: the side bar, the dark buttons,
    // the coloured buttons, the toasts, the code blocks, the overlays, the progress fills.
    const ALWAYS_DARK = new Set([
      "bg-slate-900", "bg-slate-900/40", "bg-slate-900/50", "bg-slate-800", "hover:bg-slate-800",
      "text-slate-300", "text-slate-100", "border-slate-800", "hover:text-white",
      "text-white", "text-white/80", "bg-white/20", "hover:bg-white/30",
      "bg-indigo-600", "hover:bg-indigo-700", "hover:bg-indigo-500", "bg-rose-600", "hover:bg-rose-700",
      "bg-emerald-600", "bg-emerald-500", "bg-rose-500", "bg-sky-500", "bg-sky-500/80",
      "bg-slate-300", "bg-slate-400", "bg-amber-500", "bg-amber-400", "text-amber-950", "hover:bg-amber-300",
      // text-slate-400 stays as it is: 7:1 on the dark surface and on the side bar alike.
      "text-slate-400",
      // Focus rings and outlines: indigo-500/600 stay visible on a dark surface, as on white.
      "focus:ring-indigo-500", "focus-within:ring-indigo-500",
      "focus-visible:outline-indigo-500", "focus-visible:outline-indigo-600",
      "border-indigo-600", "border-transparent",
    ]);

    const missing = [...used].filter((token) => !covered.has(token) && !ALWAYS_DARK.has(token)).sort();
    assert.deepEqual(missing, [], "every colour utility has a dark rule or an exemption (admin.css, dark block)");
  });
});
