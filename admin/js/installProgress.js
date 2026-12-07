import { adminInstallationCurrentUrl, apiRequest, normalizeError } from "./api.js";
import { clearNode, copyToClipboard, createEl, showToast } from "./dom.js";
import { formatSize } from "./installPlan.js";

// The progress of an installation (GET /v1/admin/installations/current), shared by the setup page and the Settings
// card: one row per item, a bar (indeterminate when the server has no percent), an overall line, and the poller.

const STATUS_TEXT = {
    waiting: "Waiting",
    downloading: "Downloading",
    starting: "Starting",
    ready: "Ready",
    failed: "Failed",
};

export function itemStatusText(item) {
    const text = STATUS_TEXT[item?.status] || String(item?.status || "");
    return item?.status === "downloading" && Number.isFinite(item.percent) ? `${text} ${Math.round(item.percent)}%` : text;
}

/** In the units of the sizes on the review step (1 MB = 1,000,000 bytes), so the two agree. */
function bytesText(item) {
    if (!Number.isFinite(item.doneBytes)) return "";
    const done = formatSize(item.doneBytes / 1_000_000);
    return Number.isFinite(item.totalBytes) && item.totalBytes > 0 ? `${done} of ${formatSize(item.totalBytes / 1_000_000)}` : done;
}

function progressBar(item) {
    const track = createEl("div", "mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-200");
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-label", `${item.label || item.id}: ${itemStatusText(item)}`);
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", "100");
    const color = item.status === "failed" ? "bg-rose-500" : item.status === "ready" ? "bg-emerald-500" : "bg-indigo-500";
    const active = item.status === "downloading" || item.status === "starting";
    let width = 0;
    if (item.status === "ready") width = 100;
    else if (Number.isFinite(item.percent)) width = Math.max(0, Math.min(100, item.percent));
    else if (item.status === "failed") width = 100;
    if (active && !Number.isFinite(item.percent)) {
        // Indeterminate: no aria-valuenow, a pulsing bar.
        const bar = createEl("div", `h-full w-full animate-pulse ${color}`);
        track.appendChild(bar);
    } else {
        track.setAttribute("aria-valuenow", String(Math.round(width)));
        const bar = createEl("div", `h-full ${color}`);
        bar.style.width = `${width}%`;
        track.appendChild(bar);
    }
    return track;
}

/** The overall line, e.g. "2 of 3 ready", also for the live region. */
export function overallText(installation) {
    const items = installation?.items || [];
    const ready = items.filter((item) => item.status === "ready").length;
    const failed = items.filter((item) => item.status === "failed").length;
    if (installation?.status === "succeeded") return `Everything is installed (${ready} of ${items.length}).`;
    if (installation?.status === "failed") return `${failed} of ${items.length} could not be installed${ready ? `, ${ready} ready` : ""}.`;
    return `${ready} of ${items.length} ready. Installing...`;
}

/** One row per item. The values come from the API and go in as text. */
export function renderInstallItems(container, installation) {
    clearNode(container);
    if (!container) return;
    (installation?.items || []).forEach((item) => {
        const row = createEl("li", "rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm");
        const head = createEl("div", "flex flex-wrap items-baseline justify-between gap-x-3");
        head.appendChild(createEl("span", "text-sm font-semibold text-slate-900 break-all-words", item.label || item.id));
        const statusColor = item.status === "failed" ? "text-rose-700" : item.status === "ready" ? "text-emerald-700" : "text-slate-600";
        head.appendChild(createEl("span", `text-xs font-medium ${statusColor}`, itemStatusText(item)));
        row.appendChild(head);
        row.appendChild(progressBar(item));
        const bytes = bytesText(item);
        if (bytes && item.status !== "ready") row.appendChild(createEl("p", "mt-1 text-xs text-slate-500", bytes));
        if (item.status === "failed" && item.error) {
            const box = createEl("div", "mt-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800");
            box.appendChild(createEl("p", "font-medium break-all-words", item.error.message || "It failed."));
            if (item.error.hint) box.appendChild(createEl("p", "mt-1 text-rose-700", item.error.hint));
            row.appendChild(box);
        }
        container.appendChild(row);
    });
}

