import { adminAccountPasswordUrl, adminAuthLoginUrl, adminAuthLogoutUrl, adminAuthSessionUrl, adminMutationRequest, adminSetupUrl, apiRequest, normalizeError, normalizeRequestPath } from "./api.js";
import { initializeDashboard, resetDashboardState, stopDashboardPolling, syncHeaderAction } from "./dashboard.js";
import { formDialog } from "./dialog.js";
import { formatDateTime, setButtonLoading, showErrorToast, showToast } from "./dom.js";
import { elements, state } from "./state.js";
import { syncSaveButtonAccess } from "./views/inspector.js";

// Sign-in is always on. Users come from the server (admin panel: Users); the first admin is created on this page
// with the setup code the server prints while it has no user.

export function getAdminSessionSummary() {
    return state.auth.session;
}

export function setAdminSession(session, capabilities = []) {
    state.auth.authenticated = Boolean(session);
    state.auth.session = session || null;
    state.auth.capabilities = Array.isArray(capabilities) ? capabilities : [];
    state.auth.error = null;
    syncAuthChrome();
}

export function clearAdminSession() {
    state.auth.authenticated = false;
    state.auth.session = null;
    state.auth.capabilities = [];
    syncAuthChrome();
}

export function syncAuthChrome() {
    const session = state.auth.session;
    const setup = state.auth.setupRequired;
    if (elements.authStatus) {
        elements.authStatus.textContent = state.auth.loading
            ? "Checking session..."
            : setup
                ? "No admin yet: create the first one."
                : state.auth.authenticated ? "Signed in" : "Sign in to continue";
    }
    if (elements.authTitle) elements.authTitle.textContent = setup ? "Create the first admin" : "Sign in";
    if (elements.authIntro) {
        elements.authIntro.textContent = setup
            ? "This server has no admin yet. The setup code is in the server's log (with Docker: docker compose logs backend)."
            : "Sign in with your admin account to manage collections, documents and the services RAGStation uses.";
    }
    elements.authLoginForm?.classList.toggle("hidden", setup);
    elements.authSetupForm?.classList.toggle("hidden", !setup);
    if (elements.authError) {
        elements.authError.textContent = state.auth.error || "";
        elements.authError.classList.toggle("hidden", !state.auth.error);
    }
    if (elements.authSessionSummary) {
        elements.authSessionSummary.textContent = session ? session.username : "";
    }
    if (elements.authSessionTenant) {
        elements.authSessionTenant.textContent = session?.tenantId || "-";
    }
    if (elements.authSessionExpiry) {
        elements.authSessionExpiry.textContent = session?.expiresAt ? `signed in until ${formatDateTime(session.expiresAt)}` : "";
    }
    const signedIn = state.auth.authenticated && Boolean(session);
    elements.authSessionBlock?.classList.toggle("lg:block", signedIn);
    if (elements.authBadge) elements.authBadge.textContent = signedIn ? session.role : "Signed out";
    for (const button of [elements.authLogoutButton, elements.authPasswordButton]) {
        if (!button) continue;
        button.classList.toggle("hidden", !signedIn);
        button.disabled = !signedIn;
    }
    // The Users view is for those who may manage users (the server checks every request too).
    elements.navUsers?.classList.toggle("hidden", !canAdminAction("manageUsers"));
    elements.navLocalModels?.classList.toggle("hidden", !canAdminAction("manageRetrievalModels"));
    syncHeaderAction();
    syncSaveButtonAccess();
}

export function shouldPromptForLogin() {
    return !state.auth.authenticated;
}

export function setDashboardVisible(visible) {
    if (elements.dashboardShell) {
        elements.dashboardShell.classList.toggle("hidden", !visible);
    }
    if (elements.authShell) {
        elements.authShell.classList.toggle("hidden", visible);
    }
    // The setup wizard opens over a loaded dashboard (initializeDashboard); signing in or out closes it.
    elements.setupWizardShell?.classList.add("hidden");
}

export function resetAuthForm() {
    for (const input of [elements.authPassword, elements.setupPassword, elements.setupPasswordAgain, elements.setupCode]) {
        if (input) input.value = "";
    }
}

export function normalizeAdminActionPath(url) {
    return normalizeRequestPath(url);
}

/** Whether the session may do this, from the capabilities the server returned (the server checks every request). */
export function canAdminAction(capability) {
    return state.auth.capabilities.includes(capability);
}

/** Whether the server has no user yet (the setup form instead of sign-in). */
async function loadSetupRequired() {
    try {
        state.auth.setupRequired = Boolean((await apiRequest(adminSetupUrl()))?.required);
    } catch {
        state.auth.setupRequired = false;
    }
}

/** True when signed in. Otherwise the page shows sign-in, or the setup form while there is no user. */
export async function loadAdminSession() {
    state.auth.loading = true;
    state.auth.error = null;
    syncAuthChrome();
    try {
        const data = await apiRequest(adminAuthSessionUrl());
        state.auth.setupRequired = false;
        setAdminSession(data?.session ?? null, data?.capabilities);
        return Boolean(data?.session);
    } catch (error) {
        const normalized = normalizeError(error);
        if (normalized.status === 401 || normalized.code === "UNAUTHORIZED") {
            clearAdminSession();
            await loadSetupRequired();
            return false;
        }
        state.auth.error = normalized.message;
        syncAuthChrome();
        throw error;
    } finally {
        state.auth.loading = false;
        syncAuthChrome();
    }
}

