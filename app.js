// Text Extractor: photos of book pages → one document.
// Runs in the browser, no backend. Classic scripts so index.html also opens
// from file://. The text logic lives in book.js.
//
// Extension point: local-enhance.js (gitignored) can override
// window.textExtractor.postProcess(result, entry) to correct each page after
// OCR. The public build leaves it as a no-op and makes no API calls.
window.textExtractor = window.textExtractor || {};
if (typeof window.textExtractor.postProcess !== "function") {
  window.textExtractor.postProcess = async (result) => result;
}

const CDN = "https://cdn.jsdelivr.net/npm/";
const LIBS = {
  Tesseract: {
    src: CDN + "tesseract.js@5.1.1/dist/tesseract.min.js",
    integrity: "sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F",
  },
  pdfjsLib: {
    src: CDN + "pdfjs-dist@3.11.174/build/pdf.min.js",
    integrity: "sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e",
  },
  HeicTo: {
    src: CDN + "heic-to@1.6.7/dist/iife/heic-to.js",
    integrity: "sha384-f0j56i/85T2+bZ9Y5sSaw7lvxHImEr3LuncAm2tNkfvJdhfcNBPj7ES//QWvXCYC",
  },
};
const MAX_SIDE = 3000; // about 300 dpi for a book page
const CHECK_BELOW = 80; // average OCR confidence that sends a page to review
const FEW_WORDS = 12;

const $ = (id) => document.getElementById(id);

// --------- State ---------
// page: {id, name, thumb, status: waiting|reading|done|failed, progress, text,
//        confidence, edited, approved, error, rev}
// Photos stay in IndexedDB and are loaded one at a time, so a 400-page book
// does not sit in memory.
const defaults = () => ({
  title: "",
  author: "",
  lang: localStorage.getItem("textExtractor.lastLang") || "eng",
  layout: localStorage.getItem("textExtractor.layout") || "single",
  markers: true,
  order: [],
});
let book = defaults();
let pages = [];
let paused = false;
let intake = null; // {done, total} while photos are being prepared
let current = null; // page open in the viewer
let view = "pages";
const thumbUrls = new Map();

const isRead = (p) => p.status === "done";
const wordCount = (p) => BookText.countWords(p.text || "");
function checkReason(p) {
  if (!isRead(p) || p.approved || p.edited) return "";
  if (wordCount(p) < FEW_WORDS) return "Almost no text was found. It may be a blank page, or the photo may be sideways.";
  if (p.confidence < CHECK_BELOW) return `Parts of this page were hard to read (${p.confidence}% confidence). Compare the text with the photo.`;
  if (p.doubts) return "Some lines on this page were hard to read. Compare the text with the photo.";
  if (p.unread) return "A title or picture on this page was not read. If it is a title, type it in.";
  return "";
}

// --------- Storage ---------
const memoryPhotos = new Map(); // fallback when IndexedDB is unavailable
let db = null;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("textExtractor", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("book");
      req.result.createObjectStore("pages", { keyPath: "id" });
      req.result.createObjectStore("photos");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function transact(stores, mode, work) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    const req = work(tx);
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

function storageFailed(err) {
  console.error(err);
  notice("This browser cannot save your book (storage is full or blocked). Keep this tab open and download the document before closing it.");
}

async function write(stores, work) {
  if (!db) return;
  try {
    await transact(stores, "readwrite", work);
  } catch (err) {
    storageFailed(err);
  }
}

function record(p) {
  const { progress, ...rest } = p;
  return { ...rest, status: p.status === "reading" ? "waiting" : p.status };
}
function saveBook() {
  book.order = pages.map((p) => p.id);
  return write(["book"], (tx) => void tx.objectStore("book").put(book, "current"));
}
const savePage = (p) => write(["pages"], (tx) => void tx.objectStore("pages").put(record(p)));

async function savePhoto(p, photo) {
  if (db) {
    try {
      await transact(["pages", "photos"], "readwrite", (tx) => {
        tx.objectStore("pages").put(record(p));
        tx.objectStore("photos").put(photo, p.id);
      });
      memoryPhotos.delete(p.id);
      return;
    } catch (err) {
      storageFailed(err);
    }
  }
  memoryPhotos.set(p.id, photo);
}
async function loadPhoto(id) {
  return memoryPhotos.get(id) || (db && (await transact(["photos"], "readonly", (tx) => tx.objectStore("photos").get(id))));
}
function erasePage(id) {
  memoryPhotos.delete(id);
  return write(["pages", "photos"], (tx) => {
    tx.objectStore("pages").delete(id);
    tx.objectStore("photos").delete(id);
  });
}

// --------- Libraries, loaded on first use ---------
const loading = {};
function lib(name) {
  loading[name] ||= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    Object.assign(s, { ...LIBS[name], crossOrigin: "anonymous" });
    s.onload = () => resolve(window[name]);
    s.onerror = () => {
      delete loading[name];
      s.remove();
      reject(new Error("Could not load the reading software. Check your connection."));
    };
    document.head.appendChild(s);
  });
  return loading[name];
}

