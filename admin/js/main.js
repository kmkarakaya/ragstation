import { setUnauthorizedHandler } from "./api.js";
import { createCombobox } from "./combobox.js";
import { changeOwnPassword, completeSetup, handleSessionExpired, loadAdminSession, loginAdmin, logoutAdmin, setDashboardVisible, syncAuthChrome } from "./auth.js";
import { initializeDashboard, runHeaderAction, switchView } from "./dashboard.js";
import { onWatchedJobFinished } from "./jobWatch.js";
import { bindRouter } from "./router.js";
import { elements, state } from "./state.js";
import { initTheme } from "./theme.js";
import { guardNavigation } from "./unsavedUi.js";
import { applyAuditLogFilters, auditAnswerOptions, auditChannelOptions, auditOperationOptions, auditStatusOptions, clearAuditLogFilters, closeAuditPickers, getAuditVisibleCollections, goToNextAuditLogPage, goToPreviousAuditLogPage, openAuditLogForCollection, refreshAuditLog, renderAuditAccessKeyPickerList, renderAuditCollectionPickerList, renderAuditFilterControls, renderAuditOperationPickerList, setAuditAccessKeyFilterValues, setAuditAnswerFilterValues, setAuditChannelFilterValues, setAuditCollectionFilterValues, setAuditOperationFilterValues, setAuditStatusFilterValues, toggleAuditPicker } from "./views/audit.js";
import { chatSettingsModelOptions } from "./views/chatSettings.js";
import { loadCollections } from "./views/collections.js";
import { bindDocumentsTabEvents } from "./views/documents.js";
import { bindSourceFolderEvents } from "./views/sourceFolder.js";
import { setupChatbotTab } from "./views/chatbot.js";
import { setupUseInAppTab } from "./views/useInApp.js";
import { embeddingModelHint, embeddingModelOptions, loadModelDiscovery, reconcileEmbeddingModelField, saveCollection, syncEmbeddingReindexNote, syncJsonMetadataInputState, syncModelDiscoveryPanel } from "./views/editor.js";
import { loadHealth } from "./views/health.js";
import { activateTab, deleteCollection, handleOverlayClick, reindexCollection, requestCloseInspector, updateReadinessTab } from "./views/inspector.js";
import { changeJobsStatusFilter, closeJobDetail, getVisibleSelectableJobIds, goToNextJobsPage, goToPreviousJobsPage, loadJobs, refreshJobsList, removeSelectedJobs, renderJobs } from "./views/jobs.js";
import { runPlayground, setPlaygroundMode } from "./views/playground.js";
import { setupPlaygroundFiles } from "./views/playgroundFiles.js";
import { setupPlaygroundSettings } from "./views/playgroundSettings.js";
import { bindLocalModelsEvents } from "./views/localModels.js";
import { bindEmbeddingServicesEvents } from "./views/services.js";

/** Wires one audit checkbox picker (open, search, All, Clear, each checkbox); every change reloads the log from the first page. */
function bindAuditFilterPicker({ toggle, panel, search, all, clear, list, datasetKey, attribute, allValues, setValues, renderList }) {
    const apply = () => {
        renderAuditFilterControls();
        if (state.currentView === "audit") void applyAuditLogFilters();
    };
    toggle?.addEventListener("click", () => toggleAuditPicker(panel, toggle));
    search?.addEventListener("input", () => renderList?.());
    all?.addEventListener("click", () => {
        setValues(allValues());
        apply();
    });
    clear?.addEventListener("click", () => {
        setValues([]);
        apply();
    });
    list?.addEventListener("change", (event) => {
        const target = event.target;
        if (!(target instanceof HTMLInputElement) || target.type !== "checkbox" || !target.dataset[datasetKey]) return;
        setValues([...list.querySelectorAll(`input[type="checkbox"][${attribute}]`)]
            .filter((checkbox) => checkbox.checked)
            .map((checkbox) => checkbox.dataset[datasetKey] || "")
            .filter(Boolean));
        apply();
    });
}

