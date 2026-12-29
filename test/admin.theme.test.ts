import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

/**
 * The light/dark screen (issue #150): the controller behind the two theme buttons
 * (admin/js/theme.js) and the markup that carries them. The controller is the module's own with
 * its dependencies injected — a storage that may throw, a matchMedia list, the element that
 * carries the attribute — the way the panel tests drive the real modules (the harness of
 * admin.useInAppTab.test.ts and admin.documentsTab.includeInSearch.test.ts).
 */

const { createThemeController, initTheme, THEME_STORAGE_KEY } = await import(
    new URL("../admin/js/theme.js", import.meta.url).href
) as { createThemeController: (deps: unknown) => { theme: string; toggle(): void }, initTheme: () => { theme: string; toggle(): void }, THEME_STORAGE_KEY: string };

function stubStorage(initial: Record<string, string> = {}, options: { throwOnRead?: boolean; throwOnWrite?: boolean } = {}) {
    const data = { ...initial };
    return {
        getItem(key: string) {
            if (options.throwOnRead) throw new Error("blocked");
            return data[key] ?? null;
        },
        setItem(key: string, value: string) {
            if (options.throwOnWrite) throw new Error("blocked");
            data[key] = value;
        },
        data,
    };
}

function stubMedia(matches: boolean) {
    const listeners: Array<() => void> = [];
    return {
        matches,
        addEventListener(_name: string, handler: () => void) {
            listeners.push(handler);
        },
        /** What the operating system changing its setting does. */
        setMatches(value: boolean) {
            this.matches = value;
            listeners.forEach((handler) => handler());
        },
    };
}

function stubRoot() {
    const attributes: Record<string, string> = {};
    return { attributes, setAttribute(name: string, value: string) { attributes[name] = value; } };
}

describe("the theme controller (admin/js/theme.js)", () => {
    it("with no choice the panel follows the system, live", () => {
        const storage = stubStorage();
        const media = stubMedia(false);
        const root = stubRoot();
        const controller = createThemeController({ storage, mediaQuery: media, root });
        assert.equal(controller.theme, "light");
        assert.equal(root.attributes["data-theme"], "light");
        media.setMatches(true);
        assert.equal(controller.theme, "dark");
        assert.equal(root.attributes["data-theme"], "dark");
        media.setMatches(false);
        assert.equal(root.attributes["data-theme"], "light");
    });

    it("a press switches and is remembered for this browser", () => {
        const storage = stubStorage();
        const root = stubRoot();
        const controller = createThemeController({ storage, mediaQuery: stubMedia(false), root });
        controller.toggle();
        assert.equal(controller.theme, "dark");
        assert.equal(root.attributes["data-theme"], "dark");
        assert.equal(storage.data[THEME_STORAGE_KEY], "dark", "the choice is remembered");
        controller.toggle();
        assert.equal(controller.theme, "light");
        assert.equal(storage.data[THEME_STORAGE_KEY], "light");
    });

    it("a reload keeps the choice, even against the system", () => {
        // The storage of the press above, as the next page load finds it.
        const storage = stubStorage({ [THEME_STORAGE_KEY]: "dark" });
        const media = stubMedia(false);
        const root = stubRoot();
        const controller = createThemeController({ storage, mediaQuery: media, root });
        assert.equal(controller.theme, "dark", "the choice wins over a light system");
        media.setMatches(false);
        assert.equal(controller.theme, "dark");
    });

    it("a system change is followed only while there is no choice", () => {
        const storage = stubStorage();
        const media = stubMedia(false);
        const root = stubRoot();
        const controller = createThemeController({ storage, mediaQuery: media, root });
        media.setMatches(true);
        assert.equal(controller.theme, "dark", "no choice: the system is followed");
        controller.toggle();
        assert.equal(storage.data[THEME_STORAGE_KEY], "light", "the press made a choice (light)");
        media.setMatches(false);
        assert.equal(controller.theme, "light", "and the system is no longer followed");
        media.setMatches(true);
        assert.equal(root.attributes["data-theme"], "light");
    });

    it("storage that throws does not break the panel", () => {
        const media = stubMedia(true);
        const root = stubRoot();
        const broken = createThemeController({
            storage: stubStorage({}, { throwOnRead: true, throwOnWrite: true }),
            mediaQuery: media,
            root,
        });
        assert.equal(broken.theme, "dark", "a read that throws falls back to the system");
        broken.toggle();
        assert.equal(broken.theme, "light", "a write that throws still switches this page");
        assert.equal(root.attributes["data-theme"], "light");
        media.setMatches(false);
        assert.equal(broken.theme, "light", "the failed write left no choice to follow");
    });

    /** Runs with a browser that blocks site data: reading window.localStorage itself throws. */
    function withBlockedStorage<T>(systemDark: boolean, run: (root: ReturnType<typeof stubRoot>) => T): T {
        const globals = globalThis as unknown as Record<string, unknown>;
        const before = { window: globals.window, document: globals.document };
        const root = stubRoot();
        const blocked = { get localStorage(): never { throw new Error("SecurityError"); }, matchMedia: () => stubMedia(systemDark) };
        globals.window = blocked;
        globals.document = { getElementById: () => null, documentElement: root };
        try {
            return run(root);
        } finally {
            Object.assign(globals, before);
        }
    }

    it("a browser that blocks site data still starts the panel, on the system's screen", () => {
        withBlockedStorage(true, (root) => {
            const controller = initTheme();
            assert.equal(root.attributes["data-theme"], "dark");
            controller.toggle();
            assert.equal(root.attributes["data-theme"], "light");
        });
    });

    it("the script in the page head follows the system too when storage is blocked", async () => {
        const html = await fs.readFile(path.resolve(process.cwd(), "admin", "index.html"), "utf8");
        const script = html.slice(html.indexOf("<script>") + "<script>".length, html.indexOf("</script>"));
        for (const [systemDark, expected] of [[true, "dark"], [false, "light"]] as const) {
            withBlockedStorage(systemDark, (root) => {
                const { window, document } = globalThis as unknown as Record<string, any>;
                const throwing = { getItem() { throw new Error("SecurityError"); } };
                new Function("window", "document", "localStorage", script)(window, document, throwing);
                assert.equal(root.attributes["data-theme"], expected);
            });
        }
    });
});