// --------- Images ---------
const isPdf = (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);
// Several browsers report an empty type for HEIC.
const isHeic = (f) => /hei[cf]/i.test(f.type) || /\.hei[cf]$/i.test(f.name);
const isImage = (f) => f.type.startsWith("image/") || isHeic(f);

function makeCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}
const toJpeg = (canvas, quality) =>
  new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Image too large for this browser"))), "image/jpeg", quality)
  );

async function decode(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (err) {
    if (!isHeic(file)) throw err;
    const HeicTo = await lib("HeicTo");
    return createImageBitmap(await HeicTo({ blob: file, type: "image/jpeg", quality: 0.92 }));
  }
}

// Draws a region of the source, scaled to fit max, turned by quarter turns.
function draw(src, { x = 0, y = 0, w = src.width, h = src.height, max = MAX_SIDE, turns = 0 } = {}) {
  const k = Math.min(1, max / Math.max(w, h));
  const dw = w * k;
  const dh = h * k;
  const c = turns % 2 ? makeCanvas(dh, dw) : makeCanvas(dw, dh);
  const ctx = c.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((turns * Math.PI) / 2);
  ctx.drawImage(src, x, y, w, h, -dw / 2, -dh / 2, dw, dh);
  return c;
}

// Evens out shadows: estimates the paper's brightness around each point and
// divides by it, giving dark text on uniform white.
function flatten(canvas) {
  const { width: W, height: H } = canvas;
  const cell = Math.max(8, Math.round(Math.max(W, H) / 90));
  const sw = Math.ceil(W / cell);
  const sh = Math.ceil(H / cell);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const image = ctx.getImageData(0, 0, W, H);
  const d = image.data;
  const grey = new Uint8ClampedArray(W * H);
  let paper = new Float32Array(sw * sh);
  for (let y = 0, i = 0; y < H; y++) {
    const row = ((y / cell) | 0) * sw;
    for (let x = 0; x < W; x++, i++) {
      const g = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
      grey[i] = g;
      const s = row + ((x / cell) | 0);
      if (g > paper[s]) paper[s] = g;
    }
  }
  // Average the per-cell maxima so single bright pixels do not dominate.
  const smooth = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      let sum = 0;
      let n = 0;
      for (let v = Math.max(0, y - 1); v <= Math.min(sh - 1, y + 1); v++)
        for (let u = Math.max(0, x - 1); u <= Math.min(sw - 1, x + 1); u++, n++) sum += paper[v * sw + u];
      smooth[y * sw + x] = sum / n;
    }
  }
  paper = smooth;
  for (let y = 0, i = 0; y < H; y++) {
    const fy = Math.min(sh - 1, Math.max(0, y / cell - 0.5));
    const y0 = fy | 0;
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < W; x++, i++) {
      const fx = Math.min(sw - 1, Math.max(0, x / cell - 0.5));
      const x0 = fx | 0;
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = fx - x0;
      const bg =
        (paper[y0 * sw + x0] * (1 - tx) + paper[y0 * sw + x1] * tx) * (1 - ty) +
        (paper[y1 * sw + x0] * (1 - tx) + paper[y1 * sw + x1] * tx) * ty;
      d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = (grey[i] / Math.max(bg, 24)) * 262;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

// The gutter of a two-page photo: the emptiest band near the middle.
function findGutter(src) {
  const c = flatten(draw(src, { max: 900 }));
  const { width: W, height: H } = c;
  const d = c.getContext("2d").getImageData(0, 0, W, H).data;
  const ink = new Float32Array(W);
  for (let y = Math.round(H * 0.1); y < H * 0.9; y++)
    for (let x = 0; x < W; x++) if (d[(y * W + x) * 4] < 150) ink[x]++;
  const half = Math.round(W * 0.015);
  let best = W / 2;
  let bestCost = Infinity;
  for (let x = Math.round(W * 0.38); x <= W * 0.62; x++) {
    let cost = 0;
    for (let k = -half; k <= half; k++) cost += ink[x + k];
    cost = cost / (2 * half + 1) + (Math.abs(x - W / 2) / W) * H * 0.1;
    if (cost < bestCost) {
      bestCost = cost;
      best = x;
    }
  }
  return best / W;
}

function halves(src) {
  const cut = Math.round(src.width * findGutter(src));
  return [draw(src, { w: cut }), draw(src, { x: cut, w: src.width - cut })];
}

// --------- Adding pages ---------
const newId = () =>
  crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);

async function addPage(canvas, name, extra = {}, at = Infinity) {
  const run = generation;
  const page = {
    id: newId(), name, status: "waiting", progress: 0, text: "", confidence: 0,
    edited: false, approved: false, error: "", rev: 0,
    thumb: await toJpeg(draw(canvas, { max: 360 }), 0.75),
    ...extra,
  };
  await savePhoto(page, await toJpeg(canvas, 0.85));
  if (run !== generation) return erasePage(page.id); // a new book started meanwhile
  pages.splice(Math.min(at, pages.length), 0, page);
  await saveBook();
  renderGrid();
  read();
}

