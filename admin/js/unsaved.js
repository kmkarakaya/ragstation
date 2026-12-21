/**
 * The rules behind the panel's unsaved changes: what a form holds now against the values it was loaded with.
 *
 * Dirty means "differs from what was saved", never "was touched": a field put back to its old value is clean
 * again, and a form the code fills itself (a server default arriving late, a checked model's suggestions) takes
 * the new values as its baseline. There is no DOM here, so the rules run in the tests without a browser; the
 * drawing — the bottom bar, the field markers, the menu and tab dots, the question and beforeunload — is
 * admin/js/unsavedUi.js, which registers each form with createFormTracker through it.
 */

/** Whether two values are the same: primitives by value, arrays and objects field by field. */
export function valuesEqual(a, b) {
    if (a === b) return true;
    if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
    return JSON.stringify(a) === JSON.stringify(b);
}

/** The keys whose value differs from the baseline, the keys the form reads first. */
export function changedKeys(current, baseline) {
    const now = current || {};
    const saved = baseline || {};
    const keys = [...new Set([...Object.keys(now), ...Object.keys(saved)])];
    return keys.filter((key) => !valuesEqual(now[key], saved[key]));
}

/**
 * One form's tracking, from three functions the form provides: `read()` (what the fields hold now), `restore(values)`
 * (put a baseline back into the fields) and `save()` (the form's own save; resolves false when it did not go
 * through). `baseline` is what was loaded, and every method reads the fields again, so the tracking follows the
 * form instead of keeping its own copy of the values.
 */
export function createFormTracker(spec) {
    const { id, name, read, restore = null, save = null } = spec;
    let baseline = { ...(spec.baseline || {}) };
    let disposed = false;

    const tracker = {
        id,
        name,
        /** What the fields hold now (the form's own reading; a view re-baselines a key the code filled). */
        read,
        /** The keys that differ from what was loaded ([] once the form is gone). */
        changed() {
            return disposed ? [] : changedKeys(read(), baseline);
        },
        isDirty() {
            return tracker.changed().length > 0;
        },
        /** Whether the form is gone — its view closed or was redrawn — so what it held was not saved. */
        isDisposed() {
            return disposed;
        },
        baseline() {
            return baseline;
        },
        /** Takes what the form holds now as what was loaded (a form filled from the server, or saved). */
        setBaseline(values = read()) {
            baseline = { ...(values || {}) };
        },
        /** Puts the loaded values back into the fields, which makes the form clean again. */
        discard() {
            restore?.(baseline);
            tracker.setBaseline();
        },
        /** Runs the form's own save; true when it went through, and then the new values are the baseline. */
        async save() {
            if (disposed) return true;
            if (typeof save !== "function") return true;
            const saved = await save();
            if (saved !== false) tracker.setBaseline();
            return saved !== false;
        },
        dispose() {
            disposed = true;
        },
    };
    return tracker;
}

/** The dirty forms of the ones given. */
export function dirtyFormsOf(forms) {
    return forms.filter((form) => form.isDirty());
}

/**
 * Saves the dirty forms one after another, in the order they registered; stops at the first that fails.
 * A save can close or redraw the view another dirty form lives in — saving a collection's settings closes the
 * inspector, and the prompt and the key form registered in it go with it — so a form that is gone before its
 * turn comes back by name in `lost`, and `saved` is false: its changes were not saved, and saying nothing would
 * let the person believe they were.
 */
export async function saveAll(forms) {
    const lost = [];
    for (const form of dirtyFormsOf(forms)) {
        if (form.isDisposed()) {
            lost.push(form.name);
            continue;
        }
        const saved = await form.save();
        if (!saved) return { saved: false, failed: form.id, lost };
    }
    return { saved: lost.length === 0, failed: null, lost };
}

/** Puts the loaded values back into every dirty form. */
export function discardAll(forms) {
    dirtyFormsOf(forms).forEach((form) => form.discard());
}

/**
 * What leaving does to the dirty forms. `decide(forms)` is the question (admin/js/unsavedUi.js) and answers
 * "save" (save them all), "discard" (put the loaded values back) or "stay" (do nothing); `proceed()` is the
 * navigation the user asked for. Returns "done" when it ran, "stay" when the user stayed, "failed" when a save
 * did not go through (the user stays and sees the form's own error). `report(result)` hears what saveAll could
 * not save: a form has its own error message, a form another save closed does not.
 */
export async function runGuard({ forms, decide, proceed, report = null }) {
    const dirty = dirtyFormsOf(forms);
    if (dirty.length === 0) {
        await proceed?.();
        return "done";
    }
    const choice = (await decide?.(dirty)) || "stay";
    if (choice === "stay") return "stay";
    if (choice === "save") {
        const result = await saveAll(dirty);
        if (!result.saved) {
            report?.(result);
            return "failed";
        }
    } else {
        discardAll(dirty);
    }
    await proceed?.();
    return "done";
}