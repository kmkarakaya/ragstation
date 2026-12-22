# Supported files and indexing

## Which file formats can I index?

RAGStation indexes these file types:

- Plain text (.txt)
- Markdown (.md)
- PDF (.pdf); a passage can run across a page break. A page that is only a scan (an image of text, with no text layer) is read with OCR when the collection has OCR switched on
- Word documents (.doc and .docx); .docx keeps its headings, lists and tables
- PowerPoint presentations (.pptx); each slide is one passage, with its speaker notes
- Web pages (.html and .htm); the text is kept, scripts, styles, menus and footers are left out
- E-books (.epub); each chapter is read in the book's order, and its headings become sections
- Tables as CSV (.csv, separated by a comma or a semicolon) and Excel (.xlsx, every sheet); each row becomes one line such as "Name: Ada; City: Ankara"
- JSON (.json, one object or an array of objects) and JSON Lines (.jsonl, one object on every line); each record becomes a document, and the collection settings say which field is its text, which is its id and which fields are kept as metadata
- Images (.png, .jpg and .jpeg); the whole image is read with OCR when the collection has OCR switched on

Files of other types are refused when you upload them, and the upload reports which ones and why.

## Where in the file is a passage?

Each search result tells you where its passage is: the page of a PDF, the slide of a presentation, the section (the headings above it, such as "Benefits > Leave") of a Markdown, Word, HTML or EPUB file, the sheet and rows of a table, or the record id of a JSON or JSON Lines record. Plain text and image files have no location.

## What if a file cannot be searched?

The job reports a warning when a file has no text, for example a scanned PDF that is only images while the collection has OCR switched off. Turn OCR on for the collection (its Settings tab, the OCR section) and re-index it, and choose the languages of your scans; recognition takes up to five and is slower than reading a text layer. A passage that was read by OCR says so, with how sure the engine was.

This "Sample documents" collection has OCR switched on, and two of its files exist to show it: `scanned-field-note-ocr.pdf`, a page that is one picture with no text layer, and `photo-whiteboard-ocr.png`, an image of text. Search for `ZEPHYR-8841` or `OTTERLIGHT-27` to find them.

## Where do my documents go?

Create a collection and upload its documents: in the admin panel, drop the files into the collection's Documents tab; over the API, send them to POST /v1/admin/collections/<collection-id>/files. Each collection keeps its uploaded documents in its own folder, data/collections/<collection-id> (with Docker, ./data/collections next to docker-compose.yml).

## When do I need to re-index?

Indexing reads the documents once. Re-index a collection after you upload or replace documents (a deleted document leaves the search results right away), or after you change its chunking or embedding settings. Re-indexing builds a new index in the background; searches keep using the previous index until the new one is ready, so there is no downtime.

## How long does indexing take?

A few documents take seconds. The first indexing with the built-in embedding model also downloads the model (about 350 MB) once, and the first OCR downloads the language data of the languages you chose (a few megabytes each, once). The built-in model runs on the CPU; for large document sets, an external embedding service such as Ollama or a cloud API is faster. Reading a scan is slower than reading a text layer.
