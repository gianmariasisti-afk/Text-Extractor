// Text Extractor — client-side OCR + structured JSON export
// Runs entirely in the browser. No backend. No uploads.
// Designed to work from file:// (double-click index.html) — no ES modules.
//
// Extension point: local-enhance.js (gitignored) can override
// window.textExtractor.postProcess to add AI-based correction, analytics,
// or any other post-OCR transformation. In the public build this hook is
// a no-op and no API calls are made.
window.textExtractor = window.textExtractor || {};
if (typeof window.textExtractor.postProcess !== "function") {
  window.textExtractor.postProcess = async (result) => result;
}

const pdfjsLib = window["pdfjs-dist/build/pdf"] || window.pdfjsLib;
if (pdfjsLib && pdfjsLib.GlobalWorkerOptions) {
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
}

const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";

// Load Tesseract.js lazily from CDN (UMD global `Tesseract`).
let tesseractPromise = null;
function loadTesseract() {
  if (tesseractPromise) return tesseractPromise;
  tesseractPromise = new Promise((resolve, reject) => {
    if (window.Tesseract) return resolve(window.Tesseract);
    const s = document.createElement("script");
    s.src = TESSERACT_URL;
    s.onload = () => resolve(window.Tesseract);
    s.onerror = () => reject(new Error("Failed to load Tesseract.js"));
    document.head.appendChild(s);
  });
  return tesseractPromise;
}

// --------- State ---------
const state = {
  files: [], // {id, file, name, size, type, status, progress, result, thumbUrl}
  results: [], // structured per-file outputs
  worker: null,
  currentLang: "eng",
};

// --------- DOM ---------
const dropZone = document.getElementById("dropZone");
const fileInput = document.getElementById("fileInput");
const browseBtn = document.getElementById("browseBtn");
const fileListEl = document.getElementById("fileList");
const filesSection = document.getElementById("filesSection");
const previewSection = document.getElementById("previewSection");
const processBtn = document.getElementById("processBtn");
const exportBtn = document.getElementById("exportBtn");
const clearBtn = document.getElementById("clearBtn");
const paneStructured = document.getElementById("paneStructured");
const paneJson = document.getElementById("paneJson");
const panePlain = document.getElementById("panePlain");
const tabs = document.querySelectorAll(".tab");
const langModal = document.getElementById("langModal");
const langModalBackdrop = document.getElementById("langModalBackdrop");
const langModalCancel = document.getElementById("langModalCancel");
const langButtons = document.querySelectorAll(".lang-btn");

const LAST_LANG_KEY = "textExtractor.lastLang";
const LANG_NAMES = { ita: "Italian", eng: "English", fra: "French", spa: "Spanish" };

// --------- Drag & drop ---------
["dragenter", "dragover"].forEach((evt) =>
  dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.add("dragging");
  })
);
["dragleave", "drop"].forEach((evt) =>
  dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (evt === "dragleave" && e.target !== dropZone) return;
    dropZone.classList.remove("dragging");
  })
);
dropZone.addEventListener("drop", (e) => {
  const dt = e.dataTransfer;
  if (dt?.files?.length) addFiles(dt.files);
});
dropZone.addEventListener("click", (e) => {
  if (e.target.closest("button")) return;
  fileInput.click();
});
browseBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  fileInput.click();
});
fileInput.addEventListener("change", (e) => {
  if (e.target.files?.length) addFiles(e.target.files);
  fileInput.value = "";
});

// --------- File intake ---------
function addFiles(fileList) {
  const accepted = Array.from(fileList).filter((f) => {
    return f.type.startsWith("image/") || f.type === "application/pdf";
  });
  if (accepted.length === 0) return;
  for (const f of accepted) {
    const id = crypto.randomUUID();
    const entry = {
      id,
      file: f,
      name: f.name,
      size: f.size,
      type: f.type,
      status: "idle",
      progress: 0,
      result: null,
      thumbUrl: f.type.startsWith("image/") ? URL.createObjectURL(f) : null,
    };
    state.files.push(entry);
  }
  renderFileList();
  filesSection.hidden = false;
}

