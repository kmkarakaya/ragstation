import { adminCollectionFilesUrl, adminMutationRequest, apiRequest, normalizeError } from "../api.js";
import { canAdminAction } from "../auth.js";
import { confirmDialog } from "../dialog.js";
import { SLOW_SERVER_TEXT, appendText, clearNode, createBadge, createButton, createEl, formatBytes, formatCount, formatDateTime, showErrorToast, showToast, startSlowNotice } from "../dom.js";
import { describeUploadLimits } from "../serverInfo.js";
import { elements, state } from "../state.js";
import { loadAdminCollectionDetail, mergeCollectionIntoState } from "./collections.js";
import { reindexCollection, renderCollectionIndexStateBanner } from "./inspector.js";
import { settingValues } from "./settings.js";

// ---- Documents tab (a client of the files API) ----

export function resetFilesTab() {
    state.files = { collectionId: null, data: null, loading: false, uploading: false, error: null, rejected: [] };
    renderCollectionFiles();
}

export function setFilesUploadStatus(text) {
    if (!elements.filesUploadStatus) return;
    elements.filesUploadStatus.textContent = text || "";
    elements.filesUploadStatus.classList.toggle("hidden", !text);
}

export async function loadCollectionFiles({ quiet = false } = {}) {
    const id = state.selectedCollection?.id;
    if (!id) return;
    if (!quiet) {
        state.files.loading = true;
        state.files.slow = false;
        renderCollectionFiles();
    }
    // A visible load that takes long says so (the server may be busy indexing); nothing is guessed about why.
    const stopSlowNotice = quiet ? () => {} : startSlowNotice(() => {
        if (state.selectedCollection?.id !== id || !state.files.loading) return;
        state.files.slow = true;
        renderCollectionFiles();
    });
    const before = JSON.stringify([state.files.data, state.files.error ? normalizeError(state.files.error).message : null]);
    try {
        const data = await apiRequest(adminCollectionFilesUrl(id));
        if (state.selectedCollection?.id !== id) return;
        state.files.collectionId = id;
        state.files.data = data;
        state.files.error = null;
        state.files.loadedAt = new Date().toISOString();
    } catch (error) {
        if (state.selectedCollection?.id !== id) return;
        state.files.error = error;
        if (!quiet) showErrorToast(error, "Failed to load documents");
    } finally {
        stopSlowNotice();
        if (state.selectedCollection?.id === id) {
            state.files.loading = false;
            state.files.slow = false;
            const changed = JSON.stringify([state.files.data, state.files.error ? normalizeError(state.files.error).message : null]) !== before;
            if (!quiet || changed) renderCollectionFiles();
            // Kept on screen after a failed refresh: say so, and when the list was loaded.
            if (state.files.error && state.files.data) {
                setFilesUploadStatus(`Could not refresh the documents (${normalizeError(state.files.error).message}). Showing the list loaded at ${formatDateTime(state.files.loadedAt)}.`);
            }
        }
    }
}

/** The note of a server-folder collection; the check interval is the server's setting (loaded for the Settings view). */
function folderFilesNote(sourceFolder) {
    const minutes = settingValues().folderScanIntervalMinutes;
    const base = `Files are read from the server folder ${sourceFolder || "of this collection"}. Add, change or remove them in that folder; `;
    if (minutes === 0) return `${base}re-index to pick up changes.`;
    if (Number.isFinite(minutes)) return `${base}changes are picked up every ${minutes === 1 ? "minute" : `${minutes} minutes`} and re-indexed automatically, or re-index at any time.`;
    return `${base}changes are picked up automatically (Settings > Housekeeping > Folder check interval).`;
}

/**
 * The status line of a server-folder collection: does the index match the folder? Built from the server's
 * `folderIndex` (absent for upload collections and older servers: no line). Returns { text, tone, reindex } or null;
 * `reindex` = offer a Re-index now button next to the line (not needed for a first index: the banner above has one).
 */
