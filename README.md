# Text Extractor

Turn images and PDFs into structured, LLM-ready JSON — entirely in your browser. No uploads, no backend, no tracking.

## What it does

Drag in images or PDFs, and the app extracts their text content, detects structure (headings, paragraphs, lists), and exports a clean JSON file optimized for language model ingestion.

- **Smart PDF handling** — native text extraction first (instant, perfect quality), OCR fallback only for scanned pages
- **OCR via Tesseract.js** — English, Italian, French, German, Spanish, Portuguese, and bilingual combinations
- **Structure detection** — headings via line-height heuristics, list detection via bullet patterns
- **LLM-ready output** — per-block page references, confidence scores, average confidence per document
- **100% client-side** — nothing ever leaves your browser

## Output format

```json
{
  "source": "book-page.jpg",
  "type": "image",
  "metadata": {
    "pages": 1,
    "extractedAt": "2026-04-11T10:00:00.000Z",
    "ocrEngine": "tesseract.js@5",
    "language": "eng",
    "averageConfidence": 89,
    "blockCount": 12
  },
  "content": [
    { "type": "heading", "level": 1, "text": "Chapter 1", "page": 1, "confidence": 94 },
    { "type": "paragraph", "text": "...", "page": 1, "confidence": 89 },
    { "type": "list", "items": ["..."], "page": 1, "confidence": 85 }
  ],
  "plainText": "..."
}
```

When multiple files are extracted at once, they are bundled into a `documents: [...]` array.

## Run locally

No build step. No dependencies to install.

```bash
# Option 1: just double-click index.html
open index.html

# Option 2: serve it with a local HTTP server (recommended)
python3 -m http.server 8000
# then open http://localhost:8000
```

## Deploy

Because it's a pure static site, you can host it for free on:

- [Cloudflare Pages](https://pages.cloudflare.com/)
- [Netlify](https://netlify.com/)
- [Vercel](https://vercel.com/)
- [GitHub Pages](https://pages.github.com/)

Just upload the three files (`index.html`, `styles.css`, `app.js`). HTTPS is required for the app to work (it uses `crypto.randomUUID`, which only runs in secure contexts).

## Stack

- Plain HTML / CSS / JavaScript — no framework, no build step
- [PDF.js](https://mozilla.github.io/pdf.js/) for PDF rendering and native text extraction
- [Tesseract.js](https://tesseract.projectnaptha.com/) for OCR
- Apple-style UI: SF font stack, glass morphism, dark mode, smooth transitions

## Privacy

Every file you drop is processed locally in your browser. No file is ever uploaded to any server. No analytics, no tracking.

## License

MIT — see [LICENSE](./LICENSE).
