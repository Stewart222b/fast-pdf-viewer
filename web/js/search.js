// Keep normalized search positions mapped to the original concatenated PDF text.
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// These common PDF runs have one UTF-16 unit per source grapheme. NFKC
// can expand a ligature, but cannot join adjacent characters in this set.
const SIMPLE_RUN = /^[\x20-\x7e\u00c0-\u00ff\u2010-\u2015\u2018-\u201f\u3001\u3002\u3041-\u3096\u30a1-\u30fa\u4e00-\u9fff\ufb00-\ufb06\uff01-\uff5e]*$/u;

export function buildTextIndex(textContent) {
  let text = "", raw = 0, previous = null;
  // Between edits the normalized and source offsets advance in lockstep.
  // Store only edits (including zero-width insertions/deletions) and graphemes
  // spanning multiple UTF-16 units, so partial matches select the whole glyph.
  const edits = [];
  const dehyphenatedPositions = [];
  let endsInSpace = false;
  const appendNormalized = (value, rawStart, rawEnd) => {
    if (value === " " && endsInSpace) {
      if (rawStart === rawEnd) return;
      value = "";
    }
    if (value.length !== 1 || rawEnd - rawStart !== 1) {
      edits.push({ start: text.length, end: text.length + value.length, rawStart, rawEnd });
    }
    if (value) {
      text += value;
      endsInSpace = value.endsWith(" ");
    }
  };
  for (const item of textContent.items) {
    const str = item.str;
    if (typeof str !== "string") continue;
    if (!str) {
      // PDF.js can attach the line break to an empty item.
      if (item.hasEOL && previous) previous = { ...previous, hasEOL: true };
      continue;
    }
    if (previous) {
      const cjkBoundary = previous.hasEOL && previous.str.charCodeAt(previous.str.length - 1) > 127 &&
        /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(previous.str) &&
        /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(item.str);
      const a = previous.transform, b = item.transform;
      const height = Math.abs(previous.height || a?.[3] || 10);
      const horizontal = a && b && Math.abs(a[1]) < 0.01 && Math.abs(b[1]) < 0.01 &&
        previous.dir !== "rtl" && item.dir !== "rtl";
      const gap = horizontal && Math.abs(a[5] - b[5]) < height * 0.5 &&
        b[4] - (a[4] + previous.width) > height * 0.2;
      const discretionaryBreak = previous.str.endsWith("\u00AD");
      const lineEndHyphen = previous.hasEOL && /[-\u2010\u2011]$/u.test(previous.str) &&
        /\p{L}[-\u2010\u2011]$/u.test(previous.str) && /^\u00AD*\p{L}/u.test(item.str);
      if (lineEndHyphen) {
        // Keep the source hyphen in the primary index. A separate, optional
        // index supports the common discretionary break without losing true
        // compounds such as "well-known".
        const hyphenIndex = text.length - 1;
        if (/^\u00AD*\p{Ll}/u.test(item.str) && /[-\u2010\u2011]$/u.test(text)) {
          dehyphenatedPositions.push(hyphenIndex);
        }
      } else if ((!cjkBoundary && previous.hasEOL && !discretionaryBreak) || gap) {
        appendNormalized(" ", raw, raw);
      }
    }
    const basic = !/[^\x20-\x7e\u4e00-\u9fff]/u.test(str);
    if (basic || SIMPLE_RUN.test(str)) {
      const value = basic ? str : str.normalize("NFKC");
      const expanded = value.length !== str.length;
      if (expanded || value.includes("  ") || (endsInSpace && value.startsWith(" "))) {
        for (let i = 0; i < str.length; i++) {
          const unit = expanded ? str[i].normalize("NFKC") : value[i];
          appendNormalized(unit, raw + i, raw + i + 1);
        }
      } else {
        text += value;
        endsInSpace = value.endsWith(" ");
      }
    } else {
      // Keep full grapheme boundaries for combining marks, emoji, etc.
      for (const { segment, index } of GRAPHEME_SEGMENTER.segment(str)) {
        const normalized = segment.replace(/\u00AD/gu, "").normalize("NFKC").replace(/\s+/gu, " ");
        appendNormalized(normalized, raw + index, raw + index + segment.length);
      }
    }
    raw += str.length;
    previous = item;
  }

  // Map the alternate spelling back to the primary index before applying edits.
  let alternateIndex;
  if (dehyphenatedPositions.length) {
    let alternateText = "", from = 0;
    const removed = [];
    for (const position of dehyphenatedPositions) {
      alternateText += text.slice(from, position);
      removed.push({ start: alternateText.length });
      from = position + 1;
    }
    alternateIndex = { text: alternateText + text.slice(from), edits, removed };
  }
  return { text, edits, rawLength: raw, alternateIndex };
}

function queryPattern(query, { matchCase = false, wholeWord = false } = {}) {
  const needle = query.replace(/\u00AD/gu, "").normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (!needle) return null;
  const wordChars = "\\p{L}\\p{M}\\p{N}_";
  const points = [...needle];
  const startsWithWordChar = /[\p{L}\p{M}\p{N}_]/u.test(points[0]);
  const endsWithWordChar = /[\p{L}\p{M}\p{N}_]/u.test(points.at(-1));
  const leftBoundary = wholeWord && startsWithWordChar ? `(?<![${wordChars}])` : "";
  const rightBoundary = wholeWord && endsWithWordChar ? `(?![${wordChars}])` : "";
  const flags = matchCase ? "gu" : "giu";
  return new RegExp(`${leftBoundary}${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${rightBoundary}`, flags);
}

