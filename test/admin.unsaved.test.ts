import assert from "node:assert/strict";
import { before, describe, it } from "node:test";

/**
 * The unsaved-changes rules of the admin panel (admin/js/unsaved.js), the way the panel uses them: a form is a
 * set of values it reads and puts back, a baseline of what was loaded, and its own save. The module has no DOM
 * (admin/js/unsavedUi.js draws the bar, the dots and the question), so it is loaded here as it is in the browser
 * and driven directly, as test/admin.uploads.test.ts does for the upload bookkeeping.
 */

type Values = Record<string, unknown>;

type Tracker = {
  id: string;
  name: string;
  read(): Values;
  changed(): string[];
  isDirty(): boolean;
  isDisposed(): boolean;
  baseline(): Values;
  setBaseline(values?: Values): void;
  discard(): void;
  save(): Promise<boolean>;
  dispose(): void;
};

type Unsaved = {
  valuesEqual(a: unknown, b: unknown): boolean;
  changedKeys(current: Values, baseline: Values): string[];
  createFormTracker(spec: { id: string; name: string; read(): Values; restore?(values: Values): void; save?(): Promise<boolean> | boolean; baseline?: Values }): Tracker;
  dirtyFormsOf(forms: Tracker[]): Tracker[];
  saveAll(forms: Tracker[]): Promise<{ saved: boolean; failed: string | null; lost: string[] }>;
  discardAll(forms: Tracker[]): void;
  runGuard(options: { forms: Tracker[]; decide?(forms: Tracker[]): Promise<string>; proceed?(): Promise<void>; report?(result: { saved: boolean; failed: string | null; lost: string[] }): void }): Promise<string>;
};

/** One form: what it is called, the values it holds, how often it was saved, whether its save fails and what its save does after it. */
type Harness = { id: string; name: string; values: Values; saves: number; fails: boolean; tracker: Tracker; asks: string[]; afterSave?: () => void };

function settingsForm(overrides: Partial<Harness> = {}): Harness {
  const harness: Harness = { id: "collection-settings", name: "the collection settings", values: { displayName: "Sample", chunkSize: 800, ocr: false }, saves: 0, fails: false, asks: [], tracker: null as unknown as Tracker };
  Object.assign(harness, overrides);
  harness.tracker = unsaved.createFormTracker({
    id: harness.id,
    name: harness.name,
    read: () => ({ ...harness.values }),
    baseline: { ...harness.values },
    restore: (baseline) => {
      harness.values = { ...baseline };
    },
    save: async () => {
      harness.saves += 1;
      const saved = !harness.fails;
      if (saved) harness.afterSave?.();
      return saved;
    },
  });
  return harness;
}

let unsaved: Unsaved;

before(async () => {
  unsaved = (await import(new URL("../admin/js/unsaved.js", import.meta.url).href)) as Unsaved;
});