async function addPdf(file) {
  const pdfjs = await lib("pdfjsLib");
  pdfjs.GlobalWorkerOptions.workerSrc = CDN + "pdfjs-dist@3.11.174/build/pdf.worker.min.js";
  // isEvalSupported: false closes CVE-2024-4367 (code execution from a crafted PDF).
  const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
  const run = generation;
  intake.total += pdf.numPages - 1;
  for (let n = 1; n <= pdf.numPages && run === generation; n++) {
    const page = await pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const native = BookText.fromPdfItems((await page.getTextContent()).items);
    const hasText = native.length > 40;
    const side = hasText ? 1600 : MAX_SIDE;
    const viewport = page.getViewport({ scale: Math.min(4, side / Math.max(base.width, base.height)) });
    const canvas = makeCanvas(viewport.width, viewport.height);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
    const name = `${file.name}, page ${n}`;
    await addPage(canvas, name, hasText ? { status: "done", text: native, confidence: 100, approved: true } : {});
    page.cleanup();
    if (n < pdf.numPages && intake) intake.done++;
    renderStatus();
  }
  pdf.destroy();
}

// Photos wait for the saved book to load, or they would be stored nowhere.
let markReady;
let intakeQueue = new Promise((resolve) => (markReady = resolve));
function addFiles(list) {
  const files = Array.from(list).filter((f) => isImage(f) || isPdf(f));
  const skipped = list.length - files.length;
  if (skipped) toast(`${skipped} ${skipped === 1 ? "file was" : "files were"} skipped: only photos and PDFs can be read.`);
  if (!files.length) return;
  // Camera names follow shooting order. Phones that name every photo
  // "image.jpg" keep the order in which they were picked.
  if (new Set(files.map((f) => f.name)).size === files.length) {
    files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }
  navigator.storage?.persist?.().catch(() => {});
  intake ||= { done: 0, total: 0 };
  intake.total += files.length;
  const target = generation;
  intakeQueue = intakeQueue.then(async () => {
    const failed = [];
    for (const f of files) {
      if (target !== generation) return;
      try {
        if (isPdf(f)) await addPdf(f);
        else {
          const src = await decode(f);
          if (book.layout === "spread" && src.width > src.height) {
            for (const half of halves(src)) await addPage(half, f.name);
          } else await addPage(draw(src), f.name);
          src.close();
        }
      } catch (err) {
        console.error(f.name, err);
        failed.push(f.name);
      }
      if (intake) intake.done++;
      renderStatus();
    }
    if (intake && intake.done >= intake.total) intake = null;
    if (failed.length) notice(`Could not open ${failed.length === 1 ? "this file" : failed.length + " files"}: ${failed.join(", ")}. Try again, or save as JPG first.`);
    renderAll();
  });
  renderAll();
}

// --------- Reading (OCR) ---------
let generation = 0; // changes when a new book starts, so late results are dropped
let lanes = [];
let wakeLock = null;

function laneCount() {
  if (matchMedia("(pointer: coarse)").matches) return 1; // phones run out of memory
  return Math.max(1, Math.min(3, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
}

function read() {
  if (paused) return;
  // Each new lane claims a waiting page before runLane first yields.
  while (lanes.length < laneCount() && pages.some((p) => p.status === "waiting")) {
    const lane = { worker: null, lang: null, page: null };
    lanes.push(lane);
    runLane(lane);
  }
}

async function runLane(lane) {
  keepAwake(true);
  let page;
  while (!paused && (page = pages.find((p) => p.status === "waiting"))) {
    page.status = "reading";
    page.progress = 0;
    lane.page = page;
    const { rev } = page;
    const run = generation;
    const stale = () => run !== generation || page.rev !== rev || !pages.includes(page);
    updatePage(page);
    try {
      const lang = book.lang;
      if (lane.lang !== lang) {
        await lane.worker?.terminate();
        lane.worker = null;
        lane.lang = null;
        const Tesseract = await lib("Tesseract");
        lane.worker = await Tesseract.createWorker(lang, 1, {
          logger: (m) => {
            if (m.status !== "recognizing text" || !lane.page) return;
            lane.page.progress = m.progress;
            updateTile(lane.page);
          },
          errorHandler: (e) => console.warn("Tesseract:", e),
        });
        lane.lang = lang;
      }
      const photo = await loadPhoto(page.id);
      if (!photo) throw new Error("The photo is no longer stored on this device.");
      const bitmap = await createImageBitmap(photo);
      let { text, confidence, doubts, unread } = await recognize(lane, draw(bitmap));
      const turns = readsWell(text, confidence) ? 0 : await findTurns(lane, bitmap);
      if (turns && !stale()) {
        // A sideways photo: store it upright and queue it again.
        const upright = draw(bitmap, { turns });
        if (book.layout === "spread" && upright.width > upright.height) {
          const [left, right] = halves(upright);
          await changePhoto(page, left);
          await addPage(right, page.name, {}, pages.indexOf(page) + 1);
        } else await changePhoto(page, upright);
      }
      bitmap.close();
      if (stale()) continue;
      text = await enhance(page, photo, text, confidence, lang);
      if (stale()) continue;
      Object.assign(page, { status: "done", text, confidence, doubts, unread, edited: false, approved: false, error: "" });
    } catch (err) {
      console.error(page.name, err);
      if (stale()) continue;
      Object.assign(page, { status: "failed", error: err?.message || String(err) });
      // Rebuild the worker in case it is the part that broke.
      lane.worker?.terminate();
      lane.worker = lane.lang = null;
    }
    lane.page = null;
    await savePage(page);
    updatePage(page);
  }
  lane.page = null;
  lanes = lanes.filter((l) => l !== lane);
  lane.worker?.terminate();
  if (!lanes.length) keepAwake(false);
  renderStatus();
}

async function recognize(lane, canvas, passes = 3) {
  flatten(canvas);
  let best = null;
  for (let pass = 1; ; pass++) {
    const { data } = await lane.worker.recognize(canvas);
    const reading = BookText.fromTesseract(data);
    reading.unread = reading.gaps.some((g) => hasInk(canvas, g));
    if (!best || reading.solid > best.solid) best = reading;
    // Each reading of a curled page shows more precisely how it bends.
    const shift = pass < passes && BookText.fitCurl(data, canvas.width, canvas.height);
    if (!shift) return best;
    straighten(canvas, shift);
  }
}

// True when a band without text holds dark print: a title or a picture.
// Show-through from the back of the page is paler and does not count.
function inkIn(canvas, { x0, x1, y0, y1 }) {
  const w = Math.max(1, Math.min(canvas.width, Math.round(x1)) - Math.round(x0));
  const h = Math.max(1, Math.round(y1 - y0));
  const { data } = canvas.getContext("2d").getImageData(Math.round(x0), Math.round(y0), w, h);
  let dark = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i] < 110) dark++;
  return dark / (w * h);
}
const hasInk = (canvas, gap) => inkIn(canvas, gap) > 0.004;

