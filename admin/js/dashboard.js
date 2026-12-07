import { canAdminAction } from "./auth.js";
import { clearNode } from "./dom.js";
import { syncViewHelp } from "./help.js";
import { pollWatchedJobs } from "./jobWatch.js";
import { applyRoute, leaveLoginAddress, recordRoute } from "./router.js";
import { loadServerInfo } from "./serverInfo.js";
import { elements, state } from "./state.js";
import { closeAuditPickers, loadAuditAccessKeys, loadAuditLog, loadAuditOperations, renderAuditFilterControls } from "./views/audit.js";
import { emptyChatSettingsState, loadChatServicesView, loadChatSettings, resetDefaultPromptCard } from "./views/chatSettings.js";
import { resetChatbotTab } from "./views/chatbot.js";
import { emptyDefaultPromptState } from "./views/promptEditor.js";
import { loadCollections } from "./views/collections.js";
import { loadCollectionFiles } from "./views/documents.js";
import { emptyModelDiscovery, loadConfigDefaults, loadModelDiscovery } from "./views/editor.js";
import { loadHealth } from "./views/health.js";
import { resetReadinessAndPlayground, updateReadinessTab } from "./views/inspector.js";
import { isTerminalJobStatus, loadJobs, openJobDetail, renderJobs } from "./views/jobs.js";
import { setPlaygroundMode } from "./views/playground.js";
import { SERVICE_VIEWS, closeServiceForm, emptyEmbeddingServicesState, emptyServiceViewState, loadServices, openServiceForm, serviceEl } from "./views/services.js";
import { closeLocalModelForm, emptyLocalModelsState, hasDownloadingLocalModel, loadLocalModels, openLocalModelForm } from "./views/localModels.js";
import { emptyUsersState, loadUsers } from "./views/users.js";
import { resetInstallations } from "./views/installations.js";
import { emptySettingsState, loadSettings } from "./views/settings.js";
import { emptySetupWizardState, openSetupWizardIfRequired } from "./views/setupWizard.js";

export let dashboardPollingHandles = [];

export function stopDashboardPolling() {
    for (const handle of dashboardPollingHandles) {
        clearInterval(handle);
    }
    dashboardPollingHandles = [];
}

export function startDashboardPolling() {
    if (dashboardPollingHandles.length > 0) {
        return;
    }

    // Background refreshes poll only what is on screen, show no toasts and redraw only when data changed.
    dashboardPollingHandles.push(setInterval(() => {
        if (document.hidden) return;
        if (state.inspectorOpen && state.selectedCollection) {
            updateReadinessTab({ quiet: true });
            if (state.activeTab === "files") loadCollectionFiles({ quiet: true });
        } else if (state.currentView === "collections") {
            loadCollections({ quiet: true });
        } else if (state.currentView === "jobs") {
            loadJobs({ quiet: true });
            if (state.jobDetailId && !isTerminalJobStatus(state.jobDetail?.job?.status)) openJobDetail(state.jobDetailId, { quiet: true });
        }
    }, 10000));

    dashboardPollingHandles.push(setInterval(() => {
        if (!document.hidden && state.currentView === "health" && !state.inspectorOpen) loadHealth({ quiet: true });
    }, 30000));

    // Models being downloaded: the list refreshes until none is left (and only while the view is on screen).
    dashboardPollingHandles.push(setInterval(() => {
        if (!document.hidden && state.currentView === "retrieval-models" && hasDownloadingLocalModel()) void loadLocalModels({ quiet: true });
    }, 5000));

    // Followed jobs are checked whatever is on screen, so their end is announced.
    dashboardPollingHandles.push(setInterval(() => {
        if (state.watchedJobs.size > 0) void pollWatchedJobs();
    }, 5000));
}

export function resetDashboardState() {
    // The inspector closes for good (no route recorded, no unsaved-changes question).
    state.inspectorOpen = false;
    state.inspectorReturnFocus = null;
    if (elements.inspectorPanel) {
        elements.inspectorPanel.classList.add("translate-x-full");
        elements.inspectorPanel.inert = true;
        elements.inspectorPanel.setAttribute("aria-hidden", "true");
    }
    elements.inspectorOverlay?.classList.add("hidden");
    elements.inspectorOverlay?.classList.remove("opacity-100");
    state.auditOperations = [];
    state.auditAccessKeys = [];
    state.auditAccessKeysError = null;
    state.jobListStatusFilter = "all";
    state.files = { collectionId: null, data: null, loading: false, uploading: false, error: null, rejected: [] };
    state.modelDiscovery = emptyModelDiscovery();
    state.configDefaults = { loaded: false, collectionDefaults: null, modelDefaults: null, chat: null };
    state.jobDetailId = null;
    state.jobDetail = null;
    elements.jobDetail?.classList.add("hidden");
    state.watchedJobs.clear();
    state.activeJobProgress = null;
    state.activeJobTarget = null;
    state.dashboardReady = false;
    state.currentView = "collections";
    state.activeTab = "ready";
    state.collections = [];
    state.selectedCollection = null;
    state.selectedReadiness = null;
    state.selectedPhysicalCollections = null;
    state.selectedPhysicalCollectionsError = null;
    state.embeddingServices = emptyEmbeddingServicesState();
    state.chatServices = emptyServiceViewState();
    state.localModels = emptyLocalModelsState();
    closeLocalModelForm();
    state.chatSettings = emptyChatSettingsState();
    state.defaultPrompt = emptyDefaultPromptState();
    resetDefaultPromptCard();
    resetChatbotTab();
    state.users = emptyUsersState();
    state.settings = emptySettingsState();
    state.collectionDefaults = { data: null, error: null, saving: false };
    state.setupWizard = emptySetupWizardState();
    resetInstallations();
    Object.values(SERVICE_VIEWS).forEach((view) => {
        closeServiceForm(view);
        clearNode(serviceEl(view, "TableBody"));
    });
    state.jobList = [];
    state.jobListLoadedAt = null;
    state.jobListNextCursor = null;
    state.jobListCursor = null;
    state.jobListCursorStack = [];
    state.jobListError = null;
    state.auditLog = [];
    state.auditLogError = null;
    state.auditLogCollectionFilter = [];
    state.auditLogOperationFilter = [];
    state.auditLogAccessKeyFilter = [];
    state.auditLogStatusFilter = [];
    state.auditLogAnswerFilter = [];
    state.auditLogNextCursor = null;
    state.auditLogCursor = null;
    state.auditLogCursorStack = [];
    state.selectedJobIds = new Set();
    state.editorInitialSnapshot = null;
    state.collectionError = null;
    state.healthStatus = null;
    state.readiness = null;
    state.healthLastUpdatedAt = null;
    state.isLoading = {
        collections: false,
        collectionDetail: false,
        jobs: false,
        health: false,
        readiness: false,
        physicalCollections: false,
        auditLog: false,
    };
    clearNode(elements.collectionsGrid);
    clearNode(elements.jobsTableBody);
    clearNode(elements.auditLogTableBody);
    clearNode(elements.healthGrid);
    clearNode(elements.readinessStatusGrid);
    clearNode(elements.blockerList);
    clearNode(elements.warningList);
    clearNode(elements.physicalCollectionsSummary);
    clearNode(elements.physicalCollectionsActions);
    clearNode(elements.physicalCollectionsList);
    clearNode(elements.pgResult);
    clearNode(elements.configDefaultsSummary);
    clearNode(elements.modelDiscoverySummary);
    clearNode(elements.collectionIndexStateContent);
    clearNode(elements.collectionValidationContent);
}

