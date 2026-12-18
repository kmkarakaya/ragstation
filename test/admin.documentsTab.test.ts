import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

/**
 * The Documents tab of the admin panel (admin/js/views/documents.js): which upload a collection's tab shows,
 * and what happens when the user opens another collection in between and comes back.
 *
 * The panel is a set of browser ES modules with no build step. This tab is the part of it whose decisions can
 * be exercised without one: state.js keeps its state in a plain object and asks the DOM for elements by id, so
 * a small stub of the handful of globals the tab touches (document, XMLHttpRequest, fetch, the timers) lets the
 * real module run here. What it decides — whose upload a tab shows, which collection a request goes to, whether
 * the list is refreshed, what the toast says — is checked on the state and on the requests the stub saw; what
 * it draws is checked through the elements the stub hands out.
 */

const globals = globalThis as unknown as Record<string, unknown>;

type StubNode = {
  classList: { contains(name: string): boolean };
  children: StubNode[];
  firstChild: StubNode | null;
  textContent: string;
};

function stubElement(): StubNode {
  const classes = new Set<string>();
  const node = {
    children: [] as StubNode[],
    firstChild: null as StubNode | null,
    textContent: "",
    className: "",
    style: {},
    dataset: {},
    value: "",
    disabled: false,
    title: "",
    classList: {
      add: (...names: string[]) => names.forEach((name) => classes.add(name)),
      remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
      contains: (name: string) => classes.has(name),
      toggle: (name: string, force?: boolean) => {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
    },
  } as StubNode;
  const extra = node as unknown as Record<string, unknown>;
  extra.appendChild = (child: StubNode) => {
    node.children.push(child);
    node.firstChild = node.children[0] ?? null;
    return child;
  };
  extra.removeChild = (child: StubNode) => {
    node.children = node.children.filter((item) => item !== child);
    node.firstChild = node.children[0] ?? null;
  };
  extra.append = (...children: StubNode[]) => children.forEach((child) => (extra.appendChild as (item: StubNode) => StubNode)(child));
  extra.remove = () => {};
  extra.setAttribute = () => {};
  extra.removeAttribute = () => {};
  extra.addEventListener = () => {};
  extra.removeEventListener = () => {};
  extra.focus = () => {};
  extra.contains = () => false;
  extra.closest = () => null;
  extra.querySelectorAll = () => [];
  extra.querySelector = () => null;
  return node;
}

// The panel asks the DOM for its elements once, when state.js loads; the stub answers every id with an element
// of its own, so the tab draws into something and the test reads what it drew. The timers are stubbed out too:
// a toast would otherwise leave a five second timer running, and no decision under test waits for one.
globals.document = {
  getElementById: () => stubElement(),
  querySelector: () => stubElement(),
  querySelectorAll: () => [],
  createElement: () => stubElement(),
  createTextNode: (text: string) => ({ textContent: String(text) }),
  addEventListener: () => {},
  activeElement: null,
  hidden: false,
  body: stubElement(),
};
globals.setTimeout = () => 0;
globals.clearTimeout = () => {};
globals.requestAnimationFrame = (callback: () => void) => {
  callback();
  return 0;
};

/** One upload request the tab sent; the test answers it when it wants that batch to have landed. */
type UploadRequest = {
  url: string;
  names: string[];
  answered: boolean;
  settle(answer: unknown): void;
};

const requests: UploadRequest[] = [];
const reads: string[] = [];

class StubUploadRequest {
  upload: Record<string, unknown> = {};
  status = 200;
  statusText = "OK";
  responseText = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private url = "";

  open(_method: string, url: string): void {
    this.url = url;
  }

  setRequestHeader(): void {}

  getResponseHeader(): string {
    return "application/json";
  }

  send(form: FormData): void {
    const names = form.getAll("files").map((file) => String((file as File).name));
    const request: UploadRequest = {
      url: this.url,
      names,
      answered: false,
      settle: (answer: unknown) => {
        if (request.answered) return;
        request.answered = true;
        this.responseText = JSON.stringify(answer);
        this.status = 201;
        this.onload?.();
      },
    };
    requests.push(request);
  }
}

globals.XMLHttpRequest = StubUploadRequest;

const COLLECTIONS: Record<string, { id: string; displayName: string; status: string; ocr?: boolean }> = {
  alpha: { id: "alpha", displayName: "Alpha", status: "ready" },
  beta: { id: "beta", displayName: "Beta", status: "ready" },
};

/** The file list the tab reads; null = the default one text file of the collection (a test replaces it). */
let filesResponse: unknown = null;

/** The collection's own file list, and its detail: the two reads the tab makes when a document changed. */
globals.fetch = async (url: string) => {
  reads.push(url);
  const id = /collections\/([^/?]+)/.exec(url)?.[1] ?? "";
  const body = /\/files$/.test(url)
    ? filesResponse ?? { collectionId: id, writable: true, totalBytes: 10, files: [{ name: `${id}-file.txt`, sizeBytes: 10, supported: true, modifiedAt: null, ocrNeed: null }] }
    : { collection: COLLECTIONS[id] ?? COLLECTIONS.alpha };
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(body),
  };
};