function removeFile(id) {
  const idx = state.files.findIndex((f) => f.id === id);
  if (idx === -1) return;
  const [removed] = state.files.splice(idx, 1);
  if (removed.thumbUrl) URL.revokeObjectURL(removed.thumbUrl);
  state.results = state.results.filter((r) => r._id !== id);
  renderFileList();
  if (state.files.length === 0) {
    filesSection.hidden = true;
    previewSection.hidden = true;
    exportBtn.disabled = true;
  } else {
    refreshPreview();
  }
}

function renderFileList() {
  fileListEl.innerHTML = "";
  for (const f of state.files) {
    const li = document.createElement("li");
    li.className = "file-item";
    li.dataset.id = f.id;

    const thumb = document.createElement("div");
    thumb.className = "file-thumb";
    if (f.thumbUrl) {
      const img = document.createElement("img");
      img.src = f.thumbUrl;
      thumb.appendChild(img);
    } else {
      thumb.textContent = "PDF";
    }

    const meta = document.createElement("div");
    meta.className = "file-meta";
    const name = document.createElement("div");
    name.className = "file-name";
    name.textContent = f.name;
    const sub = document.createElement("div");
    sub.className = "file-sub";
    sub.textContent = formatBytes(f.size) + " · " + (f.type || "unknown");
    meta.appendChild(name);
    meta.appendChild(sub);

    const status = document.createElement("div");
    status.className = "file-status " + statusClass(f.status);
    status.textContent = statusLabel(f);

    const remove = document.createElement("button");
    remove.className = "file-remove";
    remove.type = "button";
    remove.innerHTML = "&times;";
    remove.title = "Remove";
    remove.addEventListener("click", (e) => {
      e.stopPropagation();
      removeFile(f.id);
    });

    const progress = document.createElement("div");
    progress.className = "file-progress";
    progress.style.width = (f.progress || 0) + "%";

    li.appendChild(thumb);
    li.appendChild(meta);
    li.appendChild(status);
    li.appendChild(remove);
    li.appendChild(progress);
    fileListEl.appendChild(li);
  }
}

function statusClass(s) {
  if (s === "done") return "done";
  if (s === "error") return "error";
  if (s === "idle") return "idle";
  return "";
}
function statusLabel(f) {
  switch (f.status) {
    case "idle":
      return "Ready";
    case "reading":
      return "Reading…";
    case "ocr":
      return `OCR ${Math.round(f.progress)}%`;
    case "rendering":
      return `Rendering ${Math.round(f.progress)}%`;
    case "ai":
      return f.progress ? `AI review ${Math.round(f.progress)}%` : "AI review…";
    case "done":
      return "Done";
    case "error":
      return "Error";
    default:
      return "";
  }
}

function updateFileRow(f) {
  const li = fileListEl.querySelector(`[data-id="${f.id}"]`);
  if (!li) return;
  li.querySelector(".file-status").textContent = statusLabel(f);
  li.querySelector(".file-status").className = "file-status " + statusClass(f.status);
  li.querySelector(".file-progress").style.width = (f.progress || 0) + "%";
}

function formatBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}

// --------- Language modal ---------
function showLangModal() {
  const last = localStorage.getItem(LAST_LANG_KEY);
  langButtons.forEach((b) => {
    b.classList.toggle("last-used", b.dataset.lang === last);
  });
  langModal.hidden = false;
  langModal.setAttribute("aria-hidden", "false");
  const target = document.querySelector(".lang-btn.last-used") || langButtons[0];
  setTimeout(() => target?.focus(), 60);
}

function hideLangModal() {
  langModal.hidden = true;
  langModal.setAttribute("aria-hidden", "true");
}

langButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    const lang = btn.dataset.lang;
    localStorage.setItem(LAST_LANG_KEY, lang);
    state.currentLang = lang;
    hideLangModal();
    startProcessing();
  });
});

langModalCancel.addEventListener("click", hideLangModal);
langModalBackdrop.addEventListener("click", hideLangModal);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !langModal.hidden) hideLangModal();
});

// --------- Processing pipeline ---------
processBtn.addEventListener("click", () => {
  if (state.files.length === 0) return;
  showLangModal();
});

