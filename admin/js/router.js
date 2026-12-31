import { switchView } from "./dashboard.js";
import { showToast } from "./dom.js";
import { state } from "./state.js";
import { hasUnsavedChanges, leaveUnsavedChanges } from "./unsavedUi.js";
import { loadCollections } from "./views/collections.js";
import { activateTab, closeInspector, openInspector, requestCloseInspector } from "./views/inspector.js";
import { changeJobsStatusFilter, closeJobDetail, openJobDetail } from "./views/jobs.js";

/**
 * Hash routes, so reload, back/forward and shared links keep the place in the panel:
 *   #/collections, #/collections/new, #/collections/<id>/<readiness|documents|playground|evaluation|access-keys|use-in-your-app|ai-assistants|chatbot|settings>,
 *   #/services/embedding, #/services/chat, #/jobs, #/audit, #/users, #/settings, #/health
 * UI actions record the route (pushState); back/forward and edited URLs apply it.
 */

const VIEW_ROUTES = {
    collections: "collections",
    "embedding-services": "services/embedding",
    "retrieval-models": "services/retrieval-models",
    "chat-services": "services/chat",
    jobs: "jobs",
    audit: "audit",
    users: "users",
    settings: "settings",
    health: "health",
};
const ROUTE_VIEWS = Object.fromEntries(Object.entries(VIEW_ROUTES).map(([view, route]) => [route, view]));
// `use` keeps its old route name: the tab was the API tab's, and the address `#/collections/<id>/use-in-your-app`
// was already shared and documented for the code that goes into an app. It opens the code now, which every role can
// read; the keys of the old tab have their own tab and their own route, `access-keys`.
const TAB_ROUTES = { ready: "readiness", files: "documents", playground: "playground", evaluation: "evaluation", keys: "access-keys", use: "use-in-your-app", assistants: "ai-assistants", chatbot: "chatbot", editor: "settings" };
const ROUTE_TABS = Object.fromEntries(Object.entries(TAB_ROUTES).map(([tab, route]) => [route, tab]));

let applying = false;

/** The route of what is on screen now. */
export function routeFromState() {
    if (state.inspectorOpen) {
        if (!state.selectedCollection) return "#/collections/new";
        return `#/collections/${encodeURIComponent(state.selectedCollection.id)}/${TAB_ROUTES[state.activeTab] || "readiness"}`;
    }
    if (state.currentView === "jobs") {
        const job = state.jobDetailId ? `/${encodeURIComponent(state.jobDetailId)}` : "";
        const status = state.jobListStatusFilter && state.jobListStatusFilter !== "all" ? `?status=${encodeURIComponent(state.jobListStatusFilter)}` : "";
        return `#/jobs${job}${status}`;
    }
    return `#/${VIEW_ROUTES[state.currentView] || "collections"}`;
}

/** Called after the UI changed place: adds a history entry for it (not while a route is being applied). */
export function recordRoute() {
    if (applying || !state.dashboardReady) return;
    const route = routeFromState();
    if (location.hash !== route) history.pushState(null, "", route);
}

function parseRoute(hash) {
    const [pathPart, queryPart = ""] = (hash || "").replace(/^#\/?/, "").split("?");
    const parts = pathPart.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
    const query = new URLSearchParams(queryPart);
    if (parts[0] === "jobs") return { view: "jobs", jobId: parts[1] || null, status: query.get("status") || "all" };
    if (parts[0] === "collections" && parts[1] === "new") return { view: "collections", create: true };
    if (parts[0] === "collections" && parts[1]) {
        return { view: "collections", collectionId: parts[1], tab: ROUTE_TABS[parts[2]] || "ready" };
    }
    const view = ROUTE_VIEWS[parts.slice(0, 2).join("/")] || ROUTE_VIEWS[parts[0]] || "collections";
    return { view };
}

/**
 * The URL now names another place than the one on screen (back, forward, an address typed in) while a form holds
 * unsaved changes: it asks first, as every other way of leaving does. Staying puts the address back to the place
 * that is on screen, so the URL never lies about what the panel shows.
 */
async function guardRouteChange() {
    if (!hasUnsavedChanges()) return true;
    const onScreen = routeFromState();
    if (location.hash === onScreen) return true;
    if ((await leaveUnsavedChanges()) === "done") return true;
    history.replaceState(null, "", onScreen);
    return false;
}

/** Shows the place the URL names. */
export async function applyRoute() {
    if (!state.dashboardReady) return;
    if (!(await guardRouteChange())) return;
    const route = parseRoute(location.hash);
    applying = true;
    try {
        if (state.currentView !== route.view) switchView(route.view);
        if (route.view === "jobs") {
            if (state.jobListStatusFilter !== route.status) await changeJobsStatusFilter(route.status);
            if (route.jobId && route.jobId !== state.jobDetailId) await openJobDetail(route.jobId);
            if (!route.jobId && state.jobDetailId) closeJobDetail();
        }
        if (route.create) {
            if (!(state.inspectorOpen && !state.selectedCollection)) await openInspector(null);
        } else if (route.collectionId) {
            if (!state.collections.some((collection) => collection.id === route.collectionId)) await loadCollections();
            if (!state.collections.some((collection) => collection.id === route.collectionId)) {
                showToast("That collection does not exist (or is not visible to you).", "error");
                if (state.inspectorOpen) closeInspector();
            } else {
                if (!state.inspectorOpen || state.selectedCollection?.id !== route.collectionId) await openInspector(route.collectionId, { tab: route.tab });
                else if (state.activeTab !== route.tab) activateTab(route.tab);
            }
        } else if (state.inspectorOpen) {
            await requestCloseInspector();
        }
    } finally {
        applying = false;
        // The applied place may differ from the URL (unknown id, disabled tab): show the real one.
        history.replaceState(null, "", routeFromState());
    }
}

export function bindRouter() {
    window.addEventListener("popstate", () => void applyRoute());
}

/** After sign-in the address is /admin/login; show the panel's own address instead. */
export function leaveLoginAddress() {
    if (location.pathname.endsWith("/admin/login")) history.replaceState(null, "", `/admin/${location.hash}`);
}