// Slides each column of pixels so that bent lines of text become level.
function straighten(canvas, shift) {
  const { width: W, height: H } = canvas;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const src = ctx.getImageData(0, 0, W, H).data;
  const out = ctx.createImageData(W, H);
  const d = out.data.fill(255);
  const STEP = 16;
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y += STEP) {
      const a = shift(x, y);
      const slope = (shift(x, y + STEP) - a) / STEP;
      for (let k = 0; k < STEP && y + k < H; k++) {
        const sy = y + k + a + slope * k;
        const y0 = Math.floor(sy);
        if (y0 < 0 || y0 + 1 >= H) continue;
        const t = sy - y0;
        const v = src[(y0 * W + x) * 4] * (1 - t) + src[((y0 + 1) * W + x) * 4] * t;
        const o = ((y + k) * W + x) * 4;
        d[o] = d[o + 1] = d[o + 2] = v;
      }
    }
  }
  ctx.putImageData(out, 0, 0);
  return canvas;
}
const readsWell = (text, confidence) => confidence >= 65 && BookText.countWords(text) >= FEW_WORDS;

// Cameras held flat over a book often record the wrong orientation. Tries the
// other three on a small copy; returns 0 when none reads well.
async function findTurns(lane, bitmap) {
  for (const turns of [1, 3, 2]) {
    const { text, confidence } = await recognize(lane, draw(bitmap, { max: 1800, turns }), 1);
    if (readsWell(text, confidence)) return turns;
  }
  return 0;
}

// Runs the optional local hook with the per-document shape it was built for.
async function enhance(page, photo, text, confidence, lang) {
  const content = BookText.parsePage(text).map((b) => ({ ...b, page: 1, confidence }));
  const result = {
    source: page.name,
    type: "image",
    metadata: {
      pages: 1, fileSizeBytes: photo.size, mimeType: photo.type, extractedAt: new Date().toISOString(),
      ocrEngine: "tesseract.js@5", language: lang, averageConfidence: confidence, blockCount: content.length,
    },
    content,
    plainText: text,
  };
  const before = JSON.stringify(content);
  const entry = { id: page.id, file: photo, name: page.name, size: photo.size, type: photo.type, status: "ai", progress: 0, result };
  try {
    const after = await window.textExtractor.postProcess(result, entry);
    if (!after?.content || JSON.stringify(after.content) === before) return text;
    return after.content
      .map((b) =>
        b.type === "heading" ? "#".repeat(b.level || 1) + " " + b.text
        : b.type === "list" ? b.items.map((i) => "- " + i).join("\n")
        : b.text
      )
      .join("\n\n");
  } catch (err) {
    console.warn("postProcess hook failed, keeping the OCR text:", err);
    return text;
  }
}

async function keepAwake(on) {
  try {
    if (on && !wakeLock) {
      wakeLock = await navigator.wakeLock?.request("screen");
      wakeLock?.addEventListener("release", () => (wakeLock = null));
      if (!lanes.length) wakeLock?.release();
    } else if (!on) await wakeLock?.release();
  } catch {
    // The screen may dim; reading carries on when the tab is visible again.
  }
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && lanes.length) keepAwake(true);
});