async function openDashboardWith(data) {
    if (!data?.session) {
        throw normalizeError(null, { status: 0, code: "INVALID_AUTH_RESPONSE", message: "The server did not confirm the sign-in. Try again." });
    }
    state.auth.setupRequired = false;
    setAdminSession(data.session, data.capabilities);
    resetAuthForm();
    resetDashboardState();
    setDashboardVisible(true);
    // True when the one-time setup wizard took the dashboard's place.
    return initializeDashboard();
}

export async function loginAdmin(event) {
    event?.preventDefault?.();
    const username = elements.authUsername?.value.trim();
    const password = elements.authPassword?.value || "";
    if (!username || !password) {
        state.auth.error = "Username and password are required.";
        syncAuthChrome();
        return;
    }

    try {
        setButtonLoading(elements.authLoginButton, true, "Signing in...");
        await openDashboardWith(await apiRequest(adminAuthLoginUrl(), {
            method: "POST",
            body: JSON.stringify({ username, password }),
        }));
    } catch (error) {
        state.auth.error = normalizeError(error).message;
        syncAuthChrome();
    } finally {
        setButtonLoading(elements.authLoginButton, false, "Sign in");
    }
}

/** First start: creates the first admin with the setup code from the server's log, then signs in. */
export async function completeSetup(event) {
    event?.preventDefault?.();
    const setupCode = elements.setupCode?.value.trim() || "";
    const username = elements.setupUsername?.value.trim() || "";
    const password = elements.setupPassword?.value || "";
    if (!setupCode || !username || !password) {
        state.auth.error = "The setup code, a username and a password are required.";
        syncAuthChrome();
        return;
    }
    if (password !== (elements.setupPasswordAgain?.value || "")) {
        state.auth.error = "The two passwords are not the same.";
        syncAuthChrome();
        return;
    }
    try {
        setButtonLoading(elements.setupButton, true, "Creating...");
        const wizardShown = await openDashboardWith(await apiRequest(adminSetupUrl(), {
            method: "POST",
            body: JSON.stringify({ setupCode, username, password }),
        }));
        // Normally the one-time setup wizard (default vector database and embedding model) is shown now.
        showToast(
            wizardShown
                ? "Admin created. Choose the databases and models next."
                : "Admin created. Next: add an embedding or chat service (Ollama, OpenAI, ...) under Embedding services and Chat services. "
                    + "The built-in model needs no setup, so you can also start with a collection right away.",
            "success",
        );
    } catch (error) {
        const normalized = normalizeError(error);
        state.auth.error = normalized.message;
        // Someone else finished the setup meanwhile: show sign-in instead of the setup form.
        if (normalized.code === "SETUP_DONE") await loadSetupRequired();
        syncAuthChrome();
    } finally {
        setButtonLoading(elements.setupButton, false, "Create the first admin");
    }
}

/** Changes the signed-in user's password; the server ends the user's other sessions and renews this one. */
export async function changeOwnPassword() {
    const values = await formDialog({
        title: "Change password",
        message: "Your other sessions are signed out.",
        confirmLabel: "Change password",
        fields: [
            { name: "currentPassword", label: "Current password", type: "password", autocomplete: "current-password" },
            { name: "newPassword", label: "New password", type: "password", autocomplete: "new-password" },
            { name: "again", label: "New password again", type: "password", autocomplete: "new-password" },
        ],
        validate: (input) => (input.newPassword !== input.again ? "The two new passwords are not the same." : null),
    });
    if (!values) return;
    try {
        const data = await adminMutationRequest(adminAccountPasswordUrl(), {
            method: "PUT",
            body: JSON.stringify({ currentPassword: values.currentPassword, newPassword: values.newPassword }),
        });
        setAdminSession(data.session, data.capabilities);
        showToast("Password changed.", "success");
    } catch (error) {
        showErrorToast(error, "Could not change the password");
    }
}

/** The session ended (expired, revoked or the server restarted): back to sign-in, once. */
export function handleSessionExpired() {
    if (!state.auth.authenticated) return;
    stopDashboardPolling();
    clearAdminSession();
    resetDashboardState();
    setDashboardVisible(false);
    state.auth.error = "Your session has ended. Sign in again.";
    syncAuthChrome();
    elements.authUsername?.focus();
}

export async function logoutAdmin() {
    try {
        setButtonLoading(elements.authLogoutButton, true, "Signing out...");
        await apiRequest(adminAuthLogoutUrl(), { method: "POST" });
    } catch (error) {
        console.warn("Logout failed", error);
    } finally {
        clearAdminSession();
        resetAuthForm();
        stopDashboardPolling();
        resetDashboardState();
        setDashboardVisible(false);
        syncAuthChrome();
        setButtonLoading(elements.authLogoutButton, false, "Sign out");
    }
}
