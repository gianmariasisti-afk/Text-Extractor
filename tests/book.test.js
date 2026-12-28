// Run with: node --test
const test = require("node:test");
const assert = require("node:assert");
const B = require("../book.js");

const page = (id, text, read = true) => ({ id, text, read });
const md = (pages, options) => B.toMarkdown(B.compile(pages, options)).trim();

test("joins words split at a line end and keeps real compounds", () => {
  assert.equal(B.joinLines(["viene affi-", "dato."]), "viene affidato.");
  assert.equal(B.joinLines(["Franco-", "Prussian"]), "Franco-Prussian");
});

test("joins a word split across two pages, marker after the word", () => {
  const out = md([page(1, "La carta viene affi-\n\n41"), page(2, "dato. Poi basta.\n\n42")]);
  assert.equal(out, "[p. 41] La carta viene affidato. [p. 42] Poi basta.");
});

test("continues a sentence across pages and respects a finished one", () => {
  assert.equal(md([page(1, "il silenzio con la"), page(2, "sua voce.")], { markers: false }), "il silenzio con la sua voce.");
  assert.equal(md([page(1, "Fine."), page(2, "Inizio.")], { markers: false }), "Fine.\n\nInizio.");
});

test("never joins across a page that has not been read", () => {
  const out = md([page(1, "il silenzio con"), page(2, "", false), page(3, "voce.")], { markers: false });
  assert.equal(out, "il silenzio con\n\n[Photo 2 has not been read]\n\nvoce.");
});

test("removes running headers despite OCR noise, keeps the chapter opener", () => {
  const out = md(
    [
      page(1, "# The River\n\nOne."),
      page(2, "THE RIVER\n\nTwo."),
      page(3, "THE R1VER\n\nThree."),
      page(4, "THE RIVER\n\nFour."),
    ],
    { markers: false }
  );
  assert.equal(out, "## The River\n\nOne.\n\nTwo.\n\nThree.\n\nFour.");
});

test("reads page numbers inside running headers", () => {
  const r = B.analyse([page(1, "48 THE UNION\n\nA."), page(2, "THE UNION 49\n\nB."), page(3, "50 THE UNION\n\nC.")]);
  assert.deepEqual(r.pages.map((p) => p.number), [48, 49, 50]);
  assert.deepEqual(r.pages.map((p) => p.blocks.length), [1, 1, 1]);
});

test("keeps a paragraph that opens with a year", () => {
  assert.equal(md([page(1, "1984 was a year.")], { markers: false }), "1984 was a year.");
});

test("reports missing, repeated and out-of-order pages", () => {
  const run = (...ns) => B.analyse(ns.map((n, i) => page(i, `T${"abcdefghij"[i]}.\n\n${n}`))).issues.map((i) => i.type);
  assert.deepEqual(run(41, 42, 43), []);
  assert.deepEqual(run(41, 42, 43, 45), ["missing"]);
  assert.deepEqual(run(41, 42, 42, 43), ["duplicate"]);
  assert.deepEqual(run(41, 43, 42, 44), ["missing", "order", "missing"]);
});

test("ignores one misread number and infers it from its neighbours", () => {
  const r = B.analyse([page(1, "A.\n\n47"), page(2, "B.\n\n4"), page(3, "C.\n\n49")]);
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.pages.map((p) => p.number), [47, 48, 49]);
});

test("PDF text: keeps line fragments together and separates paragraphs", () => {
  const it = (str, x, y, height = 10, hasEOL = false) => ({ str, height, hasEOL, width: str.length * 5, transform: [1, 0, 0, height, x, y] });
  const text = B.fromPdfItems([
    it("Big Title", 50, 800, 20, true),
    it("First ", 50, 760), it("line", 80, 760, 10, true),
    it("goes on.", 50, 748, 10, true),
    it("Next para", 50, 720, 10, true),
    it("ends.", 50, 708, 10, true),
  ]);
  assert.equal(text, "# Big Title\n\nFirst line goes on.\n\nNext para ends.");
});