type UploadEntry = { file: { name: string; size: number }; status: string; loaded: number; total: number; reason?: string };

type Panel = {
  elements: Record<string, StubNode>;
  state: {
    files: {
      collectionId: string | null;
      data: unknown;
      loading: boolean;
      uploading: boolean;
      error: unknown;
      rejected: { name: string; reason: string }[];
      upload: { entries: UploadEntry[] } | null;
    };
    auth: { authenticated: boolean; capabilities: string[] };
    selectedCollection: { id: string; displayName: string; ocr?: boolean } | null;
    serverInfo: { uploads: { maxFilesPerRequest: number; maxFileSizeBytes: number } } | null;
    collections: { id: string; displayName: string }[];
  };
};

type DocumentsTab = {
  resetFilesTab(): void;
  loadCollectionFiles(options?: { quiet?: boolean }): Promise<void>;
  stopUploadsInFlight(): void;
  uploadCollectionDocuments(files: File[]): Promise<void>;
};

let tab: DocumentsTab;
let panel: Panel;

/**
 * What the tab shows, read through a function: an assertion on `state.files.upload` narrows its type for the
 * rest of the test, and the tab changes it behind the test's back.
 */
const shownUpload = (): { entries: UploadEntry[] } | null => panel.state.files.upload;
const shownEntries = (): UploadEntry[] | undefined => panel.state.files.upload?.entries;

/** The text the tab drew, the stub's elements keeping their text in child nodes. */
function textOf(node: StubNode): string {
  const own = typeof node.textContent === "string" ? node.textContent : "";
  const children = Array.isArray(node.children) ? node.children : [];
  return own + children.map((child) => textOf(child)).join("");
}