function requeue(page) {
  page.rev++;
  Object.assign(page, { status: "waiting", progress: 0, text: "", confidence: 0, doubts: 0, unread: false, edited: false, approved: false, error: "" });
  savePage(page);
  updatePage(page);
  read();
}

// --------- Rendering ---------
const STATES = { waiting: "Waiting", reading: "Reading", done: "Read", check: "Check", failed: "Failed" };
const tileState = (p) => (checkReason(p) ? "check" : p.status);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
let analysis = { pages: [], issues: [] };

const forText = () => pages.map((p) => ({ id: p.id, text: p.text, read: isRead(p) }));

let queued = false;
function updatePage(p) {
  updateTile(p);
  if (current === p) renderViewerState();
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    renderAll(false);
  });
}

function renderAll(grid = true) {
  const some = pages.length > 0;
  document.body.classList.toggle("has-pages", some);
  $("intro").hidden = some;
  $("work").hidden = !some && !intake;
  $("newBookBtn").hidden = !some;
  analysis = BookText.analyse(forText());
  if (grid) renderGrid();
  else for (const p of pages) updateTile(p);
  renderIssues();
  renderStatus();
  if (view === "document") renderDocument();
}

function thumbUrl(p) {
  let t = thumbUrls.get(p.id);
  if (!t || t.blob !== p.thumb) {
    if (t) URL.revokeObjectURL(t.url);
    t = { blob: p.thumb, url: URL.createObjectURL(p.thumb) };
    thumbUrls.set(p.id, t);
  }
  return t.url;
}

const tiles = new Map();
function renderGrid() {
  const only = $("filterCheck").checked;
  const shown = pages.filter((p) => !only || ["check", "failed"].includes(tileState(p)));
  const items = shown.map((p) => {
    let li = tiles.get(p.id);
    if (!li) {
      li = document.createElement("li");
      li.dataset.id = p.id;
      li.draggable = true;
      li.innerHTML =
        '<button type="button" class="tile"><span class="tile-photo"><img alt="" loading="lazy" draggable="false" /></span>' +
        '<span class="tile-row"><span class="tile-number"></span><span class="tile-state"></span></span></button>';
      tiles.set(p.id, li);
    }
    return li;
  });
  $("grid").replaceChildren(...items);
  for (const id of [...tiles.keys()]) {
    if (pages.some((p) => p.id === id)) continue;
    tiles.delete(id);
    const t = thumbUrls.get(id);
    if (t) URL.revokeObjectURL(t.url);
    thumbUrls.delete(id);
  }
  shown.forEach(updateTile);
}

function updateTile(p) {
  const li = tiles.get(p.id);
  if (!li) return;
  const index = pages.indexOf(p);
  const state = tileState(p);
  const printed = analysis.pages.find((a) => a.id === p.id)?.number;
  const button = li.firstElementChild;
  button.dataset.state = state;
  const img = li.querySelector("img");
  const url = thumbUrl(p);
  if (img.src !== url) img.src = url;
  li.querySelector(".tile-number").textContent = index + 1 + (printed != null ? ` · p. ${printed}` : "");
  li.querySelector(".tile-state").textContent = state === "reading" ? Math.round(p.progress * 100) + "%" : STATES[state];
}

function renderIssues() {
  const list = $("issues");
  // Gaps while pages are still being read are usually just unread pages.
  const settled = !intake && pages.every((p) => p.status === "done" || p.status === "failed");
  const issues = settled ? analysis.issues : [];
  list.hidden = !issues.length;
  list.replaceChildren(
    ...issues.map((i) => {
      const li = document.createElement("li");
      const at = pages.findIndex((p) => p.id === i.id) + 1;
      const text =
        i.type === "missing"
          ? `${plural(i.count, "page seems", "pages seem")} to be missing between p. ${i.from} and p. ${i.to}.`
          : i.type === "duplicate"
          ? `Page ${i.number} appears twice.`
          : `Page ${i.to} comes after p. ${i.from}. The order may be wrong.`;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn quiet";
      b.textContent = `Open photo ${at}`;
      b.addEventListener("click", () => openViewer(pages[at - 1]));
      li.append(text, b);
      return li;
    })
  );
}

function renderStatus() {
  const n = pages.length;
  const read = pages.filter(isRead).length;
  const failed = pages.filter((p) => p.status === "failed").length;
  const check = pages.filter(checkReason).length;
  const left = n - read - failed;
  const parts = [];
  if (intake) parts.push(`Adding ${Math.min(intake.done + 1, intake.total)} of ${intake.total}`);
  parts.push(left ? `${read} of ${n} pages read` : plural(read, "page read", "pages read"));
  if (check) parts.push(`${check} to check`);
  if (failed) parts.push(`${failed} failed`);
  if (paused && left) parts.push("paused");
  const line = parts.join(", ");
  if ($("statusLine").textContent !== line) $("statusLine").textContent = line;
  $("progress").value = n ? (read + failed) / n : 0;
  $("progress").hidden = !left && !intake;
  $("pauseBtn").hidden = !left;
  $("pauseBtn").textContent = paused ? "Resume" : "Pause";
  $("filterRow").hidden = !check && !failed && !$("filterCheck").checked;
}

