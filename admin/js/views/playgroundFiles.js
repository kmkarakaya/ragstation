import { adminCollectionFilesUrl, apiRequest, normalizeError } from "../api.js";
import { clearNode, createEl } from "../dom.js";
import { mcpDocumentsPicker } from "../mcpProtocol.js";
import { describeSearchedFiles, playgroundDocumentList, playgroundFilesLimit } from "../playgroundFilesModel.js";
import { elements, state } from "../state.js";
import { settingValues } from "./settings.js";

// The same rows, check boxes, list and Clear button as the MCP test's picker (admin/js/views/mcpTest.js), so the
// two ways of naming documents feel like one control. The pure rules are shared through mcpProtocol.js, not copied.
const ROW = "flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-700 hover:bg-slate-50";
const CHECK = "h-4 w-4 shrink-0 accent-indigo-600 cursor-pointer disabled:cursor-not-allowed";
const LIST = "mt-1 max-h-64 space-y-1 overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-2";

/**
 * The document choice of the Try it tab, held here and not in state: it belongs to one collection's inspector, is
 * replaced when that collection closes, and is not a form the unsaved-changes guard asks about (the choice is a
 * request parameter, not a setting of the collection). `chosen` is always the picker's capped answer, so what the
 * screen shows is what a run sends.
 */
const files = {
  collectionId: null,
  loading: false,
  error: "",
  names: [],
  note: "",
  chosen: [],
  rowNamesKey: null,
  rows: [],
};

/** The collection closed or the session ended: no documents and no choice left for the next one. */
export function resetPlaygroundFiles() {
  files.collectionId = null;
  files.loading = false;
  files.error = "";
  files.names = [];
  files.note = "";
  files.chosen = [];
  files.rowNamesKey = null;
  files.rows = [];
  renderPlaygroundDocuments();
}

/** The documents a run sends in `files`; empty means the whole collection and no `files` field at all. */
export function chosenPlaygroundFiles() {
  return [...files.chosen];
}

/** What the result view says about the documents the answer echoed; "" when it named none. */
export function searchedFilesText(data) {
  return describeSearchedFiles(data?.files);
}

/** Wires Clear once, at boot (main.js); the rows themselves are redrawn with the picker's answer. */
export function setupPlaygroundFiles() {
  elements.pgFilesClear?.addEventListener("click", () => {
    files.chosen = [];
    renderPlaygroundDocuments();
  });
}

/**
 * Loads the collection's documents for the picker with the panel's own session: GET
 * /v1/admin/collections/:id/files, the route the Documents tab uses and every signed-in role may read. A failure
 * leaves the choice empty and says why; the run still works, because an empty choice searches the whole collection.
 */
export async function loadPlaygroundDocuments() {
  const collection = state.selectedCollection;
  const collectionId = collection?.id;
  if (!collectionId) {
    resetPlaygroundFiles();
    return;
  }
  files.collectionId = collectionId;
  files.loading = true;
  files.error = "";
  renderPlaygroundDocuments();
  try {
    const data = await apiRequest(adminCollectionFilesUrl(collectionId));
    if (state.selectedCollection?.id !== collectionId) return;
    const listed = playgroundDocumentList(data);
    files.names = listed.names;
    files.note = listed.note;
    files.error = "";
  } catch (error) {
    if (state.selectedCollection?.id !== collectionId) return;
    files.names = [];
    files.note = "";
    files.error = normalizeError(error).message;
  } finally {
    if (state.selectedCollection?.id === collectionId) {
      files.loading = false;
      renderPlaygroundDocuments();
    }
  }
}

/**
 * Draws the picker from the shared pure rules (mcpDocumentsPicker). The rows are rebuilt only when the list or the
 * limit changes, so checking a box does not move the focus out from under the keyboard; within one list the boxes
 * are only updated from the picker's rows.
 */
function renderPlaygroundDocuments() {
  const section = elements.pgFilesSection;
  if (!section) return;
  if (!state.selectedCollection) {
    section.classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");

  const limit = playgroundFilesLimit(settingValues().maxSearchFiles);
  const picker = mcpDocumentsPicker({
    names: files.names,
    chosen: files.chosen,
    limit,
    limitLabel: "Files per search",
    listNote: files.note,
    loading: files.loading,
    error: files.error,
  });
  // The picker drops names the list no longer holds and caps the choice, so the state stays what the screen shows.
  files.chosen = picker.picked;

  if (elements.pgFilesNote) elements.pgFilesNote.textContent = picker.note;
  if (elements.pgFilesClear) elements.pgFilesClear.disabled = !picker.clearable;

  const list = elements.pgFilesList;
  if (!list) return;
  const rowNamesKey = JSON.stringify([files.names, limit, files.loading, files.error]);
  if (rowNamesKey !== files.rowNamesKey) {
    clearNode(list);
    files.rows = picker.rows.map((row, index) => {
      const label = createEl("label", row.disabled ? `${ROW} opacity-60` : ROW);
      const box = createEl("input", CHECK);
      box.type = "checkbox";
      box.checked = row.checked;
      box.disabled = row.disabled;
      box.addEventListener("change", () => {
        const name = files.names[index];
        if (!name) return;
        const chosen = new Set(files.chosen);
        if (box.checked) chosen.add(name);
        else chosen.delete(name);
        files.chosen = [...chosen];
        renderPlaygroundDocuments();
      });
      label.appendChild(box);
      label.appendChild(document.createTextNode(row.name));
      list.appendChild(label);
      return { label, box };
    });
    files.rowNamesKey = rowNamesKey;
  } else {
    picker.rows.forEach((row, index) => {
      const entry = files.rows[index];
      if (!entry) return;
      entry.box.checked = row.checked;
      entry.box.disabled = row.disabled;
      entry.label.className = row.disabled
        ? `${ROW} opacity-60`
        : ROW;
    });
  }
  list.classList.toggle("hidden", picker.rows.length === 0);
}