/**
 * Polls the current installation every second until it is not running any more. A short lost connection is retried
 * quietly: `onLost(true)` comes only after several misses in a row, `onLost(false)` when it answers again.
 * `onGone` runs when the server has no installation any more (it restarted).
 */
export function createInstallPoller({ onUpdate, onDone, onGone, onLost, intervalMs = 1000, lostAfter = 5 }) {
    let timer = null;
    let running = false;
    let misses = 0;
    let lost = false;

    async function tick() {
        if (!running) return;
        try {
            const data = await apiRequest(adminInstallationCurrentUrl());
            if (!running) return;
            misses = 0;
            if (lost) { lost = false; onLost?.(false); }
            const installation = data?.installation || null;
            if (!installation) { stop(); onGone?.(); return; }
            onUpdate?.(installation);
            if (installation.status !== "running") { stop(); onDone?.(installation); return; }
        } catch (error) {
            if (!running) return;
            if (normalizeError(error).sessionExpired) { stop(); return; }
            misses += 1;
            if (misses >= lostAfter && !lost) { lost = true; onLost?.(true); }
        }
        if (running) timer = setTimeout(() => void tick(), intervalMs);
    }

    function stop() {
        running = false;
        if (timer) clearTimeout(timer);
        timer = null;
    }

    return {
        start() {
            if (running) return;
            running = true;
            misses = 0;
            lost = false;
            void tick();
        },
        stop,
        get running() { return running; },
    };
}

/** What to do by hand when there is no helper: the reason, the .env lines and the command, copyable, and "Check again". */
export function renderManualBlock(container, installer, onCheck) {
    clearNode(container);
    if (!container) return;
    container.appendChild(createEl("p", "text-sm font-medium text-amber-900", "The installer helper is not available, so databases that run in a container cannot be installed from here."));
    if (installer?.reason) container.appendChild(createEl("p", "mt-1 text-sm text-amber-800 break-all-words", installer.reason));
    const manual = installer?.manual;
    if (manual) {
        container.appendChild(createEl("p", "mt-3 text-xs text-amber-900", "Do it by hand: put these lines in the .env file next to docker-compose.yml, then run the command."));
        const text = [...(manual.env || []), "", manual.command || ""].join("\n").trim();
        const pre = createEl("pre", "mt-1 overflow-x-auto rounded-lg border border-amber-200 bg-white px-3 py-2 font-mono text-xs text-slate-800", text);
        pre.tabIndex = 0;
        pre.setAttribute("aria-label", "Manual installation lines");
        container.appendChild(pre);
        const actions = createEl("div", "mt-2 flex flex-wrap gap-2");
        const copy = createEl("button", "rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100", "Copy");
        copy.type = "button";
        copy.addEventListener("click", async () => {
            const ok = await copyToClipboard(text);
            showToast(ok === false ? "Could not copy." : "Copied.", ok === false ? "error" : "success");
        });
        actions.appendChild(copy);
        container.appendChild(actions);
        if (onCheck) actions.appendChild(checkButton(onCheck));
    } else if (onCheck) {
        const actions = createEl("div", "mt-2 flex flex-wrap gap-2");
        actions.appendChild(checkButton(onCheck));
        container.appendChild(actions);
    }
}

function checkButton(onCheck) {
    const button = createEl("button", "rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700", "Check again");
    button.type = "button";
    button.addEventListener("click", () => onCheck(button));
    return button;
}

/** The "Installed" badge of a database or model. */
export function installedBadge() {
    return createEl("span", "inline-flex items-center whitespace-nowrap rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-bold text-emerald-700", "Installed");
}
