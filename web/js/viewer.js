import {
  getDocument,
  GlobalWorkerOptions,
  setLayerDimensions,
} from "../vendor/pdfjs/build/pdf.mjs";
import { TextLayerBuilder } from "../vendor/pdfjs/web/pdf_viewer.mjs";
import { buildTextIndex, buildTextMapping, matchRects } from "./search.js";
import { convertCssToPdfPoint, convertPdfToCssPoint } from "./pdf-viewport.js";
import { t } from "./i18n.js";

GlobalWorkerOptions.workerSrc = new URL(
  "../vendor/pdfjs/build/pdf.worker.mjs",
  import.meta.url,
).toString();

const CMAP_URL = new URL("../vendor/pdfjs/cmaps/", import.meta.url).toString();
const FONT_URL = new URL("../vendor/pdfjs/standard_fonts/", import.meta.url).toString();
const WASM_URL = new URL("../vendor/pdfjs/wasm/", import.meta.url).toString();
const ICC_URL = new URL("../vendor/pdfjs/iccs/", import.meta.url).toString();

function viewportRect(viewport, pdfRect) {
  const [x1, y1, x2, y2] = pdfRect;
  const [vx1, vy1] = viewport.convertToViewportPoint(x1, y1);
  const [vx2, vy2] = viewport.convertToViewportPoint(x2, y2);
  return [vx1, vy1, vx2, vy2];
}

function pageDimensions(page) {
  const { width, height, viewBox, rotation, userUnit } = page.getViewport({ scale: 1 });
  return { width, height, viewBox, rotation, userUnit };
}

function destTypeName(type) {
  if (type == null) return "";
  if (typeof type === "string") return type;
  return type.name || "";
}

const DEST_SCROLL_OFFSET = 64;
const ZOOM_PRESETS = [50, 75, 100, 125, 150, 175, 200, 250, 300];
// Mouse notches report ±100/120 px; trackpad nudges are much smaller.
const WHEEL_COARSE_PX = 40;
const WHEEL_FINE_PX_CAP = 10;

export function wheelDeltaPixels(deltaY, deltaMode = 0, pageHeight = 800) {
  if (!Number.isFinite(deltaY)) return 0;
  let pixels = deltaY;
  if (deltaMode === 1) pixels *= 16;
  else if (deltaMode === 2) pixels *= pageHeight || 800;
  return pixels;
}

/** One toolbar step in percentage points (not ×1.1 of current zoom). */
export function stepZoomPercent(currentPercent, direction) {
  const current = Math.round(currentPercent);
  let next;
  if (direction > 0) {
    next = ZOOM_PRESETS.find((v) => v > current) ?? current + 25;
  } else {
    next = [...ZOOM_PRESETS].reverse().find((v) => v < current) ?? Math.max(25, current - 25);
  }
  return Math.min(500, Math.max(25, next));
}

export function applyWheelZoomScale(currentScale, deltaY, deltaMode = 0, pageHeight = 800) {
  const pixels = wheelDeltaPixels(deltaY, deltaMode, pageHeight);
  if (!pixels) return currentScale;
  const clamped = (scale) => Math.min(5, Math.max(0.25, scale));
  if (Math.abs(pixels) >= WHEEL_COARSE_PX) {
    const next = stepZoomPercent(currentScale * 100, pixels > 0 ? -1 : 1);
    return clamped(next / 100);
  }
  const capped = Math.max(-WHEEL_FINE_PX_CAP, Math.min(WHEEL_FINE_PX_CAP, pixels));
  return clamped(currentScale * Math.exp(-capped / 100));
}

export class PdfViewer {
  constructor({ pagesEl, wrapEl, history, onState, onZoomPreview, onPinchCommit, onScrollPosition, onIndex, onPassword, onRestoreHit }) {
    this.pagesEl = pagesEl;
    this.wrapEl = wrapEl;
    this.history = history;
    this.onState = onState;
    this.onZoomPreview = onZoomPreview;
    this.onPinchCommit = onPinchCommit;
    this.onScrollPosition = onScrollPosition;
    this.onIndex = onIndex;
    this.onPassword = onPassword;
    this.onRestoreHit = onRestoreHit;
    this.hitSession = null;
    this.restoringPosition = false;
    this.zoomRevision = 0;
    this.renderedPages = new Map();
    this.maxCachedPages = 8;
    this.indexedPages = 0;
    this.indexError = null;
    this.pdf = null;
    this.pageCount = 0;
    this.currentPage = 1;
    this.zoomMode = "page-fit";
    this.zoom = 1;
    this.renderDpr = null;
    this.baseWidth = 612;
    this.baseHeight = 792;
    this.pageSizes = [];
    this.pageEls = [];
    this.tasks = new Map();
    this.pageTexts = [];
    this.hits = [];
    this.hitIndex = -1;
    this.query = "";
    this.applyingHistory = false;
    this.observer = null;
    this.indexPromise = null;
    this.name = "";
    this.sourceBytes = 0;
    this.sourceLocation = "";
    this.generation = 0;
    this.loadingTask = null;
    this.renderJobs = new Map();
    this.zoomAnimations = new Map();
    this.textLayers = new Map();
    this.textMappings = new Map();
    this.visiblePages = new Set();
    this.hitIndicesByPage = new Map();
    this.highlightedPages = new Map();
    this.hitGeneration = 0;
    this.navigationGeneration = 0;
    if (globalThis.__PDF_BENCH__) {
      this.bench = {
        renderPageCalls: 0,
        renderVisibleCalls: 0,
        observerRenderCalls: 0,
        renderTaskCancels: 0,
        trimEvictions: 0,
        renderJobsPeak: 0,
        canvasPeak: 0,
        textLayerPeak: 0,
      };
      const origRenderVisible = this.renderVisible.bind(this);
      this.renderVisible = async (...args) => {
        this.bench.renderVisibleCalls += 1;
        return origRenderVisible(...args);
      };
      const origTrim = this.trimCache.bind(this);
      this.trimCache = () => {
        const before = this.renderedPages.size;
        origTrim();
        this.bench.trimEvictions += Math.max(0, before - this.renderedPages.size);
      };
    }
  }

  getState() {
    return {
      page: this.currentPage,
      zoom: this.zoomMode,
      scrollTop: this.wrapEl.scrollTop,
      scrollLeft: this.wrapEl.scrollLeft,
      anchor: this.captureScrollAnchor(),
      // History only keeps a session token, never a copy of the result list.
      ...(this.hitSession ? { hitSession: this.hitSession, hitIndex: this.hitIndex } : {}),
    };
  }

  notify(state) {
    this.onState?.(state ?? this.getState());
  }

