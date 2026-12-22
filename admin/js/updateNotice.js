import { canAdminAction } from "./auth.js";
import { contentDialog } from "./dialog.js";
import { copyToClipboard, createButton, createEl, showToast } from "./dom.js";
import { elements, state } from "./state.js";
import { fetchNewerRelease } from "./updateCheck.js";

/**
 * The version link and the "vX.Y.Z available" notice under the name in the sidebar, at the top. A pure client of
 * GET /v1/admin/server-info (`release`): the notice is for admins (manageSettings) and only while the setting Check
 * for new versions is on. The browser asks GitHub once per page load; any failure shows nothing. GitHub's answer is
 * rendered as text only.
 */

/** The newer release found by this page load: { version, url }, or null. */
let newerFound = null;
let checkStarted = false;

function updateShown() {
    const release = state.serverInfo?.release;
    return Boolean(release?.checkForUpdates) && canAdminAction("manageSettings");
}

/** Fills the version line from server-info and, once per page load, looks for a newer release. */
export function applyVersionInfo() {
    const info = state.serverInfo;
    const link = elements.appVersion;
    if (link) {
        // The name is the heading above it, so the line carries the version alone.
        link.textContent = info?.version ? `v${info.version}` : "";
        if (info?.release?.notesUrl) link.setAttribute("href", info.release.notesUrl);
        else link.removeAttribute("href");
    }
    renderUpdateBadge();
    if (!checkStarted && updateShown()) {
        checkStarted = true;
        fetchNewerRelease(info.release, info.version).then((found) => {
            newerFound = found;
            renderUpdateBadge();
        });
    }
}

function renderUpdateBadge() {
    const badge = elements.updateBadge;
    if (!badge) return;
    const show = newerFound !== null && updateShown();
    badge.classList.toggle("hidden", !show);
    if (!show) return;
    badge.textContent = `v${newerFound.version} available`;
    badge.onclick = () => openUpdateDialog(newerFound, state.serverInfo.release);
}

function commandBlock(heading, commands) {
    const block = createEl("div", "mt-4");
    const header = createEl("div", "flex items-center justify-between gap-3");
    header.appendChild(createEl("h3", "text-xs font-semibold uppercase tracking-wider text-slate-500", heading));
    const text = commands.join("\n");
    header.appendChild(createButton("Copy", "rounded border border-slate-200 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50", async () => {
        if (await copyToClipboard(text)) showToast(`${heading} commands copied.`, "success");
        else showToast("Could not copy: select the text and copy it by hand.", "error");
    }));
    block.append(header, createEl("pre", "mt-1 overflow-auto rounded-xl bg-slate-900 p-3 font-mono text-xs leading-relaxed text-slate-100 whitespace-pre-wrap break-all", text));
    return block;
}

function openUpdateDialog(found, release) {
    const content = createEl("div", "");
    const notes = createEl("p", "mt-2 text-sm");
    const link = createEl("a", "font-medium text-indigo-600 hover:underline", "Release notes");
    link.setAttribute("href", found.url);
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener noreferrer");
    notes.appendChild(link);
    content.appendChild(notes);
    content.appendChild(createEl("p", "mt-2 text-sm text-slate-600", "Update between index jobs; the restart signs everyone out. Nothing needs to be stopped first."));
    const steps = (curl) => ["cd ragstation", `${curl} ${release.composeUrl}`, "docker compose pull", "docker compose up -d"];
    content.appendChild(commandBlock("macOS / Linux (Terminal)", steps("curl -LO")));
    content.appendChild(commandBlock("Windows (PowerShell)", steps("curl.exe -LO")));
    content.appendChild(createEl("p", "mt-4 text-xs text-slate-500", "Run them in the folder of docker-compose.yml (from the source code: git pull, then docker compose up -d --build)."));
    return contentDialog({ title: `RAGStation ${found.version} is available`, content });
}