function compiled() {
  return BookText.compile(forText(), { markers: book.markers });
}

function renderDocument() {
  const out = compiled();
  const nodes = out.blocks.map((b) => {
    const tag = { heading: b.level === 1 ? "h2" : "h3", list: "ul" }[b.type] || "p";
    const el = document.createElement(tag);
    if (b.type === "list") {
      el.append(...b.items.map((i) => Object.assign(document.createElement("li"), { textContent: i })));
    } else el.textContent = b.text;
    if (b.type === "gap" || b.type === "marker") el.className = b.type;
    return el;
  });
  $("doc").replaceChildren(...nodes);
  const unread = pages.filter((p) => !isRead(p)).length;
  const words = BookText.countWords(BookText.toPlain(BookText.compile(forText(), { markers: false }))).toLocaleString();
  $("docInfo").textContent =
    `${words} words from ${plural(pages.length - unread, "page", "pages")}.` +
    (unread ? ` ${plural(unread, "page is", "pages are")} not read yet and marked in the text.` : "");
}

function showView(name, focus) {
  view = name;
  for (const [tab, pane, key] of [["tabPages", "panePages", "pages"], ["tabDocument", "paneDocument", "document"]]) {
    const on = key === name;
    $(tab).setAttribute("aria-selected", on);
    $(tab).tabIndex = on ? 0 : -1;
    $(pane).hidden = !on;
    if (on && focus) $(tab).focus();
  }
  if (name === "document") renderDocument();
}

function notice(text) {
  $("notice").textContent = text;
  $("notice").hidden = !text;
}

let toastTimer;
function toast(text, action, onAction) {
  clearTimeout(toastTimer);
  $("toastText").textContent = text;
  $("toastAction").hidden = !action;
  $("toastAction").textContent = action || "";
  $("toastAction").onclick = () => {
    $("toast").hidden = true;
    onAction?.();
  };
  $("toast").hidden = false;
  toastTimer = setTimeout(() => ($("toast").hidden = true), action ? 8000 : 5000);
}

// --------- Page viewer ---------
let viewerUrl = null;

async function openViewer(page) {
  if (!page) return;
  flushEdit();
  current = page;
  if (!$("viewer").open) $("viewer").showModal();
  $("viewerPhoto").classList.remove("zoomed");
  renderViewerState();
  await showPhoto(page);
}

async function showPhoto(page) {
  const photo = await loadPhoto(page.id).catch(() => null);
  if (current !== page) return;
  if (viewerUrl) URL.revokeObjectURL(viewerUrl);
  viewerUrl = photo ? URL.createObjectURL(photo) : null;
  $("viewerImg").src = viewerUrl || thumbUrl(page);
  $("viewerImg").alt = `Photo of page ${pages.indexOf(page) + 1}`;
}

function renderViewerState() {
  const p = current;
  const index = pages.indexOf(p);
  if (index < 0) return;
  $("viewerTitle").textContent = `${index + 1} of ${pages.length}`;
  $("prevBtn").disabled = index === 0;
  $("nextBtn").disabled = index === pages.length - 1;
  const input = $("viewerInput");
  input.disabled = p.status === "waiting" || p.status === "reading";
  input.placeholder = { waiting: "Waiting to be read", reading: "Reading", failed: "Type the text here, or read the page again" }[p.status] || "";
  if (input.value !== p.text) input.value = p.text;
  const reason = p.status === "failed" ? `This page could not be read. ${p.error}` : checkReason(p);
  $("viewerCheck").hidden = !reason;
  $("viewerReason").textContent = reason;
  $("approveBtn").hidden = p.status === "failed";
  if (document.activeElement !== $("positionInput")) $("positionInput").value = index + 1;
  $("positionInput").max = pages.length;
}

let editTimer;
let pendingEdit = null;
function flushEdit() {
  clearTimeout(editTimer);
  if (!pendingEdit) return;
  const p = pendingEdit;
  pendingEdit = null;
  savePage(p);
  updatePage(p);
}
window.addEventListener("pagehide", flushEdit);
$("viewerInput").addEventListener("input", () => {
  Object.assign(current, { text: $("viewerInput").value, edited: true, status: "done" });
  pendingEdit = current;
  clearTimeout(editTimer);
  editTimer = setTimeout(flushEdit, 500);
});

function step(delta) {
  openViewer(pages[pages.indexOf(current) + delta]);
}
const confirmLoss = (p) => !p.edited || confirm("This replaces the text you edited on this page. Continue?");

// Re-encodes the open page's photo and sends it back for reading.
async function changePhoto(page, canvas) {
  page.thumb = await toJpeg(draw(canvas, { max: 360 }), 0.75);
  const photo = await toJpeg(canvas, 0.85);
  page.rev++;
  await savePhoto(page, photo);
  requeue(page);
  if (current === page) await showPhoto(page);
}