function countThrough(edits, position) {
  let lo = 0, hi = edits.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (edits[mid].start <= position) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function rawOffset({ edits, removed }, position, end) {
  if (removed) position += countThrough(removed, position);
  const count = edits && countThrough(edits, position);
  if (count) {
    const edit = edits[count - 1];
    if (position < edit.end) return end ? edit.rawEnd : edit.rawStart;
    position += edit.rawEnd - edit.end;
  }
  return end ? position + 1 : position;
}

function rawRange(page, start, end) {
  const offset = rawOffset(page, start, false);
  const rawEnd = rawOffset(page, end - 1, true);
  return { offset, length: Math.max(0, rawEnd - offset) };
}

export function searchDocument(pageTexts, query, options = {}) {
  const pattern = queryPattern(query, options);
  if (!pattern) return [];
  const hits = [];
  for (const page of pageTexts) {
    if (!page) continue;
    // Primary matches are already ordered. Only alternate spellings need
    // per-page deduplication and merging.
    const alternate = page.alternateIndex;
    const pageHits = alternate ? [] : hits;
    const seenRanges = alternate ? new Set() : null;
    for (const index of alternate ? [page, alternate] : [page]) {
      for (const match of index.text.matchAll(pattern)) {
        const start = match.index;
        const end = start + match[0].length;
        const range = rawRange(index, start, end);
        if (seenRanges) {
          const key = `${range.offset}:${range.length}`;
          if (index === alternate && seenRanges.has(key)) continue;
          seenRanges.add(key);
        }
        const snippetStart = Math.max(0, start - 28);
        const snippetEnd = Math.min(index.text.length, end + 42);
        pageHits.push({
          pageNumber: page.pageNumber,
          ...range,
          snippet: `${snippetStart > 0 ? "…" : ""}${index.text.slice(snippetStart, snippetEnd)}${snippetEnd < index.text.length ? "…" : ""}`,
        });
      }
    }
    if (alternate) {
      pageHits.sort((a, b) => a.offset - b.offset);
      for (const hit of pageHits) hits.push(hit);
    }
  }
  return hits;
}

export function highlightSnippet(snippet, query, options = {}) {
  const pattern = queryPattern(query, options);
  if (!pattern) return escapeHtml(snippet);
  let result = "", from = 0;
  for (const match of snippet.matchAll(pattern)) {
    result += escapeHtml(snippet.slice(from, match.index)) + `<mark>${escapeHtml(match[0])}</mark>`;
    from = match.index + match[0].length;
  }
  return result + escapeHtml(snippet.slice(from));
}

function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// Raw offsets are UTF-16 positions in textContentItemsStr.join("");
// synthetic search spaces never consume raw positions.
export function buildTextMapping(textDivs, textContentItemsStr) {
  let offset = 0;
  const entries = textContentItemsStr.map((str, i) => {
    const entry = { div: textDivs[i], start: offset, end: offset + str.length };
    offset = entry.end;
    return entry;
  });
  return { textDivs, textContentItemsStr, entries };
}

export function matchRects(mapping, layer, offset, length) {
  if (!mapping || length <= 0) return [];
  const { entries } = mapping;
  let lo = 0, hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (entries[mid].end <= offset) lo = mid + 1;
    else hi = mid;
  }
  if (lo === entries.length) return [];
  const origin = layer.getBoundingClientRect();
  const sx = layer.clientWidth ? origin.width / layer.clientWidth : 1;
  const sy = layer.clientHeight ? origin.height / layer.clientHeight : 1;
  const rects = [];
  // Measure the participating text nodes separately so PDF.js's movable
  // endOfContent sentinel (or marked-content wrappers) cannot add a page box.
  for (let i = lo; i < entries.length && entries[i].start < offset + length; i++) {
    const entry = entries[i];
    if (!entry.div?.isConnected) continue;
    const node = entry.div?.firstChild;
    if (!node) continue;
    const range = layer.ownerDocument.createRange();
    const start = Math.max(0, offset - entry.start);
    const end = Math.min(entry.end, offset + length) - entry.start;
    try {
      if (typeof node.nodeValue === "string") {
        const max = node.nodeValue.length;
        range.setStart(node, Math.min(start, max));
        range.setEnd(node, Math.min(Math.max(end, start), max));
      } else {
        range.setStart(node, start);
        range.setEnd(node, end);
      }
    } catch {
      continue;
    }
    for (const r of range.getClientRects()) {
      if (r.width > 0 && r.height > 0) rects.push({
        left: (r.left - origin.left) / sx, top: (r.top - origin.top) / sy,
        width: r.width / sx, height: r.height / sy,
      });
    }
  }
  // Merge only overlapping/adjacent boxes on the same visual line. Rotated
  // text retains the browser's transformed bounding boxes, without PDF guesses.
  const merged = [];
  for (const rect of rects) {
    const prev = merged.find(r => Math.abs(r.top - rect.top) <= 1 &&
      Math.abs(r.height - rect.height) <= 1 &&
      rect.left <= r.left + r.width + 1 && r.left <= rect.left + rect.width + 1);
    if (prev) {
      const right = Math.max(prev.left + prev.width, rect.left + rect.width);
      prev.left = Math.min(prev.left, rect.left);
      prev.width = right - prev.left;
    } else merged.push({ ...rect });
  }
  return merged;
}
