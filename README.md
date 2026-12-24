<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/github-readme-banner.png">
    <img src="assets/brand/github-readme-banner-light.png" alt="RAGStation: a self-hosted, LLM-agnostic RAG server with easy multi-collection management and a web admin panel" width="100%">
  </picture>
</p>

# RAGStation

An LLM-agnostic retrieval server that finds the evidence in your documents. Run it on your own computer or server and upload your documents to it (TXT, MD, PDF, DOC, DOCX, PPTX, HTML, EPUB, CSV, XLSX, JSON, JSON Lines, and PNG/JPEG scans when OCR is on), or let it read folders you already have; it indexes them, and your application, script or AI assistant asks it for the passages most relevant to a question. You choose the language model; RAGStation can also generate grounded answers with any OpenAI-compatible chat API, but that is optional.

Who it is for:

- **Companies and teams** that want search and answers over their own documents (handbooks, policies, product documentation, support articles) on their own server, with users and roles, access keys and an audit log.
- **Developers** building a chatbot, a support widget or an internal tool on top of retrieval over their own documents.
- **Individuals** who want to search their own document library on their own computer.
- **Anyone connecting documents to an AI assistant or agent.**

![RAGStation features: multi-collection management, per-collection embedding models, web admin panel, built-in or external embeddings, REST API for apps and agents, and optional grounded answers](assets/brand/github-feature-highlights-1536x1024.png)

## Features

### Your documents

- **Many collections on one server.** Each collection has its own documents, index and embedding model, kept apart from the others.
- **Your documents, uploaded in the browser or over the API.** TXT, MD, PDF, DOC, DOCX, PPTX, HTML, EPUB, CSV, XLSX, JSON and JSON Lines; drag and drop, replace or delete files at any time, and every row has an **Open** link that shows the file in a new browser tab — a download for the formats a browser does not show, HTML above all. The Documents tab follows an upload as it happens — one bar for the whole upload and one per file, each with what the server made of that file — and sends the files in batches within the server's own limits. A file that cannot be read, or has no text, is named in the index job instead of failing it.
- **JSON and JSON Lines records.** Structured records become searchable documents: a `.json` file holds one object or an array of them, a `.jsonl` file one object per line. Each collection chooses which field is the text, which field is the record id and which fields are kept as metadata (the defaults are `text` and `id`); a passage cites its record id, and changing the mapping re-reads only the JSON files at the next incremental re-index.
- **Search folders you already have.** Share one folder once (for example your Documents folder) and admins pick its subfolders in the panel. RAGStation reads them in place, read-only, and re-indexes on its own when files are added, changed or removed; the Documents tab shows whether the index matches the folder, with a **Re-index now** button for when you do not want to wait. No upload, nothing is copied or changed.
- **Reads pictures of text, with OCR (Optional).** OCR (optical character recognition) reads the words that are a picture: it turns the image of a page into text you can search. It is for the documents that hold no text to copy — a scanned paper saved as a PDF, a photograph or a screenshot of a notice, a whiteboard photo — while a PDF that already has a text layer needs none. Switch it on per collection (the **OCR** section of its Settings tab), choose up to five languages (a new collection starts with English and Turkish), and re-index that collection: its scanned PDF pages and its PNG/JPEG images are then read with Tesseract inside RAGStation. **New collections have it off** — reading a picture is CPU work, so indexing a scan is slower than reading a text layer — and the **Sample documents** collection created on the first start has it **on**, in English, the language of every bundled sample, so you can try it there. The language data downloads once into `models/ocr` on first use. The **Documents** tab marks the files that cannot be searched while the collection's OCR is off (**Needs OCR**: an image, or a PDF with a page without a text layer), so you can see what re-indexing would read. Changing the OCR settings then re-reads only those files: the rest of the collection is copied from the current index instead of being rebuilt.
- **Re-index without downtime.** A new index is built next to the active one and replaces it only when it is complete; an incremental re-index embeds only the files that changed. **Jobs** shows who started each job (a person or the folder check) and which files were added, changed or removed.

### Search

