import { adminMutationRequest, adminUsersUrl, adminUserUrl, apiRequest } from "../api.js";
import { canAdminAction, loadAdminSession } from "../auth.js";
import { confirmDialog, formDialog } from "../dialog.js";
import { clearNode, createButton, createEl, formatDateTime, showErrorToast, showToast } from "../dom.js";
import { elements, state } from "../state.js";
import { registerForm } from "../unsavedUi.js";

// Users (admins): who may sign in and with which role. A client of GET/POST/PATCH/DELETE /v1/admin/users: the roles
// and what each may do, and the password and username rules, come from the API.

const CARD = "rounded-lg border border-slate-200 bg-white p-6 shadow-xs";
const CARD_TITLE = "text-sm font-bold uppercase text-slate-500";
const INPUT = "w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none";

export function emptyUsersState() {
    return { loaded: false, loading: false, data: null, error: null };
}

export async function loadUsers() {
    if (!canAdminAction("manageUsers")) return;
    state.users.loading = true;
    try {
        state.users.data = await apiRequest(adminUsersUrl());
        state.users.error = null;
        state.users.loaded = true;
    } catch (error) {
        state.users.error = error;
        showErrorToast(error, "Could not load the users");
    } finally {
        state.users.loading = false;
        renderUsers();
    }
}

function roleSelect(roles, selected, id) {
    const select = createEl("select", "rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm focus:border-indigo-500 focus:outline-none");
    if (id) select.id = id;
    roles.forEach(({ role }) => {
        const option = createEl("option", "", role);
        option.value = role;
        select.appendChild(option);
    });
    select.value = selected;
    return select;
}

/** "viewer: read · operator: read, createCollection, ..." from the roles the server returned. */
function rolesInWords(roles) {
    return roles.map(({ role, capabilities }) => `${role}: ${capabilities.join(", ")}`);
}

export function renderUsers() {
    const grid = elements.usersGrid;
    if (!grid) return;
    clearNode(grid);
    const data = state.users.data;
    if (!data) {
        grid.appendChild(createEl("p", "text-sm text-slate-500", state.users.error ? "Could not load the users." : "Loading the users..."));
        return;
    }
    const me = state.auth.session?.username;

    const list = createEl("section", CARD);
    list.appendChild(createEl("h3", `mb-1 ${CARD_TITLE}`, "Users"));
    list.appendChild(createEl("p", "mb-4 text-xs text-slate-500", "Who may sign in to this panel. A change applies at once, also to open sessions; a removed user is signed out."));
    const table = createEl("table", "w-full text-left text-sm");
    const head = createEl("tr", "border-b border-slate-100 text-xs uppercase tracking-wider text-slate-500");
    ["Username", "Role", "Added", ""].forEach((title) => head.appendChild(createEl("th", "px-3 py-2 font-semibold", title)));
    table.appendChild(createEl("thead")).appendChild(head);
    const body = createEl("tbody");
    data.users.forEach((user) => {
        const row = createEl("tr", "border-b border-slate-50");
        const name = createEl("td", "px-3 py-2 font-medium text-slate-800", user.username);
        if (user.username === me) name.appendChild(createEl("span", "ml-2 text-xs font-normal text-slate-500", "(you)"));
        row.appendChild(name);
        const roleCell = createEl("td", "px-3 py-2");
        const select = roleSelect(data.roles, user.role);
        select.setAttribute("aria-label", `Role of ${user.username}`);
        select.addEventListener("change", () => void changeRole(user, select));
        roleCell.appendChild(select);
        row.appendChild(roleCell);
        row.appendChild(createEl("td", "px-3 py-2 text-xs text-slate-500", `${formatDateTime(user.createdAt)} by ${user.createdBy}`));
        const actions = createEl("td", "px-3 py-2 text-right whitespace-nowrap space-x-3");
        actions.appendChild(createButton("New password", "text-xs font-medium text-indigo-600 hover:text-indigo-800", () => void setPassword(user)));
        actions.appendChild(createButton("Remove", "text-xs font-medium text-rose-600 hover:text-rose-800", () => void removeUser(user)));
        row.appendChild(actions);
        body.appendChild(row);
    });
    table.appendChild(body);
    list.appendChild(table);
    grid.appendChild(list);

    const add = createEl("section", CARD);
    add.appendChild(createEl("h3", `mb-1 ${CARD_TITLE}`, "Add a user"));
    add.appendChild(createEl("p", "mb-4 text-xs text-slate-500", `Username: ${data.usernameRule}. Password: at least ${data.passwordRule.minLength} characters. Give it to the person yourself; they can change it after signing in.`));
    const form = createEl("form", "grid grid-cols-1 gap-3 md:grid-cols-4 md:items-end");
    const field = (labelText, input) => {
        const label = createEl("label", "block text-sm text-slate-700");
        label.appendChild(createEl("span", "mb-1 block text-xs font-semibold uppercase tracking-wider text-slate-500", labelText));
        label.appendChild(input);
        return label;
    };
    const username = createEl("input", INPUT);
    username.autocomplete = "off";
    const password = createEl("input", INPUT);
    password.type = "password";
    password.autocomplete = "new-password";
    const role = roleSelect(data.roles, "viewer");
    role.className = INPUT;
    const submit = createEl("button", "rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-xs hover:bg-indigo-700", "Add user");
    submit.type = "submit";
    form.append(field("Username", username), field("Password", password), field("Role", role), submit);
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        void addUser({ username: username.value.trim(), password: password.value, role: role.value }, form);
    });
    add.appendChild(form);
    grid.appendChild(add);
    // A half-filled "Add a user" is guarded like a settings form: its baseline is the empty form.
    registerForm({
        id: "new-user",
        name: "the new user",
        scope: "session",
        root: form,
        read: () => ({ username: username.value.trim(), password: password.value, role: role.value }),
        baseline: { username: "", password: "", role: role.value },
        restore: (values) => {
            username.value = values.username || "";
            password.value = values.password || "";
            role.value = values.role || "viewer";
        },
        save: () => addUser({ username: username.value.trim(), password: password.value, role: role.value }, form),
        dot: { view: "users" },
        fields: () => ({ username, password, role }),
    });

    const roles = createEl("section", CARD);
    roles.appendChild(createEl("h3", `mb-3 ${CARD_TITLE}`, "What each role may do"));
    const roleList = createEl("ul", "list-disc space-y-1 pl-5 text-xs text-slate-600");
    rolesInWords(data.roles).forEach((line) => roleList.appendChild(createEl("li", "", line)));
    roles.appendChild(roleList);
    grid.appendChild(roles);
}