async function startProcessing() {
  if (state.files.length === 0) return;
  processBtn.disabled = true;
  exportBtn.disabled = true;
  state.results = [];

  for (const f of state.files) {
    try {
      f.status = "reading";
      f.progress = 0;
      updateFileRow(f);
      let result = f.type === "application/pdf"
        ? await processPdf(f)
        : await processImage(f);

      // Extension hook — if local-enhance.js has overridden this, it runs
      // AI correction here. In the public build it is a no-op.
      f.status = "ai";
      f.progress = 0;
      updateFileRow(f);
      try {
        result = await window.textExtractor.postProcess(result, f);
      } catch (enhanceErr) {
        console.warn("postProcess hook failed, using raw OCR result:", enhanceErr);
      }

      f.result = result;
      f.status = "done";
      f.progress = 100;
      updateFileRow(f);
      state.results.push({ ...result, _id: f.id });
    } catch (err) {
      console.error(err);
      f.status = "error";
      updateFileRow(f);
    }
  }

  processBtn.disabled = false;
  if (state.results.length > 0) {
    exportBtn.disabled = false;
    previewSection.hidden = false;
    refreshPreview();
  }
}

clearBtn.addEventListener("click", () => {
  for (const f of state.files) if (f.thumbUrl) URL.revokeObjectURL(f.thumbUrl);
  state.files = [];
  state.results = [];
  fileListEl.innerHTML = "";
  filesSection.hidden = true;
  previewSection.hidden = true;
  exportBtn.disabled = true;
});

// --------- Image processing ---------
async function processImage(entry) {
  const Tesseract = await loadTesseract();
  entry.status = "ocr";
  updateFileRow(entry);

  const { data } = await Tesseract.recognize(entry.file, state.currentLang, {
    logger: (m) => {
      if (m.status === "recognizing text") {
        entry.progress = m.progress * 100;
        updateFileRow(entry);
      }
    },
  });

  const blocks = extractStructureFromTesseract(data, 1);
  return buildResult(entry, [data], blocks, "image", 1);
}

// --------- PDF processing ---------
async function processPdf(entry) {
  const arrayBuf = await entry.file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuf }).promise;
  const pageCount = pdf.numPages;

  const allBlocks = [];
  const allOcrData = [];
  let usedOcr = false;

  for (let p = 1; p <= pageCount; p++) {
    entry.progress = ((p - 1) / pageCount) * 100;
    entry.status = "reading";
    updateFileRow(entry);

    const page = await pdf.getPage(p);

    // First: try native text extraction.
    const textContent = await page.getTextContent();
    const nativeText = textContent.items.map((it) => it.str).join(" ").trim();

    if (nativeText.length > 40) {
      // Treat as a native-text PDF page: extract with layout from items.
      const blocks = extractStructureFromPdfText(textContent, p);
      allBlocks.push(...blocks);
    } else {
      // Scanned page → render + OCR.
      usedOcr = true;
      entry.status = "rendering";
      updateFileRow(entry);
      const viewport = page.getViewport({ scale: 2.0 });
      const canvas = document.createElement("canvas");
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      const ctx = canvas.getContext("2d");
      await page.render({ canvasContext: ctx, viewport }).promise;

      const Tesseract = await loadTesseract();
      entry.status = "ocr";
      updateFileRow(entry);
      const { data } = await Tesseract.recognize(canvas, state.currentLang, {
        logger: (m) => {
          if (m.status === "recognizing text") {
            const pageFrac = (p - 1 + m.progress) / pageCount;
            entry.progress = pageFrac * 100;
            updateFileRow(entry);
          }
        },
      });
      allOcrData.push(data);
      const blocks = extractStructureFromTesseract(data, p);
      allBlocks.push(...blocks);
    }
    page.cleanup();
  }

  return buildResult(entry, allOcrData, allBlocks, usedOcr ? "pdf-ocr" : "pdf-native", pageCount);
}

