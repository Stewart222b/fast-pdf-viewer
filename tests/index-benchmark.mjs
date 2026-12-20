// Run with node tests/index-benchmark.mjs. Input is already extracted PDF text.
import assert from "node:assert/strict";
import { buildTextIndex, searchDocument } from "../web/js/search.js";

const pages = Array.from({ length: 100 }, (_, page) => ({
  items: Array.from({ length: 48 }, (_, line) => ({
    str: `${page + 1}.${line + 1} The configuration registers define the power mode and control the clock frequency.`,
    hasEOL: true, height: 10, width: 390, transform: [10, 0, 0, 10, 48, 744 - line * 14],
  })),
}));
const samples = [];
for (let run = 0; run < 8; run++) {
  const start = performance.now();
  const index = pages.map((page, i) => ({ pageNumber: i + 1, ...buildTextIndex(page) }));
  if (run) samples.push(performance.now() - start);
  const hits = searchDocument(index, "power");
  assert.equal(hits.length, 4800);
  const raw = pages.at(-1).items.map(item => item.str).join("");
  assert.equal(hits.at(-1).offset, raw.lastIndexOf("power"));
}
console.log(JSON.stringify({ pages: pages.length, samples, medianMs: samples.toSorted((a, b) => a - b)[3] }));