describe("the Documents tab", () => {
  /** The uploads the tests started, so that none is left in flight for the next one. */
  const started: Promise<void>[] = [];

  beforeEach(async () => {
    // One process per test file, and the modules keep their state between the tests of a file, so every test
    // starts from a signed-in operator with no collection open and no request outstanding.
    requests.length = 0;
    reads.length = 0;
    filesResponse = null;
    tab = (await import(new URL("../admin/js/views/documents.js", import.meta.url).href)) as DocumentsTab;
    panel = (await import(new URL("../admin/js/state.js", import.meta.url).href)) as Panel;
    panel.state.files = { collectionId: null, data: null, loading: false, uploading: false, error: null, rejected: [], upload: null };
    panel.state.auth = { authenticated: false, capabilities: ["manageDocuments"] };
    panel.state.selectedCollection = null;
    panel.state.collections = [];
    panel.state.serverInfo = { uploads: { maxFilesPerRequest: 20, maxFileSizeBytes: 50 * 1024 * 1024 } };
    panel.elements.toastContainer.children.length = 0;
    // The panel keeps an upload of the session until the session ends, so what the last test left is taken off
    // the screen here, as a sign-out would take it.
    tab.stopUploadsInFlight();
  });

  /** Opens a collection the way the inspector does — the selection, then the tab rebuilt for it — and loads
   *  its documents, which is what opening the tab does (activateTab in views/inspector.js). */
  async function openFiles(collectionId: string): Promise<void> {
    panel.state.selectedCollection = COLLECTIONS[collectionId];
    tab.resetFilesTab();
    await tab.loadCollectionFiles();
  }

  /** Lets the tab's promise chain run, so the request it started reaches the stub. */
  async function settle(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
  }

  function pick(names: string[]): File[] {
    return names.map((name) => new File([new Uint8Array(10)], name, { type: "text/plain" }));
  }

  /** Drops files in the tab that is open. */
  function upload(names: string[]): Promise<void> {
    const running = tab.uploadCollectionDocuments(pick(names));
    started.push(running);
    return running;
  }

  function toastText(): string {
    return panel.elements.toastContainer.children.map((toast) => textOf(toast)).join(" | ");
  }

  afterEach(async () => {
    // Nothing is left in flight: every request the tab sent gets the server's answer and every upload is
    // awaited, so the panel's bookkeeping of uploads is empty for the next test.
    for (let round = 0; round < 20; round += 1) {
      const pending = requests.filter((request) => !request.answered);
      if (pending.length === 0) break;
      for (const request of pending) request.settle({ uploaded: request.names.map((name) => ({ name })) });
      await settle();
    }
    await Promise.allSettled(started.splice(0, started.length));
  });

  it("puts the upload back on the tab when the collection it was started in is opened again", async () => {
    await openFiles("alpha");
    const running = upload(["a.txt", "b.txt"]);
    await settle();
    assert.deepEqual(requests.map((request) => request.names), [["a.txt", "b.txt"]], "the batch went to the collection that is open");
    assert.equal(requests[0].url, "/v1/admin/collections/alpha/files");
    const entries = shownEntries();
    assert.ok(entries, "the tab shows the upload while it runs");

    // The user opens Beta: nothing of Alpha's upload is drawn or written there.
    await openFiles("beta");
    assert.equal(shownUpload(), null);
    assert.equal(panel.state.files.uploading, false);

    // ... and comes back to Alpha while the batch is still on its way.
    await openFiles("alpha");
    assert.equal(panel.state.files.uploading, true, "the tab is busy with the upload again, so no second one starts beside it");
    assert.equal(shownEntries(), entries, "the bars it shows are the ones of the upload that runs");
    assert.match(textOf(panel.elements.filesUploadProgress), /Uploading documents: 0 of 2 files/, "the progress panel is drawn again");
    assert.equal(panel.elements.filesDropZone.classList.contains("opacity-50"), true, "the drop zone is busy again");
    assert.equal(panel.elements.filesDropZone.classList.contains("pointer-events-none"), true);

    requests[0].settle({ uploaded: [{ name: "a.txt" }, { name: "b.txt" }] });
    await running;
  });

  it("refuses a second upload in the collection whose upload is still running", async () => {
    await openFiles("alpha");
    const running = upload(["a.txt"]);
    await settle();
    await openFiles("beta");
    await openFiles("alpha");
    // Not awaited: if the tab does take the drop, its request is the one nobody answers yet.
    const refused = upload(["another.txt"]);
    await settle();
    assert.equal(requests.length, 1, "the drop in the tab that shows the upload sent nothing of its own");
    assert.deepEqual(requests[0].names, ["a.txt"]);

    requests[0].settle({ uploaded: [{ name: "a.txt" }] });
    await Promise.all([running, refused]);
    const next = upload(["another.txt"]);
    await settle();
    assert.equal(requests.length, 2, "and it can start once that upload has ended");
    requests[1].settle({ uploaded: [{ name: "another.txt" }] });
    await next;
  });

  it("keeps the upload on the tab when the collection's documents refresh in the background", async () => {
    await openFiles("alpha");
    const running = upload(["a.txt", "b.txt"]);
    await settle();
    await openFiles("beta");
    await openFiles("alpha");
    const entries = shownEntries();
    assert.ok(entries, "the tab shows the upload again after the round trip");
    // The dashboard polls the open collection's files every ten seconds, quietly (dashboard.js).
    await tab.loadCollectionFiles({ quiet: true });
    assert.equal(shownEntries(), entries, "the upload is still the one the tab shows");
    assert.equal(panel.state.files.uploading, true, "and still the one the tab is busy with");
    assert.equal(panel.elements.filesDropZone.classList.contains("opacity-50"), true);
    assert.ok(reads.includes("/v1/admin/collections/alpha/files"), "the list was read");
    requests[0].settle({ uploaded: [{ name: "a.txt" }, { name: "b.txt" }] });
    await running;
  });

  it("shows the report of an upload that ended while another collection was open", async () => {
    await openFiles("alpha");
    const running = upload(["stored.txt", "bad.txt"]);
    await settle();
    await openFiles("beta");
    requests[0].settle({ uploaded: [{ name: "stored.txt" }], rejected: [{ name: "bad.txt", reason: "Unsupported file type." }] });
    await running;
    assert.equal(shownUpload(), null, "Beta's tab shows no upload");
    assert.match(toastText(), /Open "Alpha" to see them/, "the user is in Beta, so the toast names the collection");

    await openFiles("alpha");
    assert.equal(panel.state.files.uploading, false, "nothing is being sent, so the drop zone is free again");
    assert.equal(panel.elements.filesDropZone.classList.contains("opacity-50"), false);
    assert.deepEqual(shownEntries()?.map((entry) => entry.status), ["done", "rejected"]);
    assert.deepEqual(panel.state.files.rejected, [{ name: "bad.txt", reason: "Unsupported file type." }]);
    assert.match(textOf(panel.elements.filesUploadProgress), /Uploading documents: 2 of 2 files/);
    assert.equal(panel.elements.filesRejected.classList.contains("hidden"), false, "the files that did not go in are listed with their reason");
    assert.match(textOf(panel.elements.filesRejected), /bad\.txt: Unsupported file type\./);
  });

  it("leaves nothing of a clean upload when the collection is opened again", async () => {
    await openFiles("alpha");
    const running = upload(["a.txt", "b.txt"]);
    await settle();
    await openFiles("beta");
    requests[0].settle({ uploaded: [{ name: "a.txt" }, { name: "b.txt" }] });
    await running;

    await openFiles("alpha");
    assert.equal(shownUpload(), null, "every file was stored, so the document list says all of it");
    assert.deepEqual(panel.state.files.rejected, []);
    assert.equal(panel.state.files.uploading, false);
  });

  it("says what happened where the user is, and does not tell them to open the collection they are in", async () => {
    await openFiles("alpha");
    const running = upload(["a.txt"]);
    await settle();
    requests[0].settle({ uploaded: [{ name: "a.txt" }] });
    await running;
    assert.equal(panel.state.selectedCollection?.id, "alpha");
    assert.match(toastText(), /Uploaded 1 document/);
    assert.doesNotMatch(toastText(), /Open "Alpha"/, "the user is in the collection the files went to");
    assert.ok(reads.includes("/v1/admin/collections/alpha/files"), "the collection's documents were read again after the upload");
  });

  it("does not show an older report of the collection once a new upload of it has ended", async () => {
    await openFiles("alpha");
    const refused = upload(["bad.txt"]);
    await settle();
    requests[0].settle({ uploaded: [], rejected: [{ name: "bad.txt", reason: "Unsupported file type." }] });
    await refused;
    await openFiles("beta");
    await openFiles("alpha");
    assert.ok(shownUpload(), "the report of the first upload is there");

    const clean = upload(["good.txt"]);
    await settle();
    requests[1].settle({ uploaded: [{ name: "good.txt" }] });
    await clean;
    await openFiles("beta");
    await openFiles("alpha");
    assert.equal(shownUpload(), null, "the second upload stored everything, so nothing of the first is shown");
  });

  it("sends no further batch and shows nothing of an upload when the session ends", async () => {
    // Two files, one per request: the first one in flight when the user signs out.
    panel.state.serverInfo = { uploads: { maxFilesPerRequest: 1, maxFileSizeBytes: 50 * 1024 * 1024 } };
    await openFiles("alpha");
    const running = upload(["a.txt", "b.txt"]);
    await settle();
    assert.equal(requests.length, 1);
    tab.stopUploadsInFlight();
    requests[0].settle({ uploaded: [{ name: "a.txt" }] });
    await running;
    assert.equal(requests.length, 1, "the batch after the stop did not go out");
    await openFiles("beta");
    await openFiles("alpha");
    assert.equal(shownUpload(), null, "and the collection does not show the upload of the session that ended");
    assert.equal(panel.state.files.uploading, false);
  });

  it("stops every upload of the session, not only the first the sign-out reaches", async () => {
    // Two collections, one upload each, both still sending when the session ends: the sign-out takes the
    // session's uploads off the panel's list as well as stopping them, and a loop that drops what it is
    // visiting would step over the second one and let it keep sending under the login screen.
    panel.state.serverInfo = { uploads: { maxFilesPerRequest: 1, maxFileSizeBytes: 50 * 1024 * 1024 } };
    await openFiles("alpha");
    const first = upload(["a.txt", "b.txt"]);
    await settle();
    await openFiles("beta");
    const second = upload(["c.txt", "d.txt"]);
    await settle();
    assert.deepEqual(requests.map((request) => request.names), [["a.txt"], ["c.txt"]], "one batch each, to the collection each was picked for");

    tab.stopUploadsInFlight();
    // Whatever the loop decides to do next is answered, so both uploads end however it goes on.
    for (let round = 0; round < 10; round += 1) {
      const pending = requests.filter((request) => !request.answered);
      if (pending.length === 0) break;
      for (const request of pending) request.settle({ uploaded: [{ name: request.names[0] }] });
      await settle();
    }
    await Promise.allSettled([first, second]);
    assert.equal(requests.length, 2, "neither upload sent the batch that came after the stop");

    await openFiles("alpha");
    await openFiles("beta");
    assert.equal(shownUpload(), null, "and neither is shown to whoever signs in next");
  });

  it("keeps no report of the session that ended for whoever signs in next", async () => {
    await openFiles("alpha");
    const running = upload(["bad.txt"]);
    await settle();
    requests[0].settle({ uploaded: [], rejected: [{ name: "bad.txt", reason: "Unsupported file type." }] });
    await running;
    await openFiles("beta");
    await openFiles("alpha");
    assert.ok(shownUpload(), "the report is on screen while the session runs");

    tab.stopUploadsInFlight();
    await openFiles("beta");
    await openFiles("alpha");
    assert.equal(shownUpload(), null, "and not for the next sign-in");
    assert.deepEqual(panel.state.files.rejected, []);
  });

  // ---- Which files are marked as needing OCR (the documents API's answer, and the collection's OCR setting) ----

  /** Opens a collection whose OCR is `ocr` and whose documents are `files` (the API's answer per file). */
  async function openFilesWith(
    collectionId: string,
    ocr: boolean,
    files: Array<{ name: string; ocrNeed: string | null }>,
  ): Promise<void> {
    panel.state.selectedCollection = { ...COLLECTIONS[collectionId], ocr };
    filesResponse = { collectionId, writable: true, totalBytes: 10, files: files.map((file) => ({ ...file, sizeBytes: 10, modifiedAt: null, supported: true })) };
    tab.resetFilesTab();
    await tab.loadCollectionFiles();
  }

  it("marks the files that cannot be searched while the collection's OCR is off, and only those", async () => {
    await openFilesWith("alpha", false, [
      { name: "photo.png", ocrNeed: "image_file" },
      { name: "scan.pdf", ocrNeed: "scanned_pages" },
      { name: "notes.txt", ocrNeed: "has_text" },
      { name: "new.pdf", ocrNeed: null },
    ]);
    const drawn = textOf(panel.elements.filesList);
    assert.equal(drawn.split("Needs OCR").length - 1, 2, "the image and the scanned PDF are marked");
    assert.match(drawn, /2 files cannot be searched while OCR is off/);
    assert.match(drawn, /Turn OCR on in this collection's Settings, then re-index/);
    // The two that are searchable, and the one whose answer is unknown, are not.
    assert.doesNotMatch(drawn, /notes\.txtNeeds OCR|new\.pdfNeeds OCR/);
  });

  it("marks nothing when the collection has OCR on, or when the API answers nothing", async () => {
    await openFilesWith("alpha", true, [{ name: "photo.png", ocrNeed: "image_file" }]);
    assert.doesNotMatch(textOf(panel.elements.filesList), /Needs OCR/);

    await openFilesWith("alpha", false, [{ name: "new.pdf", ocrNeed: null }]);
    const drawn = textOf(panel.elements.filesList);
    assert.doesNotMatch(drawn, /Needs OCR/, "a file RAGStation has not read is not marked");
    assert.doesNotMatch(drawn, /cannot be searched/);
  });
});