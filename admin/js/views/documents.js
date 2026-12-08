import { adminCollectionFilesUrl, adminMutationRequest, adminUploadRequest, apiRequest, normalizeError } from "../api.js";
import { canAdminAction } from "../auth.js";
import { confirmDialog } from "../dialog.js";
import { SLOW_SERVER_TEXT, appendChildren, appendText, clearNode, createBadge, createButton, createEl, formatBytes, formatCount, formatDateTime, showErrorToast, showToast, startSlowNotice } from "../dom.js";
import { describeUploadLimits } from "../serverInfo.js";
import { elements, state } from "../state.js";
import { loadAdminCollectionDetail, mergeCollectionIntoState } from "./collections.js";
import { reindexCollection, renderCollectionIndexStateBanner } from "./inspector.js";
import { settingValues } from "./settings.js";

// ---- Documents tab (a client of the files API) ----

export function resetFilesTab() {
  state.files = { collectionId: null, data: null, loading: false, uploading: false, error: null, rejected: [], upload: null };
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
            "shrink-0 bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1.5 rounded-lg text-xs font-bold transition-all shadow-sm disabled:opacity-50 disabled:cursor-not-allowed",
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
    renderUploadProgress();
}

/** A progress bar: a track with a colored fill at the given width (0 to 100). */
function createProgressBar(percent, fillClass) {
    const track = createEl("div", "h-2 overflow-hidden rounded-full bg-slate-200");
    const fill = createEl("div", `h-full rounded-full transition-all duration-150 ${fillClass}`);
    fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    track.appendChild(fill);
    return track;
}

/** The fill color of a file's bar: indigo while sending, green when done, red when refused or failed. */
function uploadBarClass(status) {
    if (status === "done") return "bg-emerald-500";
    if (status === "rejected" || status === "failed") return "bg-rose-500";
    if (status === "skipped") return "bg-slate-400";
    if (status === "pending") return "bg-slate-300";
    return "bg-indigo-600";
}

/** The color of a file's status text, matching its bar. */
function uploadStatusClass(status) {
    if (status === "done") return "text-emerald-700";
    if (status === "rejected" || status === "failed") return "text-rose-700";
    if (status === "uploading") return "text-slate-600";
    return "text-slate-500";
}

function uploadStatusText(entry, percent) {
    if (entry.status === "uploading") return `${percent}% · ${formatBytes(entry.loaded)} of ${formatBytes(entry.total)}`;
    if (entry.status === "done") return "Done";
    if (entry.status === "pending") return "Waiting";
    if (entry.status === "skipped") return "Not uploaded";
    return entry.reason || "Not uploaded";
}

/** The upload progress: one bar for the whole upload and, for more than one file, one bar per file. */
export function renderUploadProgress() {
    const panel = elements.filesUploadProgress;
    if (!panel) return;
    const entries = state.files.upload?.entries;
    if (!entries || entries.length === 0) {
        panel.classList.add("hidden");
        clearNode(panel);
        return;
    }
    panel.classList.remove("hidden");
    clearNode(panel);

    const totalBytes = entries.reduce((sum, entry) => sum + entry.total, 0);
    const loadedBytes = entries.reduce((sum, entry) => sum + (entry.status === "done" ? entry.total : entry.loaded), 0);
    const totalPercent = totalBytes > 0 ? Math.floor((loadedBytes / totalBytes) * 100) : 0;
    const finished = entries.filter((entry) => entry.status !== "pending" && entry.status !== "uploading").length;

    const header = createEl("div", "flex items-center justify-between text-xs");
    appendChildren(header, [
        createEl("span", "font-semibold text-slate-700", `Uploading documents: ${finished} of ${entries.length} files`),
        createEl("span", "text-slate-500", `${formatBytes(loadedBytes)} of ${formatBytes(totalBytes)} · ${totalPercent}%`),
    ]);
    const total = createEl("div", "space-y-1");
    appendChildren(total, [header, createProgressBar(totalPercent, "bg-indigo-600")]);
    panel.appendChild(total);

    if (entries.length > 1) {
        const list = createEl("ul", "mt-3 max-h-56 space-y-2 overflow-y-auto");
        for (const entry of entries) {
            const percent = entry.total > 0 ? Math.floor((entry.loaded / entry.total) * 100) : 0;
            const row = createEl("div", "flex items-center justify-between gap-2 text-xs");
            const name = createEl("span", "truncate text-slate-700", entry.file.name);
            name.title = entry.file.name;
            appendChildren(row, [
                name,
                createEl("span", `shrink-0 ${uploadStatusClass(entry.status)}`, uploadStatusText(entry, percent)),
            ]);
            const item = createEl("li", "space-y-1");
            appendChildren(item, [row, createProgressBar(percent, uploadBarClass(entry.status))]);
            list.appendChild(item);
        }
        panel.appendChild(list);
    }
}

let uploadProgressFrameRequested = false;