// --------- Structure extraction: Tesseract ---------
function extractStructureFromTesseract(data, pageNum) {
  // data.blocks → data.paragraphs → lines → words (all with bbox, confidence)
  const blocks = [];
  if (!data.blocks || data.blocks.length === 0) {
    // Fallback: single paragraph from data.text
    if (data.text && data.text.trim()) {
      blocks.push({
        type: "paragraph",
        text: data.text.trim(),
        page: pageNum,
        confidence: Math.round(data.confidence ?? 0),
      });
    }
    return blocks;
  }

  // Compute median line height across the whole document for heading detection.
  const lineHeights = [];
  for (const blk of data.blocks) {
    for (const par of blk.paragraphs || []) {
      for (const line of par.lines || []) {
        const h = line.bbox ? line.bbox.y1 - line.bbox.y0 : 0;
        if (h > 0) lineHeights.push(h);
      }
    }
  }
  const medianHeight = median(lineHeights) || 0;

  for (const blk of data.blocks) {
    for (const par of blk.paragraphs || []) {
      if (!par.lines || par.lines.length === 0) continue;
      const paraText = par.lines.map((l) => l.text.trim()).join(" ").trim();
      if (!paraText) continue;
      const avgConf = Math.round(
        par.lines.reduce((s, l) => s + (l.confidence || 0), 0) / par.lines.length
      );

      // Heading heuristic: single short line, significantly taller than median.
      const firstLine = par.lines[0];
      const firstH = firstLine.bbox ? firstLine.bbox.y1 - firstLine.bbox.y0 : 0;
      const isShort = par.lines.length === 1 && paraText.length < 90;
      const isTall = medianHeight > 0 && firstH > medianHeight * 1.35;

      if (isShort && isTall) {
        const level = firstH > medianHeight * 1.75 ? 1 : 2;
        blocks.push({
          type: "heading",
          level,
          text: paraText,
          page: pageNum,
          confidence: avgConf,
        });
        continue;
      }

      // List detection: all lines begin with a bullet / number.
      const listPattern = /^(\s*[-•·*▪●]|\s*\d+[.)]|\s*[a-zA-Z][.)])\s+/;
      const allLinesBulleted = par.lines.every((l) => listPattern.test(l.text));
      if (allLinesBulleted && par.lines.length >= 2) {
        blocks.push({
          type: "list",
          items: par.lines.map((l) => l.text.replace(listPattern, "").trim()),
          page: pageNum,
          confidence: avgConf,
        });
        continue;
      }

      blocks.push({
        type: "paragraph",
        text: paraText,
        page: pageNum,
        confidence: avgConf,
      });
    }
  }
  return blocks;
}

// --------- Structure extraction: PDF native text ---------
function extractStructureFromPdfText(textContent, pageNum) {
  // textContent.items: {str, transform, height, width, fontName, hasEOL}
  const lines = [];
  let current = { text: "", maxHeight: 0, y: null };
  for (const it of textContent.items) {
    const y = it.transform[5];
    const h = it.height || Math.abs(it.transform[3]) || 0;
    if (current.y === null) current.y = y;
    if (Math.abs(y - current.y) > 2 || it.hasEOL) {
      if (current.text.trim()) lines.push(current);
      current = { text: "", maxHeight: h, y };
    }
    current.text += it.str;
    if (h > current.maxHeight) current.maxHeight = h;
  }
  if (current.text.trim()) lines.push(current);

  if (lines.length === 0) return [];

  const heights = lines.map((l) => l.maxHeight).filter((h) => h > 0);
  const medianH = median(heights) || 0;

  const blocks = [];
  let buffer = [];

  const flushParagraph = () => {
    if (buffer.length === 0) return;
    const text = buffer.map((l) => l.text.trim()).join(" ").trim();
    if (text) blocks.push({ type: "paragraph", text, page: pageNum, confidence: 100 });
    buffer = [];
  };

  for (const line of lines) {
    const text = line.text.trim();
    if (!text) {
      flushParagraph();
      continue;
    }
    const isTall = medianH > 0 && line.maxHeight > medianH * 1.3;
    const isShort = text.length < 90;
    if (isTall && isShort) {
      flushParagraph();
      const level = line.maxHeight > medianH * 1.7 ? 1 : 2;
      blocks.push({ type: "heading", level, text, page: pageNum, confidence: 100 });
      continue;
    }
    const listPattern = /^([-•·*▪●]|\d+[.)]|[a-zA-Z][.)])\s+/;
    if (listPattern.test(text)) {
      flushParagraph();
      // collect consecutive list lines
      const last = blocks[blocks.length - 1];
      const item = text.replace(listPattern, "").trim();
      if (last && last.type === "list" && last.page === pageNum) {
        last.items.push(item);
      } else {
        blocks.push({ type: "list", items: [item], page: pageNum, confidence: 100 });
      }
      continue;
    }
    buffer.push(line);
  }
  flushParagraph();
  return blocks;
}