export function bindEvents() {
    elements.authLoginForm?.addEventListener("submit", (event) => {
        void loginAdmin(event);
    });
    elements.authSetupForm?.addEventListener("submit", (event) => {
        void completeSetup(event);
    });
    elements.authLogoutButton?.addEventListener("click", () => {
        void logoutAdmin();
    });
    elements.authPasswordButton?.addEventListener("click", () => {
        void changeOwnPassword();
    });
    // Every way of changing the place in the panel goes through the guard, so a form with unsaved changes is
    // asked about before it is left (admin/js/unsavedUi.js).
    elements.navItems.forEach((item) => {
        item.addEventListener("click", (event) => {
            event.preventDefault();
            void guardNavigation(() => switchView(item.dataset.view));
        });
    });

    elements.btnRefresh.addEventListener("click", () => {
        loadModelDiscovery();
        loadCollections();
        if (state.currentView === "audit") {
            refreshAuditLog();
        } else {
            loadJobs();
            loadHealth();
        }
        if (state.inspectorOpen && state.selectedCollection) updateReadinessTab();
    });
    elements.jobDetailClose?.addEventListener("click", () => closeJobDetail());
    if (elements.jobsRefreshList) {
        elements.jobsRefreshList.addEventListener("click", () => {
            refreshJobsList();
        });
    }
    if (elements.jobsPrevPage) {
        elements.jobsPrevPage.addEventListener("click", () => {
            goToPreviousJobsPage();
        });
    }
    if (elements.jobsNextPage) {
        elements.jobsNextPage.addEventListener("click", () => {
            goToNextJobsPage();
        });
    }
    if (elements.jobsStatusFilter) {
        elements.jobsStatusFilter.addEventListener("change", (event) => {
            changeJobsStatusFilter(event.target.value);
        });
    }
    if (elements.jobsSelectAll) {
        elements.jobsSelectAll.addEventListener("change", () => {
            const selectableJobIds = getVisibleSelectableJobIds();
            if (elements.jobsSelectAll.checked) {
                selectableJobIds.forEach((jobId) => state.selectedJobIds.add(jobId));
            } else {
                selectableJobIds.forEach((jobId) => state.selectedJobIds.delete(jobId));
            }
            renderJobs();
        });
    }
    if (elements.jobsBulkRemove) {
        elements.jobsBulkRemove.addEventListener("click", () => {
            removeSelectedJobs();
        });
    }
    if (elements.auditCollectionToggle) {
        elements.auditCollectionToggle.addEventListener("click", () => {
            toggleAuditPicker(elements.auditCollectionPanel, elements.auditCollectionToggle);
        });
    }
    if (elements.auditOperationToggle) {
        elements.auditOperationToggle.addEventListener("click", () => {
            toggleAuditPicker(elements.auditOperationPanel, elements.auditOperationToggle);
        });
    }
    if (elements.auditCollectionSearch) {
        elements.auditCollectionSearch.addEventListener("input", () => {
            renderAuditCollectionPickerList();
        });
    }
    if (elements.auditOperationSearch) {
        elements.auditOperationSearch.addEventListener("input", () => {
            renderAuditOperationPickerList();
        });
    }
    if (elements.auditCollectionAll) {
        elements.auditCollectionAll.addEventListener("click", () => {
            setAuditCollectionFilterValues(getAuditVisibleCollections().map((collection) => collection.id));
            renderAuditFilterControls();
            if (state.currentView === "audit") void applyAuditLogFilters();
        });
    }
    if (elements.auditCollectionClear) {
        elements.auditCollectionClear.addEventListener("click", () => {
            setAuditCollectionFilterValues([]);
            renderAuditFilterControls();
            if (state.currentView === "audit") void applyAuditLogFilters();
        });
    }
    if (elements.auditOperationAll) {
        elements.auditOperationAll.addEventListener("click", () => {
            setAuditOperationFilterValues(auditOperationOptions().map((option) => option.value));
            renderAuditFilterControls();
            if (state.currentView === "audit") void applyAuditLogFilters();
        });
    }
    if (elements.auditOperationClear) {
        elements.auditOperationClear.addEventListener("click", () => {
            setAuditOperationFilterValues([]);
            renderAuditFilterControls();
            if (state.currentView === "audit") void applyAuditLogFilters();
        });
    }
    if (elements.auditCollectionList) {
        elements.auditCollectionList.addEventListener("change", (event) => {
            const target = event.target;
            if (!(target instanceof HTMLInputElement) || target.type !== "checkbox" || !target.dataset.auditCollection) return;
            const selectedValues = [...elements.auditCollectionList.querySelectorAll('input[type="checkbox"][data-audit-collection]')]
                .filter((checkbox) => checkbox.checked)
                .map((checkbox) => checkbox.dataset.auditCollection || "")
                .filter(Boolean);
            setAuditCollectionFilterValues(selectedValues);
            renderAuditFilterControls();
            if (state.currentView === "audit") void applyAuditLogFilters();
        });
    }
    if (elements.auditOperationList) {
        elements.auditOperationList.addEventListener("change", (event) => {
            const target = event.target;
            if (!(target instanceof HTMLInputElement) || target.type !== "checkbox" || !target.dataset.auditOperation) return;
            const selectedValues = [...elements.auditOperationList.querySelectorAll('input[type="checkbox"][data-audit-operation]')]
                .filter((checkbox) => checkbox.checked)
                .map((checkbox) => checkbox.dataset.auditOperation || "")
                .filter(Boolean);
            setAuditOperationFilterValues(selectedValues);
            renderAuditFilterControls();
            if (state.currentView === "audit") void applyAuditLogFilters();
        });
    }
    bindAuditFilterPicker({
        toggle: elements.auditAccessKeyToggle,
        panel: elements.auditAccessKeyPanel,
        search: elements.auditAccessKeySearch,
        all: elements.auditAccessKeyAll,
        clear: elements.auditAccessKeyClear,
        list: elements.auditAccessKeyList,
        datasetKey: "auditAccessKey",
        attribute: "data-audit-access-key",
        // "All" means no filter: ticking every key would hide the rows that have no key.
        allValues: () => [],
        setValues: setAuditAccessKeyFilterValues,
        renderList: renderAuditAccessKeyPickerList,
    });
    bindAuditFilterPicker({
        toggle: elements.auditStatusToggle,
        panel: elements.auditStatusPanel,
        all: elements.auditStatusAll,
        clear: elements.auditStatusClear,
        list: elements.auditStatusList,
        datasetKey: "auditStatus",
        attribute: "data-audit-status",
        allValues: () => auditStatusOptions().map((option) => option.value),
        setValues: setAuditStatusFilterValues,
    });
    bindAuditFilterPicker({
        toggle: elements.auditAnswerToggle,
        panel: elements.auditAnswerPanel,
        all: elements.auditAnswerAll,
        clear: elements.auditAnswerClear,
        list: elements.auditAnswerList,
        datasetKey: "auditAnswer",
        attribute: "data-audit-answer",
        // Both options selected is the same as no filter.
        allValues: () => auditAnswerOptions().map((option) => option.value),
        setValues: setAuditAnswerFilterValues,
    });
    bindAuditFilterPicker({
        toggle: elements.auditChannelToggle,
        panel: elements.auditChannelPanel,
        all: elements.auditChannelAll,
        clear: elements.auditChannelClear,
        list: elements.auditChannelList,
        datasetKey: "auditChannel",
        attribute: "data-audit-channel",
        // Every channel selected is every row that has one, which is what no filter shows.
        allValues: () => auditChannelOptions().map((option) => option.value),
        setValues: setAuditChannelFilterValues,
    });
    if (elements.auditClearFilters) {
        elements.auditClearFilters.addEventListener("click", () => {
            clearAuditLogFilters();
        });
    }
    if (elements.auditRefreshList) {
        elements.auditRefreshList.addEventListener("click", () => {
            applyAuditLogFilters();
        });
    }
    if (elements.auditPrevPage) {
        elements.auditPrevPage.addEventListener("click", () => {
            goToPreviousAuditLogPage();
        });
    }
    if (elements.auditNextPage) {
        elements.auditNextPage.addEventListener("click", () => {
            goToNextAuditLogPage();
        });
    }
    if (elements.editEmbeddingModel) {
        elements.editEmbeddingModel.addEventListener("input", () => syncModelDiscoveryPanel());
    }
    if (elements.editEmbeddingProvider) {
        elements.editEmbeddingProvider.addEventListener("change", () => {
            syncModelDiscoveryPanel();
            reconcileEmbeddingModelField();
        });
    }
    // The chosen reranker is kept in data-value, so that the options loading again (GET /v1/admin/models) keep it.
    elements.editRerankModel?.addEventListener("change", () => {
        elements.editRerankModel.dataset.value = elements.editRerankModel.value;
    });
    // A create sends hybridSearch only when the person touched it; otherwise the server default applies.
    elements.editHybridSearch?.addEventListener("change", () => {
        elements.editHybridSearch.dataset.touched = "1";
    });
    // Same for neighbouring passages and OCR.
    elements.editNeighbourPassages?.addEventListener("change", () => {
        elements.editNeighbourPassages.dataset.touched = "1";
    });
    elements.editOcr?.addEventListener("change", () => {
        elements.editOcr.dataset.touched = "1";
    });
    elements.editOcrLanguages?.addEventListener("input", () => {
        elements.editOcrLanguages.dataset.touched = "1";
    });
    // Same for the JSON record mapping: untouched, a new collection takes the server default.
    elements.editJsonTextField?.addEventListener("input", () => {
        elements.editJsonTextField.dataset.touched = "1";
    });
    elements.editJsonIdField?.addEventListener("input", () => {
        elements.editJsonIdField.dataset.touched = "1";
    });
    elements.editJsonMetadataFields?.addEventListener("input", () => {
        elements.editJsonMetadataFields.dataset.touched = "1";
    });
    elements.editJsonMetadataMode?.addEventListener("change", () => {
        elements.editJsonMetadataMode.dataset.touched = "1";
        syncJsonMetadataInputState();
    });
    elements.btnCreateCollection.addEventListener("click", () => runHeaderAction());
    elements.btnCloseInspector.addEventListener("click", () => void requestCloseInspector());
    elements.inspectorOverlay.addEventListener("click", handleOverlayClick);
    elements.btnCancelEdit.addEventListener("click", () => void requestCloseInspector());
    // Any field change may add or remove a setting that applies only at the next re-index.
    elements.colEditForm.addEventListener("input", () => syncEmbeddingReindexNote());
    elements.colEditForm.addEventListener("change", () => syncEmbeddingReindexNote());
    elements.colEditForm.addEventListener("submit", (event) => {
        event.preventDefault();
        saveCollection();
    });
    elements.btnReindex.addEventListener("click", reindexCollection);
    elements.btnDeleteCol.addEventListener("click", deleteCollection);
    elements.btnViewHistory?.addEventListener("click", () => {
        if (state.selectedCollection?.id) {
            openAuditLogForCollection(state.selectedCollection.id);
        }
    });
    elements.btnPgRun.addEventListener("click", runPlayground);

    elements.tabBtns.forEach((button) => {
        button.addEventListener("click", () => {
            void guardNavigation(() => activateTab(button.dataset.tab));
        });
        button.addEventListener("keydown", (event) => {
            if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
            const tabs = [...elements.tabBtns].filter((tab) => !tab.disabled && !tab.classList.contains("hidden"));
            const index = tabs.indexOf(button);
            const next = tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
            if (!next) return;
            event.preventDefault();
            void guardNavigation(() => {
                activateTab(next.dataset.tab);
                next.focus();
            });
        });
    });
    elements.pgQuestion?.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            if (!elements.btnPgRun.disabled) runPlayground();
        }
    });
    bindRouter();

    bindDocumentsTabEvents();
    bindSourceFolderEvents();
    setupUseInAppTab();
    setupPlaygroundFiles();
    setupPlaygroundSettings();
    setupChatbotTab();
    bindEmbeddingServicesEvents();
    bindLocalModelsEvents();

    elements.pgModeBtns.forEach((button) => {
        button.addEventListener("click", () => {
            if (button.disabled) return;
            setPlaygroundMode(button.dataset.mode);
        });
    });

    document.addEventListener("keydown", (event) => {
        if (event.key === "Tab" && state.inspectorOpen && !document.querySelector("[role=alertdialog]")) {
            const focusable = [...elements.inspectorPanel.querySelectorAll("a[href], button, input, select, textarea, summary, [tabindex]")]
                .filter((element) => !element.disabled && element.tabIndex >= 0 && element.offsetParent !== null);
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (first && event.shiftKey && (document.activeElement === first || !elements.inspectorPanel.contains(document.activeElement))) {
                event.preventDefault();
                last.focus();
            } else if (last && !event.shiftKey && (document.activeElement === last || !elements.inspectorPanel.contains(document.activeElement))) {
                event.preventDefault();
                first.focus();
            }
            return;
        }
        if (event.key !== "Escape") return;
        // Escape while typing in a form field does not close the inspector (it would ask about unsaved changes).
        if (event.target instanceof HTMLElement && event.target.closest("#colEditForm")) return;
        if (!elements.inspectorOverlay.classList.contains("hidden")) {
            void requestCloseInspector();
            return;
        }
        // The job detail is the other panel on screen: Escape closes it before it reaches the pickers,
        // exactly like the Close button in its corner.
        // Only on the Jobs view: elsewhere the detail is not on screen (it keeps its job for the way back).
        if (state.currentView === "jobs" && state.jobDetailId) {
            closeJobDetail();
            return;
        }
        closeAuditPickers();
    });
    document.addEventListener("click", (event) => {
        if (!(event.target instanceof Element)) return;
        const insidePicker = [elements.auditCollectionPicker, elements.auditOperationPicker, elements.auditAccessKeyPicker, elements.auditStatusPicker, elements.auditAnswerPicker, elements.auditChannelPicker]
            .some((picker) => picker?.contains(event.target));
        if (!insidePicker) {
            closeAuditPickers();
        }
    });
}