export function folderIndexStatus(folderIndex, fileCount = 1) {
    if (!folderIndex || typeof folderIndex !== "object") return null;
    const pending = folderIndex.pending || {};
    const pendingCount = ["added", "changed", "removed"].reduce((sum, key) => sum + (Array.isArray(pending[key]) ? pending[key].length : 0), 0);
    switch (folderIndex.status) {
        case "in_sync":
            return {
                tone: "ok",
                text: folderIndex.lastIndexedAt
                    ? `The index matches the folder (indexed ${formatDateTime(folderIndex.lastIndexedAt)}).`
                    : "The index matches the folder.",
            };
        case "changes_pending": {
            const parts = [pendingCount === 1 ? "1 change is not in the index yet." : `${formatCount(pendingCount)} changes are not in the index yet.`];
            const minutes = Number(folderIndex.checkIntervalMinutes);
            if (folderIndex.lastFinishedJob?.status === "failed") {
                parts.push("The last index job failed; the folder check retries when files change again, or re-index now to try again.");
            } else if (minutes === 0) {
                parts.push("Automatic checks are off; re-index now to update the index.");
            } else if (Number.isFinite(minutes) && minutes > 0) {
                parts.push(`The folder check picks them up within ${minutes === 1 ? "1 minute" : `${minutes} minutes`}, or re-index now to update the index at once.`);
            } else {
                parts.push("Re-index now to update the index.");
            }
            return { tone: "warn", text: parts.join(" "), reindex: true };
        }
        case "indexing":
            return { tone: "info", text: folderIndex.activeJob?.status === "queued" ? "Waiting to index the folder." : "Indexing the folder now." };
        case "never_indexed":
            return fileCount > 0 ? { tone: "warn", text: "Not indexed yet. Click Re-index now to index the folder." } : null;
        case "unknown":
            return { tone: "quiet", text: "Re-index once to see whether the index matches the folder.", reindex: true };
        default:
            return null;
    }
}

const FOLDER_STATUS_TONES = {
    ok: "border-emerald-200 bg-emerald-50 text-emerald-800",
    warn: "border-amber-200 bg-amber-50 text-amber-800",
    info: "border-blue-200 bg-blue-50 text-blue-800",
    quiet: "border-slate-200 bg-slate-50 text-slate-600",
};

function renderFolderIndexStatus(folderIndex, fileCount) {
    const status = folderIndexStatus(folderIndex, fileCount);
    if (!status) return;
    const box = createEl("div", `mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3 text-xs ${FOLDER_STATUS_TONES[status.tone] || FOLDER_STATUS_TONES.quiet}`);
    box.appendChild(createEl("p", "min-w-0 flex-1", status.text));
    if (status.reindex) {
        const canReindex = canAdminAction("reindexCollection");
        const button = createButton(
            "Re-index now",
            "shrink-0 bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1.5 rounded-lg text-xs font-bold transition-all shadow-xs disabled:opacity-50 disabled:cursor-not-allowed",
            // Reload the list afterwards, so the line shows the job at once instead of at the next refresh.
            () => reindexCollection().then(() => loadCollectionFiles({ quiet: true })),
            canReindex ? {} : { title: "Your role cannot re-index collections." },
        );
        button.disabled = !canReindex;
        box.appendChild(button);
    }
    elements.filesList.appendChild(box);
}