describe("the theme buttons in the panel", () => {
    async function readAdminFile(fileName: string): Promise<string> {
        return fs.readFile(path.resolve(process.cwd(), "admin", fileName), "utf8");
    }

    it("are on the sign-in screen and in the header, with a name that says what a press does", async () => {
        const html = await readAdminFile("index.html");
        const js = await readAdminFile("js/theme.js");
        for (const id of ["btnThemeToggle", "btnThemeToggleAuth"]) {
            assert.ok(html.includes(`id="${id}"`), `${id} is in the page`);
            assert.ok(html.includes(`id="${id}" type="button"`), `${id} is a button`);
            // The accessible name says what a press does, not what the screen is; the module keeps
            // it in step with the theme it shows.
            assert.ok(html.includes(`id="${id}" type="button" class="`), id);
        }
        assert.match(html, /id="btnThemeToggle"[^>]*aria-label="Switch to dark theme"/);
        assert.match(html, /id="btnThemeToggleAuth"[^>]*aria-label="Switch to dark theme"/);
        // Both buttons carry the sun and the moon as inline SVG (no new dependency) and the module
        // swaps them and the name; no innerHTML anywhere in the panel.
        for (const match of html.matchAll(/id="btnThemeToggle(Auth)?"[^>]*>([\s\S]*?)<\/button>/g)) {
            assert.match(match[2], /data-theme-icon="moon"/, "the moon shows while light");
            assert.match(match[2], /data-theme-icon="sun"/, "the sun shows while dark");
            assert.match(match[2], /<svg/, "inline SVG");
        }
        assert.ok(js.includes('button.setAttribute("aria-label", label);'), "the name follows the theme");
        assert.ok(js.includes('Switch to ${theme === "dark" ? "light" : "dark"} theme'));
        assert.ok(!js.includes(".innerHTML"));
    });

    it("set the screen before the first paint, with the same key the module remembers", async () => {
        const html = await readAdminFile("index.html");
        const js = await readAdminFile("js/theme.js");
        const scriptStart = html.indexOf("<script>");
        const styleLinks = html.indexOf('<link rel="stylesheet"');
        assert.ok(scriptStart > -1 && scriptStart < styleLinks, "the inline script runs before any stylesheet");
        assert.ok(html.slice(scriptStart, styleLinks).includes("ragstation-theme"), "the pre-paint script reads the same key");
        assert.ok(js.includes(`export const THEME_STORAGE_KEY = "ragstation-theme";`), "the module exports it");
        // Blocked storage or no matchMedia: the light screen, as always — the panel never breaks.
        assert.match(html.slice(scriptStart, styleLinks), /catch/);
        assert.match(html.slice(scriptStart, styleLinks), /prefers-color-scheme: dark/);
    });

    it("main.js keeps the screen live after the parse", async () => {
        const js = await readAdminFile("js/main.js");
        assert.ok(js.includes('import { initTheme } from "./theme.js";'));
        assert.ok(js.includes("initTheme();"));
    });
});