async function withPhoto(page, work) {
  if (!confirmLoss(page)) return;
  try {
    const photo = await loadPhoto(page.id);
    if (!photo) throw new Error("photo not stored");
    const src = await createImageBitmap(photo);
    await work(src);
    src.close();
  } catch (err) {
    console.error(err);
    toast("That did not work. Replace the photo and try again.");
  }
}

function movePage(page, to) {
  const from = pages.indexOf(page);
  to = Math.max(0, Math.min(pages.length - 1, to));
  if (from < 0 || from === to) return;
  pages.splice(from, 1);
  pages.splice(to, 0, page);
  saveBook();
  renderAll();
}

async function deletePage(page) {
  const index = pages.indexOf(page);
  const photo = await loadPhoto(page.id).catch(() => null);
  const run = generation;
  pages.splice(index, 1);
  await erasePage(page.id);
  await saveBook();
  if (pages.length) openViewer(pages[Math.min(index, pages.length - 1)]);
  else $("viewer").close();
  renderAll();
  toast(`Page ${index + 1} deleted.`, "Undo", async () => {
    if (run !== generation) return;
    page.rev++;
    if (page.status === "reading") page.status = "waiting";
    pages.splice(Math.min(index, pages.length), 0, page);
    if (photo) await savePhoto(page, photo);
    await saveBook();
    renderAll();
    read();
    if ($("viewer").open) openViewer(page);
  });
}

$("prevBtn").addEventListener("click", () => step(-1));
$("nextBtn").addEventListener("click", () => step(1));
$("closeBtn").addEventListener("click", () => $("viewer").close());
$("viewer").addEventListener("close", () => {
  flushEdit();
  const li = current && tiles.get(current.id);
  current = null;
  renderAll();
  li?.firstElementChild.focus();
});
$("viewer").addEventListener("keydown", (e) => {
  if (e.target.matches("textarea, input")) return;
  if (e.key === "ArrowLeft") step(-1);
  if (e.key === "ArrowRight") step(1);
});
$("viewerImg").addEventListener("click", () => $("viewerPhoto").classList.toggle("zoomed"));
$("approveBtn").addEventListener("click", () => {
  current.approved = true;
  savePage(current);
  updatePage(current);
});
$("rotateBtn").addEventListener("click", () => {
  const page = current;
  withPhoto(page, (src) => changePhoto(page, draw(src, { turns: 1 })));
});
$("splitBtn").addEventListener("click", () => {
  const page = current;
  withPhoto(page, async (src) => {
    const [left, right] = halves(src);
    await changePhoto(page, left);
    await addPage(right, page.name, {}, pages.indexOf(page) + 1);
    renderAll();
    renderViewerState();
  });
});
$("replaceBtn").addEventListener("click", () => $("replaceInput").click());
$("replaceInput").addEventListener("change", async (e) => {
  const page = current;
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !page || !confirmLoss(page)) return;
  try {
    const src = await decode(file);
    page.name = file.name;
    await changePhoto(page, draw(src));
    src.close();
  } catch (err) {
    console.error(err);
    toast("That photo could not be opened. Try a JPG.");
  }
});
$("rereadBtn").addEventListener("click", () => confirmLoss(current) && requeue(current));
$("positionInput").addEventListener("change", (e) => {
  const to = Number(e.target.value);
  if (to >= 1) movePage(current, Math.round(to) - 1);
  e.target.blur();
  renderViewerState();
});
$("deleteBtn").addEventListener("click", () => deletePage(current));

// --------- Grid: open and drag to reorder ---------
let dragged = null;
$("grid").addEventListener("click", (e) => {
  const li = e.target.closest("li");
  if (li) openViewer(pages.find((p) => p.id === li.dataset.id));
});
$("grid").addEventListener("dragstart", (e) => {
  const li = e.target.closest("li");
  dragged = pages.find((p) => p.id === li?.dataset.id);
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("text/plain", "");
  li?.classList.add("dragging");
});
$("grid").addEventListener("dragover", (e) => {
  if (!dragged) return;
  e.preventDefault();
  const over = e.target.closest("li");
  for (const li of $("grid").children) li.classList.toggle("drop-here", li === over);
});
$("grid").addEventListener("drop", (e) => {
  const li = e.target.closest("li");
  if (!dragged || !li) return;
  e.preventDefault();
  movePage(dragged, pages.findIndex((p) => p.id === li.dataset.id));
});
$("grid").addEventListener("dragend", () => {
  dragged = null;
  for (const li of $("grid").children) li.classList.remove("dragging", "drop-here");
});