export function renderCollectionFiles() {
    if (!elements.tabFiles) return;
    const files = state.files || {};
    const data = files.data;
    const canManage = canAdminAction("manageDocuments");
    clearNode(elements.filesList);
    clearNode(elements.filesRejected);
    elements.filesRejected.classList.add("hidden");

    if (!data) {
        elements.filesIntro.textContent = files.loading
            ? (files.slow ? `Loading documents... ${SLOW_SERVER_TEXT}` : "Loading documents...")
            : files.error ? "The documents could not be loaded." : "";
        elements.filesDropZone.classList.add("hidden");
        elements.filesChangedBanner.classList.add("hidden");
        return;
    }

    // A collection that reads a server folder is read-only here: its files change in that folder.
    const sourceFolder = data.sourceFolder || state.selectedCollection?.sourceFolder || "";
    const writable = data.writable !== false && !sourceFolder;
    elements.filesIntro.textContent = writable
        ? "Documents of this collection. Uploading a file with an existing name replaces it. Re-index after changes to make them searchable."
        : folderFilesNote(sourceFolder);

    elements.filesDropZone.classList.toggle("hidden", !canManage || !writable);
    elements.filesDropZone.classList.toggle("opacity-50", Boolean(files.uploading));
    elements.filesDropZone.classList.toggle("pointer-events-none", Boolean(files.uploading));
    elements.filesDropHint.textContent = describeUploadLimits();

    const indexState = data.indexState || state.selectedCollection?.indexState;
    const fileCount = Array.isArray(data.files) ? data.files.length : 0;
    const needsIndex = fileCount > 0 && (indexState?.documentsChanged || indexState?.status === "no_active_index");
    elements.filesChangedBanner.classList.toggle("hidden", !needsIndex);
    if (needsIndex) {
        elements.filesChangedText.textContent = indexState?.status === "no_active_index"
            ? "These documents are not indexed yet. Re-index to make them searchable."
            : "Documents changed since the last index. Re-index to search the current documents.";
        const canReindex = canAdminAction("reindexCollection");
        elements.btnFilesReindex.disabled = !canReindex;
        elements.btnFilesReindex.classList.toggle("opacity-50", !canReindex);
        if (!canReindex) elements.btnFilesReindex.title = "Your role cannot re-index collections.";
        else elements.btnFilesReindex.removeAttribute("title");
    }

    if (files.rejected?.length) {
        elements.filesRejected.classList.remove("hidden");
        elements.filesRejected.appendChild(createEl("p", "font-semibold mb-1", "Not uploaded:"));
        const list = createEl("ul", "list-disc pl-4 space-y-1");
        files.rejected.forEach((item) => list.appendChild(createEl("li", "", `${item.name}: ${item.reason}`)));
        elements.filesRejected.appendChild(list);
    }

    // Only a folder collection has this (the server omits it for uploads).
    const folderIndex = !writable ? data.folderIndex : null;
    renderFolderIndexStatus(folderIndex, fileCount);
    const pendingOf = (key) => (Array.isArray(folderIndex?.pending?.[key]) ? folderIndex.pending[key].filter((name) => typeof name === "string") : []);
    const pendingAdded = new Set(pendingOf("added"));
    const pendingChanged = new Set(pendingOf("changed"));
    const pendingRemoved = pendingOf("removed");

    if (fileCount === 0) {
        elements.filesList.appendChild(createEl(
            "p",
            "text-sm text-slate-500 italic",
            !writable ? "No files were found in this folder."
                : canManage ? "No documents yet. Drop files above to upload them." : "No documents yet.",
        ));
        if (pendingRemoved.length > 0) {
            elements.filesList.appendChild(createEl("p", "mt-3 text-xs text-slate-600", `Removed from the folder, still in the index: ${pendingRemoved.join(", ")}`));
        }
        return;
    }

    elements.filesList.appendChild(createEl("p", "text-xs text-slate-500", `${formatCount(fileCount)} files · ${formatBytes(data.totalBytes)}`));
    const wrapper = createEl("div", "overflow-x-auto rounded-lg border border-slate-200");
    const table = createEl("table", "w-full text-sm");
    const head = createEl("thead", "bg-slate-50 text-xs uppercase text-slate-500");
    const headRow = createEl("tr");
    ["Name", "Size", "Modified", ""].forEach((label) => headRow.appendChild(createEl("th", "px-3 py-2 text-left font-semibold", label)));
    head.appendChild(headRow);
    table.appendChild(head);
    const body = createEl("tbody", "divide-y divide-slate-100");
    data.files.forEach((file) => {
        const row = createEl("tr", "hover:bg-slate-50");
        const nameCell = createEl("td", "px-3 py-2 text-slate-800 break-all");
        appendText(nameCell, file.name);
        if (!file.supported) nameCell.appendChild(createEl("span", "ml-2 text-xs text-amber-600", "(not indexed)"));
        if (pendingAdded.has(file.name)) nameCell.appendChild(createBadge("Not indexed yet", "ml-2 bg-amber-100 text-amber-700"));
        else if (pendingChanged.has(file.name)) nameCell.appendChild(createBadge("Changed since indexing", "ml-2 bg-sky-100 text-sky-700"));
        row.appendChild(nameCell);
        row.appendChild(createEl("td", "px-3 py-2 text-slate-500 whitespace-nowrap", formatBytes(file.sizeBytes)));
        row.appendChild(createEl("td", "px-3 py-2 text-slate-500 whitespace-nowrap", formatDateTime(file.modifiedAt)));
        const actionCell = createEl("td", "px-3 py-2 text-right");
        if (canManage && writable) {
            actionCell.appendChild(createButton(
                "Delete",
                "text-red-500 hover:text-red-700 text-xs font-bold",
                () => deleteCollectionDocument(file.name),
                { title: `Delete ${file.name}` },
            ));
        }
        row.appendChild(actionCell);
        body.appendChild(row);
    });
    table.appendChild(body);
    wrapper.appendChild(table);
    elements.filesList.appendChild(wrapper);
    if (pendingRemoved.length > 0) {
        elements.filesList.appendChild(createEl("p", "mt-3 text-xs text-slate-600", `Removed from the folder, still in the index: ${pendingRemoved.join(", ")}`));
    }
}