test("OCR: drops page-edge specks, corrects tilt, splits indented paragraphs", () => {
  // Each line: [x, words]. The photo is tilted; "|" and "i" are the paper's edge.
  const rows = [
    [260, "THE RIVER"], null,
    [160, "The boat left the pier in the fog and"], [100, "nobody aboard wanted to say a word now."],
    [100, "The captain kept looking straight ahead."],
    [160, "Marta held the notebook on her knees and"], [100, "wrote down the names of all the villages."],
    [100, "She wrote them slowly and with great care"],
  ];
  const lines = [];
  rows.forEach((r, n) => {
    if (!r) return;
    let x = r[0];
    const word = (text, x0, confidence = 95) => {
      const y = 100 + n * 50 + x0 * 0.02;
      return { text, confidence, bbox: { x0, x1: x0 + text.length * 14, y0: y, y1: y + 28 } };
    };
    const words = r[1].split(" ").map((t) => {
      const w = word(t, x);
      x = w.bbox.x1 + 14;
      return w;
    });
    if (n % 2) words.push(word("|", 900, 40));
    if (n % 3 === 0) words.unshift(word("i", 5, 50));
    lines.push({ words });
  });
  const { text, confidence } = B.fromTesseract({ blocks: [{ paragraphs: [{ lines }] }] });
  assert.equal(
    text,
    "THE RIVER\n\nThe boat left the pier in the fog and nobody aboard wanted to say a word now. The captain kept looking straight ahead." +
      "\n\nMarta held the notebook on her knees and wrote down the names of all the villages. She wrote them slowly and with great care"
  );
  assert.ok(confidence > 90);
});

test("a tall last word is not mistaken for a heading", () => {
  const l = (text, height) => ({ text, height });
  assert.equal(B.groupsToText([[l("One line here.", 10)], [l("Another line.", 10)], [l("morning.", 16)]]), "One line here.\n\nAnother line.\n\nmorning.");
});

// Builds OCR data from [x, y, text] rows; bend(x, y) moves words vertically.
function ocr(rows, bend = () => 0) {
  const lines = rows.map(([x0, y, text, confidence = 95, h = 28]) => {
    let x = x0;
    return {
      words: text.split(" ").map((t) => {
        const y0 = y + bend(x + t.length * 7, y);
        const w = { text: t, confidence, bbox: { x0: x, x1: x + t.length * 14, y0, y1: y0 + h } };
        x = w.bbox.x1 + 14;
        return w;
      }),
    };
  });
  return { blocks: [{ paragraphs: [{ lines }] }] };
}
const LINE = "the boat met a storm in the north and it ran to the islet";
const block = (from, count) => Array.from({ length: count }, (_, i) => [100, from + i * 50, LINE]);

test("curl: finds the bend of a page and leaves a flat page alone", () => {
  assert.equal(B.fitCurl(ocr(block(200, 20)), 1000, 1400), null);
  const bend = (x, y) => 40 * ((x - 500) / 500) ** 2 * (y / 1400) + 30 * ((x - 500) / 500);
  const shift = B.fitCurl(ocr(block(200, 20), bend), 1000, 1400);
  for (const [x, y] of [[150, 300], [800, 700], [850, 1100]]) {
    assert.ok(Math.abs(shift(x, y) - bend(x, y)) < 4, `${x},${y}: ${shift(x, y)} vs ${bend(x, y)}`);
  }
});

test("OCR: reads a full stop at the margin as a hyphen, except after abbreviations", () => {
  const rows = block(200, 5);
  rows[1] = [100, 250, "the boat met a storm in the north and it ran to the is."];
  rows[2] = [100, 300, "let where it met the others and the rest of the men etc."];
  const { text } = B.fromTesseract(ocr(rows));
  assert.match(text, /to the islet where/);
  assert.match(text, /men etc\. the boat/);
});

test("OCR: counts garbled lines as doubts, reports empty bands, drops picture scraps", () => {
  const rows = [...block(200, 6), [100, 500, "thw bqat mzt storn nortn", 30], [100, 900, "i a E ri o n", 30], ...block(950, 4)];
  const r = B.fromTesseract(ocr(rows));
  assert.equal(r.doubts, 1);
  assert.equal(r.gaps.length, 1);
  assert.doesNotMatch(r.text, /bqat|ri o/);
});

test("a signature at the end of a page does not run into the next page", () => {
  assert.equal(md([page(1, "Mario Rossi"), page(2, "Next chapter.")], { markers: false }), "Mario Rossi\n\nNext chapter.");
});
