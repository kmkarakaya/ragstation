# Supported files and indexing

## Which file formats can I index?

RAGStation indexes these file types:

- Plain text (.txt)
- Markdown (.md)
- PDF (.pdf) with a text layer; a passage can run across a page break, and scanned images without text are not read
- Word documents (.doc and .docx); .docx keeps its headings, lists and tables
- PowerPoint presentations (.pptx); each slide is one passage, with its speaker notes
- Web pages (.html and .htm); the text is kept, scripts, styles, menus and footers are left out
- E-books (.epub); each chapter is read in the book's order, and its headings become sections
- Tables as CSV (.csv, separated by a comma or a semicolon) and Excel (.xlsx, every sheet); each row becomes one line such as "Name: Ada; City: Ankara"

Files of other types are refused when you upload them, and the upload reports which ones and why.

## Where in the file is a passage?

Each search result tells you where its passage is: the page of a PDF, the slide of a presentation, the section (the headings above it, such as "Benefits > Leave") of a Markdown, Word, HTML or EPUB file, and the sheet and rows of a table. Plain text files have no location.

## What if a file cannot be searched?

The job reports a warning when a file has no text, for example a scanned PDF that is only images. Nothing of such a file is searchable, because there is no text recognition (OCR) yet. Use a PDF with a text layer instead.

## Where do my documents go?

Create a collection and upload its documents: in the admin panel, drop the files into the collection's Documents tab; over the API, send them to POST /v1/admin/collections/<collection-id>/files. Each collection keeps its uploaded documents in its own folder, data/collections/<collection-id> (with Docker, ./data/collections next to docker-compose.yml).

## When do I need to re-index?

Indexing reads the documents once. Re-index a collection after you upload or replace documents (a deleted document leaves the search results right away), or after you change its chunking or embedding settings. Re-indexing builds a new index in the background; searches keep using the previous index until the new one is ready, so there is no downtime.

## How long does indexing take?

A few documents take seconds. The first indexing with the built-in embedding model also downloads the model (about 350 MB) once. The built-in model runs on the CPU; for large document sets, an external embedding service such as Ollama or a cloud API is faster.