- **Search that shows its sources.** A question returns the closest passages with their file, their place in it (page, slide, section, sheet and rows, or record id) and their distance, ready to pass to the language model you prefer.
- **Search within given documents.** A search covers the whole collection by default; name the documents it should read (`files` — the names the document list gives — in Retrieve, Query and the MCP search tool) and only those are searched, the limit applied inside the vector database, on every supported database. The answer says which files it searched; how many names one request may carry is a server setting; and a search whose documents an index built under another root stored under its own paths (Docker's `/app/...` read from a checkout, or the reverse) finds them on the paths the index stores, instead of answering an empty result or an error — only an index that holds none of the named documents' chunks answers an error naming the fix (re-index the collection). A stored path is answered only for the document it is, so a search of `notes.md` is never answered with `hr/notes.md`'s passages ([details](docs/user_api_endpoints.md#retrieve-within-given-documents)).
- **Search filtered by record metadata.** In a collection of JSON or JSON Lines records, a search can name the metadata its chunks must carry (`metadata` in Retrieve and Query): equality by writing the value, a list with `in`, a numeric range with `gt`/`gte`/`lt`/`lte`, the keys AND-ed — the record field paths as the mapping names them. The filter narrows the candidates inside the vector database before the closest k, on every supported database, and combines with `files`; a collection indexed before this feature whose vectors are in OpenSearch asks for one re-index first ([details](docs/user_api_endpoints.md#retrieve-by-metadata)).
- **Better ordering with a reranker (Optional).** Turn on a built-in multilingual reranker per collection (a switch in its Settings tab, downloaded in the background) to put the most relevant passage first; no re-index, and searches keep working while it loads. You can also add another reranker, for example one for your language, under **Retrieval models**.
- **Hybrid search for exact terms (Optional).** Keyword search next to the search by meaning, on for new collections and switched per collection (the **Hybrid search** section of its Settings tab): product codes, article numbers and names are found even when their meaning is not obvious. Results from both are merged; no new service.
- **Neighbouring passages (Optional).** When an answer continues across a chunk boundary, each passage found is also returned merged with the chunks just before and after it (`context`, in Retrieve and Query; Query gives it to the language model, so an answer no longer stops at a chunk edge); on for new collections, switched per collection, the passages found and their order unchanged, and no re-index is needed.

### Answers (optional)

- **Written answers, grounded in your documents (Optional).** Connect any OpenAI-compatible chat model; answers use only the retrieved passages and say so when the documents do not contain the answer.
- **A character for each chatbot.** Give every collection its own system prompt (role, tone, length, format, language) in its Chatbot prompt tab, or set a default for all of them in Chat services; changes apply at once, with no re-index.

### Models

- **A built-in embedding model, no setup.** EmbeddingGemma runs on the CPU inside RAGStation (downloaded on first use). Or choose, per collection, any OpenAI-compatible embedding service: Ollama, OpenAI, LM Studio and others.
- **Your own retrieval models.** Add any embedding or reranker model from Hugging Face by its id (it is checked, downloaded in the background and tested first) and choose it for your collections; it runs on the CPU inside RAGStation, with no external service.
- **What runs inside RAGStation, and what is a service.** Inside the server, on your own CPU (in-process inference): the embedding model (EmbeddingGemma by default, or any model you add under **Retrieval models**), the reranker, OCR for scanned pages, and the reading and chunking of your files. The models and the OCR language data are downloaded once (into `./models`) and then need no service. Outside the server, as something you add or run yourself: the chat model that writes answers (any OpenAI-compatible API; no language model is bundled with RAGStation), and an embedding service when you prefer one to the built-in model. The vectors live in the vector database (Chroma, started by `docker compose up -d`, or your own PostgreSQL, Qdrant, Weaviate or OpenSearch). Why no chat model runs inside: [docs/roadmap.md](docs/roadmap.md#not-planned).

### From your app or an AI assistant

- **Search from AI assistants (MCP).** Assistants that speak the Model Context Protocol — Claude Code, Cursor, VS Code and others are examples, none of them is the way — search a collection as a tool, with its access key: passages with their file and location to cite, the text around any of them, and a list of the documents the collection holds, no setup on the server, and a setup prompt the panel gives you for the assistant you use ([details](docs/user_api_endpoints.md#mcp-server-post-v1ragmcp)).
- **Ready for your app or website.** Per-collection access keys (read only, allowed websites, their own request limit) and ready-made code: a chat widget to paste into any web page, JavaScript, curl, PowerShell and Python, and the setup of an AI assistant (MCP).
- **A documented API.** REST with an OpenAPI description, step-by-step HTTP examples and a guide for building apps with AI coding agents ([docs/](docs/README.md)).

### The admin panel

- **An admin panel for everything.** Collections, documents, index jobs, a Try it tab to try searches, embedding and chat services, users, settings, the audit log and system health. It shows the running version, tells admins when a newer release is out (with the update commands to copy) and links each view to its help. It keeps what you changed: a field that differs from what the server holds carries a dot, a bar at the bottom offers Save and Discard, and leaving a form with something unsaved — another view, another collection, signing out, closing the tab — asks first.
- **Users and roles.** Sign-in with viewer, operator and admin roles, a one-time setup code for the first admin, protected changes and an audit log of who changed what.
- **A detailed audit log.** Every query shows its outcome (time, sources, tokens, answered or not) and the access key and website behind it; every public request says where it came from — over MCP, from a website or from an app — and the log filters on that. Refused requests, sign-ins and changes (old and new value, never secrets) are recorded too. Questions and users' addresses are kept only when an admin turns that on.
- **Settings in the panel, applied at once.** Limits, upload size, chunking defaults and answer parameters change without a restart; only the machine settings (port, folders) are in `.env`.

### Running it

- **Fair under load.** Searches go ahead of indexing and share model calls, index jobs queue and take turns, and every request reports where its time went (`timings`, live stages); `GET /v1/admin/runtime` shows what the server is busy with. A question asked twice within 10 minutes is not embedded a second time: the server keeps the question's vector in memory and searches with it. Nothing else is kept — no answer, no retrieved passage — and a question that gets an answer still asks the chat service. Details and measured numbers: [docs/concurrency.md](docs/concurrency.md).
- **Chroma, PostgreSQL, Qdrant, Weaviate or OpenSearch for the vectors.** Chroma by default; set a few lines in `.env` (`RAG_VECTOR_STORE` and `RAG_PGVECTOR_URL`, `RAG_QDRANT_URL`, `RAG_WEAVIATE_URL` or `RAG_OPENSEARCH_URL`, plus `PGVECTOR_PASSWORD` for the optional pgvector one) to keep the vectors in PostgreSQL with pgvector, in Qdrant, in Weaviate or in OpenSearch instead (your own database, or the optional one in `docker-compose.yml`). Search works the same on all of them ([configuration](docs/configuration.md#the-vector-database)). Moving a running server to another of them keeps the collections searchable: with `RAG_VECTOR_STORE_PREVIOUS` naming the old database, each collection is searched there until it is re-indexed, and the re-index copies the stored vectors instead of embedding everything again ([switching](docs/configuration.md#switching-a-server-to-another-database)).
- **Your data stays with you.** Self-hosted: with the built-in embedding model and a local chat model (for example Ollama), documents and questions never leave your machine.
- **One command to run.** `docker compose up -d` starts RAGStation and Chroma (amd64 and arm64), and a sample collection covering every file format RAGStation reads — with every optional feature switched on, so you can try each one on it — is ready to search on the first start. The few machine settings (ports, the shared folder) come as a ready `.env` file, every value optional.
- **Open source** under the Apache-2.0 license.

The guide below goes from the quickest start to the more advanced setups. Stop at the level you need.

- [Level 1 — Try it in 5 minutes](#level-1--try-it-in-5-minutes)
- [Level 2 — Search your own documents](#level-2--search-your-own-documents)
- [Level 3 — Use it from your app](#level-3--use-it-from-your-app)
- [Level 4 — Get written answers (optional)](#level-4--get-written-answers-optional)
- [Level 5 — Choose the embedding model](#level-5--choose-the-embedding-model)
- [Level 6 — Sign-in, users and settings](#level-6--sign-in-users-and-settings)
- [Level 7 — How it works and developing locally](#level-7--how-it-works-and-developing-locally)
- [Update to a new version](#update-to-a-new-version) · [Remove RAGStation](#remove-ragstation) · [Troubleshooting](#troubleshooting) · [Reference](#reference)

## Level 1 — Try it in 5 minutes

**Requirement: Docker.** Nothing else is needed: no Node.js, no Python, no separate database.

- Windows / macOS: install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and start it. Wait until it shows that the engine is running; Docker commands fail while Docker Desktop is closed. On Windows, the installer also sets up WSL 2; accept it (a restart may be needed).
- On Windows, pick the **AMD64** installer (also for Intel processors) unless your PC has an ARM processor; `$env:PROCESSOR_ARCHITECTURE` in PowerShell tells you which. Docker Desktop also needs hardware virtualization turned on in the BIOS/UEFI (Task Manager → Performance → CPU shows "Virtualization: Enabled").
- Linux: install [Docker Engine](https://docs.docker.com/engine/install/) with the Compose plugin.

Check it in a terminal: `docker --version` and `docker compose version` must both print a version.

macOS / Linux (Terminal):

```bash
mkdir ragstation && cd ragstation
curl -LO https://github.com/kmkarakaya/ragstation/releases/latest/download/docker-compose.yml
curl -fL --no-clobber -o .env https://github.com/kmkarakaya/ragstation/releases/latest/download/env.example
docker compose up -d
docker compose logs -f backend   # wait for the setup code, then press Ctrl+C
```

Windows (PowerShell):

```powershell
mkdir ragstation; cd ragstation
curl.exe -LO https://github.com/kmkarakaya/ragstation/releases/latest/download/docker-compose.yml
curl.exe -fL --no-clobber -o .env https://github.com/kmkarakaya/ragstation/releases/latest/download/env.example
docker compose up -d
docker compose logs -f backend   # wait for the setup code, then press Ctrl+C
```

In Windows PowerShell, `curl` (without `.exe`) is a different command and `&&` does not work, so use the PowerShell block as written.

The second line downloads the settings file and saves it as `.env`; if a `.env` is already there, it is kept and the new file is saved as `.env.1`. The file holds the ports, a folder to search and CPU threads; every value in it is empty, which means the default, so the stack runs unchanged. Fill in only what you need; everything else is set in the admin panel.

1. A new server has no user yet, so it prints a one-time **setup code** under "No admin user yet" (the last command above shows it; the first start takes a few seconds). Later, `docker compose logs backend` shows it again until the first admin exists.
2. Open `http://localhost:3010/admin`. The sign-in page shows **Create the first admin**: enter the setup code, a username and a password (at least 12 characters), and you are in. A collection called **Sample documents** is created and indexed on the first start. The first indexing downloads the built-in embedding model (about 350 MB, once) and the OCR language data of its scans (a few megabytes, once), so it can take a few minutes; **Jobs** shows the progress. The collection is created with every optional feature on — OCR, hybrid search, neighbouring passages and the reranker — so you can try each one on it; see its Settings tab.
3. When the collection is `ready`, open it, go to the **Try it** tab, type `What is a chunk?` and click **Retrieve**.
4. You get the passages (chunks) closest in meaning to your question, each with its source file and a distance: the smaller the distance, the closer the match. This is retrieval, the core of RAG. The sample documents explain the rest of the concepts.
5. Optional: add an embedding service (Ollama, OpenAI, ...) under **Embedding services**, and a chat model under **Chat services** if you want written answers ([Level 4](#level-4--get-written-answers-optional), [Level 5](#level-5--choose-the-embedding-model)). Without them the built-in model does the embedding and the server is retrieve-only.

Good to know:

- Everything lives next to `docker-compose.yml`: your uploaded documents (`./data/collections`) and the registry in `./data`, the vectors in `./chroma_data` (or `./pgvector_data`, `./qdrant_data`, `./weaviate_data`, `./opensearch_data` when the server keeps them in that database instead: [configuration](docs/configuration.md#the-vector-database)), the downloaded model in `./models`. `docker compose down` stops the stack and keeps all of it; `docker compose up -d` starts it again in seconds.
- A new version is out? See [Update to a new version](#update-to-a-new-version) below.
- Port already in use? Open the `.env` next to `docker-compose.yml` and set `BACKEND_HOST_PORT=3020` (and/or `CHROMA_HOST_PORT=8020`) and open that port instead. The startup log still prints `localhost:3010`, its port inside the container.
- Prefer the source code? `git clone https://github.com/kmkarakaya/ragstation.git`, `cd ragstation`, `docker compose up -d`. `docker compose up -d --build` builds the image from your working copy.
- Don't want the sample collection? Delete it in the admin panel (it is not recreated), or put `RAG_SAMPLE_COLLECTION=false` in `.env` before the first start.
- Its first search also downloads the rerank model (about 300 MB, once), because the collection has the reranker on. Until the model is ready the search still answers, in vector order, and the result says the reranker was skipped; the collection's detail in the admin panel shows what the model is doing.

### Update to a new version

Read what changed, and anything to do after updating, in [CHANGELOG.md](CHANGELOG.md) (or on the [Releases](https://github.com/kmkarakaya/ragstation/releases) page). Update between index jobs: the restart signs everyone out, and a job that is running at that moment is marked failed ("Interrupted: the server stopped while this job was running"; start it again). Queued jobs continue on their own.

In the folder of `docker-compose.yml` (Level 1: `ragstation`), download the `docker-compose.yml` of the newest release, pull its image and restart. Nothing needs to be stopped first (no `docker compose down`): `docker compose pull` only downloads, and `docker compose up -d` stops the old container and starts the new one.

macOS / Linux (Terminal):

```bash
cd ragstation
curl -LO https://github.com/kmkarakaya/ragstation/releases/latest/download/docker-compose.yml
docker compose pull
docker compose up -d
```

Windows (PowerShell):

```powershell
cd ragstation
curl.exe -LO https://github.com/kmkarakaya/ragstation/releases/latest/download/docker-compose.yml
docker compose pull
docker compose up -d
```

- **Notice in the panel:** admins see a "vX.Y.Z available" button next to the version, under the RAGStation name at the top of the left menu, when a newer release exists; it shows these same commands. Settings > Housekeeping > *Check for new versions* turns it off.
- **What stays:** your documents, the registry (users, collections, access keys, services, settings), the vectors and the model. The new version updates the registry when it starts. Your machine settings are in `.env`, so downloading `docker-compose.yml` again loses nothing (unless you edited it).
- **Your `.env` is not touched:** the update does not download it. To see machine settings added in a new version, download the release's file under another name and compare: `curl -fL -o env.example https://github.com/kmkarakaya/ragstation/releases/latest/download/env.example` (PowerShell: the same with `curl.exe`).
- **After an update that reads documents better** (see the CHANGELOG), each collection shows **Re-index needed** with the note "An improved way of reading documents is available". Searches keep using the old index until you re-index the collection.
- **Stay on one version:** in `docker-compose.yml`, replace `latest` with the version number, for example `ghcr.io/kmkarakaya/ragstation:0.2.0`. `latest` is always the newest release; `edge` follows the main branch between releases.

From the source code (a `git clone`), pull the changes and build the image again:

```bash
git pull
docker compose up -d --build
```

### Remove RAGStation

**Stop it and keep everything.** `docker compose up -d` later starts it again where it left off:

```bash
cd ragstation
docker compose down
```

**Remove it completely.** This deletes your documents, users, collections, vectors and the downloaded model, and cannot be undone. To keep anything, copy the `data` folder first. All data lives in the folder of `docker-compose.yml` (`./data`, `./chroma_data` — or `./pgvector_data`, `./qdrant_data`, `./weaviate_data`, `./opensearch_data` for that database — `./models`; there are no separate Docker volumes), so deleting the folder deletes it; `--rmi all` also removes the RAGStation and Chroma images (about 1-2 GB).

macOS / Linux (Terminal; `sudo`, because the files the containers wrote belong to root on Linux):

```bash
cd ragstation
docker compose down --rmi all
cd ..
sudo rm -rf ragstation
```

Windows (PowerShell):

```powershell
cd ragstation
docker compose down --rmi all
cd ..
Remove-Item -Recurse -Force ragstation
```

From the source code (a `git clone`), the same steps apply; the folder to delete is the clone.

## Level 2 — Search your own documents

Each collection you create gets its own folder for documents. You add documents in the admin panel or over the API; you never type a path. Supported: `.txt`, `.md`, `.pdf`, `.doc`, `.docx`, `.pptx`, `.html`, `.htm`, `.epub` (an e-book; read chapter by chapter, and each chapter is split at its headings like a Markdown file, so a long chapter gives more than one passage), `.csv`, `.xlsx`, `.json` and `.jsonl`, plus `.png`, `.jpg` and `.jpeg` when the collection has OCR on. Without OCR, a scanned PDF page or an image has no searchable text. JSON files are read as records: one object, an array of objects, or one object per JSON Lines line; the collection's **JSON records** settings choose the text, id and metadata fields (the defaults are `text` and `id`). Each result shows where its passage is in the file: page, slide, section, sheet and rows, or record id.

**In the admin panel:**

1. Go to **Collections** → **New collection**, enter a **Name** and click **Save changes**. The other fields have defaults.
2. The collection's **Documents** tab opens. Drop your files there, or click it to choose them. A file with the same name as an existing one replaces it.
3. Click **Re-index now**, confirm, and wait until the job is `succeeded` in **Jobs**. The job shows how many chunks are embedded so far; if it fails, the error is shown there.
4. Use the **Try it** tab to search.

After you upload documents, the Documents tab asks you to re-index again. Re-indexing builds a new index in the background, and searches keep using the old one until it is ready. Only new and changed files are read and embedded again; unchanged ones are copied from the current index (tick **Rebuild everything** in the confirmation to redo them all). A deleted document leaves the search results right away; no re-index is needed.

**The same over the API** (the admin panel uses exactly these endpoints). Sign-in is always on, so admin calls need the session cookie, and every change also needs a one-time action token for its method and path:

```bash
BASE=http://localhost:3010
# Sign in once; the cookie is saved in cookies.txt
curl -c cookies.txt -X POST $BASE/v1/admin/auth/login \
  -H "content-type: application/json" -d '{"username": "owner", "password": "your password"}'

# A one-time token for one change (method and path)
token() { curl -s -b cookies.txt -X POST $BASE/v1/admin/auth/action-token -H "content-type: application/json" \
  -d "{\"method\":\"$1\",\"path\":\"$2\"}" | sed -E 's/.*"actionToken":"([^"]+)".*/\1/'; }

# 1. Create a collection; the response contains its id
curl -b cookies.txt -X POST $BASE/v1/admin/collections \
  -H "content-type: application/json" -H "x-admin-action-token: $(token POST /v1/admin/collections)" \
  -d '{"displayName": "My docs"}'

# 2. Upload documents (one -F per file, up to 20 per request)
curl -b cookies.txt -H "x-admin-action-token: $(token POST /v1/admin/collections/<collection-id>/files)" \
  -F "files=@handbook.pdf" -F "files=@notes.md" $BASE/v1/admin/collections/<collection-id>/files

# 3. Index them; the response contains the job id. Repeat the second call until "status" is "succeeded"
curl -b cookies.txt -X POST -H "x-admin-action-token: $(token POST /v1/admin/collections/<collection-id>/reindex)" \
  $BASE/v1/admin/collections/<collection-id>/reindex
curl -b cookies.txt $BASE/v1/admin/jobs/<job-id>

# 4. Search (the public API; create an access key for the collection in its "Access keys" tab first, see Level 3)
curl -X POST $BASE/v1/rag/collections/<collection-id>/retrieve \
  -H "Authorization: Bearer rsk_..." -H "content-type: application/json" -d '{"question": "What is in the handbook?"}'
```

The same flow in Windows PowerShell is in [docs/http_workflows.md](docs/http_workflows.md) (uploads use `curl.exe`, because Windows PowerShell 5.1 cannot send files with `Invoke-RestMethod`).

List the documents with `GET /v1/admin/collections/<collection-id>/files` and delete one with `DELETE /v1/admin/collections/<collection-id>/files/<file-name>` (URL-encode names with spaces); a deleted document is removed from the index at once. Deleting the collection deletes its documents too. Files are limited to 50 MB each by default (Settings > Uploads). Details of the sign-in and action tokens: [Level 6](#level-6--sign-in-users-and-settings) and [docs/http_workflows.md](docs/http_workflows.md).

Uploaded files are kept in the collection's own folder on the server (`./data/collections/<collection-id>`). A collection reads no other folder, except a server folder an admin chose as below.

**Search folders you already have.** If your documents are already in folders (a shared drive, a synced folder), RAGStation can read them in place instead of an upload:

1. In the `.env` next to `docker-compose.yml`, set `RAG_SOURCE_FOLDERS_HOST_DIR` to the folder that holds your document folders: `C:/Users/<you>/Documents` (Windows, forward slashes), `/Users/<you>/Documents` (macOS) or `/home/<you>/Documents` (Linux). Then run `docker compose up -d`. Its subfolders appear in the picker below. The folder is mounted read-only; RAGStation never changes it. Without the setting, the folder is `./source-folders` next to `docker-compose.yml`. In a synced folder (OneDrive, iCloud, Dropbox), files that are only online cannot be read; keep them on the device.

   On Windows, in PowerShell in the folder of `docker-compose.yml`: run `notepad .env`, find the line that starts with `RAG_SOURCE_FOLDERS_HOST_DIR=` (it is already there, empty) and put the path after the `=` on that line, for example `RAG_SOURCE_FOLDERS_HOST_DIR=C:/Users/<you>/Documents`. You can copy the path from the address bar of File Explorer; change each `\` to `/`. Save, close Notepad and run `docker compose up -d`. If the path ended up on the `RAG_TRUST_PROXY` line by mistake, the server does not start and `docker compose logs backend` says which line it belongs on.
2. As an admin, go to **Collections** → **New collection**, select **A folder on the server**, click **Choose folder**, pick the subfolder in the **Server folders** picker, click **Use this folder**, and save. Then click **Re-index now** as above.

**Why the folder is shared in `.env`, not in the panel.** A browser cannot give a server a folder path (it can only send file contents, which is an upload), and Docker mounts folders only when the stack starts. It is also a safety line: if the panel could pick any folder, anyone who got hold of an admin account could index and read every file on the server. So the person who runs the server shares one folder once; everything after that is in the panel, and a folder you create inside it later shows up in the picker without a restart. There is one shared folder: choose one like Documents, not your whole user folder (`C:/Users/<you>`), which would also offer `AppData` with browser profiles and saved sign-ins.

The collection then has no Documents upload; add or change files in the folder itself. The server checks the folder every few minutes and re-indexes what changed (Settings > Housekeeping > *Folder check interval*). Only admins can choose a folder, and only inside that root. Details: [docs/configuration.md](docs/configuration.md).

## Level 3 — Use it from your app

Everything the **Try it** tab does is available over HTTP. By default the public API needs a **collection access key** (see [Put a collection into an app or a website](#put-a-collection-into-an-app-or-a-website) below to create one); send it as `Authorization: Bearer rsk_...`. A key reads only its collection. List the collections it can see:

```bash
curl http://localhost:3010/v1/rag/collections -H "Authorization: Bearer rsk_..."
```

Retrieve passages for a question (`k` is optional; the collection's default is 5):

```bash
curl -X POST http://localhost:3010/v1/rag/collections/<collection-id>/retrieve \
  -H "Authorization: Bearer rsk_..." -H "content-type: application/json" \
  -d '{"question": "Which file formats can I index?", "k": 3}'
```

The same two requests in Windows PowerShell:

```powershell
$h = @{ Authorization = "Bearer rsk_..." }
Invoke-RestMethod http://localhost:3010/v1/rag/collections -Headers $h | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post -Uri "http://localhost:3010/v1/rag/collections/<collection-id>/retrieve" -Headers $h -ContentType "application/json" -Body '{"question": "Which file formats can I index?", "k": 3}' | ConvertTo-Json -Depth 5
```

The response contains `sources`: each has the chunk text (`content`), its file (`sourcePath`) and its `distanceScore`. To answer with your own LLM, put those passages into the prompt:

```js
const res = await fetch(`http://localhost:3010/v1/rag/collections/${collectionId}/retrieve`, {
  method: "POST",
  headers: { "content-type": "application/json", Authorization: `Bearer ${accessKey}` },
  body: JSON.stringify({ question }),
});
const { sources } = await res.json();
const context = sources.map((s) => `[${s.sourcePath}]\n${s.content}`).join("\n\n");
const prompt = `Answer only from this context:\n\n${context}\n\nQuestion: ${question}`;
// Send `prompt` to the LLM of your choice.
```

- Check `GET /v1/rag/collections/<collection-id>/ready` before searching: it tells you whether the collection can serve retrieval (and answers) right now.
- Optional headers: `x-request-id` (echoed in logs and errors). `x-tenant-id` and `x-user-id` (default `default` / `local-dev`) only count while the server does not require a key (see the note below). Requests are rate-limited (Settings > Load, 60 per minute by default); a `429 RATE_LIMIT_EXCEEDED` response carries a `Retry-After` header. When the server is busy and a request waits longer than the queue wait setting (30 s), it gets `503 MODEL_BACKPRESSURE`, also with `Retry-After`.
- Every retrieve and query response has `timings` (queue, embedding, search and, for query, generation in ms). Send `Accept: text/event-stream` to get the request's stage while it runs (`queued`, `embedding`, `searching`, …) followed by the normal result: [docs/user_api_endpoints.md](docs/user_api_endpoints.md#request-stages-and-timings).
- A runnable browser example is at `http://localhost:3010/test-frontend/` (source in [test_frontend/](test_frontend/README.md)). The full API is in [docs/user_api_endpoints.md](docs/user_api_endpoints.md), [docs/http_workflows.md](docs/http_workflows.md) and [docs/openapi.yaml](docs/openapi.yaml).
- Your app can also manage collections and their documents over the admin API: create a collection, upload or delete documents, re-index and follow the job, as shown in [Level 2](#level-2--search-your-own-documents). Every endpoint is in [docs/admin_api_endpoints.md](docs/admin_api_endpoints.md).
- Building the app with an AI coding agent (Claude Code, Cursor, ...): [docs/building_with_ai.md](docs/building_with_ai.md) says what to give the agent and has a prompt to copy.
- AI assistants (Claude Code, Cursor, VS Code, ...) can search a collection as an MCP tool, with the collection's access key: the server is `/v1/rag/mcp` ([docs/user_api_endpoints.md](docs/user_api_endpoints.md#mcp-server-post-v1ragmcp)).

### Put a collection into an app or a website

Open the collection in the admin panel: the keys are under **Access keys**, the code under **Code samples**.

1. **Access keys** — **Create an access key** (`rsk_...`). Name it after the app, list the websites whose pages may use it (for example `https://www.example.com`; leave empty for server-side apps only) and its requests per minute.
2. **Code samples** — **Copy the code**: a chat widget to paste into any web page (Blogger, WordPress, your site), a JavaScript `askCollection()` for developers, a curl command, a PowerShell script for Windows or a Python `ask_collection()`, all already filled in with the server's address ([which address the code names](docs/building_with_ai.md#the-address-the-code-names)), the collection and the key. The [MCP](docs/user_api_endpoints.md#mcp-server-post-v1ragmcp) setup for an AI assistant is in the collection's next tab, **MCP** ([below](#connect-an-ai-assistant-mcp)). Choose what the app shows: written answers (needs a chat LLM, [Level 4](#level-4--get-written-answers-optional)) or only the matching passages (for apps that use their own LLM). A chatbot for written answers shows the passages instead whenever the server has no chat LLM.

The app sends the key as `Authorization: Bearer <key>`. A key reads only its collection, only from its websites, within its own limit; web pages show it to their visitors (that is expected), and deleting it stops it at once. The same code comes from `GET /v1/admin/collections/<collection-id>/snippets`, and keys from `/v1/admin/collections/<collection-id>/access-keys` ([docs/admin_api_endpoints.md](docs/admin_api_endpoints.md#using-a-collection-from-apps-and-websites)).

> **Security:** the public API needs an access key by default (Settings > Apps & websites > *Public API needs an access key*, on). If an admin turns it off, `/v1/rag` also answers requests without a key (with only an `x-tenant-id` header), so anyone who can reach the port can read every collection; that is only fine on your own computer or a trusted network. Behind a proxy or a domain, set Settings > Apps & websites > *Public address* (the address written into the code). Checklist: [docs/operations.md](docs/operations.md#publishing-a-collection-to-apps-and-websites).

### Connect an AI assistant (MCP)

Any AI assistant can search your collection itself while you work, instead of you writing an app for it; the [Model Context Protocol](https://modelcontextprotocol.io) (MCP) is how, and RAGStation serves it at `POST /v1/rag/mcp`. A coding agent, an editor's chat or a command-line assistant all work — Claude Code, Cursor and VS Code are examples, and none of them is the way: the setup prompt tells each assistant to write the server into the MCP settings it uses. There is nothing to install or switch on in the server, and it uses the same **access key** as [the app above](#put-a-collection-into-an-app-or-a-website): one key opens one collection. The assistant serves the person who drives it; for the visitors of a website or the users of an app the [chat widget](#put-a-collection-into-an-app-or-a-website) above needs no setup of their own — who does what in an MCP setup, and the end user's steps: [docs/building_with_ai.md](docs/building_with_ai.md#who-does-what).

1. **Create a key**, as in step 1 [above](#put-a-collection-into-an-app-or-a-website).
2. **Copy the setup prompt.** Open the collection, choose **MCP**, pick that key and press **Copy prompt**; paste it into your assistant. The prompt carries the key to the assistant's model, asks it to add the server to its own MCP settings in its own format, to stop and ask you when the key is a placeholder or the server refuses it rather than look for one elsewhere, to keep the key out of anything committed, and tells it to connect, call the list tool and say whether it has to be reloaded or restarted first.
3. **Let it show the connection works**: it calls `ragstation_list_collections` and shows what came back. Use an address the assistant's computer reaches — `localhost` works only on the server's own computer; which address the code names, and what an assistant on another computer needs: [docs/building_with_ai.md](docs/building_with_ai.md#the-address-the-code-names).
4. **Check afterwards that it works for them**: open the **Audit log** view and filter it by that collection, by that key, or by the **MCP** channel. Each call the assistant made is one row under the key's name, marked **MCP** and saying which tool it was (`ragstation_search`, `ragstation_read_around`, `ragstation_list_documents`, `ragstation_list_collections`), and a request the key's own limit turned away is a row of its own, so you see whether it works and whether the limit is too low for that assistant — raise *Requests per minute* on the key when it is.

Several collections work the same way, one at a time: one key opens one collection on purpose, so each collection you want the assistant to search is its own MCP server (its own key, its own server name, the same address), and a good collection name and description help the assistant pick the right one. Start the assistant in the project folder you are working in, not your home folder, so a server you add for one project stays out of the others. How to connect several, and the name collisions to avoid: [docs/building_with_ai.md](docs/building_with_ai.md#an-ai-assistant-instead-of-an-app-mcp).

The tab holds the whole MCP setup and works from the one access key you pick at its top: the two samples below it carry that key and say so, and for a setup by hand **Copy details** gives the connection details (address, transport, header and the tool names) for any MCP client. The **MCP test** (admins only, like the keys) asks for one step at a time: **Connect and list tools** signs in with that key and shows the tools it found, and only once that worked does the call block appear, where you pick a tool and call it, so you see what the assistant gets. The call block asks for the arguments the chosen tool itself takes — nothing more, so the two tools that take none show only **Call tool** — and switches to those arguments when you pick another tool, keeping what you typed for the one you left: the search tool's `files` is a picker of the collection's document names — one check box per document and a Clear button, as many as the *Files per search* setting allows, none of them searching the whole collection — and the read-around tool's passage is listed from the passages the last search returned. With no key on the collection the tab says so and links to where a key is made. The passages and file names of that one collection are all the assistant reads, and they are text its model reads, so give a key only for collections whose documents you trust. The tools, what the model sees and the limits: [docs/user_api_endpoints.md](docs/user_api_endpoints.md#mcp-server-post-v1ragmcp); what to watch for when you build with an agent: [docs/building_with_ai.md](docs/building_with_ai.md#an-ai-assistant-instead-of-an-app-mcp).

## Level 4 — Get written answers (optional)

The backend can also write an answer from the retrieved passages (`POST /v1/rag/collections/<collection-id>/query`, the **Query** button in the **Try it** tab). It needs a chat model behind any OpenAI-compatible API. Add a **chat service** (the connection) and choose it with a model; both take effect at once, with no restart and no file to edit. Nothing comes from `.env`.

In the admin panel, open **Chat services** in the left menu: **Add service** (with Ollama on your computer, click **Ollama on this computer**; run `ollama pull gemma3:4b` first) → **Test connection** → **Save**, then pick the service and the model under **Answer generation** and **Save**. For a cloud provider, add its `apiKey` to the service; it is stored on the server and never shown again.

The same over the API (admin calls need the session cookie and an action token as in [Level 2](#level-2--search-your-own-documents); the requests, in order):

```text
POST /v1/admin/chat-services        {"name":"Ollama chat","baseUrl":"http://host.docker.internal:11434/v1"}   -> the service id
POST /v1/admin/chat-services/test   {"serviceId":"<service-id>"}                  (a free GET /models; nothing is generated)
PUT  /v1/admin/chat-settings        {"serviceId":"<service-id>","model":"gemma3:4b"}
```

| Provider                   | Base URL                                 | Example model                             | API key            |
| -------------------------- | ---------------------------------------- | ----------------------------------------- | ------------------ |
| Ollama on your computer    | `http://host.docker.internal:11434/v1` | `gemma3:4b` (`ollama pull gemma3:4b`) | not needed         |
| OpenAI                     | `https://api.openai.com/v1`            | `gpt-4o-mini`                           | required           |
| OpenRouter                 | `https://openrouter.ai/api/v1`         | any model id listed by OpenRouter         | required           |
| LM Studio, vLLM, llama.cpp | the server's `/v1` URL                 | the model it serves                       | usually not needed |

- Inside Docker, `localhost` is the container itself; use `host.docker.internal` for services on your computer. Without Docker, use `http://localhost:11434/v1`.
- The answer only uses the retrieved context; when the context does not contain the answer, the model says so instead of guessing. The response lists the sources it used.
- Temperature and longest answer are not sent unless you set them under Settings > Answers, so the provider's defaults apply. *Most passage tokens sent* left empty sends all retrieved passages to the model ([docs/configuration.md](docs/configuration.md)).
- Without a chat model, `/query` returns `503 CHAT_NOT_CONFIGURED` and everything else works. The backend never needs a chat model for retrieval.
- One choice answers Query for all collections of a tenant. `PUT /v1/admin/chat-settings` refuses a model the service does not offer; `DELETE /v1/admin/chat-settings` turns answers off again (retrieve-only). Details: [docs/admin_api_endpoints.md](docs/admin_api_endpoints.md#chat-services-and-the-chat-choice).
- **Answers come from your LLM server, not from RAGStation.** RAGStation handles retrieval for many collections and users itself; how many answers are generated at once, and how fast, is decided by the LLM server. Set the chat service's **Requests at once** (`maxParallelRequests`, default 1) to what that server really handles, for Ollama its `OLLAMA_NUM_PARALLEL`. RAGStation sends at most that many and queues the rest, visibly and for at most the queue wait setting (Settings > Load, 30 s, then `503` with `Retry-After`); a wait inside the LLM server is not visible to it. See [docs/concurrency.md](docs/concurrency.md#query-and-the-llm).
- Like embedding services, chat services decide where your questions and document text are sent; only admins can manage them.

## Level 5 — Choose the embedding model

The embedding model turns text into vectors; indexing and retrieval need one. Two providers are available:

| Provider              | What it is                                                                      | Setup                                                                            |
| --------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `builtin` (default) | `onnx-community/embeddinggemma-2-ONNX`, or any model you add under **Retrieval models**, running inside the backend on the CPU | Nothing for the default: downloaded (~350 MB) on the first indexing into `./models`            |
| `openai-compatible` | Any OpenAI-compatible `/v1/embeddings` API: Ollama, OpenAI, LM Studio, vLLM   | An **embedding service** (base URL and, if needed, an API key) and a model |

How it fits together:

- **The model is chosen per collection.** Each collection stores its provider, embedding service and model, is indexed with them and is always searched with them. Different collections can use different services and models.
- **Embedding services are connections you manage** in the admin panel (**Embedding services** in the left menu) or over the API. Models that run inside RAGStation need no connection and are managed under **Retrieval models** instead (admins only, see setup 3 below). Adding or changing one takes effect at once; no restart, no file to edit. You can add several (for example Ollama and OpenAI) and use them side by side.
- **There is no service in `.env`.** Every service is added in the panel. A new collection that names no embedding uses the built-in model; changing a service later never touches the models of existing collections.

### Common setups

**1. Do nothing.** Every collection uses the built-in model. It is downloaded once, on the first indexing.

**2. Use Ollama on your computer.** Pull an embedding model (`ollama pull bge-m3`). In the admin panel, open **Embedding services** → **Add service**, click **Ollama on this computer** (base URL `http://host.docker.internal:11434/v1`), click **Test connection** to see its models, and **Save**. Then, in **New collection**, set **Provider** to **External service (OpenAI-compatible API)**, and choose the service and the model. The same over the API:

```text
POST /v1/admin/embedding-services        {"name":"Ollama","baseUrl":"http://host.docker.internal:11434/v1"}   -> the service id
POST /v1/admin/embedding-services/test   {"serviceId":"<service-id>"}        (a free GET /models; nothing is embedded)
POST /v1/admin/collections               {"displayName":"My docs","embeddingProvider":"openai-compatible","embeddingServiceId":"<service-id>","embeddingModel":"bge-m3"}
```

(Admin calls need the session cookie and an action token, as in [Level 2](#level-2--search-your-own-documents).)

If `embeddingServiceId` is left out, the server picks the tenant's only service (several services: it asks for one, `400`; none: `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`).

**3. Add a model from Hugging Face** that runs inside RAGStation, for example one made for your language. In the admin panel (admins only), open **Retrieval models** (above **Embedding services**) → **Add model**, type the Hugging Face id, choose the type (embedding or reranker) and click **Check**. It shows the weights (q8 or fp32), the size, the license and any warnings; for an embedding model also the suggested pooling and prefixes, read from the model's files (or from the original model's files). Click **Add**: the model is downloaded in the background, tested on 10 questions (5 Turkish, 5 English) and, if another pooling is clearly better, tuned. When it shows **Test: N/10 found first** and **Available**, pick it in a collection's **Settings**: provider **Inside RAGStation (runs in the backend)** and the model (an embedding model needs a re-index), or, for a reranker, in the **Reranking** section (applies at once). A download can be cancelled, and a model that a collection uses cannot be removed. The same over the API (the provider value stays `builtin`):

```text
POST /v1/admin/retrieval-models/check   {"model":"Xenova/multilingual-e5-small","kind":"embedding"}   (reads Hugging Face; downloads nothing)
POST /v1/admin/retrieval-models         {"model":"Xenova/multilingual-e5-small","kind":"embedding"}   -> 202, downloading; poll GET until "ready"
POST /v1/admin/collections              {"displayName":"My docs","embeddingProvider":"builtin","embeddingModel":"Xenova/multilingual-e5-small"}
```

All the endpoints: [Retrieval models](docs/admin_api_endpoints.md#retrieval-models). The advice on the distance threshold under [Good to know](#good-to-know) applies to these models too.

**4. Use a cloud API**, for example OpenAI: add a service with the base URL `https://api.openai.com/v1` and your API key (`"apiKey": "sk-..."` over the API), then pick a model such as `text-embedding-3-small`. The key is stored on the server, never returned by the API and redacted from errors.

**5. Switch an existing collection to another service or model.** Open the collection, go to **Settings**, change the provider, service or model and save (API: `PATCH /v1/admin/collections/<collection-id>` with `embeddingProvider` / `embeddingServiceId` / `embeddingModel`). The collection becomes `reindex_required` and keeps answering with the old embedding until you re-index; vectors from different models are not comparable, which is why a re-index is needed.

Changing a service's URL or key (Embedding services → Edit) takes effect at once for every collection that uses it, without a re-index. A service that collections still use cannot be deleted.

### Good to know

- **Pick an embedding model.** Ollama lists all its models, chat models included. A chat model fails at indexing (for example `501 This server does not support embeddings`). `bge-m3`, `nomic-embed-text` and `embeddinggemma` are embedding models; with Ollama, `bge-m3` and `bge-m3:latest` both work.
- **Check the distance threshold after switching models.** Chunks farther than the collection's `retrievalDistanceThreshold` (default 1.2, tuned for the built-in model) are dropped. Other models score on a different scale: in our test with `bge-m3`, relevant chunks scored 0.6 to 1.4, so short questions returned nothing at 1.2. If searches come back empty, raise the threshold in **Settings** (it takes effect at once, no re-index), look at each result's **Distance** in the **Try it** tab, and settle on a value that keeps the relevant chunks.
- **Inside Docker, `localhost` is the container itself.** Reach services on your computer with `host.docker.internal`.
- **Only admins manage services.** Whoever can manage embedding services decides where your documents' text is sent, so only the `admin` role may do it ([Level 6](#level-6--sign-in-users-and-settings)). API keys are stored in plain text in `data/registry.sqlite`; treat that file (and its backups) as secret.
- **Speed:** `builtin` runs on the backend's CPU. It is fine for small and medium document sets, but indexes noticeably slower than a dedicated embedding server. Searches go ahead of indexing, but while a collection on the same model is indexed they still wait for the batch that is running: in our short load test on a 12-core development machine, searches on another collection took about 0.6 s at p50 and about 1 s at p95 during indexing (see [docs/concurrency.md](docs/concurrency.md)). For large document sets or many users, use Ollama (with a GPU if available) or a cloud API.
- `/ready` checks no embedding: each collection's own embedding is checked by its collection `/ready`, so a service that is down only affects the collections that use it.

## Level 6 — Sign-in, users and settings

Sign-in is always on: the admin panel and the `/v1/admin` API need a user. One server serves one organisation, and the admin is its owner.

- **First admin:** the server prints a one-time setup code while it has no user (`docker compose logs backend`). Enter it on the sign-in page (`/admin/login`, shown automatically when you are not signed in) with the username and password you want. It works only while there is no user.
- **Users:** admins add users under **Users** (roles `viewer` < `operator` < `admin`; usernames are lower case letters, digits, `.`, `-`, `_`; passwords 12 to 256 characters), change roles, set a new password or remove a user. Everyone changes their own password with **Change password**. The last admin can be neither demoted nor removed.
- **Lost password:** run `npm run admin:reset-password -- <username>` where the server's data folder is (Docker: `docker compose exec backend node dist/admin/resetPassword.js <username>`). It prints a new random password once and signs that user out.
- **Sessions:** a session lasts 8 hours and is checked against the user on every request (a removed user or a changed password is signed out at once). The session secret is random per process, so a restart signs everyone out. After 10 failed sign-ins for the same client and username, that pair waits 15 minutes (`429 RATE_LIMIT_EXCEEDED`). Behind HTTPS, the session cookie should be marked Secure: with Docker, add `NODE_ENV: production` under `backend:` → `environment:` in `docker-compose.yml` (a `.env` value does not reach the server for this); without Docker, set `NODE_ENV=production` in the server's environment.
- **Settings:** everything that is not about the machine (public address, whether the public API needs an access key, queue and rate limits, upload size, defaults of new collections, answer parameters, retention) is under **Settings** in the panel; admins change it, everyone signed in reads it, and a change applies at once without a restart. Only the machine (port, the vector database and its address, folders, CPU threads) is in `.env`. See [docs/configuration.md](docs/configuration.md).

The public `/v1/rag` API is protected by collection access keys, and needs one by default ([Level 3](#put-a-collection-into-an-app-or-a-website)). Details of login, sessions and action tokens: [docs/admin_auth.md](docs/admin_auth.md).

## Level 7 — How it works and developing locally

### How it works

```text
Indexing (per collection, in the background)
  uploaded files ──► load files ──► split into chunks ──► embed each chunk ──► store in the vector store
  src/ingestion/pipeline.ts    src/indexing/buildPhysicalCollection.ts    src/embeddings/

Retrieval (per question)
  question ──► embed ──► nearest chunks in the vector store ──► drop those above the distance threshold ──► sources
  src/rag.ts

Answer generation (optional)
  sources + question ──► prompt ──► chat model (OpenAI-compatible) ──► grounded answer + sources
  src/rag.ts, src/chat.ts
```

- Each re-index builds a new physical collection in the vector store and switches to it only when it succeeds (blue/green), so searches never see a half-built index: [src/indexing/](src/indexing/).
- Re-indexing is incremental: unchanged files (same path and SHA-256) are copied from the active index, and only changed and new files are embedded.
- One embedding scheduler per model or service: searches go first and are merged into one call, index jobs take turns, and at most *Index jobs at once* (Settings > Load, default 2) jobs run at once. Document parsing and the built-in model run in worker threads, off the thread that answers HTTP requests: [src/embeddings/scheduler.ts](src/embeddings/scheduler.ts), [docs/concurrency.md](docs/concurrency.md).
- Collections, jobs and logs live in a small SQLite registry with hand-written queries: [src/collections/sqliteRegistry.ts](src/collections/sqliteRegistry.ts).
- HTTP routes: [src/http/ragRouter.ts](src/http/ragRouter.ts) (public) and [src/http/adminRouter.ts](src/http/adminRouter.ts) (admin), assembled in [src/app.ts](src/app.ts).
- Design rationale: [docs/architecture.md](docs/architecture.md). Contributor brief: [CLAUDE.md](CLAUDE.md).

### Developing locally

Prerequisites: Node.js 22.9 or newer, Git, and Docker for Chroma.

```bash
git clone https://github.com/kmkarakaya/ragstation.git
cd ragstation
docker compose up -d chroma
npm install
npm run dev
```

The first time, open `http://localhost:3010/admin`; the console prints the setup code for the first admin.

- On Windows PowerShell, use `npm.cmd` instead of `npm` (it avoids PowerShell's script-execution policy).
- On Linux x64, `npm install` also downloads CUDA libraries for the ONNX runtime (several hundred MB) that the CPU-only built-in model does not need; skip them with `ONNXRUNTIME_NODE_INSTALL=skip npm install`.
- There is no config file. If you need machine settings (another port, the vector database and its address, folders, CPU threads), copy `.env.example` to `.env` in the project folder: `npm run dev`, `npm start`, `npm run index` and `npm run admin:reset-password` read it (Node 22.9 or newer). Everything else is set in the admin panel; every setting has a default. Keep private test documents in `data/local/` (ignored by git) and upload them to a collection; no collection reads any folder but its own, except a subfolder of `RAG_SOURCE_FOLDERS_DIR` (for example `./source-folders`) that an admin chose.
- `npm run dev` starts the backend in watch mode and prints the links. Don't run it together with the Docker backend: both use port 3010 and `data/registry.sqlite`.
- Tests: `npm test` (unit + acceptance), `npm run test:integration` (needs Chroma), `npm run typecheck`. CI runs on pull requests, pushes to `main` and `v*` tags: type checks (source and tests), the build, `npm test`, the admin CSS check and the integration tests against Chroma and against each other vector database (pgvector, Qdrant, Weaviate, OpenSearch); pull requests also build the Docker image. A pull request can be merged only when the check `ci-ok` is green.

The two places for settings (`.env` for the machine, the admin panel for the rest) are described in [docs/configuration.md](docs/configuration.md).

## Troubleshooting

| Symptom                                                                                                                                                 | Cause                                                                                                                                          | Fix                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker` is "not recognized" / "command not found"                                                                                                    | Docker is not installed                                                                                                                        | Install Docker (see [Level 1](#level-1--try-it-in-5-minutes)), then open a new terminal                                                                                                                                                                           |
| Installing Docker Desktop on Windows shows "This app can't run on your PC"                                                                              | The ARM64 installer was downloaded for an Intel/AMD PC                                                                                         | Download the AMD64 installer                                                                                                                                                                                                                                     |
| `docker compose up` fails with `open //./pipe/dockerDesktopLinuxEngine`, `open //./pipe/docker_engine` or `Cannot connect to the Docker daemon` | Docker Desktop (or the Docker service) is not running                                                                                          | Start Docker Desktop, wait for "Engine running", try again                                                                                                                                                                                                       |
| Docker Desktop says "Virtualization is disabled in firmware"                                                                                            | Hardware virtualization is off in the BIOS/UEFI                                                                                                | Turn on Intel Virtualization Technology (VT-x) or AMD-V/SVM in the BIOS/UEFI and restart; on a managed computer, ask your IT administrator                                                                                                                       |
| `no configuration file provided: not found`                                                                                                           | `docker compose` was run in a folder without `docker-compose.yml`                                                                          | `cd` into the folder with the downloaded file (Level 1: `ragstation`)                                                                                                                                                                                        |
| The first re-index takes minutes, or fails with `EMBEDDING_PROVIDER_UNREACHABLE` on the built-in model                                                | The built-in model (~350 MB) downloads on the first indexing and needs internet access                                                         | Wait for the download (once), or check the network; the model is then kept in `./models`                                                                                                                                                                       |
| Creating a collection or re-indexing returns `422 UNAVAILABLE_MODEL`                                                                                  | The external embedding service does not offer that model                                                                                       | Pick a model from `details.availableModels`; for Ollama, `ollama pull <model>` first                                                                                                                                                                         |
| `503 EMBEDDING_PROVIDER_UNREACHABLE` or `422 EMBEDDING_PROVIDER_NOT_CONFIGURED`                                                                     | The collection's embedding service is down, its URL or key is wrong, it was deleted, or there is none                                          | Start it, then check it under **Embedding services** → **Test** (in Docker use `host.docker.internal`, not `localhost`); or switch the collection to another service or to `builtin` |
| A re-index is blocked with `NO_INDEXABLE_DOCUMENTS`, or the job fails with "This collection has no indexable documents"                              | Nothing was uploaded to the collection yet, or none of its files has text in a supported type                                                  | Upload documents in the collection's **Documents** tab (or `POST /v1/admin/collections/<collection-id>/files`), then re-index                                                                                                                                 |
| An upload returns `413 FILE_TOO_LARGE`, `400 UNSUPPORTED_FILE` or lists files under `rejected`                                                                              | The file is larger than the *Largest file* setting (50 MB by default), or its type or name is not supported (`400 UNSUPPORTED_FILE` with `details.rejected`: no file could be used; `201` with `rejected`: only some were accepted)                                                | Raise the limit under Settings > Uploads, or convert the file to a supported type (`.txt`, `.md`, `.pdf`, `.png`, `.jpg`, `.jpeg`, `.doc`, `.docx`, `.pptx`, `.html`, `.htm`, `.epub`, `.csv`, `.xlsx`)                                                                                                                                                         |
| A PDF or image shows `FILE_HAS_NO_TEXT` in the job events | It has no searchable text layer (for example a scan) and the collection has OCR off | Switch OCR on in the collection's Settings tab, choose its languages and re-index; or use a PDF with a text layer |
| `/retrieve` or `/query` returns `409 EMBEDDING_DIMENSION_MISMATCH`                                                                                | The index was built with a different embedding model                                                                                           | Re-index the collection                                                                                                                                                                                                                                          |
| `/query` returns `503 CHAT_NOT_CONFIGURED`, or the Query button is disabled                                                                         | No chat model is chosen (the default), or the chosen chat service no longer exists                                                             | Use `/retrieve`, or choose one under **Chat services** (see [Level 4](#level-4--get-written-answers-optional))                                                                                                                                            |
| `/query` returns `503 CHAT_PROVIDER_UNREACHABLE`                                                                                                    | The chat API is down or its URL is wrong                                                                                                       | Start it; the URL must end in `/v1` (Ollama: `http://localhost:11434/v1`, from Docker `http://host.docker.internal:11434/v1`)                                                                                                                              |
| `/query` returns `502 CHAT_PROVIDER_ERROR`                                                                                                          | The chat API rejected the request: `details.upstreamStatus` 401/403 = wrong key, 404 = unknown model, 429 = provider rate limit              | Fix the chat service's key (Chat services → Edit) or the model                                                                                                                                                      |
| `/retrieve` or `/query` returns `503 MODEL_BACKPRESSURE` | The embedding model or chat service is busy (for example a large index job on the same model) and the request waited longer than the queue wait setting, or the vector database is not running (that one has no `Retry-After` and no `details`) | Retry after the `Retry-After` seconds, or start the vector database when there is none (Chroma, the default: `docker compose up -d chroma`; pgvector: `docker compose --profile pgvector up -d pgvector`, with `RAG_PGVECTOR_URL` pointing at it; Qdrant: `docker compose --profile qdrant up -d qdrant`, with `RAG_QDRANT_URL` pointing at it; Weaviate: `docker compose --profile weaviate up -d weaviate`, with `RAG_WEAVIATE_URL` pointing at it; OpenSearch: `docker compose --profile opensearch up -d opensearch`, with `RAG_OPENSEARCH_URL` pointing at it); `GET /v1/admin/runtime` (or **System health** in the panel, whose **What this means** box names the bottleneck) shows what the server is busy with. For steady load, use an external embedding service or raise the limits under Settings > Load ([docs/configuration.md](docs/configuration.md)) |
| `401 ACCESS_KEY_REQUIRED` on `/v1/rag` | The public API needs an access key (the default) and the request has none | Create a key in the collection's **Access keys** tab and send `Authorization: Bearer rsk_...` |
| `401 ACCESS_KEY_INVALID` on `/v1/rag` | The key was deleted or mistyped, or the header is not `Bearer <key>` | Check the key in the collection's **Access keys** tab, create a new one if needed, and update the app |
| The chat widget or a web page gets `403 ACCESS_KEY_ORIGIN_NOT_ALLOWED` | The key does not list the website the page is served from | Add the site's address (for example `https://www.example.com`) to the key's websites under the collection's **Access keys** tab |
| You do not have the setup code, or lost an admin password | The setup code is printed once per start while there is no user; there is no e-mail reset | `docker compose logs backend` shows the code again; for a lost password run `npm run admin:reset-password -- <username>` (Docker: `docker compose exec backend node dist/admin/resetPassword.js <username>`) |
| The server stops at start with "These settings moved" | An old `config/rag.config.yaml` or a removed `RAG_*` variable is still there | Follow the list it prints (each line says where the setting is now), remove the variable or file, start again |
| The server stops at start with "RAGStation cannot write its SQLite file" (Docker restarts it and it comes up again) | Its database (`data/registry.sqlite` or `data/keyword-index.sqlite`) or the folder holding it cannot be written; right after the first `docker compose up -d`, Docker Desktop's access to the folder may not be in place yet | Accept any file-access prompt from Docker Desktop and restart (`docker compose restart backend`); check the folder is a writable local mount, not a read-only or network one ([docs/operations.md](docs/operations.md#documents-on-disk)) |

`GET http://localhost:3010/ready?details=true` reports the vector store (Chroma by default), registry and chat model status with blockers and recommended actions, but only with an admin session while **Public API needs an access key** (Settings > Apps & websites, on by default) is on; otherwise it returns only `status`, `ready` and a message. **System health** in the panel shows the full report.

## Reference

- [docs/configuration.md](docs/configuration.md) — the two places for settings, the machine's environment variables, every panel setting, running on another machine.
- [docs/admin_auth.md](docs/admin_auth.md) — sign-in, setup code, users, roles, sessions and action tokens.
- [docs/operations.md](docs/operations.md) — readiness, rate limits, timings, logs, index cleanup, CLI scripts.
- [docs/concurrency.md](docs/concurrency.md) — many collections, users and jobs on one server: queues, limits, measured numbers.
- [docs/building_with_ai.md](docs/building_with_ai.md) — building an app on RAGStation with an AI coding agent.
- [docs/README.md](docs/README.md) — index of all docs: public and admin API, HTTP workflows, OpenAPI, architecture.
- [docs/roadmap.md](docs/roadmap.md) — planned features; [CHANGELOG.md](CHANGELOG.md) — release notes.
- [RELEASING.md](RELEASING.md) — how a new version is released (for maintainers).
- Stack: Node.js, TypeScript, Express 5, LangChain, Chroma (or PostgreSQL with pgvector, Qdrant, Weaviate or OpenSearch), SQLite (`better-sqlite3`), transformers.js (built-in embeddings).

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request; larger changes start with an issue. Report security problems privately, as described in [SECURITY.md](SECURITY.md), not in a public issue. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

Apache License 2.0, see [LICENSE](LICENSE).