export async function refreshSelectedCollectionAfterFileChange() {
    const id = state.selectedCollection?.id;
    if (!id) return;
    try {
        const detail = await loadAdminCollectionDetail(id);
        if (state.selectedCollection?.id === id) {
            state.selectedCollection = mergeCollectionIntoState(detail);
            renderCollectionIndexStateBanner();
        }
    } catch (error) {
        console.warn("Failed to refresh the collection after a document change", error);
    }
    await loadCollectionFiles({ quiet: true });
}

export async function uploadCollectionDocuments(fileList) {
    const collection = state.selectedCollection;
    const files = Array.from(fileList || []);
    if (!collection || files.length === 0) return;
    if (!canAdminAction("manageDocuments")) {
        showToast("Your role cannot upload documents.", "error");
        return;
    }
    if (state.files.uploading) return;
    state.files.uploading = true;
    state.files.rejected = [];
    renderCollectionFiles();
    const uploaded = [];
    try {
        // One request per batch of the server's per-request limit; each mutation gets its own action token.
        const batchSize = state.serverInfo?.uploads?.maxFilesPerRequest || files.length;
        for (let start = 0; start < files.length; start += batchSize) {
            const batch = files.slice(start, start + batchSize);
            setFilesUploadStatus(`Uploading ${start + 1}-${start + batch.length} of ${files.length}...`);
            const form = new FormData();
            batch.forEach((file) => form.append("files", file, file.name));
            try {
                const result = await adminMutationRequest(adminCollectionFilesUrl(collection.id), { method: "POST", body: form });
                uploaded.push(...(result?.uploaded || []));
                state.files.rejected.push(...(result?.rejected || []));
            } catch (error) {
                if (Array.isArray(error?.details?.rejected)) state.files.rejected.push(...error.details.rejected);
                else throw error;
            }
        }
        if (uploaded.length > 0) {
            showToast(uploaded.length === 1 ? "Uploaded 1 document. Re-index to make it searchable." : `Uploaded ${uploaded.length} documents. Re-index to make them searchable.`, "success");
        }
        if (state.files.rejected.length > 0) {
            showToast(`${state.files.rejected.length} file(s) were not uploaded. See the Documents tab.`, "error");
        }
    } catch (error) {
        showErrorToast(error, "Upload failed");
    } finally {
        state.files.uploading = false;
        setFilesUploadStatus("");
        await refreshSelectedCollectionAfterFileChange();
    }
}

export async function deleteCollectionDocument(fileName) {
    const collection = state.selectedCollection;
    if (!collection) return;
    if (!canAdminAction("manageDocuments")) {
        showToast("Your role cannot delete documents.", "error");
        return;
    }
    const confirmed = await confirmDialog({
        title: `Delete "${fileName}"?`,
        message: "The file is removed from the server and its passages are removed from search at once.",
        confirmLabel: "Delete file",
        danger: true,
    });
    if (!confirmed) return;
    try {
        await adminMutationRequest(adminCollectionFilesUrl(collection.id, fileName), { method: "DELETE" });
        showToast(`Deleted ${fileName}. It no longer appears in search results.`, "success");
    } catch (error) {
        showErrorToast(error, "Delete failed");
    } finally {
        await refreshSelectedCollectionAfterFileChange();
    }
}

export function bindDocumentsTabEvents() {
    const zone = elements.filesDropZone;
    if (zone) {
        ["dragenter", "dragover"].forEach((type) => zone.addEventListener(type, (event) => {
            event.preventDefault();
            zone.classList.add("border-indigo-500", "bg-indigo-50");
        }));
        ["dragleave", "drop"].forEach((type) => zone.addEventListener(type, () => {
            zone.classList.remove("border-indigo-500", "bg-indigo-50");
        }));
        zone.addEventListener("drop", (event) => {
            event.preventDefault();
            uploadCollectionDocuments(event.dataTransfer?.files);
        });
    }
    elements.filesInput?.addEventListener("change", (event) => {
        const input = event.target;
        uploadCollectionDocuments(input.files).finally(() => {
            input.value = "";
        });
    });
    elements.btnFilesReindex?.addEventListener("click", () => reindexCollection());
}
