import { highlightSnippet, searchDocument } from "./search.js";
import { t } from "./i18n.js";

const GROUP_SIZE = 200;
const $ = (id) => document.getElementById(id);

// The viewer paints one set of highlights at a time. Keep the query, its
// incremental index and its cursor alive while Ask owns the painted layer.
export function createSearchPanel({ viewer, history, open, close, isOpen, reflow }) {
  const input = $("search-input");
  const list = $("search-list");
  const count = $("search-count");
  const firstMatch = $("search-first-match");
  const strip = $("search-strip");
  const options = { matchCase: false, wholeWord: false };
  let session = null;
  let rows = null;
  let previewOrigin = null;
  let searchTimer = 0;
  let indexTimer = 0;

  function ownsHighlights() {
    return session && viewer.hits === session.hits;
  }

  function restoreHighlights() {
    if (session?.hits.length && !ownsHighlights()) {
      const { hits, query, index, token } = session;
      // showHits installs the list synchronously. Simply reopening Search
      // must not scroll back to the match or create a new history entry.
      return viewer.showHits(hits, query, index, { jump: false, session: token });
    }
  }

  function hideStrip() {
    if (strip.hidden) return;
    strip.hidden = true;
    reflow();
  }

  function showStrip() {
    if (!isOpen() || window.innerWidth > 900) return;
    strip.hidden = false;
    $("strip-query").textContent = session.query;
    $("strip-count").textContent = `${session.index + 1} / ${session.hits.length}`;
    close();
    $("strip-results").focus({ preventScroll: true });
  }

  function reset() {
    clearTimeout(searchTimer);
    clearTimeout(indexTimer);
    searchTimer = indexTimer = 0;
    session = rows = previewOrigin = null;
    hideStrip();
    input.value = "";
    $("search-clear").hidden = true;
    firstMatch.hidden = count.hidden = true;
    $("search-prev").disabled = $("search-next").disabled = true;
    $("search-status").textContent = "";
    list.innerHTML = `<div class="empty-side">${t("searchPrompt")}</div>`;
  }

  function indexing() {
    return !viewer.indexError && viewer.indexedPages < viewer.pageCount;
  }

  function emptyMessage() {
    if (indexing()) return t("searchIndexing");
    if (!viewer.indexError && viewer.pageCount > 0 && viewer.indexedPages === viewer.pageCount &&
        !session.pages.some(page => page.text?.trim())) return t("searchNoText");
    return t("noMatches");
  }

  function updateCount(announce = true) {
    const { hits, index } = session;
    const total = hits.length;
    const pending = total > 0 && index < 0;
    const label = pending ? t("matchesFound", { count: total }) :
      total ? `${index + 1} / ${total}` : t("zeroResults");
    count.hidden = false;
    count.textContent = indexing()
      ? `${label} · ${t("indexing", { current: viewer.indexedPages, total: viewer.pageCount })}`
      : label;
    firstMatch.hidden = !pending;
    if (pending) firstMatch.textContent = t("goToMatch", { page: hits[0].pageNumber });
    $("search-prev").disabled = $("search-next").disabled = !total;
    if (!strip.hidden) $("strip-count").textContent = label;
    // Keep the frequent progress counter out of the live region.
    if (announce && (isOpen() || !strip.hidden)) {
      const status = $("search-status");
      const message = pending ? `${label} · ${firstMatch.textContent}` : total ? label : emptyMessage();
      if (status.textContent !== message) status.textContent = message;
    }
  }

  function reveal(button) {
    if (!button || !isOpen()) return;
    const bounds = list.getBoundingClientRect();
    const item = button.getBoundingClientRect();
    if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
    else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
  }

  function mark(button, active) {
    button.className = active ? "search-hit active" : "search-hit";
    if (active) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }

  function groupButton(label, start, edge) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn";
    button.textContent = label;
    button.addEventListener("click", () => renderGroup(start, edge));
    list.appendChild(button);
    return button;
  }

  function fillGroup(entry) {
    const { hits, query, index } = session;
    const { start, buttons } = rows;
    const end = Math.min(hits.length, start + GROUP_SIZE);
    for (let i = start; i < end; i++) {
      const hit = hits[i];
      const label = t("pageMeta", { page: hit.pageNumber, current: i + 1, total: hits.length });
      const existing = buttons[i - start];
      if (existing) {
        // An index update only changes the total in an existing result. Keep
        // the same button, snippet, focus and scroll position under the user.
        existing.querySelector(".meta").textContent = label;
        continue;
      }
      const button = document.createElement("button");
      button.type = "button";
      button.tabIndex = i === entry ? 0 : -1;
      if (i === entry) rows.entry = button;
      if (i === index) rows.active = button;
      mark(button, i === index);
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = label;
      const snippet = document.createElement("div");
      snippet.className = "snippet";
      snippet.innerHTML = highlightSnippet(hit.snippet, query, options);
      button.append(meta, snippet);
      button.addEventListener("click", () => activate(i, true));
      buttons.push(button);
      list.appendChild(button);
    }
    if (end < hits.length && !rows.next) rows.next = groupButton(t("nextResults"), end, "first");
  }

  function renderGroup(start = 0, edge = null) {
    const { hits, index } = session;
    const end = Math.min(hits.length, start + GROUP_SIZE);
    const previousScroll = list.scrollTop;
    const focused = list.contains(document.activeElement);
    const previousRow = rows?.buttons.indexOf(document.activeElement) ?? -1;
    const previousIndex = previousRow < 0 ? -1 : rows.start + previousRow;
    const entry = edge === "last" ? end - 1 : edge === "first" ? start :
      previousIndex >= start && previousIndex < end ? previousIndex :
      index >= start && index < end ? index : start;
    list.replaceChildren();
    rows = { start, buttons: [], active: null, entry: null };
    if (!hits.length) list.innerHTML = `<div class="empty-side">${emptyMessage()}</div>`;
    if (start > 0) groupButton(t("previousResults"), Math.max(0, start - GROUP_SIZE), "last");
    fillGroup(entry);
    if (viewer.indexError) {
      const warning = document.createElement("div");
      warning.className = "empty-side";
      warning.textContent = t("partialIndex");
      list.appendChild(warning);
    }
    // Keep the reading position on index refresh, but cross a group boundary
    // at the adjacent row instead of carrying over the previous pixel offset.
    list.scrollTop = edge === "last" ? list.scrollHeight : edge === "first" ? 0 : previousScroll;
    if (focused || edge) rows.entry?.focus({ preventScroll: true });
    if (edge) reveal(rows.entry);
  }

  function onOpen() {
    restoreHighlights();
    if (session?.revealOnOpen) syncSelection();
  }

  function syncSelection() {
    if (!ownsHighlights() || !session.hits[viewer.hitIndex]) return;
    session.pending = null;
    const index = session.index = viewer.hitIndex;
    // While inert, the rail owns the buttons' saved tabindex values. Apply
    // strip and history changes once the panel restores those values.
    session.revealOnOpen = !isOpen();
    if (session.revealOnOpen) {
      updateCount();
      return;
    }
    const focused = list.contains(document.activeElement);
    if (!rows?.buttons[index - rows.start]) renderGroup(Math.floor(index / GROUP_SIZE) * GROUP_SIZE);
    const button = rows.buttons[index - rows.start];
    if (rows.active && rows.active !== button) mark(rows.active, false);
    if (rows.entry !== button) {
      if (rows.entry) rows.entry.tabIndex = -1;
      button.tabIndex = 0;
      rows.entry = button;
    }
    mark(button, true);
    rows.active = button;
    updateCount();
    if (focused) button.focus({ preventScroll: true });
    reveal(button);
  }

  async function activate(index, explicit = false) {
    const s = session;
    if (!s?.hits[index]) return;
    const request = s.pending = { index };
    try {
      if (!ownsHighlights()) await restoreHighlights();
      if (s !== session || !ownsHighlights() || s.pending !== request) return;
      const located = await viewer.jumpToHit(index, { push: true });
      if (located === false || s !== session || !ownsHighlights() || s.pending !== request) return;
      syncSelection();
      if (explicit) showStrip();
    } catch (error) {
      if (s === session && s.pending === request) {
        $("search-status").textContent = count.textContent = t("locateFailed", { message: error.message || error });
      }
    } finally {
      if (s.pending === request) s.pending = null;
    }
  }

  function move(step, { from, explicit = false } = {}) {
    const total = session?.hits.length;
    if (!total) return;
    const cursor = session.pending?.index ?? from ?? (ownsHighlights() ? viewer.hitIndex : session.index);
    const next = cursor < 0 ? (step > 0 ? 0 : total - 1) : (cursor + step + total) % total;
    return activate(next, explicit);
  }

  function cancelPreview() {
    previewOrigin = null;
  }

  function canPreview() {
    const wrap = $("viewer-wrap");
    const origin = previewOrigin;
    return origin && origin.navigation === viewer.navigationGeneration &&
      origin.top === wrap.scrollTop && origin.left === wrap.scrollLeft && isOpen();
  }

  async function run(preview = true) {
    const query = input.value;
    if (!query) return;
    const pages = viewer.pageTexts;
    const resume = !preview && session?.pages === pages && session.query === query && session.scanned <= pages.length;
    const paint = resume ? ownsHighlights() : isOpen() || !viewer.hits?.length;
    if (!resume) {
      session = { query, pages, token: {}, hits: [], index: -1, scanned: 0 };
    }
    const s = session;
    try {
      const started = globalThis.__PDF_BENCH__ ? performance.now() : 0;
      const found = searchDocument(resume ? pages.slice(s.scanned) : pages, query, options);
      const first = !s.hits.length && found.length > 0;
      // The permission to move belongs to the original input. Reopening
      // Search after a tool switch never grants another automatic jump.
      const jump = Boolean(paint && (preview || first) && canPreview());
      if (first) {
        s.index = jump || (!preview && !resume) ? 0 : -1;
        cancelPreview();
      }
      if (found.length) s.hits = resume ? s.hits.concat(found) : found;
      s.scanned = pages.length;
      const bench = globalThis.__PDF_BENCH__ ? globalThis.__pdfSearchBench = {
        searchDocumentMs: performance.now() - started, hitCount: s.hits.length, query,
      } : null;
      const changed = !resume || found.length > 0;
      const shown = changed && paint ? viewer.showHits(s.hits, query, s.index, {
        jump, appendOnly: resume && !jump, historyGroup: jump ? "search-input" : null, session: s.token,
      }) : null;
      if (!indexing()) cancelPreview();
      updateCount(!resume || first || !indexing());
      if (resume && found.length && rows?.buttons.length && !viewer.indexError) {
        fillGroup();
      } else if (changed || viewer.indexError || (!s.hits.length && !indexing())) {
        renderGroup(resume ? rows?.start : 0);
        if (jump) reveal(rows.active);
      }
      if (bench) bench.resultListVisibleMs = performance.now() - started;
      if (shown) await shown;
      if (bench) bench.firstJumpMs = performance.now() - started;
    } catch (error) {
      if (s === session) list.textContent = t("searchFailed", { message: error.message || error });
    }
  }

  function refreshIndex() {
    if (indexTimer || searchTimer || !input.value.trim()) return;
    indexTimer = setTimeout(() => {
      indexTimer = 0;
      return run(false);
    }, 100);
  }

  function changeQuery(debounce) {
    clearTimeout(searchTimer);
    clearTimeout(indexTimer);
    searchTimer = indexTimer = 0;
    session = null;
    viewer.clearHits();
    $("search-clear").hidden = !input.value;
    if (!input.value) {
      history.endGroup?.();
      reset();
      return;
    }
    if (!isOpen()) open();
    const wrap = $("viewer-wrap");
    previewOrigin = { navigation: viewer.navigationGeneration, top: wrap.scrollTop, left: wrap.scrollLeft };
    if (!debounce) return run();
    // Old rows must not be actionable while a different query is pending.
    rows = null;
    list.innerHTML = "";
    firstMatch.hidden = count.hidden = true;
    $("search-prev").disabled = $("search-next").disabled = true;
    searchTimer = setTimeout(() => {
      searchTimer = 0;
      return run();
    }, 75);
  }

  for (const [id, key] of [["search-match-case", "matchCase"], ["search-whole-word", "wholeWord"]]) {
    const button = $(id);
    button.setAttribute("aria-pressed", String(options[key]));
    button.addEventListener("click", () => {
      options[key] = !options[key];
      button.setAttribute("aria-pressed", String(options[key]));
      changeQuery(false);
    });
  }
  input.addEventListener("input", () => changeQuery(true));
  $("search-clear").addEventListener("click", () => {
    input.value = "";
    changeQuery(false);
    input.focus();
  });
  input.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      $("btn-search-toggle").focus();
    } else if (session?.hits.length && ["Enter", "ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      return move(event.shiftKey || event.key === "ArrowUp" ? -1 : 1, { explicit: event.key === "Enter" });
    }
  });
  list.addEventListener("keydown", event => {
    if (!rows || !session?.hits.length || event.altKey || event.ctrlKey || event.metaKey) return;
    const row = rows.buttons.indexOf(event.target);
    if (row < 0) return;
    const index = rows.start + row;
    if (event.key === "Enter") {
      event.preventDefault();
      return activate(index, true);
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      return activate(event.key === "Home" ? 0 : session.hits.length - 1);
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      return move(event.key === "ArrowUp" ? -1 : 1, { from: index });
    }
  });
  firstMatch.addEventListener("click", () => activate(0, true));
  $("search-prev").addEventListener("click", () => move(-1, { explicit: true }));
  $("search-next").addEventListener("click", () => move(1, { explicit: true }));
  $("strip-results").addEventListener("click", open);
  $("strip-prev").addEventListener("click", () => move(-1));
  $("strip-next").addEventListener("click", () => move(1));
  $("strip-close").addEventListener("click", () => {
    hideStrip();
    $("btn-search-toggle").focus();
  });

  function relabel() {
    if (session) {
      updateCount();
      renderGroup(rows?.start);
    } else if (!input.value) reset();
  }

  return { reset, refreshIndex, cancelPreview, ownsHighlights, onOpen, syncSelection, hideStrip, relabel };
}
