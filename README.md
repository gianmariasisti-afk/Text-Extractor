# Text Extractor

Photograph the pages of a book and get one continuous document, ready to use as reference material for a project. Everything runs in your browser.

## How it works

1. Enter the title, pick the language of the book, and say whether each photo shows one page or two facing pages.
2. Add photos (JPG, PNG, HEIC, WebP) or a PDF. On a phone you can take them directly. Reading starts at once.
3. Check the pages marked **Check**: the photo sits next to its text, which you can edit.
4. Open **Document** and download it as Markdown, plain text or JSON.

The book is saved in your browser as you go. You can close the tab and carry on later in the same browser.

## What it does to the text

- Evens out shadows, levels lines bent by a curling page, and turns sideways photos upright
- Rejoins words and sentences split across lines and pages
- Leaves out page numbers and running headers
- Adds page references such as `[p. 42]`, which you can switch off
- Warns when a page seems to be missing, repeated or out of order, based on the printed page numbers
- Marks pages with doubtful lines, or with a title or picture that was not read, as **Check**
- Marks photos that have not been read, so a gap is never silent

## Limits

- Footnotes stay where they appear on the page, inside the main text.
- Tables, formulas and handwriting are not handled.
- Ornate script titles are usually not read. The page is marked so you can type them in.
- A few single letters or punctuation marks can be wrong on a page that is not marked.
- One book at a time. Starting a new book removes the current one from the browser.
- The missing-page warning needs printed page numbers that can be read.

## Tips for photos

One page per photo, held flat, filling the frame, in even light. Add photos in one batch: they are sorted by file name, which follows shooting order on most cameras.

## Run locally

No build step. Open `index.html`, or serve the folder:

```bash
python3 -m http.server 8000
```

Run the tests for the text logic (Node 20 or later):

```bash
node --test
```

## Files

| File | Purpose |
| --- | --- |
| `index.html`, `styles.css` | Interface |
| `app.js` | Photos, storage, OCR, page review, export |
| `book.js` | Text logic: paragraphs, headers, page numbers, joining pages |
| `tests/` | Tests for `book.js` |

A static host needs `index.html`, `styles.css`, `app.js` and `book.js`.

[Tesseract.js](https://tesseract.projectnaptha.com/), [PDF.js](https://mozilla.github.io/pdf.js/) and [heic-to](https://github.com/hoppergee/heic-to) load from jsDelivr when first needed, so the first use requires a connection.

### Optional local hook

`local-enhance.js` (gitignored) can replace `window.textExtractor.postProcess(result, entry)` to correct each page after OCR, for example with an AI model. The hook now runs once per page. The public version does nothing here.

## Privacy

Photos and text stay in your browser. No uploads, no analytics.

## License

MIT, see [LICENSE](./LICENSE).
