/**
 * The panel's light/dark screen (issue #150).
 *
 * With no choice made, the panel follows the operating system's setting, live. After a press of the
 * theme button the choice wins and is remembered in this browser (localStorage). The choice is a
 * display preference of this browser, not a copy of the API's data: the panel stays a pure client
 * of the server.
 *
 * admin/index.html sets the same attribute before the first paint (an inline script in its head,
 * so a dark page never flashes light); this module keeps it live and answers the two theme
 * buttons (the header's and the sign-in screen's).
 */

export const THEME_STORAGE_KEY = "ragstation-theme";

/**
 * The theme controller, with its dependencies injected so the tests can drive it:
 * `storage` (localStorage, or null; it may throw — blocked storage must not break the panel),
 * `mediaQuery` (a matchMedia list for the system setting), `root` (the element that carries
 * `data-theme`, i.e. documentElement) and `onApply` (what the buttons show for a theme).
 */
export function createThemeController({ storage, mediaQuery, root, onApply }) {
    const readChoice = () => {
        try {
            const saved = storage.getItem(THEME_STORAGE_KEY);
            return saved === "light" || saved === "dark" ? saved : null;
        } catch {
            // Blocked or broken storage: the panel still works, the choice just is not remembered.
            return null;
        }
    };

    let choice = readChoice();
    const resolve = () => choice ?? (mediaQuery.matches ? "dark" : "light");
    const apply = () => {
        const theme = resolve();
        root.setAttribute("data-theme", theme);
        onApply?.(theme);
    };

    // A system change is followed only while there is no choice of this browser.
    mediaQuery.addEventListener?.("change", () => {
        if (!choice) apply();
    });
    apply();

    return {
        get theme() {
            return resolve();
        },
        /** What the button's press does: the opposite of what shows, remembered for this browser. */
        toggle() {
            choice = resolve() === "dark" ? "light" : "dark";
            try {
                storage.setItem(THEME_STORAGE_KEY, choice);
            } catch {
                // Blocked storage: the new theme still shows, for this page.
            }
            apply();
        },
    };
}

/** This browser's storage, or null: with site data blocked, reading `window.localStorage` itself throws. */
function browserStorage() {
    try {
        return window.localStorage;
    } catch {
        return null;
    }
}

/** Wires the two theme buttons to the controller; called once from main.js. */
export function initTheme() {
    const buttons = ["btnThemeToggle", "btnThemeToggleAuth"]
        .map((id) => document.getElementById(id))
        .filter(Boolean);
    const controller = createThemeController({
        storage: browserStorage(),
        mediaQuery: window.matchMedia("(prefers-color-scheme: dark)"),
        root: document.documentElement,
        onApply: (theme) => buttons.forEach((button) => syncThemeButton(button, theme)),
    });
    buttons.forEach((button) => button.addEventListener("click", () => controller.toggle()));
    return controller;
}

/** The icon shows what a press does: the moon while light (press: dark), the sun while dark. */
function syncThemeButton(button, theme) {
    const showing = theme === "dark" ? "sun" : "moon";
    const label = `Switch to ${theme === "dark" ? "light" : "dark"} theme`;
    button.setAttribute("aria-label", label);
    button.title = label;
    button.querySelectorAll("[data-theme-icon]").forEach((icon) => {
        icon.classList.toggle("hidden", icon.getAttribute("data-theme-icon") !== showing);
    });
}