export async function initializeDashboard() {
    resetDashboardState();
    renderAuditFilterControls();
    switchView("collections");
    setPlaygroundMode("retrieve");
    resetReadinessAndPlayground("Select a collection to inspect readiness.");
    renderJobs();
    // Selects get their options from server-info; a deep link (#/jobs?status=failed) needs them first.
    const serverInfoLoaded = loadServerInfo();
    loadConfigDefaults();
    loadModelDiscovery();
    loadChatSettings();
    // Load hints and the access key form read the settings.
    loadSettings();
    loadCollections();
    loadJobs();
    loadHealth();
    startDashboardPolling();
    state.dashboardReady = true;
    leaveLoginAddress();
    await serverInfoLoaded;
    await applyRoute();
    // The one-time setup after the first admin (default vector database and embedding model), when it is pending.
    return openSetupWizardIfRequired(() => {
        // New collections use the chosen defaults; the sample collection may have been created.
        loadConfigDefaults();
        loadModelDiscovery();
        loadSettings();
        loadCollections();
        loadJobs();
    });
}

export function switchView(viewId) {
    state.currentView = viewId;
    closeAuditPickers();
    elements.navItems.forEach((item) => {
        const active = item.dataset.view === viewId;
        item.classList.toggle("active", active);
        item.setAttribute("aria-current", active ? "page" : "false");
    });

    elements.viewContainers.forEach((container) => {
        const viewName = container.id.replace("view-", "");
        container.classList.toggle("hidden", viewName !== viewId);
    });

    const titles = {
        collections: "Collections",
        jobs: "Jobs",
        "embedding-services": "Embedding services",
        "retrieval-models": "Retrieval models",
        "chat-services": "Chat services",
        audit: "Audit log",
        users: "Users",
        settings: "Settings",
        health: "System health",
    };
    elements.viewTitle.textContent = titles[viewId] || "Dashboard";
    syncHeaderAction();
    syncViewHelp();
    recordRoute();

    if (viewId === "jobs") loadJobs();
    if (viewId === "embedding-services") loadServices(SERVICE_VIEWS.embedding);
    if (viewId === "retrieval-models") loadLocalModels();
    if (viewId === "chat-services") loadChatServicesView();
    if (viewId === "audit") {
        loadAuditOperations();
        loadAuditAccessKeys();
        loadAuditLog({ cursor: state.auditLogCursor, resetHistory: false });
    }
    if (viewId === "health") loadHealth();
    if (viewId === "users") loadUsers();
    if (viewId === "settings") loadSettings();
}

/** The header's main action for each view (views without one show none). */
const HEADER_ACTIONS = {
    collections: { label: "New collection", capability: "createCollection", run: () => { location.hash = "#/collections/new"; } },
    "embedding-services": { label: "Add service", capability: "manageEmbeddingServices", run: () => openServiceForm(SERVICE_VIEWS.embedding) },
    "retrieval-models": { label: "Add model", capability: "manageRetrievalModels", run: () => openLocalModelForm() },
    "chat-services": { label: "Add service", capability: "manageChatServices", run: () => openServiceForm(SERVICE_VIEWS.chat) },
};

/** Shows the current view's action, only when the session may use it (the views say so when it may not). */
export function syncHeaderAction() {
    const button = elements.btnCreateCollection;
    if (!button) return;
    const action = HEADER_ACTIONS[state.currentView];
    const allowed = Boolean(action) && canAdminAction(action.capability);
    button.classList.toggle("hidden", !allowed);
    button.disabled = !allowed;
    if (action && elements.headerActionLabel) elements.headerActionLabel.textContent = action.label;
}

export function runHeaderAction() {
    const action = HEADER_ACTIONS[state.currentView];
    if (action && canAdminAction(action.capability)) action.run();
}