document.addEventListener("DOMContentLoaded", async () => {
    // Every module is loaded by now: a 401 from any API call returns to the sign-in screen.
    setUnauthorizedHandler(handleSessionExpired);
    // The screen shows from the first paint (the inline script in index.html); this keeps it live.
    initTheme();
    onWatchedJobFinished((job) => {
        void loadCollections({ quiet: true });
        if (state.inspectorOpen && state.selectedCollection?.id === job.collectionId) void updateReadinessTab();
        if (state.currentView === "jobs") void loadJobs({ quiet: true });
    });
    bindEvents();
    // Model fields suggest the models the server lists for the chosen provider or service.
    createCombobox({
        input: elements.editEmbeddingModel,
        getOptions: embeddingModelOptions,
        getHint: embeddingModelHint,
        emptyText: "No matching model. You can type any model name.",
    });
    createCombobox({
        input: document.getElementById("csSettingsModel"),
        getOptions: chatSettingsModelOptions,
        emptyText: "No matching model. You can type any model name.",
    });
    syncAuthChrome();
    try {
        if (await loadAdminSession()) {
            setDashboardVisible(true);
            await initializeDashboard();
        } else {
            setDashboardVisible(false);
            (state.auth.setupRequired ? elements.setupCode : elements.authUsername)?.focus();
        }
    } catch (error) {
        console.error("Failed to bootstrap admin auth", error);
        setDashboardVisible(false);
        elements.authUsername?.focus();
    }
});