describe("admin panel unsaved changes", () => {
  it("compares values the way the forms hold them", () => {
    assert.equal(unsaved.valuesEqual(800, 800), true);
    assert.equal(unsaved.valuesEqual("800", 800), false, "the form reads a number as a number");
    assert.equal(unsaved.valuesEqual(null, undefined), true, "an emptied optional field is the saved null");
    assert.equal(unsaved.valuesEqual(["a", "b"], ["b", "a"]), false, "the order of a list is part of it");
    assert.equal(unsaved.valuesEqual(["a", "b"], ["a", "b"]), true);
    assert.deepEqual(unsaved.changedKeys({ a: 1, b: 2 }, { a: 1, b: 3 }), ["b"]);
    assert.deepEqual(unsaved.changedKeys({ a: 1 }, { a: 1, c: 2 }), ["c"], "a key the form no longer reads counts too");
  });

  it("is dirty only while a value differs from what was loaded", () => {
    const form = settingsForm();
    assert.equal(form.tracker.isDirty(), false, "a form nobody touched is clean");
    assert.deepEqual(form.tracker.changed(), []);
    form.values.chunkSize = 900;
    assert.equal(form.tracker.isDirty(), true);
    assert.deepEqual(form.tracker.changed(), ["chunkSize"], "only the field that changed is named");
    form.values.displayName = "Other";
    assert.deepEqual(form.tracker.changed(), ["displayName", "chunkSize"], "in the order the form reads them");
  });

  it("is clean again when a field is put back to its loaded value", () => {
    const form = settingsForm();
    form.values.chunkSize = 900;
    form.values.ocr = true;
    assert.equal(form.tracker.isDirty(), true);
    form.values.chunkSize = 800;
    assert.equal(form.tracker.isDirty(), true, "one field is still changed");
    assert.deepEqual(form.tracker.changed(), ["ocr"]);
    form.values.ocr = false;
    assert.equal(form.tracker.isDirty(), false, "nothing differs any more");
    assert.deepEqual(form.tracker.changed(), []);
  });

  it("takes the saved values as the baseline after a save", async () => {
    const form = settingsForm();
    form.values.chunkSize = 900;
    assert.equal(await form.tracker.save(), true);
    assert.equal(form.saves, 1);
    assert.deepEqual(form.tracker.baseline(), { displayName: "Sample", chunkSize: 900, ocr: false }, "what was saved is the new loaded value");
    assert.equal(form.tracker.isDirty(), false);
    // A save that did not go through leaves the form dirty, so a guard stays on the page.
    form.fails = true;
    form.values.chunkSize = 1000;
    assert.equal(await form.tracker.save(), false);
    assert.equal(form.tracker.isDirty(), true);
    assert.deepEqual(form.tracker.changed(), ["chunkSize"]);
  });

  it("reads the baseline again after a save that redrew the form", async () => {
    // The chat choice (admin/js/views/chatSettings.js): a successful save redraws the form and puts what the
    // server saved into the fields, so the baseline is what they hold afterwards — not what the person typed.
    const form = settingsForm();
    form.afterSave = () => {
      form.values = { ...form.values, displayName: "Sample two" };
    };
    form.values.displayName = "  Sample two  ";
    assert.equal(form.tracker.isDirty(), true);
    assert.equal(await form.tracker.save(), true);
    assert.deepEqual(form.tracker.baseline(), { displayName: "Sample two", chunkSize: 800, ocr: false });
    assert.equal(form.tracker.isDirty(), false, "the redraw the save leaves behind is the new loaded state");
  });

  it("puts the loaded values back on discard", () => {
    const form = settingsForm();
    form.values.displayName = "Renamed";
    form.values.chunkSize = 100;
    form.tracker.discard();
    assert.deepEqual(form.values, { displayName: "Sample", chunkSize: 800, ocr: false });
    assert.equal(form.tracker.isDirty(), false);
  });

  it("takes what the code filled as the baseline (a server default arriving late)", () => {
    const form = settingsForm();
    form.values.ocr = true;
    assert.equal(form.tracker.isDirty(), true);
    // The panel re-baselines the keys the server filled, and keeps the ones the person changed.
    form.tracker.setBaseline({ ...form.tracker.baseline(), ocr: form.tracker.read().ocr });
    assert.equal(form.tracker.isDirty(), false);
    assert.equal(form.tracker.baseline().ocr, true);
  });

  it("is clean once the form is gone (closed, drawn again)", () => {
    const form = settingsForm();
    form.values.chunkSize = 900;
    form.tracker.dispose();
    assert.equal(form.tracker.isDisposed(), true);
    assert.equal(form.tracker.isDirty(), false);
    assert.deepEqual(form.tracker.changed(), []);
  });

  it("saves every dirty form and stops at the one that fails", async () => {
    const first = settingsForm();
    const second = settingsForm();
    first.values.chunkSize = 900;
    second.fails = true;
    second.values.ocr = true;
    const result = await unsaved.saveAll([first.tracker, second.tracker]);
    assert.equal(result.saved, false);
    assert.equal(result.failed, "collection-settings");
    assert.equal(first.saves, 1, "the form before the failing one was saved");
    assert.equal(second.saves, 1);
    assert.equal(second.tracker.isDirty(), true, "a failed save keeps the values");
    // A clean form is not saved at all.
    const clean = settingsForm();
    assert.deepEqual(await unsaved.saveAll([clean.tracker]), { saved: true, failed: null, lost: [] });
    assert.equal(clean.saves, 0);
    assert.deepEqual(unsaved.dirtyFormsOf([clean.tracker, second.tracker]), [second.tracker]);
  });

  it("names the form another save closed instead of passing over it", async () => {
    // Saving a collection's settings closes the inspector, and the prompt and the key form registered in it go
    // with it (admin/js/views/editor.js saveCollection -> admin/js/views/inspector.js closeInspector). Their
    // changes are lost and no form is left to show an error, so saveAll says which ones.
    const prompt = settingsForm({ id: "collection-prompt", name: "the collection's prompt" });
    prompt.values.displayName = "Mine";
    const closing = settingsForm({ afterSave: () => prompt.tracker.dispose() });
    closing.values.chunkSize = 900;

    const result = await unsaved.saveAll([closing.tracker, prompt.tracker]);
    assert.equal(closing.saves, 1, "the form that closes the page was saved");
    assert.equal(prompt.saves, 0, "the form it closed never had its turn");
    assert.equal(result.saved, false);
    assert.deepEqual(result.lost, ["the collection's prompt"]);

    // The guard hears it too, and stays on the page rather than going on as if everything were saved.
    const guarded = settingsForm({ id: "collection-prompt", name: "the collection's prompt" });
    guarded.values.displayName = "Mine again";
    const closer = settingsForm({ afterSave: () => guarded.tracker.dispose() });
    closer.values.chunkSize = 900;
    let reported: string[] | null = null;
    let went = 0;
    const outcome = await unsaved.runGuard({
      forms: [closer.tracker, guarded.tracker],
      decide: async () => "save",
      report: (r) => { reported = r.lost; },
      proceed: async () => { went += 1; },
    });
    assert.equal(outcome, "failed");
    assert.equal(went, 0);
    assert.deepEqual(reported, ["the collection's prompt"]);
  });

  it("discards every dirty form", () => {
    const first = settingsForm();
    const second = settingsForm();
    first.values.chunkSize = 900;
    second.values.ocr = true;
    unsaved.discardAll([first.tracker, second.tracker]);
    assert.deepEqual(first.values.chunkSize, 800);
    assert.deepEqual(second.values.ocr, false);
    assert.equal(unsaved.dirtyFormsOf([first.tracker, second.tracker]).length, 0);
  });

  it("lets the user stay on the page", async () => {
    const form = settingsForm();
    form.values.chunkSize = 900;
    let went = 0;
    const outcome = await unsaved.runGuard({
      forms: [form.tracker],
      decide: async (forms) => {
        assert.deepEqual(forms.map((entry) => entry.id), ["collection-settings"], "the question names the dirty forms");
        return "stay";
      },
      proceed: async () => {
        went += 1;
      },
    });
    assert.equal(outcome, "stay");
    assert.equal(went, 0);
    assert.equal(form.saves, 0);
    assert.equal(form.values.chunkSize, 900, "staying keeps what was typed");
  });

  it("saves and then goes on", async () => {
    const form = settingsForm();
    form.values.chunkSize = 900;
    let went = 0;
    const outcome = await unsaved.runGuard({ forms: [form.tracker], decide: async () => "save", proceed: async () => { went += 1; } });
    assert.equal(outcome, "done");
    assert.equal(went, 1);
    assert.equal(form.saves, 1);
    assert.equal(form.tracker.isDirty(), false);
  });

  it("stays on the page when the save fails", async () => {
    const form = settingsForm();
    form.values.chunkSize = 900;
    form.fails = true;
    let went = 0;
    const outcome = await unsaved.runGuard({ forms: [form.tracker], decide: async () => "save", proceed: async () => { went += 1; } });
    assert.equal(outcome, "failed");
    assert.equal(went, 0, "the navigation does not happen");
    assert.equal(form.tracker.isDirty(), true, "and the values are still there to be saved again");
  });

  it("throws the changes away and then goes on", async () => {
    const form = settingsForm();
    form.values.chunkSize = 900;
    let went = 0;
    const outcome = await unsaved.runGuard({ forms: [form.tracker], decide: async () => "discard", proceed: async () => { went += 1; } });
    assert.equal(outcome, "done");
    assert.equal(went, 1);
    assert.equal(form.saves, 0);
    assert.equal(form.values.chunkSize, 800);
    assert.equal(form.tracker.isDirty(), false);
  });

  it("never asks when nothing is dirty", async () => {
    const form = settingsForm();
    let asked = 0;
    let went = 0;
    const outcome = await unsaved.runGuard({
      forms: [form.tracker],
      decide: async () => {
        asked += 1;
        return "stay";
      },
      proceed: async () => {
        went += 1;
      },
    });
    assert.equal(outcome, "done");
    assert.equal(asked, 0);
    assert.equal(went, 1);
  });
});