function median(arr) {
  if (!arr || arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// --------- Build JSON result ---------
function buildResult(entry, ocrDataArr, blocks, sourceType, pageCount) {
  const confidences = blocks.map((b) => b.confidence).filter((c) => typeof c === "number");
  const avgConf =
    confidences.length > 0
      ? Math.round(confidences.reduce((s, c) => s + c, 0) / confidences.length)
      : null;

  const plainText = blocks
    .map((b) => {
      if (b.type === "heading") return "\n" + b.text + "\n";
      if (b.type === "list") return b.items.map((i) => "• " + i).join("\n");
      return b.text;
    })
    .join("\n\n")
    .trim();

  return {
    source: entry.name,
    type: sourceType,
    metadata: {
      pages: pageCount,
      fileSizeBytes: entry.size,
      mimeType: entry.type,
      extractedAt: new Date().toISOString(),
      ocrEngine: ocrDataArr.length > 0 ? "tesseract.js@5" : "pdfjs-native",
      language: state.currentLang,
      averageConfidence: avgConf,
      blockCount: blocks.length,
    },
    content: blocks,
    plainText,
  };
}

// --------- Preview ---------
tabs.forEach((tab) => {
  tab.addEventListener("click", () => {
    tabs.forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    const target = tab.dataset.tab;
    paneStructured.hidden = target !== "structured";
    paneJson.hidden = target !== "json";
    panePlain.hidden = target !== "plain";
  });
});

function refreshPreview() {
  if (state.results.length === 0) {
    previewSection.hidden = true;
    return;
  }
  // Structured
  paneStructured.innerHTML = "";
  for (const res of state.results) {
    const wrap = document.createElement("div");
    wrap.className = "structured-doc";
    const title = document.createElement("div");
    title.className = "doc-title";
    title.textContent = res.source + " · " + res.metadata.pages + " page(s) · avg conf " + (res.metadata.averageConfidence ?? "—");
    wrap.appendChild(title);
    let lastPage = null;
    for (const block of res.content) {
      if (lastPage !== null && block.page !== lastPage) {
        const marker = document.createElement("div");
        marker.className = "block-page-marker";
        marker.textContent = "Page " + block.page;
        wrap.appendChild(marker);
      }
      lastPage = block.page;
      const el = renderBlock(block);
      if (el) wrap.appendChild(el);
    }
    paneStructured.appendChild(wrap);
  }
  // JSON
  const exportPayload = buildExportPayload();
  paneJson.textContent = JSON.stringify(exportPayload, null, 2);
  // Plain
  panePlain.textContent = state.results.map((r) => "=== " + r.source + " ===\n\n" + r.plainText).join("\n\n\n");
}

function renderBlock(block) {
  if (block.type === "heading") {
    const el = document.createElement(block.level === 1 ? "h2" : "h3");
    el.className = "block-heading-" + block.level;
    el.textContent = block.text;
    return el;
  }
  if (block.type === "paragraph") {
    const el = document.createElement("p");
    el.className = "block-paragraph";
    el.textContent = block.text;
    return el;
  }
  if (block.type === "list") {
    const el = document.createElement("ul");
    el.className = "block-list";
    for (const item of block.items) {
      const li = document.createElement("li");
      li.textContent = item;
      el.appendChild(li);
    }
    return el;
  }
  return null;
}

// --------- Export ---------
function buildExportPayload() {
  const clean = state.results.map((r) => {
    const { _id, ...rest } = r;
    return rest;
  });
  if (clean.length === 1) return clean[0];
  return {
    batch: true,
    extractedAt: new Date().toISOString(),
    documentCount: clean.length,
    documents: clean,
  };
}

exportBtn.addEventListener("click", () => {
  const payload = buildExportPayload();
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const baseName =
    state.results.length === 1
      ? state.results[0].source.replace(/\.[^.]+$/, "")
      : "extracted-" + new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = baseName + ".json";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
});

// --------- Expose internals to optional local enhancer ---------
// Allows local-enhance.js (gitignored) to update UI progress and re-render
// the preview after async post-processing. Harmless in the public build.
window.textExtractor.updateEntry = updateFileRow;
window.textExtractor.refreshPreview = refreshPreview;

