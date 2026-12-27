// Book text logic: turns per-page OCR output into one continuous document.
// Pure functions, no DOM. Loaded as a classic script (window.BookText) and
// by the Node tests (module.exports).
(function (root) {
  "use strict";

  const LETTER = /\p{L}/u;
  const LIST_ITEM = /^\s*(?:[-•·*▪●]|\d{1,3}[.)]|[a-zA-Z]\))\s+/;
  const CHAPTER = /^(chapter|capitolo|chapitre|cap[ií]tulo|kapitel)\s+([ivxlc]+|\d+)\b.{0,60}$/i;
  // A block holding only a page number, with the specks OCR adds around it.
  const PAGE_NUMBER = /^[^\p{L}\d]*(\d{1,4})[^\p{L}\d]*$/u;

  function median(values) {
    if (!values.length) return 0;
    const s = [...values].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // "conserva-" + "to" → "conservato". A capital or digit after the hyphen
  // keeps it: "Franco-" + "Prussian".
  function endsHyphenated(text) {
    return /\p{L}[-‐¬\u00AD]$/u.test(text);
  }
  function joinTwo(a, b) {
    if (!a) return b;
    if (!b) return a;
    if (endsHyphenated(a)) {
      return /^\p{Ll}/u.test(b) ? a.slice(0, -1) + b : a + b;
    }
    return a + " " + b;
  }
  function joinLines(lines) {
    return lines.map((l) => l.trim()).filter(Boolean).reduce(joinTwo, "");
  }

  // --------- OCR / PDF lines → editable page text ---------
  // groups: arrays of lines {text, height}, one array per paragraph.
  function groupsToText(groups) {
    const body = median(groups.flat().map((l) => l.height).filter((h) => h > 0));
    const out = [];
    for (const lines of groups) {
      if (!lines.length) continue;
      const text = joinLines(lines.map((l) => l.text));
      if (!text) continue;
      const height = median(lines.map((l) => l.height));
      // A sentence ending or a lowercase start means body text, whatever its size.
      const tall = body > 0 && height > body * 1.35 && !/[.,;]$|^\p{Ll}/u.test(text);
      if (lines.length <= 3 && text.length < 120 && LETTER.test(text) && (tall || CHAPTER.test(text))) {
        const level = height > body * 1.75 || CHAPTER.test(text) ? "# " : "## ";
        out.push(level + text);
      } else if (lines.length >= 2 && lines.every((l) => LIST_ITEM.test(l.text))) {
        out.push(lines.map((l) => "- " + l.text.replace(LIST_ITEM, "").trim()).join("\n"));
      } else {
        out.push(text);
      }
    }
    return out.join("\n\n");
  }

  // Splits lines into paragraphs from where they sit on the page.
  // lines: {text, height, x, right, y} with y growing downwards. sizeStep is
  // the height ratio that counts as a change of type size.
  function groupLines(lines, sizeStep) {
    const gaps = [];
    for (let i = 1; i < lines.length; i++) {
      const gap = lines[i].y - lines[i - 1].y;
      if (gap > 0) gaps.push(gap);
    }
    // Paragraph gaps only ever inflate the pitch, so sit below the median.
    const pitch = gaps.sort((a, b) => a - b)[Math.floor((gaps.length - 1) * 0.4)] || 0;
    const groups = [];
    lines.forEach((l, i) => {
      const prev = lines[i - 1];
      const near = lines.slice(Math.max(0, i - 4), i + 5);
      const left = Math.min(...near.map((n) => n.x));
      const right = Math.max(...near.map((n) => n.right));
      const starts = () => {
        const gap = l.y - prev.y;
        const ratio = Math.max(l.height, prev.height) / Math.max(1, Math.min(l.height, prev.height));
        const bullet = LIST_ITEM.test(l.text);
        const wasBullet = LIST_ITEM.test(prev.text);
        const indented = l.x > left + l.height * 0.8;
        const prevEndsShort = prev.right < right - (right - left) * 0.15 && /[.!?…:»”"]$/.test(prev.text);
        if (bullet && wasBullet) return gap < 0;
        return gap < 0 || gap > pitch * 1.4 || (ratio > sizeStep && !/^\p{Ll}/u.test(l.text)) || bullet || indented || prevEndsShort;
      };
      if (!prev || starts()) groups.push([]);
      groups[groups.length - 1].push(l);
    });
    return groups;
  }

  const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.round((values.length - 1) * q)];

  function fromTesseract(data) {
    let rows = [];
    for (const block of data.blocks || [])
      for (const par of block.paragraphs || [])
        for (const line of par.lines || []) {
          const words = (line.words || []).filter((w) => w.text.trim());
          if (words.length) rows.push(words);
        }

    // Specks from the paper's edge or the desk come out as stray one- or
    // two-character "words" outside the text column.
    const solid = rows.map((r) => r.filter((w) => w.confidence > 60 && w.text.length > 2)).filter((r) => r.length);
    if (solid.length >= 4) {
      const em = median(solid.flat().map((w) => w.bbox.y1 - w.bbox.y0));
      const left = quantile(solid.map((r) => r[0].bbox.x0), 0.1) - em;
      const right = quantile(solid.map((r) => r[r.length - 1].bbox.x1), 0.9) + em;
      rows = rows.map((r) =>
        r.filter((w) => w.text.length > 2 || (w.bbox.x1 > left && w.bbox.x0 < right && !/^[|\[\]_~]+$/.test(w.text)))
      );
    }

    const mid = (w) => (w.bbox.y0 + w.bbox.y1) / 2;
    // Tilt of the photo, so short and long lines compare fairly.
    const slope = median(
      rows.filter((r) => r.length >= 5).map((r) => {
        const a = r[0];
        const b = r[r.length - 1];
        return (mid(b) - mid(a)) / Math.max(1, b.bbox.x0 - a.bbox.x0);
      })
    );

    const lines = [];
    let weight = 0;
    let score = 0;
    for (const r of rows) {
      const text = r.map((w) => w.text).join(" ").trim();
      const confidence = r.reduce((sum, w) => sum + w.confidence, 0) / (r.length || 1);
      // Lines the engine itself scores as noise.
      if (!/[\p{L}\d]/u.test(text) || confidence < 20) continue;
      const first = r[0];
      const last = r[r.length - 1];
      lines.push({
        text,
        height: median(r.map((w) => w.bbox.y1 - w.bbox.y0)),
        x: first.bbox.x0 + slope * mid(first),
        right: last.bbox.x1 + slope * mid(last),
        y: mid(first) - slope * first.bbox.x0,
      });
      weight += text.length;
      score += text.length * confidence;
    }
    return {
      text: groupsToText(groupLines(lines, 1.5)),
      confidence: weight ? Math.round(score / weight) : 0,
    };
  }

  function fromPdfItems(items) {
    const lines = [];
    let cur = null;
    for (const it of items) {
      const height = it.height || Math.abs(it.transform[3]) || 0;
      const x = it.transform[4];
      const y = -it.transform[5]; // PDF coordinates grow upwards
      if (it.str) {
        // Tolerance scales with type size so superscripts stay on their line.
        if (!cur || Math.abs(y - cur.y) > Math.max(2, height * 0.5)) {
          cur = { text: "", height: 0, x, right: x, y };
          lines.push(cur);
        }
        cur.text += it.str;
        if (it.str.trim()) {
          cur.height = Math.max(cur.height, height);
          cur.right = x + (it.width || 0);
        }
      }
      if (it.hasEOL) cur = null;
    }
    return groupsToText(groupLines(lines.filter((l) => l.text.trim()), 1.2));
  }

  // --------- Editable page text → blocks ---------
  function parsePage(text) {
    const blocks = [];
    for (const chunk of (text || "").split(/\n\s*\n/)) {
      let para = [];
      let items = [];
      const flush = () => {
        if (para.length) blocks.push({ type: "paragraph", text: joinLines(para) });
        if (items.length) blocks.push({ type: "list", items });
        para = [];
        items = [];
      };
      for (const raw of chunk.split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        const heading = line.match(/^(#{1,4})\s+(.+)$/);
        if (heading) {
          flush();
          blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
        } else if (/^- /.test(line)) {
          if (para.length) flush();
          items.push(line.slice(2).trim());
        } else {
          if (items.length) flush();
          para.push(line);
        }
      }
      flush();
    }
    return blocks;
  }

  // --------- Running headers and printed page numbers ---------
  function edgeKey(block) {
    if (!block || block.type === "list" || block.text.length > 90) return "";
    const key = block.text.toLowerCase().replace(/[^\p{L}]+/gu, " ").trim();
    return key.length >= 4 ? key : "";
  }

  function similar(a, b) {
    if (a === b) return true;
    if (Math.abs(a.length - b.length) > Math.max(a.length, b.length) * 0.3) return false;
    const grams = (s) => {
      const m = new Map();
      for (let i = 0; i < s.length - 1; i++) {
        const g = s.slice(i, i + 2);
        m.set(g, (m.get(g) || 0) + 1);
      }
      return m;
    };
    const ga = grams(a);
    let shared = 0;
    for (const [g, n] of grams(b)) shared += Math.min(n, ga.get(g) || 0);
    return (2 * shared) / (a.length + b.length - 2) >= 0.75;
  }

  // Removes text that repeats at the same edge of three or more pages.
  // A heading keeps its first occurrence: chapter openers often share their
  // wording with the running header that follows.
  function stripRunning(pages, edge) {
    const at = (p) => (edge === "top" ? p.blocks[0] : p.blocks[p.blocks.length - 1]);
    const clusters = [];
    pages.forEach((p) => {
      const block = at(p);
      const key = edgeKey(block);
      if (!key) return;
      let c = clusters.find((c) => similar(c.key, key));
      if (!c) clusters.push((c = { key, hits: [] }));
      c.hits.push({ page: p, block });
    });
    for (const c of clusters) {
      if (c.hits.length < 3) continue;
      c.hits.forEach(({ page, block }, i) => {
        if (i === 0 && block.type === "heading") return;
        // "48 THE UNION" / "THE UNION 49": the number is the page number.
        const n = block.text.match(/^\D{0,3}(\d{1,4})\s|\s(\d{1,4})\D{0,3}$/);
        if (n && page.number == null) page.number = Number(n[1] || n[2]);
        page.blocks = page.blocks.filter((b) => b !== block);
      });
    }
  }

  function takePageNumber(page) {
    for (const i of [page.blocks.length - 1, 0]) {
      const b = page.blocks[i];
      if (!b || b.type !== "paragraph") continue;
      const m = b.text.match(PAGE_NUMBER);
      if (m) {
        page.number = Number(m[1]);
        page.blocks.splice(i, 1);
        return;
      }
    }
  }

  // Input pages: {id, text, read}. Output adds blocks (cleaned) and number.
  function analyse(input) {
    const pages = input.map((p, index) => ({
      id: p.id,
      index,
      read: p.read,
      blocks: p.read ? parsePage(p.text) : [],
      number: null,
    }));
    pages.forEach(takePageNumber);
    stripRunning(pages, "top");
    stripRunning(pages, "bottom");
    // A number can sit behind a header or footer that has just been removed.
    pages.forEach((p) => p.number == null && takePageNumber(p));

    // Trust a number only when a nearby page roughly agrees with it.
    const numbered = pages.filter((p) => p.number != null);
    const trusted = new Set(
      numbered.filter((p, i) =>
        numbered
          .slice(Math.max(0, i - 3), i + 4)
          .some((q) => q !== p && Math.abs(q.number - p.number - (q.index - p.index)) <= 3)
      )
    );
    numbered.forEach((p) => {
      if (!trusted.has(p)) p.number = null;
    });

    const issues = [];
    let prev = null;
    for (const p of pages) {
      if (p.number == null) continue;
      if (prev) {
        const steps = p.index - prev.index;
        const jump = p.number - prev.number;
        if (jump === steps) {
          for (let k = 1; k < steps; k++) pages[prev.index + k].number = prev.number + k;
        } else if (jump > steps) {
          issues.push({ type: "missing", from: prev.number, to: p.number, count: jump - steps, id: p.id });
        } else if (jump === 0) {
          issues.push({ type: "duplicate", number: p.number, id: p.id });
        } else if (jump < 0) {
          issues.push({ type: "order", from: prev.number, to: p.number, id: p.id });
        }
      }
      prev = p;
    }
    return { pages, issues };
  }

  // --------- Whole book ---------
  const label = (p) => (p.number != null ? `[p. ${p.number}]` : `[photo ${p.index + 1}]`);

  function compile(input, options = {}) {
    const markers = options.markers !== false;
    const { pages, issues } = analyse(input);
    const out = [];
    let open = null; // last paragraph, when the next page may continue it
    for (const p of pages) {
      if (!p.read) {
        out.push({ type: "gap", text: `[Photo ${p.index + 1} has not been read]` });
        open = null;
        continue;
      }
      p.blocks.forEach((b, i) => {
        const block = { ...b };
        const mark = markers && i === 0 ? label(p) : "";
        if (i === 0 && open && b.type === "paragraph" && !/[.!?…:;][»”"’')\]\d]*$/.test(open.text)) {
          if (endsHyphenated(open.text) && /^\p{Ll}/u.test(b.text)) {
            // Finish the split word first, so the marker never lands inside it.
            const [, head, rest] = b.text.match(/^(\S+)\s*([\s\S]*)$/);
            open.text = [joinTwo(open.text, head), mark, rest].filter(Boolean).join(" ");
          } else {
            open.text = [open.text, mark, b.text].filter(Boolean).join(" ");
          }
          return;
        }
        if (mark) {
          if (block.type === "paragraph") block.text = mark + " " + block.text;
          else out.push({ type: "marker", text: mark });
        }
        out.push(block);
      });
      if (p.blocks.length) {
        const last = out[out.length - 1];
        open = last.type === "paragraph" ? last : null;
      }
    }
    return { blocks: out, pages, issues };
  }

  function toMarkdown(book, meta = {}) {
    const parts = [];
    if (meta.title) parts.push("# " + meta.title);
    if (meta.author) parts.push(meta.author);
    for (const b of book.blocks) {
      if (b.type === "heading") parts.push("#".repeat(Math.min(6, b.level + 1)) + " " + b.text);
      else if (b.type === "list") parts.push(b.items.map((i) => "- " + i).join("\n"));
      else parts.push(b.text);
    }
    return parts.join("\n\n") + "\n";
  }

  function toPlain(book, meta = {}) {
    const parts = [meta.title, meta.author].filter(Boolean);
    for (const b of book.blocks) {
      parts.push(b.type === "list" ? b.items.map((i) => "• " + i).join("\n") : b.text);
    }
    return parts.join("\n\n") + "\n";
  }

  function countWords(text) {
    return (text.match(/[\p{L}\d][\p{L}\d'’-]*/gu) || []).length;
  }

  const api = {
    joinLines, groupsToText, fromTesseract, fromPdfItems, parsePage,
    analyse, compile, toMarkdown, toPlain, countWords,
  };
  root.BookText = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