/** Progress events arrive many times a second; one redraw per animation frame is plenty. */
function scheduleUploadProgressRender() {
    if (uploadProgressFrameRequested) return;
    uploadProgressFrameRequested = true;
    requestAnimationFrame(() => {
        uploadProgressFrameRequested = false;
        renderUploadProgress();
    });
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
    const maxPerRequest = Math.max(1, Number(state.serverInfo?.uploads?.maxFilesPerRequest) || 20);
    const maxBytes = Number(state.serverInfo?.uploads?.maxFileSizeBytes) || 0;
    const entries = files.map((file) => ({ file, status: "pending", loaded: 0, total: file.size }));
    state.files.upload = { entries };
    renderCollectionFiles();
    const uploaded = [];
    try {
        // Files over the size limit are marked without being sent; the rest go in batches the server accepts.
        const pending = [];
        for (const entry of entries) {
            if (maxBytes > 0 && entry.file.size > maxBytes) {
                entry.status = "failed";
                entry.reason = `Larger than the ${Math.round(maxBytes / (1024 * 1024))} MB limit`;
            } else {
                pending.push(entry);
            }
        }
        renderUploadProgress();

        for (let start = 0; start < pending.length; start += maxPerRequest) {
            const batch = pending.slice(start, start + maxPerRequest);
            // The progress event reports the whole request's bytes, multipart headers included; each file's slice follows the one before it.
            const offsets = [];
            let offset = 0;
            for (const entry of batch) {
                offsets.push(offset);
                offset += entry.file.size;
                entry.status = "uploading";
                entry.loaded = 0;
            }
            renderUploadProgress();
            const form = new FormData();
            for (const entry of batch) form.append("files", entry.file, entry.file.name);
            // Two files can share a name; a name's entries are matched to its answer in the order they were sent.
            const queues = new Map();
            for (const entry of batch) {
                if (!queues.has(entry.file.name)) queues.set(entry.file.name, []);
                queues.get(entry.file.name).push(entry);
            }
            const take = (name) => {
                const queue = queues.get(name);
                return queue && queue.length > 0 ? queue.shift() : null;
            };
            try {
                const result = await adminUploadRequest(adminCollectionFilesUrl(collection.id), form, {
                    onProgress: (loaded) => {
                        batch.forEach((entry, index) => {
                            entry.loaded = Math.max(0, Math.min(entry.file.size, loaded - offsets[index]));
                        });
                        scheduleUploadProgressRender();
                    },
                });
                for (const item of result?.uploaded || []) {
                    const entry = take(item.name);
                    if (entry) {
                        entry.status = "done";
                        entry.loaded = entry.total;
                        uploaded.push(item.name);
                    }
                }
                for (const rejection of result?.rejected || []) {
                    const entry = take(rejection.name);
                    if (entry) {
                        entry.status = "rejected";
                        entry.reason = rejection.reason;
                        entry.loaded = entry.total;
                    }
                    state.files.rejected.push({ name: rejection.name, reason: rejection.reason });
                }
                for (const entry of batch) {
                    if (entry.status === "uploading") {
                        entry.status = "failed";
                        entry.reason = entry.reason || "Not uploaded";
                    }
                }
            } catch (error) {
                // A file the server refuses (its type, its name, its size) is reported on its bar; the upload goes on.
                if (Array.isArray(error?.details?.rejected)) {
                    for (const rejection of error.details.rejected) {
                        const entry = take(rejection.name);
                        if (entry) {
                            entry.status = "rejected";
                            entry.reason = rejection.reason;
                            entry.loaded = entry.total;
                        }
                        state.files.rejected.push({ name: rejection.name, reason: rejection.reason });
                    }
                    for (const entry of batch) {
                        if (entry.status === "uploading") {
                            entry.status = "failed";
                            entry.reason = entry.reason || "Not uploaded";
                        }
                    }
                } else if (error?.status === 413) {
                    for (const entry of batch) {
                        entry.status = "failed";
                        entry.reason = error.message;
                    }
                } else {
                    throw error;
                }
            }
            renderUploadProgress();
        }
        if (uploaded.length > 0) {
            showToast(uploaded.length === 1 ? "Uploaded 1 document. Re-index to make it searchable." : `Uploaded ${uploaded.length} documents. Re-index to make them searchable.`, "success");
        }
        if (state.files.rejected.length > 0) {
            showToast(`${state.files.rejected.length} file(s) were not uploaded. See the Documents tab.`, "error");
        }
    } catch (error) {
        showErrorToast(error, "Upload failed");
        // What happened stays on screen: the file that failed, and the ones never tried.
        for (const entry of state.files.upload?.entries || []) {
            if (entry.status === "uploading") entry.status = "failed";
            else if (entry.status === "pending") entry.status = "skipped";
        }
        renderUploadProgress();
    } finally {
        state.files.uploading = false;
        setFilesUploadStatus("");
        // A clean upload hands over to the document list; a report of refused or failed files stays until the next upload.
        if (uploaded.length > 0 && state.files.rejected.length === 0) state.files.upload = null;
        await refreshSelectedCollectionAfterFileChange();
        renderCollectionFiles();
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