// --------- Adding: buttons and drop anywhere on the page ---------
$("browseBtn").addEventListener("click", () => $("fileInput").click());
$("cameraBtn").addEventListener("click", () => $("cameraInput").click());
for (const id of ["fileInput", "cameraInput"]) {
  $(id).addEventListener("change", (e) => {
    addFiles([...e.target.files]);
    e.target.value = "";
  });
}
const hasFiles = (e) => e.dataTransfer?.types.includes("Files");
document.addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  $("dropZone").classList.add("dragging");
});
document.addEventListener("dragleave", (e) => {
  if (!e.relatedTarget) $("dropZone").classList.remove("dragging");
});
document.addEventListener("drop", (e) => {
  $("dropZone").classList.remove("dragging");
  if (!hasFiles(e)) return;
  e.preventDefault();
  addFiles([...e.dataTransfer.files]);
});

// --------- Book details and controls ---------
for (const [id, key] of [["titleInput", "title"], ["authorInput", "author"]]) {
  $(id).addEventListener("input", (e) => {
    book[key] = e.target.value.trim();
    saveBook();
  });
}
$("langSelect").addEventListener("change", (e) => {
  book.lang = e.target.value;
  localStorage.setItem("textExtractor.lastLang", book.lang);
  saveBook();
  const again = pages.filter((p) => (p.status === "done" && !p.edited && p.confidence < 100) || p.status === "reading");
  if (!again.length) return;
  const name = e.target.selectedOptions[0].text;
  toast(`New pages will be read in ${name}.`, `Read ${plural(again.length, "page", "pages")} again`, () =>
    again.filter((p) => pages.includes(p) && !p.edited).forEach(requeue)
  );
});
$("layoutSelect").addEventListener("change", (e) => {
  book.layout = e.target.value;
  localStorage.setItem("textExtractor.layout", book.layout);
  saveBook();
});
$("markersCheck").addEventListener("change", (e) => {
  book.markers = e.target.checked;
  saveBook();
  renderDocument();
});
$("filterCheck").addEventListener("change", renderGrid);
$("pauseBtn").addEventListener("click", () => {
  paused = !paused;
  renderStatus();
  read();
});
$("tabPages").addEventListener("click", () => showView("pages"));
$("tabDocument").addEventListener("click", () => showView("document"));
document.querySelector(".tabs").addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") showView(view === "pages" ? "document" : "pages", true);
});

$("newBookBtn").addEventListener("click", async () => {
  if (!confirm("Start a new book? This removes the current photos and text from this device. Download the document first if you need it.")) return;
  generation++;
  pages = [];
  intake = null;
  paused = false;
  memoryPhotos.clear();
  book = defaults();
  $("filterCheck").checked = false;
  $("toast").hidden = true;
  notice("");
  await write(["book", "pages", "photos"], (tx) => ["book", "pages", "photos"].forEach((s) => tx.objectStore(s).clear()));
  fillDetails();
  showView("pages");
  renderAll();
});

function fillDetails() {
  $("titleInput").value = book.title;
  $("authorInput").value = book.author;
  $("langSelect").value = book.lang;
  $("layoutSelect").value = book.layout;
  $("markersCheck").checked = book.markers;
}

// --------- Export ---------
function save(content, type, ext) {
  const name = (book.title || "book").replace(/[\\/:*?"<>|]+/g, " ").trim() || "book";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([content], { type: type + ";charset=utf-8" }));
  a.download = name + ext;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
$("saveMd").addEventListener("click", () => save(BookText.toMarkdown(compiled(), book), "text/markdown", ".md"));
$("saveTxt").addEventListener("click", () => save(BookText.toPlain(compiled(), book), "text/plain", ".txt"));
$("saveJson").addEventListener("click", () => {
  const { pages: clean } = BookText.analyse(forText());
  const payload = {
    title: book.title,
    author: book.author,
    language: book.lang,
    exportedAt: new Date().toISOString(),
    pages: clean.map((c, i) => ({
      photo: i + 1,
      page: c.number,
      read: c.read,
      confidence: c.read ? pages[i].confidence : null,
      edited: pages[i].edited,
      content: c.blocks,
    })),
    text: BookText.toPlain(compiled()),
  };
  save(JSON.stringify(payload, null, 2), "application/json", ".json");
});
$("copyBtn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(BookText.toMarkdown(compiled(), book));
    toast("Copied.");
  } catch {
    toast("Copying is blocked in this browser. Download the file instead.");
  }
});

// --------- Hooks used by local-enhance.js ---------
window.textExtractor.updateEntry = () => {};
window.textExtractor.refreshPreview = () => renderAll();

// --------- Start: restore the saved book ---------
(async function start() {
  try {
    db = await openDb();
    const saved = await transact(["book"], "readonly", (tx) => tx.objectStore("book").get("current"));
    const stored = await transact(["pages"], "readonly", (tx) => tx.objectStore("pages").getAll());
    if (saved) book = { ...book, ...saved };
    const rank = new Map(book.order.map((id, i) => [id, i]));
    pages = stored
      .map((p) => ({ ...p, progress: 0 }))
      .sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  } catch (err) {
    storageFailed(err);
  }
  fillDetails();
  renderAll();
  markReady();
  // Give local-enhance.js, loaded after this file, time to install its hook.
  if (document.readyState === "complete") read();
  else window.addEventListener("load", read);
})();