  // Pages are vertically ordered, even when their dimensions differ. Use
  // layout positions (not animated rectangles) and keep gaps on the prior page.
  pageIndexAt(y) {
    const pages = this.pageEls;
    const current = this.currentPage - 1;
    if (pages[current]?.offsetTop <= y && (!pages[current + 1] || pages[current + 1].offsetTop > y)) {
      return current;
    }
    let lo = 0, hi = pages.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pages[mid].offsetTop <= y) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(0, lo - 1);
  }

  /** Viewport reading point in PDF user space, aligned with dest jumps. */
  getReadingPoint() {
    const pageCount = this.pageCount || this.pageEls.length;
    const fallbackPage = Math.min(Math.max(1, this.currentPage || 1), pageCount || 1);
    if (!this.pageEls.length) return { page: fallbackPage, pdfY: NaN };
    const probe = (this.wrapEl?.scrollTop || 0) + DEST_SCROLL_OFFSET;
    const page = this.pageIndexAt(probe) + 1;
    const el = this.pageEls[page - 1];
    const layout = this.pageLayout(page);
    const zoom = this.zoom || 1;
    const cssX = this.wrapEl.scrollLeft + this.wrapEl.clientWidth / 2 - (el?.offsetLeft || 0);
    const cssY = probe - (el?.offsetTop || 0);
    const [, pdfY] = convertCssToPdfPoint(layout, zoom, cssX, cssY);
    if (!Number.isFinite(pdfY)) {
      const { height } = layout;
      return { page, pdfY: height > 0 && zoom > 0 ? height - cssY / zoom : NaN };
    }
    return { page, pdfY };
  }

  captureScrollAnchor() {
    const probe = this.wrapEl.scrollTop + DEST_SCROLL_OFFSET;
    const page = this.pageEls.length ? this.pageIndexAt(probe) + 1 : this.currentPage;
    const el = this.pageEls[page - 1];
    if (!el) {
      return {
        page,
        scrollTop: this.wrapEl.scrollTop,
        scrollLeft: this.wrapEl.scrollLeft,
      };
    }
    const cssX = this.wrapEl.scrollLeft + this.wrapEl.clientWidth / 2 - el.offsetLeft;
    const cssY = probe - el.offsetTop;
    const layout = this.pageLayout(page);
    const zoom = this.zoom || 1;
    const [pdfX, pdfY] = convertCssToPdfPoint(layout, zoom, cssX, cssY);
    return {
      page,
      pdfX,
      pdfY,
      // Before the page's rotation and viewBox arrive, save a local offset.
      // Absolute scrollTop becomes stale as earlier placeholders are resized.
      ...(!layout.viewBox ? { pageX: cssX / zoom, pageY: cssY / zoom } : {}),
      scrollTop: this.wrapEl.scrollTop,
      scrollLeft: this.wrapEl.scrollLeft,
    };
  }

  restoreScrollAnchor(anchor) {
    if (!anchor) return;
    const el = this.pageEls[anchor.page - 1];
    if (!el) {
      this.wrapEl.scrollTo({
        top: anchor.scrollTop ?? 0,
        left: anchor.scrollLeft ?? 0,
        behavior: "auto",
      });
      return;
    }
    const layout = this.pageLayout(anchor.page);
    const zoom = this.zoom || 1;
    if (Number.isFinite(anchor.pdfX) && Number.isFinite(anchor.pdfY) && layout?.viewBox) {
      const [cssX, cssY] = convertPdfToCssPoint(layout, zoom, anchor.pdfX, anchor.pdfY);
      this.wrapEl.scrollTop = Math.max(0, el.offsetTop + cssY - DEST_SCROLL_OFFSET);
      this.wrapEl.scrollLeft = Math.max(0, el.offsetLeft + cssX - this.wrapEl.clientWidth / 2);
      return;
    }
    if (Number.isFinite(anchor.pageY)) {
      this.wrapEl.scrollTop = Math.max(0, el.offsetTop + anchor.pageY * zoom - DEST_SCROLL_OFFSET);
      this.wrapEl.scrollLeft = Number.isFinite(anchor.pageX)
        ? Math.max(0, el.offsetLeft + anchor.pageX * zoom - this.wrapEl.clientWidth / 2)
        : anchor.scrollLeft ?? 0;
      return;
    }
    this.wrapEl.scrollTop = anchor.scrollTop ?? 0;
    this.wrapEl.scrollLeft = anchor.scrollLeft ?? 0;
  }

  async open(source, { onProgress } = {}) {
    this.close();
    const generation = this.generation;
    this.name = source.name || t("document");
    this.sourceBytes = Number(source.size) || source.data?.byteLength || 0;
    const sourceUrl = String(source.url || "");
    this.sourceLocation = source.path || (/^https?:/i.test(sourceUrl) ? sourceUrl : "");
    this.notify();
    try {
      const loading = getDocument({
        url: source.url,
        data: source.data,
        withCredentials: source.withCredentials === true,
        isEvalSupported: false,
        cMapUrl: CMAP_URL,
        cMapPacked: true,
        standardFontDataUrl: FONT_URL,
        wasmUrl: WASM_URL,
        iccUrl: ICC_URL,
        disableAutoFetch: true,
        disableStream: true,
      });
      loading.onPassword = (updatePassword, reason) => this.promptPassword(updatePassword, reason);
      let documentLoaded = false;
      loading.onProgress = ({ loaded, total }) => {
        if (generation === this.generation && !documentLoaded) onProgress?.({ loaded, total });
      };
      this.loadingTask = loading;
      const pdf = await loading.promise;
      if (generation !== this.generation) return null;
      documentLoaded = true;
      onProgress?.({ phase: "prepare" });
      this.pdf = pdf;
      this.pageCount = pdf.numPages;
      await this.loadFirstPageSize(pdf, generation);
      if (generation !== this.generation) return null;
      this.buildPlaceholders();
      this.setZoom(this.zoomMode, { silent: true, keepPage: false });
      this.history.reset(this.getState());
      this.observe();
      this.wrapEl.addEventListener("scroll", this.onScroll, { passive: true });
      this.wrapEl.addEventListener("wheel", this.onUserNavigation, { passive: true });
      this.wrapEl.addEventListener("pointerdown", this.onUserNavigation);
      this.prefetchPageSizes(pdf, generation);
      this.indexPromise = this.indexText();
      // Search still receives the rejection; background indexing has a handler too.
      this.indexPromise.catch((error) => {
        if (generation === this.generation) console.error("PDF indexing failed", error);
      });
      this.notify();
      return this;
    } catch (error) {
      if (generation !== this.generation) return null;
      this.close();
      throw error;
    }
  }

  close() {
    this.cancelZoomAnimations();
    this.cancelPinch();
    this.generation += 1;
    this.hitGeneration += 1;
    this.hitSession = null;
    this.beginNavigation();
    clearTimeout(this.zoomTimer);
    this.zoomPending = false;
    this.renderDpr = null;
    this.wrapEl.removeEventListener("scroll", this.onScroll);
    this.wrapEl.removeEventListener("wheel", this.onUserNavigation);
    this.wrapEl.removeEventListener("pointerdown", this.onUserNavigation);
    this.observer?.disconnect();
    for (const task of this.tasks.values()) task.cancel();
    for (const layer of this.textLayers.values()) layer.cancel();
    this.tasks.clear();
    this.textLayers.clear();
    this.textMappings.clear();
    this.renderJobs.clear();
    this.renderedPages.clear();
    this.visiblePages.clear();
    this.highlightedPages.clear();
    clearTimeout(this.scrollTimer);
    this.indexedPages = 0;
    this.indexError = null;
    const resource = this.loadingTask || this.pdf;
    this.loadingTask = null;
    if (resource) {
      Promise.resolve().then(() => resource.destroy()).catch((error) => {
        console.error("PDF cleanup failed", error);
      });
    }
    this.pagesEl.replaceChildren();
    this.pageEls = [];
    this.pageTexts = [];
    this.hits = [];
    this.hitIndicesByPage.clear();
    this.hitIndex = -1;
    this.query = "";
    this.pdf = null;
    this.indexPromise = null;
    this.currentPage = 1;
    this.pageCount = 0;
    this.name = "";
    this.sourceBytes = 0;
    this.sourceLocation = "";
    this.pageSizes = [];
    this.wrapEl.scrollTo({ top: 0, left: 0, behavior: "auto" });
    this.history.reset(this.getState());
    this.notify();
  }

  async loadFirstPageSize(pdf, generation) {
    this.pageSizes = new Array(pdf.numPages);
    const page = await pdf.getPage(1);
    if (generation !== this.generation) return;
    const base = pageDimensions(page);
    this.pageSizes[0] = base;
    this.baseWidth = base.width;
    this.baseHeight = base.height;
    if (!this.renderJobs.has(1) && !this.renderedPages.has(1)) page.cleanup?.();
  }

  prefetchPageSizes(pdf, generation) {
    if (pdf.numPages <= 1) return;
    (async () => {
      const batch = [];
      for (let i = 2; i <= pdf.numPages; i += 1) {
        if (generation !== this.generation) return;
        const page = await pdf.getPage(i);
        if (generation !== this.generation) return;
        batch.push(this.pageSizes[i - 1] ?? pageDimensions(page));
        if (!this.renderJobs.has(i) && !this.renderedPages.has(i)) page.cleanup?.();
        if (batch.length === 20 || i === pdf.numPages) {
          this.setPageSizes(i - batch.length, batch);
          batch.length = 0;
          if (i < pdf.numPages) await new Promise(resolve => setTimeout(resolve, 0));
        }
      }
    })().catch((error) => {
      if (generation === this.generation) console.error("PDF page layout prefetch failed", error);
    });
  }

  // Resolve just the destination, even if sequential prefetch is still far away.
  // Earlier pages adjust scrollTop as their true heights arrive.
  async measurePage(n) {
    const pdf = this.pdf;
    const generation = this.generation;
    try {
      const page = await pdf.getPage(n);
      if (generation !== this.generation) return;
      if (!this.pageSizes[n - 1]) this.setPageSize(n - 1, pageDimensions(page));
      if (!this.renderJobs.has(n) && !this.renderedPages.has(n)) page.cleanup?.();
    } catch (error) {
      if (generation === this.generation) console.error("PDF page size unavailable", error);
    }
  }

  setPageSize(pageIndex, size) {
    this.setPageSizes(pageIndex, [size]);
  }

  setPageSizes(start, sizes) {
    // Measure one actual page before and after a batch. Adding each PDF
    // height delta to scrollTop separately accumulates pixel rounding errors.
    let anchor, offset, scrollTop;
    for (let i = 0; i < sizes.length; i++) {
      const index = start + i;
      const el = this.pageEls[index];
      const previous = this.pageLayout(index + 1);
      const size = sizes[i];
      if (el && (previous.width !== size.width || previous.height !== size.height)) {
        if (scrollTop === undefined) {
          scrollTop = this.wrapEl.scrollTop;
          const probe = scrollTop + DEST_SCROLL_OFFSET;
          // The page containing the reading point can grow without moving it.
          if (scrollTop > 0 && this.pageEls[index + 1]?.offsetTop <= probe) {
            anchor = this.pageEls[this.pageIndexAt(probe)];
            offset = scrollTop - anchor.offsetTop;
          }
        }
        this.setPlaceholderSize(el, size);
      }
      this.pageSizes[index] = size;
    }
    if (anchor) {
      this.wrapEl.scrollTop = anchor.offsetTop + offset;
      if (!this.applyingHistory && !this.restoringPosition) this.history.commit(this.getState());
    }
  }

  setPlaceholderSize(el, { width, height }) {
    el.style.setProperty("--pdf-width", `${width}px`);
    el.style.setProperty("--pdf-height", `${height}px`);
  }

  pageLayout(pageNumber) {
    const size = this.pageSizes[pageNumber - 1];
    return size || { width: this.baseWidth, height: this.baseHeight };
  }

  buildPlaceholders() {
    const fragment = document.createDocumentFragment();
    this.setPlaceholderSize(this.pagesEl, { width: this.baseWidth, height: this.baseHeight });
    this.pageEls = [];
    for (let i = 1; i <= this.pageCount; i += 1) {
      const el = document.createElement("div");
      el.className = "page";
      el.dataset.pageNumber = String(i);
      const size = this.pageSizes[i - 1];
      if (size && (size.width !== this.baseWidth || size.height !== this.baseHeight)) {
        this.setPlaceholderSize(el, size);
      }
      fragment.appendChild(el);
      this.pageEls.push(el);
    }
    this.pagesEl.replaceChildren(fragment);
  }

  async promptPassword(updatePassword, reason) {
    if (!this.onPassword) {
      updatePassword(new Error(t("pdfPasswordNeeded")));
      return;
    }
    try {
      const password = await this.onPassword(reason);
      updatePassword(password);
    } catch (error) {
      updatePassword(error instanceof Error ? error : new Error(String(error)));
    }
  }

  get automaticZoom() {
    return this.zoomMode === "page-width" || this.zoomMode === "page-fit";
  }

  computeZoom(pageNumber = this.currentPage) {
    const pad = 48;
    const { width, height } = this.pageLayout(pageNumber);
    if (this.zoomMode === "page-width") {
      return Math.max(0.25, (this.wrapEl.clientWidth - pad) / width);
    }
    if (this.zoomMode === "page-fit") {
      const sx = (this.wrapEl.clientWidth - pad) / width;
      const sy = (this.wrapEl.clientHeight - pad) / height;
      return Math.max(0.25, Math.min(sx, sy));
    }
    const n = Number(this.zoomMode);
    return Number.isFinite(n) ? Math.min(5, Math.max(0.25, n / 100)) : 1.5;
  }

  cancelZoomAnimations() {
    for (const animation of this.zoomAnimations.values()) animation.cancel();
    this.zoomAnimations.clear();
  }

  visiblePageRects() {
    const wrap = this.wrapEl.getBoundingClientRect();
    const rects = new Map();
    for (let i = this.pageIndexAt(this.wrapEl.scrollTop); i < this.pageEls.length; i++) {
      const page = this.pageEls[i];
      const rect = page.getBoundingClientRect();
      if (rect.top >= wrap.bottom) break;
      if (rect.right > wrap.left && rect.left < wrap.right && rect.bottom > wrap.top && rect.top < wrap.bottom) {
        rects.set(page, { left: rect.left, top: rect.top, width: rect.width, height: rect.height });
      }
    }
    return rects;
  }

  animateZoomRects(previousRects) {
    if (!previousRects?.size || typeof this.pageEls[0]?.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;
    // Read all geometry before starting animations (which invalidate style).
    const targets = [...previousRects].map(([page, previous]) => ({
      page, previous, current: page.getBoundingClientRect(),
    }));
    for (const { page, previous, current } of targets) {
      if (!current.width || !current.height) continue;
      const dx = previous.left - current.left;
      const dy = previous.top - current.top;
      const sx = previous.width / current.width;
      const sy = previous.height / current.height;
      const animation = page.animate([
        { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, transformOrigin: "0 0" },
        { transform: "none", transformOrigin: "0 0" },
      ], { duration: 170, easing: "ease-out" });
      this.zoomAnimations.set(page, animation);
      animation.finished.then(() => {
        if (this.zoomAnimations.get(page) === animation) this.zoomAnimations.delete(page);
      }).catch(() => {});
    }
  }

  setZoom(mode, { silent = false, keepPage = true, pageNumber = this.currentPage } = {}) {
    if (!silent && this.restoringPosition) this.beginNavigation();
    this.cancelZoomAnimations();
    this.cancelPinch();
    const sameMode = this.zoomMode === String(mode);
    this.zoomMode = String(mode);
    const zoom = this.computeZoom(pageNumber);
    const dpr = window.devicePixelRatio || 1;
    if (silent && sameMode && !this.zoomPending && zoom === this.zoom && this.renderDpr === dpr) return;
    this.zoomRevision += 1;
    this.renderDpr = dpr;
    clearTimeout(this.zoomTimer);
    this.zoomPending = !silent;
    // Stop obsolete raster/text work immediately, including observer-started jobs.
    for (const job of this.renderJobs.values()) job.cancelled = true;
    for (const task of this.tasks.values()) task.cancel();
    for (const layer of this.textLayers.values()) layer.cancel();
    const anchor = keepPage ? this.captureScrollAnchor() : null;
    this.zoom = zoom;
    this.textMappings.clear();
    this.highlightedPages.clear();
    for (const layer of this.textLayers.values()) layer.hide();
    for (const n of new Set([...this.renderedPages.keys(), ...this.textLayers.keys()])) {
      const el = this.pageEls[n - 1];
      delete el.dataset.renderedZoom;
      const highlights = el.querySelector(".hlLayer");
      if (this.highlightCount(highlights)) highlights.replaceChildren();
    }
    this.pagesEl.style.setProperty("--scale-factor", String(this.zoom));
    if (anchor) this.restoreScrollAnchor(anchor);
    if (!silent) {
      this.zoomTimer = setTimeout(() => {
        this.zoomPending = false;
        this.resumeZoomJump?.();
        this.renderVisible().catch((error) => console.error("PDF rendering failed", error));
      }, 180);
    } else {
      this.resumeZoomJump?.();
      this.renderVisible(true);
    }
    this.notify();
  }

  // Keep the raster and text together on the compositor during a gesture.
  // Layout and PDF rendering happen only once the input stream settles.
  pinchZoom(event) {
    const nativeScale = Number(event.scaleFactor);
    const hasNativeScale = Number.isFinite(nativeScale) && nativeScale > 0;
    if (!this.pdf || !this.pageEls.length || (!hasNativeScale && (!Number.isFinite(event.deltaY) || !event.deltaY))) return;
    if (!this.pinch) {
      this.cancelZoomAnimations();
      const rect = this.wrapEl.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const contentY = this.wrapEl.scrollTop + y;
      const index = this.pageIndexAt(contentY);
      let page = this.pageEls[index];
      if (page.offsetTop + page.offsetHeight < contentY && this.pageEls[index + 1]) page = this.pageEls[index + 1];
      this.pinch = {
        zoom: this.zoom, target: this.zoom, x, y, page,
        pageX: (this.wrapEl.scrollLeft + x - page.offsetLeft) / this.zoom,
        pageY: (contentY - page.offsetTop) / this.zoom,
      };
      clearTimeout(this.zoomTimer);
      for (const task of this.tasks.values()) task.cancel();
      this.pagesEl.style.transformOrigin = `${this.wrapEl.scrollLeft + x}px ${contentY}px`;
      this.pagesEl.style.willChange = "transform";
    }
    if (hasNativeScale) {
      this.pinch.target = Math.min(5, Math.max(0.25, this.pinch.target * nativeScale));
    } else {
      this.pinch.target = applyWheelZoomScale(
        this.pinch.target,
        event.deltaY,
        event.deltaMode,
        this.wrapEl.clientHeight,
      );
    }
    if (!this.pinchFrame) {
      this.pinchFrame = requestAnimationFrame(() => {
        this.pinchFrame = null;
        if (this.pinch) {
          this.pagesEl.style.transform = `scale(${this.pinch.target / this.pinch.zoom})`;
          this.onZoomPreview?.(this.pinch.target * 100);
        }
      });
    }
    clearTimeout(this.pinchTimer);
    this.pinchTimer = setTimeout(() => this.finishPinch(), 160);
  }

  cancelPinch() {
    clearTimeout(this.pinchTimer);
    if (this.pinchFrame) cancelAnimationFrame(this.pinchFrame);
    this.pinchFrame = null;
    if (!this.pinch) return;
    this.pinch = null;
    this.resumeZoomJump?.();
    this.pagesEl.style.transform = "";
    this.pagesEl.style.transformOrigin = "";
    this.pagesEl.style.willChange = "";
    this.onZoomPreview?.(this.zoomMode);
  }

  finishPinch() {
    const pinch = this.pinch;
    if (!pinch) return;
    this.cancelPinch();
    this.setZoom(String(pinch.target * 100), { keepPage: false });
    this.wrapEl.scrollLeft = pinch.page.offsetLeft + pinch.pageX * this.zoom - pinch.x;
    this.wrapEl.scrollTop = pinch.page.offsetTop + pinch.pageY * this.zoom - pinch.y;
    this.onPinchCommit?.();
  }

  bumpZoom(delta) {
    const next = stepZoomPercent(this.zoom * 100, delta > 0 ? 1 : -1);
    if (next === this.zoom * 100) return String(next);
    const canAnimate = this.pdf && this.pageEls.some(page => typeof page.animate === "function")
      && !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const previousRects = canAnimate ? this.visiblePageRects() : null;
    this.setZoom(String(next));
    this.animateZoomRects(previousRects);
    return String(next);
  }

  observe() {
    this.observer?.disconnect();
    this.visiblePages.clear();
    const generation = this.generation;
    this.observer = new IntersectionObserver(
      (entries) => {
        if (generation !== this.generation) return;
        for (const entry of entries) {
          const n = Number(entry.target.dataset.pageNumber);
          if (entry.isIntersecting) {
            this.visiblePages.add(n);
            if (this.bench) this.bench.observerRenderCalls += 1;
            this.renderPage(n, false, { background: true }).catch((error) => console.error("PDF rendering failed", error));
          } else {
            this.visiblePages.delete(n);
            const job = this.renderJobs.get(n);
            if (job?.background && !job.cancelled) {
              job.cancelled = true;
              this.tasks.get(n)?.cancel();
              this.textLayers.get(n)?.cancel();
              if (this.bench) this.bench.renderTaskCancels += 1;
            }
          }
        }
      },
      { root: this.wrapEl, rootMargin: "1200px 0px", threshold: 0.01 },
    );
    for (const el of this.pageEls) this.observer.observe(el);
  }

  onScroll = () => {
    if (!this.pageEls.length) return;
    clearTimeout(this.scrollTimer);
    this.scrollTimer = setTimeout(() => {
      this.renderVisible();
      this.trimCache();
    }, 50);
    const page = this.pageIndexAt(this.wrapEl.scrollTop + 80) + 1;
    if (page !== this.currentPage) {
      this.currentPage = page;
      this.notify();
    }
    this.onScrollPosition?.();
  };

  async renderVisible(force = false) {
    if (this.pinch || this.zoomPending || !this.pageEls.length) return;
    const viewTop = this.wrapEl.scrollTop - 800;
    const viewBottom = this.wrapEl.scrollTop + this.wrapEl.clientHeight + 800;
    const pages = [];
    // renderPage mutates text layers; do not interleave it with layout reads.
    for (let i = this.pageIndexAt(viewTop); i < this.pageEls.length; i++) {
      const el = this.pageEls[i];
      const top = el.offsetTop;
      if (top > viewBottom) break;
      if (top + el.offsetHeight >= viewTop) pages.push(i + 1);
    }
    await Promise.allSettled(pages.map(page => this.renderPage(page, force, { background: true })));
  }

  renderPage(pageNumber, force = false, { background = false } = {}) {
    if (this.pinch || this.zoomPending) return Promise.resolve();
    if (this.bench) this.bench.renderPageCalls += 1;
    const el = this.pageEls[pageNumber - 1];
    const pdf = this.pdf;
    if (!el || !pdf) return Promise.resolve();
    const zoom = this.zoom;
    const key = zoom.toFixed(3);
    if (this.renderedPages.has(pageNumber)) {
      const cached = this.renderedPages.get(pageNumber);
      this.renderedPages.delete(pageNumber);
      this.renderedPages.set(pageNumber, cached);
    }
    const previous = this.renderJobs.get(pageNumber);
    if (previous?.key === key && !previous.cancelled) {
      // A search jump may adopt an in-flight prefetch outside the viewport.
      if (!background) previous.background = false;
      return previous.promise;
    }
    if (!force && el.dataset.renderedZoom === key) return Promise.resolve();
    const generation = this.generation;
    const job = { key, background, cancelled: false };
    const current = () => generation === this.generation &&
      !job.cancelled && this.renderJobs.get(pageNumber) === job && this.zoom === zoom && !this.pinch && !this.zoomPending;
    const prevTask = this.tasks.get(pageNumber);
    if (prevTask) {
      if (this.bench) this.bench.renderTaskCancels += 1;
      prevTask.cancel();
    }
    this.textLayers.get(pageNumber)?.cancel();
    this.textMappings.delete(pageNumber);
    this.highlightedPages.delete(pageNumber);
    this.renderJobs.set(pageNumber, job);
    if (this.bench) this.bench.renderJobsPeak = Math.max(this.bench.renderJobsPeak, this.renderJobs.size);
    job.promise = (async () => {
      let page, canvas;
      try {
        // Let the previous job settle before replacing its layers.
        await previous?.promise.catch(() => {});
        if (!current()) return;
        page = await pdf.getPage(pageNumber);
        if (!current()) return;
        const cssViewport = page.getViewport({ scale: zoom });
        const outputScale = Math.min(window.devicePixelRatio || 1,
          Math.sqrt(8_000_000 / (cssViewport.width * cssViewport.height)),
          4096 / cssViewport.width, 4096 / cssViewport.height);
        const viewport = page.getViewport({ scale: zoom * outputScale });
        if (!this.pageSizes[pageNumber - 1]) {
          this.setPageSize(pageNumber - 1, pageDimensions(page));
        }
        canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d", { alpha: false });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);

        const task = page.render({ canvasContext: ctx, canvas, viewport, intent: "display" });
        this.tasks.set(pageNumber, task);
        await task.promise;
        if (!current()) return;
        // Offscreen placeholders need no canvas, text, link or highlight nodes.
        if (!el.querySelector("canvas")) {
          el.innerHTML = '<canvas></canvas><div class="textLayer"></div><div class="linkLayer"></div><div class="hlLayer"></div>';
        }
        const previousCanvas = el.querySelector("canvas");
        // Keep the scaled old bitmap visible until its replacement is complete.
        previousCanvas.replaceWith(canvas);
        canvas = null; // The page cache now owns the bitmap.
        previousCanvas.width = previousCanvas.height = 0;
        // The bitmap consumes memory now, even if zoom interrupts the text
        // or link layer. Only mark it ready after every layer has finished.
        this.renderedPages.delete(pageNumber);
        this.renderedPages.set(pageNumber, page);
        // TextLayerBuilder streams the page itself and supplies the raw strings.
        let mapping;
        const textLayer = new TextLayerBuilder({
          pdfPage: page,
          highlighter: {
            setTextMapping(textDivs, textContentItemsStr) {
              mapping = { textDivs, textContentItemsStr };
            },
            enable() {},
            disable() {},
          },
        });
        const container = textLayer.div;
        el.querySelector(".textLayer").replaceWith(container);
        container.style.setProperty("--scale-factor", String(cssViewport.scale));
        setLayerDimensions(container, cssViewport);
        this.textLayers.set(pageNumber, textLayer);
        await textLayer.render({ viewport: cssViewport });
        if (!current()) return;
        this.textMappings.set(pageNumber, buildTextMapping(mapping.textDivs, mapping.textContentItemsStr));
        await this.renderLinks(page, cssViewport, el.querySelector(".linkLayer"), current);
        if (!current()) return;
        this.paintHighlights(pageNumber);
        if (current()) {
          el.dataset.renderedZoom = key;
          if (this.bench) {
            this.bench.canvasPeak = Math.max(this.bench.canvasPeak, this.renderedPages.size);
            this.bench.textLayerPeak = Math.max(this.bench.textLayerPeak, this.textLayers.size);
          }
        }
      } catch (error) {
        if (current() && error?.name !== "RenderingCancelledException" && error?.name !== "AbortException") {
          delete el.dataset.renderedZoom;
          throw error;
        }
      } finally {
        // A cancelled render may have allocated a full-size bitmap offscreen.
        if (canvas) canvas.width = canvas.height = 0;
        if (this.renderJobs.get(pageNumber) === job) {
          this.renderJobs.delete(pageNumber);
          this.tasks.delete(pageNumber);
          if (!this.renderedPages.has(pageNumber)) page?.cleanup?.();
          this.trimCache();
        }
      }
    })();
    return job.promise;
  }

  trimCache() {
    if (this.renderedPages.size <= this.maxCachedPages) return;
    const top = this.wrapEl.scrollTop, bottom = top + this.wrapEl.clientHeight;
    for (const [number, page] of this.renderedPages) {
      if (this.renderedPages.size <= this.maxCachedPages) break;
      const el = this.pageEls[number - 1];
      if (!el || this.renderJobs.has(number)) continue;
      if (el.offsetTop + el.offsetHeight >= top && el.offsetTop <= bottom) continue;
      this.textLayers.get(number)?.cancel();
      this.textLayers.delete(number);
      this.textMappings.delete(number);
      this.highlightedPages.delete(number);
      const canvas = el.querySelector("canvas");
      canvas.width = canvas.height = 0;
      el.replaceChildren();
      delete el.dataset.renderedZoom;
      this.renderedPages.delete(number);
      page.cleanup?.();
    }
  }

  async renderLinks(page, viewport, layer, current = () => true) {
    const annotations = await page.getAnnotations();
    if (!current()) return;
    layer.replaceChildren();
    for (const annotation of annotations) {
      if (annotation.subtype !== "Link") continue;
      const rect = viewportRect(viewport, annotation.rect);
      const left = Math.min(rect[0], rect[2]);
      const top = Math.min(rect[1], rect[3]);
      const width = Math.abs(rect[2] - rect[0]);
      const height = Math.abs(rect[3] - rect[1]);
      const a = document.createElement("a");
      a.href = annotation.url || "#";
      const action = annotation.action || "";
      const namedAction = ["NextPage", "PrevPage", "FirstPage", "LastPage", "GoBack", "GoForward"].includes(action)
        ? action
        : "";
      a.title = annotation.url || t("jump");
      a.style.left = `${left}px`;
      a.style.top = `${top}px`;
      a.style.width = `${width}px`;
      a.style.height = `${height}px`;
      a.addEventListener("click", (event) => {
        event.preventDefault();
        if (annotation.url) {
          window.open(annotation.url, "_blank", "noopener,noreferrer");
          return;
        }
        if (annotation.dest) this.goToDest(annotation.dest, true);
        else if (namedAction === "NextPage") this.goToPage(this.currentPage + 1, { push: true, instant: true });
        else if (namedAction === "PrevPage") this.goToPage(this.currentPage - 1, { push: true, instant: true });
        else if (namedAction === "FirstPage") this.goToPage(1, { push: true, instant: true });
        else if (namedAction === "LastPage") this.goToPage(this.pageCount, { push: true, instant: true });
        else if (namedAction === "GoBack") this.back();
        else if (namedAction === "GoForward") this.forward();
      });
      layer.appendChild(a);
    }
  }

  async goToDest(dest, push = false) {
    if (!this.pdf || dest == null) return;
    const pdf = this.pdf;
    const generation = this.generation;
    const navigation = this.beginNavigation();
    const current = () => generation === this.generation && navigation === this.navigationGeneration;
    try {
      let explicit = dest;
      if (typeof dest === "string") explicit = await pdf.getDestination(dest);
      if (!explicit || !current()) return;
      const ref = explicit[0];
      const pageIndex = typeof ref === "object" ? await pdf.getPageIndex(ref) : Number(ref);
      if (!current()) return;
      const pageNumber = pageIndex + 1;
      const type = destTypeName(explicit[1]);
      let left = null;
      let top = null;
      if (type === "XYZ") {
        const [, , rawLeft, rawTop, rawZoom] = explicit;
        const zoom = Number.isFinite(rawZoom) && rawZoom > 0
          ? String(Math.min(500, Math.max(25, Math.round(rawZoom * 100))))
          : null;
        const page = await pdf.getPage(pageNumber);
        if (!current()) return;
        const viewport = page.getViewport({ scale: this.zoom });
        if (rawLeft != null && Number.isFinite(rawLeft)) {
          [left] = viewport.convertToViewportPoint(rawLeft, rawTop ?? 0);
        }
        if (rawTop != null && Number.isFinite(rawTop)) {
          [, top] = viewport.convertToViewportPoint(rawLeft ?? 0, rawTop);
        }
        if (!this.renderJobs.has(pageNumber) && !this.renderedPages.has(pageNumber)) page.cleanup?.();
        if (current()) await this.goToPage(pageNumber, { push, instant: true, left, top, zoom });
        return;
      } else if (type === "FitH" || type === "FitBH") {
        const y = explicit[2];
        if (y != null && Number.isFinite(y)) {
          const page = await pdf.getPage(pageNumber);
          if (!current()) return;
          [, top] = page.getViewport({ scale: this.zoom }).convertToViewportPoint(0, y);
          if (!this.renderJobs.has(pageNumber) && !this.renderedPages.has(pageNumber)) page.cleanup?.();
        }
      } else if (type === "FitV" || type === "FitBV") {
        const x = explicit[2];
        if (x != null && Number.isFinite(x)) {
          const page = await pdf.getPage(pageNumber);
          if (!current()) return;
          [left] = page.getViewport({ scale: this.zoom }).convertToViewportPoint(x, 0);
          if (!this.renderJobs.has(pageNumber) && !this.renderedPages.has(pageNumber)) page.cleanup?.();
        }
      }
      if (current()) await this.goToPage(pageNumber, { push, instant: true, left, top });
    } catch (error) {
      if (current()) console.error("PDF destination failed", error);
    }
  }

  async getOutline() {
    return this.pdf ? this.pdf.getOutline() : null;
  }

  async getDocumentInfo() {
    if (!this.pdf) return null;
    let meta = {};
    try {
      meta = await this.pdf.getMetadata() || {};
    } catch {
      meta = {};
    }
    const size = this.pageLayout(1);
    const contentLength = Number(meta.contentLength);
    return {
      fileName: this.name,
      fileSize: contentLength > 0 ? contentLength : this.sourceBytes,
      location: this.sourceLocation,
      pageCount: this.pageCount,
      pageWidth: size.width,
      pageHeight: size.height,
      info: meta.info && typeof meta.info === "object" ? meta.info : {},
    };
  }

  async getPageImage(pageNumber, signal) {
    signal?.throwIfAborted();
    const pdf = this.pdf;
    const generation = this.generation;
    if (!pdf || !Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > this.pageCount) throw new Error("Invalid PDF page");
    const page = await pdf.getPage(pageNumber);
    signal?.throwIfAborted();
    if (pdf !== this.pdf || generation !== this.generation) throw new Error("Document changed");
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(1.5, 1400 / Math.max(base.width, base.height)) });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const task = page.render({ canvasContext: canvas.getContext("2d"), viewport, background: "white" });
    const cancel = () => task.cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (signal?.aborted) task.cancel();
      await task.promise;
      signal?.throwIfAborted();
      if (pdf !== this.pdf || generation !== this.generation) throw new Error("Document changed");
      return canvas.toDataURL("image/jpeg", 0.85);
    } finally {
      signal?.removeEventListener("abort", cancel);
      canvas.width = canvas.height = 0;
    }
  }

  beginNavigation() {
    this.restoringPosition = false;
    this.resumeZoomJump?.();
    return ++this.navigationGeneration;
  }

  onUserNavigation = (event) => {
    if (!event.ctrlKey && !event.metaKey) this.beginNavigation();
  };

  fitDestination(n) {
    if (this.automaticZoom && this.pageSizes[n - 1] && this.computeZoom(n) !== this.zoom) {
      this.setZoom(this.zoomMode, { silent: true, keepPage: false, pageNumber: n });
    }
  }

  async goToPage(pageNumber, { push = false, instant = false, left = null, top = null, zoom = null } = {}) {
    if (!this.pageCount || !Number.isFinite(pageNumber)) return;
    const navigation = this.beginNavigation();
    const n = Math.min(this.pageCount, Math.max(1, Math.trunc(pageNumber)));
    const initialZoom = this.zoom;
    if (!zoom && this.automaticZoom && this.pageSizes.length && !this.pageSizes[n - 1]) {
      await this.measurePage(n);
      if (navigation !== this.navigationGeneration) return;
    }
    if (push) this.history.commit(this.getState());
    if (zoom) this.setZoom(zoom, { silent: true, keepPage: false });
    else this.fitDestination(n);
    // Link coordinates were converted at the previous scale.
    if (left != null) left *= this.zoom / initialZoom;
    if (top != null) top *= this.zoom / initialZoom;
    this.currentPage = n;
    this.scrollToPage(n, { instant: instant || push, left, top });
    if (push) this.history.push(this.getState());
    this.notify();
  }

  scrollToPage(pageNumber, { instant = false, left = null, top = null } = {}) {
    const el = this.pageEls[pageNumber - 1];
    if (!el) return;
    let scrollTop = el.offsetTop - 16;
    let scrollLeft = this.wrapEl.scrollLeft;
    if (top != null && Number.isFinite(top)) {
      scrollTop = Math.max(0, el.offsetTop + top - DEST_SCROLL_OFFSET);
    }
    if (left != null && Number.isFinite(left)) {
      scrollLeft = Math.max(0, el.offsetLeft + left - 32);
    }
    this.wrapEl.scrollTo({
      top: scrollTop,
      left: scrollLeft,
      behavior: instant ? "auto" : "smooth",
    });
  }

  restore(state) {
    if (!state) return;
    this.applyReadingPosition(state, { fromHistory: true });
  }

  async applyReadingPosition(state, { fromHistory = false } = {}) {
    if (!state) return false;
    const navigation = this.beginNavigation();
    const anchor = state.anchor;
    const page = Math.min(this.pageCount || 1, Math.max(1, anchor?.page || state.page || 1));
    if (!this.pageSizes[page - 1] && this.pdf?.getPage && this.pageSizes.length) {
      this.restoringPosition = true;
      const { scrollTop, scrollLeft } = this.wrapEl;
      await this.measurePage(page);
      if (navigation !== this.navigationGeneration) return false;
      this.restoringPosition = false;
      if (scrollTop !== this.wrapEl.scrollTop || scrollLeft !== this.wrapEl.scrollLeft) return false;
    }
    if (fromHistory) this.applyingHistory = true;
    this.currentPage = page;
    if (state.zoom != null && String(state.zoom) !== this.zoomMode) {
      this.setZoom(state.zoom, { keepPage: false, silent: true });
    } else {
      this.fitDestination(page);
    }
    if (anchor && anchor.page === page) {
      this.restoreScrollAnchor(anchor);
    } else if (page !== state.page && state.page) {
      this.scrollToPage(page, { instant: true });
    } else {
      this.wrapEl.scrollTo({
        top: state.scrollTop ?? 0,
        left: state.scrollLeft ?? 0,
        behavior: "auto",
      });
    }
    if (fromHistory && state.hitSession && state.hitSession === this.hitSession && this.hits[state.hitIndex]) {
      this.setActiveHit(state.hitIndex);
      this.onRestoreHit?.();
    }
    this.notify();
    requestAnimationFrame(() => {
      if (fromHistory) this.applyingHistory = false;
      this.renderVisible().catch((error) => console.error("PDF rendering failed", error));
    });
    return true;
  }

  back() {
    if (!this.history.canBack()) {
      this.beginNavigation();
      return;
    }
    this.history.commit(this.getState());
    this.restore(this.history.back());
  }

  forward() {
    if (!this.history.canForward()) {
      this.beginNavigation();
      return;
    }
    this.history.commit(this.getState());
    this.restore(this.history.forward());
  }

  async indexText() {
    const pdf = this.pdf;
    const generation = this.generation;
    const pages = [];
    if (!pdf) return pages;
    this.pageTexts = pages;
    try {
      for (let i = 1; i <= pdf.numPages; i += 1) {
        if (generation !== this.generation) return [];
        const page = await pdf.getPage(i);
        if (generation !== this.generation) return [];
        const textContent = await page.getTextContent({ includeMarkedContent: true, disableNormalization: true });
        if (generation !== this.generation) return [];
        pages.push({
          pageNumber: i,
          ...buildTextIndex(textContent),
        });
        this.indexedPages = i;
        if (!this.renderJobs.has(i) && !this.renderedPages.has(i)) page.cleanup?.();
        if (i === 1 || i % 10 === 0 || i === pdf.numPages) this.onIndex?.();
        // PDF.js worker messages already yield to the event loop.
        if (i % 20 === 0 && i < pdf.numPages) await new Promise(resolve => setTimeout(resolve, 0));
      }
      if (generation !== this.generation) return [];
      this.pageTexts = pages;
      return pages;
    } catch (error) {
      if (generation !== this.generation) return [];
      this.indexError = error;
      this.onIndex?.();
      throw error;
    }
  }

  highlightCount(layer) {
    if (!layer) return 0;
    if (typeof layer.childElementCount === "number") return layer.childElementCount;
    return layer.children?.length ?? 0;
  }

  liveHighlightPages(...extra) {
    const pages = new Set();
    for (const n of this.renderedPages.keys()) pages.add(n);
    for (const n of this.visiblePages) pages.add(n);
    for (const n of extra) {
      const page = Number(n);
      if (Number.isInteger(page) && page > 0) pages.add(page);
    }
    return pages;
  }

  clearRenderedHighlights() {
    for (const n of this.highlightedPages.keys()) {
      const layer = this.pageEls[n - 1]?.querySelector(".hlLayer");
      if (this.highlightCount(layer)) layer.replaceChildren();
    }
    this.highlightedPages.clear();
  }

  clearHits() {
    this.hitGeneration += 1;
    this.hitSession = null;
    this.beginNavigation();
    this.hits = [];
    this.hitIndicesByPage.clear();
    this.query = "";
    this.hitIndex = -1;
    this.clearRenderedHighlights();
  }

  paintHighlights(pageNumber) {
    const layer = this.pageEls[pageNumber - 1]?.querySelector(".hlLayer");
    if (!layer) return;
    const mapping = this.textMappings.get(pageNumber);
    const indices = this.hitIndicesByPage.get(pageNumber);
    this.highlightedPages.delete(pageNumber);
    if (!mapping || !indices || !this.query) {
      if (this.highlightCount(layer)) layer.replaceChildren();
      return;
    }

    // Finish all range measurements before touching the live DOM. Keep only
    // this rendered page's boxes so Next/Previous can switch the active style.
    const highlights = new Map();
    for (const index of indices) {
      const hit = this.hits[index];
      const rects = matchRects(mapping, layer, hit.offset, hit.length);
      if (!rects.length) continue;
      const boxes = rects.map(rect => {
        const box = document.createElement("div");
        box.className = index === this.hitIndex ? "hl current" : "hl";
        box.style.left = `${rect.left}px`;
        box.style.top = `${rect.top}px`;
        box.style.width = `${rect.width}px`;
        box.style.height = `${rect.height}px`;
        return box;
      });
      highlights.set(index, { rect: rects[0], boxes });
    }
    layer.replaceChildren();
    for (const { boxes } of highlights.values()) {
      for (const box of boxes) layer.appendChild(box);
    }
    if (highlights.size) this.highlightedPages.set(pageNumber, highlights);
  }

  highlightAt(index) {
    return this.highlightedPages.get(this.hits[index]?.pageNumber)?.get(index);
  }

  async showHits(hits, query, index = 0, {
    jump = true, historyGroup = null, appendOnly = false, session = jump ? {} : this.hitSession,
  } = {}) {
    // Replacing highlights cancels a pending match, not an unrelated page
    // navigation. Only jumpToHit starts a navigation when a result exists.
    const replacing = jump || session !== this.hitSession;
    if (replacing) this.resumeZoomJump?.();
    const generation = replacing ? ++this.hitGeneration : this.hitGeneration;
    this.hitSession = session;
    const prevPage = this.hits[this.hitIndex]?.pageNumber;
    // Index refreshes append results without moving the active match. A new
    // query or a set of Ask citations can replace them in any page order.
    const start = appendOnly ? this.hits.length : 0;
    this.hits = hits;
    if (!start) this.hitIndicesByPage.clear();
    for (let i = start; i < hits.length; i++) {
      const n = hits[i].pageNumber;
      const indices = this.hitIndicesByPage.get(n);
      if (indices) indices.push(i);
      else this.hitIndicesByPage.set(n, [i]);
    }
    this.query = query;
    this.hitIndex = hits.length ? index : -1;
    if (!hits.length || !query) {
      this.clearRenderedHighlights();
      return;
    }
    for (const n of this.liveHighlightPages(prevPage, hits[this.hitIndex]?.pageNumber)) {
      if (!start || this.hitIndicesByPage.get(n)?.at(-1) >= start) this.paintHighlights(n);
    }
    if (jump && generation === this.hitGeneration && hits[index]) {
      await this.jumpToHit(index, { push: true, historyGroup });
    }
  }

  setActiveHit(index) {
    if (index === this.hitIndex) return;
    for (const box of this.highlightAt(this.hitIndex)?.boxes ?? []) box.className = "hl";
    for (const box of this.highlightAt(index)?.boxes ?? []) box.className = "hl current";
    this.hitIndex = index;
  }

  async jumpToHit(index, { push = false, historyGroup = null } = {}) {
    const hit = this.hits[index];
    if (!hit) return false;
    const generation = this.generation;
    const hitGeneration = this.hitGeneration;
    const navigation = this.beginNavigation();
    const current = () => generation === this.generation && hitGeneration === this.hitGeneration &&
      navigation === this.navigationGeneration;
    try {
      const origin = push ? this.getState() : null;
      if (this.automaticZoom && this.pageSizes.length && !this.pageSizes[hit.pageNumber - 1]) {
        await this.measurePage(hit.pageNumber);
        if (!current()) return false;
      }
      this.fitDestination(hit.pageNumber);
      // Background renders may skip intermediate scales. Explicit jumps need
      // the final text layer, even if another zoom cancels the first render.
      let revision;
      do {
        while (this.zoomPending || this.pinch) {
          await new Promise(resolve => {
            this.resumeZoomJump = () => {
              this.resumeZoomJump = null;
              resolve();
            };
          });
          if (!current()) return false;
        }
        revision = this.zoomRevision;
        await this.renderPage(hit.pageNumber);
        if (!current()) return false;
      } while (revision !== this.zoomRevision || this.pinch || this.zoomPending);
      const el = this.pageEls[hit.pageNumber - 1];
      const rect = this.highlightAt(index)?.rect ??
        matchRects(this.textMappings.get(hit.pageNumber), el.querySelector(".hlLayer"), hit.offset, hit.length)[0];
      if (push) this.history.commit(origin);
      this.setActiveHit(index);
      this.currentPage = hit.pageNumber;
      this.wrapEl.scrollTo({
        top: Math.max(0, el.offsetTop + (rect?.top || 0) - 64),
        left: rect ? Math.max(0, el.offsetLeft + rect.left - 32) : this.wrapEl.scrollLeft,
        behavior: "auto",
      });
      const state = this.getState();
      if (push) this.history.push(state, { group: historyGroup });
      this.notify(state);
      return true;
    } catch (error) {
      if (current()) throw error;
      return false;
    }
  }
}