/** True when the user was added, so a guard knows whether to go on. */
async function addUser(input, form) {
    try {
        await adminMutationRequest(adminUsersUrl(), { method: "POST", body: JSON.stringify(input) });
        showToast(`User ${input.username.toLowerCase()} added.`, "success");
        form.reset();
        await loadUsers();
        return true;
    } catch (error) {
        showErrorToast(error, "Could not add the user");
        return false;
    }
}

async function changeRole(user, select) {
    try {
        await adminMutationRequest(adminUserUrl(user.username), { method: "PATCH", body: JSON.stringify({ role: select.value }) });
        showToast(`${user.username} is now ${select.value}.`, "success");
        // One's own role: what this session may do changed too.
        if (user.username === state.auth.session?.username) await loadAdminSession();
        await loadUsers();
    } catch (error) {
        select.value = user.role;
        showErrorToast(error, "Could not change the role");
    }
}

async function setPassword(user) {
    const values = await formDialog({
        title: `New password for ${user.username}`,
        message: "Their open sessions are signed out. Give the new password to them yourself.",
        confirmLabel: "Set password",
        fields: [
            { name: "password", label: "New password", type: "password", autocomplete: "new-password" },
            { name: "again", label: "New password again", type: "password", autocomplete: "new-password" },
        ],
        validate: (input) => (input.password !== input.again ? "The two passwords are not the same." : null),
    });
    if (!values) return;
    try {
        await adminMutationRequest(adminUserUrl(user.username), { method: "PATCH", body: JSON.stringify({ password: values.password }) });
        showToast(`New password set for ${user.username}.`, "success");
    } catch (error) {
        showErrorToast(error, "Could not set the password");
    }
}

async function removeUser(user) {
    const confirmed = await confirmDialog({
        title: `Remove ${user.username}?`,
        message: "They are signed out at once and can no longer sign in. Their entries in the audit log stay.",
        confirmLabel: "Remove",
        danger: true,
    });
    if (!confirmed) return;
    try {
        await adminMutationRequest(adminUserUrl(user.username), { method: "DELETE" });
        showToast(`${user.username} removed.`, "success");
        await loadUsers();
    } catch (error) {
        showErrorToast(error, "Could not remove the user");
    }
}
