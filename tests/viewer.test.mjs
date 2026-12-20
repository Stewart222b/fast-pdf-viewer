// Run: node --experimental-vm-modules --test tests/*.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
function layer() {
  return { ownerDocument: { createRange: () => ({ setStart() {}, setEnd() {}, getClientRects: () => [{left:10,top:700,width:10,height:10}] }) }, getBoundingClientRect: () => ({left:0,top:0}), children: [], style: { setProperty() {} }, replaceWith() {}, replaceChildren() { this.children = []; }, appendChild(el) { this.children.push(el); } };
}
function pageElement() {
  const layers = { '.hlLayer': layer(), '.textLayer': layer(), '.linkLayer': layer(), canvas: { style: {}, replaceWith(canvas) { canvas.replaceWith = this.replaceWith; layers.canvas = canvas; }, getContext() { return {}; } } };
  return { dataset: {}, style: { setProperty(key, value) { this[key] = value; } }, offsetTop: 100, offsetLeft: 0, querySelector: name => layers[name], replaceChildren() { for (const key of Object.keys(layers)) delete layers[key]; } };
}
async function setup(load = () => { throw new Error('unexpected load'); }) {
  const context = vm.createContext({
    URL, console, setTimeout, clearTimeout,
    window: { devicePixelRatio: 1 },
    IntersectionObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() {}
      disconnect() {}
    },
    document: { createElement: () => ({ style: {}, listeners: {}, getContext() { return {}; }, addEventListener(type, fn) { this.listeners[type] = fn; }, href: '' }) },
    requestAnimationFrame: f => f(),
  });
  const mock = new vm.SyntheticModule(['getDocument', 'GlobalWorkerOptions', 'TextLayer', 'TextLayerBuilder', 'setLayerDimensions'], function () {
    this.setExport('getDocument', load);
    this.setExport('GlobalWorkerOptions', {});
    this.setExport('TextLayerBuilder', class { div = { style: { setProperty() {} } }; constructor({highlighter}) { highlighter.setTextMapping([{isConnected:true,firstChild:{}}], ["ABC"]); } async render() {} hide() {} cancel() {} });
    this.setExport('TextLayer', class { async render() {} hide() {} cancel() {} });
    this.setExport('setLayerDimensions', () => {});
  }, { context });
  const modules = new Map();
  async function module(name) {
    if (!modules.has(name)) {
      const source = await readFile(new URL(`../web/js/${name}.js`, import.meta.url), 'utf8');
      const result = new vm.SourceTextModule(source, { context, initializeImportMeta: meta => { meta.url = `file:///web/js/${name}.js`; } });
      modules.set(name, result);
      await result.link(spec => spec.includes('vendor') ? mock : module(spec.replace('./', '').replace('.js', '')));
      await result.evaluate();
    }
    return modules.get(name);
  }
  const Viewer = (await module('viewer')).namespace.PdfViewer;
  const History = (await module('history')).namespace.ViewHistory;
  const history = new History();
  const wrapEl = { scrollTop: 0, scrollLeft: 0, clientHeight: 500, removeEventListener() {}, addEventListener() {}, scrollTo(p) { this.scrollTop = p.top ?? this.scrollTop; this.scrollLeft = p.left ?? this.scrollLeft; } };
  const viewer = new Viewer({ pagesEl: { style: { setProperty() {} }, replaceChildren() {} }, wrapEl, history });
  viewer.textMappings.set(1, {entries:[{div:{isConnected:true,firstChild:{}},start:0,end:3}]});
  viewer.textMappings.set(2, {entries:[{div:{isConnected:true,firstChild:{}},start:0,end:3}]});
  viewer.buildPlaceholders = () => { viewer.pageEls = Array.from({ length: viewer.pageCount }, pageElement); };
  viewer.setZoom = () => {};
  viewer.observe = () => {};
  return { viewer, history, wrapEl, document: context.document, window: context.window };
}
const content = text => ({ items: [{ str: text, width: text.length * 10, height: 10, transform: [10, 0, 0, 10, 0, 700] }] });
const viewport = { width: 600, height: 800, scale: 1, convertToViewportPoint: (x, y) => [x, y] };
function pdf(text) {
  return { numPages: 1, destroyed: false, destroy() { this.destroyed = true; }, getPage: async () => ({
    getViewport: () => viewport, getTextContent: async () => content(text),
    render: () => ({ promise: Promise.resolve(), cancel() {} }), getAnnotations: async () => [],
  }) };
}

test('onScroll notifies reading-position hook even when page number is unchanged', async () => {
  const calls = [];
  const { viewer, wrapEl } = await setup();
  viewer.pageCount = 3;
  viewer.pageEls = [
    { offsetTop: 0, dataset: { pageNumber: '1' } },
    { offsetTop: 900, dataset: { pageNumber: '2' } },
    { offsetTop: 1800, dataset: { pageNumber: '3' } },
  ];
  viewer.currentPage = 1;
  viewer.onScrollPosition = () => calls.push(viewer.wrapEl.scrollTop);
  wrapEl.scrollTop = 120;
  viewer.onScroll();
  assert.deepEqual(calls, [120]);
});

test('getReadingPoint maps scroll offset to PDF Y on the visible page', async () => {
  const { viewer, wrapEl } = await setup();
  viewer.zoom = 2;
  viewer.baseHeight = 792;
  viewer.pageCount = 2;
  viewer.pageEls = [
    { offsetTop: 0, dataset: { pageNumber: '1' } },
    { offsetTop: 1600, dataset: { pageNumber: '2' } },
  ];
  wrapEl.scrollTop = 0;
  const top = viewer.getReadingPoint();
  assert.equal(top.page, 1);
  assert.equal(top.pdfY, 792 - 64 / 2);
  wrapEl.scrollTop = 1600 + 100;
  const lower = viewer.getReadingPoint();
  assert.equal(lower.page, 2);
  assert.equal(lower.pdfY, 792 - (100 + 64) / 2);
});

test('restoreScrollAnchor keeps the PDF reading point when zoom changes', async () => {
  const { viewer, wrapEl } = await setup();
  viewer.zoom = 1;
  viewer.pageSizes = [{
    width: 612,
    height: 792,
    viewBox: [0, 0, 612, 792],
    rotation: 0,
    userUnit: 1,
  }];
  viewer.pageEls = [{ offsetTop: 0, offsetLeft: 0, dataset: { pageNumber: '1' } }];
  wrapEl.clientWidth = 800;
  wrapEl.scrollTop = 240;
  wrapEl.scrollLeft = 0;
  const anchor = viewer.captureScrollAnchor();
  viewer.zoom = 1.75;
  viewer.restoreScrollAnchor(anchor);
  const point = viewer.getReadingPoint();
  assert.ok(Math.abs(point.pdfY - anchor.pdfY) < 0.5);
});

test('history restores the same PDF point after layout and zoom changes', async () => {
  const { viewer, history, wrapEl } = await setup();
  viewer.zoom = 1;
  viewer.pageCount = 80;
  viewer.pageSizes = Array.from({ length: 80 }, () => ({
    width: 612,
    height: 792,
    viewBox: [0, 0, 612, 792],
    rotation: 0,
    userUnit: 1,
  }));
  const makePages = (scale) => Array.from({ length: 80 }, (_, index) => {
    const el = pageElement();
    el.dataset.pageNumber = String(index + 1);
    el.offsetTop = index * 800 * scale;
    el.offsetLeft = 0;
    el.offsetHeight = 792 * scale;
    return el;
  });
  viewer.pageEls = makePages(1);
  viewer.currentPage = 20;
  wrapEl.clientWidth = 800;
  wrapEl.scrollTop = viewer.pageEls[19].offsetTop + 300;
  const first = viewer.getState();
  history.reset(first);
  viewer.currentPage = 80;
  wrapEl.scrollTop = viewer.pageEls[79].offsetTop + 200;
  history.push(viewer.getState());

  viewer.zoom = 1.5;
  viewer.pageEls = makePages(1.5);
  viewer.currentPage = 80;
  viewer.back();

  const restored = viewer.getReadingPoint();
  assert.equal(restored.page, 20);
  assert.ok(Math.abs(restored.pdfY - first.anchor.pdfY) < 0.5);
});

test('history with legacy anchors still compares pixel positions', async () => {
  const { history } = await setup();
  history.reset({ page: 1, zoom: '100', scrollTop: 100, scrollLeft: 0, anchor: { page: 1 } });
  history.push({ page: 1, zoom: '100', scrollTop: 102, scrollLeft: 0, anchor: { page: 1 } });
  assert.equal(history.stack.length, 1);
});

test('latest open wins when an earlier loading task finishes late', async () => {
  const a = deferred(), b = deferred();
  let destroyed = 0, call = 0;
  const tasks = [], progressA = [], progressB = [];
  const { viewer } = await setup(() => {
    const task = { promise: (++call === 1 ? a : b).promise, destroy() { destroyed++; } };
    tasks.push(task); return task;
  });
  const openingA = viewer.open({ name: 'A' }, { onProgress: event => progressA.push(event) });
  const openingB = viewer.open({ name: 'B' }, { onProgress: event => progressB.push(event) });
  tasks[0].onProgress({ loaded: 90, total: 100 });
  tasks[1].onProgress({ loaded: 25, total: 100 });
  assert.equal(progressA.length, 0);
  assert.equal(progressB[0].loaded, 25);
  b.resolve(pdf('B')); await openingB; await viewer.indexPromise;
  tasks[1].onProgress({ loaded: 100, total: 100 });
  assert.equal(progressB.length, 2);
  assert.equal(progressB.at(-1).phase, 'prepare');
  a.resolve(pdf('A')); assert.equal(await openingA, null);
  assert.equal(viewer.name, 'B'); assert.equal(viewer.pageTexts[0].text, 'B');
  assert.equal(destroyed, 1);
});

test('stale index cannot write text into the next document', async () => {
  const { viewer } = await setup();
  const waiting = deferred();
  viewer.pdf = { numPages: 2, destroy() {}, getPage: async () => ({ getTextContent: () => waiting.promise }) };
  const indexing = viewer.indexText(); await Promise.resolve();
  viewer.close(); viewer.pdf = pdf('B');
  await viewer.indexText(); waiting.resolve(content('A')); await indexing;
  assert.equal(viewer.pageTexts[0].text, 'B');
  assert.equal(viewer.textMappings.has(1), false);
});

test('close resets document state and releases loading resources', async () => {
  const { viewer, wrapEl } = await setup();
  let destroyed = 0, cancelled = 0;
  viewer.loadingTask = { destroy() { destroyed++; } };
  viewer.tasks.set(1, { cancel() { cancelled++; } });
  viewer.textLayers.set(1, { cancel() { cancelled++; } });
  viewer.currentPage = 50; viewer.pageCount = 100; viewer.name = 'old'; wrapEl.scrollTop = 500;
  viewer.close(); await Promise.resolve();
  assert.equal(destroyed, 1); assert.equal(cancelled, 2);
  assert.equal(viewer.currentPage, 1); assert.equal(viewer.pageCount, 0);
  assert.equal(viewer.name, ''); assert.equal(wrapEl.scrollTop, 0);
});

test('old render waiting for a page never starts drawing after close', async () => {
  const { viewer } = await setup();
  const waiting = deferred(); let rendered = false;
  viewer.pdf = { getPage: () => waiting.promise, destroy() {} };
  viewer.pageEls = [pageElement()];
  const rendering = viewer.renderPage(1); await Promise.resolve();
  viewer.close(); waiting.resolve({ render() { rendered = true; } });
  await rendering; assert.equal(rendered, false);
});

test('clearing or changing hits removes highlights from previous pages', async () => {
  const { viewer } = await setup();
  viewer.pdf = pdf('ABC'); viewer.pageEls = [pageElement(), pageElement()];
  viewer.jumpToHit = async () => {};
  await viewer.showHits([{ pageNumber: 1, offset: 0, length: 1 }], 'A');
  assert.equal(viewer.pageEls[0].querySelector('.hlLayer').children.length, 1);
  await viewer.showHits([{ pageNumber: 2, offset: 1, length: 1 }], 'B');
  assert.equal(viewer.pageEls[0].querySelector('.hlLayer').children.length, 0);
  await viewer.showHits([], '');
  assert.equal(viewer.pageEls[1].querySelector('.hlLayer').children.length, 0);
});

test('late highlight painting cannot resurrect a cleared query', async () => {
  const { viewer } = await setup(); const waiting = deferred();
  viewer.pdf = { getPage: () => waiting.promise }; viewer.pageEls = [pageElement()];
  viewer.jumpToHit = async () => {};
  const old = viewer.showHits([{ pageNumber: 1, offset: 0, length: 1 }], 'A');
  await viewer.showHits([], ''); waiting.resolve({ getViewport: () => viewport }); await old;
  assert.equal(viewer.pageEls[0].querySelector('.hlLayer').children.length, 0);
});

test('search jump positions the match and history restores reading position', async () => {
  const { viewer, history, wrapEl } = await setup();
  viewer.pdf = pdf('ABC'); viewer.pageCount = 1; viewer.pageEls = [pageElement()];
  wrapEl.scrollTop = 20; history.reset(viewer.getState());
  await viewer.showHits([{ pageNumber: 1, offset: 1, length: 1 }], 'B');
  assert.equal(wrapEl.scrollTop, 736);
  viewer.back(); assert.equal(wrapEl.scrollTop, 20);
  viewer.forward(); assert.equal(wrapEl.scrollTop, 736);
});

test('obsolete load failure does not close the new document', async () => {
  const a = deferred(); let call = 0;
  const { viewer } = await setup(() => ({ promise: ++call === 1 ? a.promise : Promise.resolve(pdf('B')), destroy() {} }));
  const old = viewer.open({ name: 'A' }); await viewer.open({ name: 'B' });
  a.reject(new Error('cancelled old load')); assert.equal(await old, null);
  assert.equal(viewer.name, 'B');
});

test('page navigation records the destination before immediate back/forward', async () => {
  const { viewer, history, wrapEl } = await setup();
  viewer.pageCount = 2;
  viewer.pageEls = [pageElement(), pageElement()];
  viewer.pageEls[1].offsetTop = 1000;
  wrapEl.scrollTop = 120;
  history.reset(viewer.getState());
  const scrollTo = wrapEl.scrollTo.bind(wrapEl);
  wrapEl.scrollTo = position => {
    // Browsers do not update scrollTop to the destination synchronously for smooth scrolling.
    if (position.behavior !== 'smooth') scrollTo(position);
  };
  viewer.goToPage(2, { push: true });
  assert.equal(history.current().scrollTop, 984);
  viewer.back(); assert.equal(wrapEl.scrollTop, 120);
  viewer.forward(); assert.equal(wrapEl.scrollTop, 984);
  assert.equal(viewer.currentPage, 2);
});

test('a late link destination cannot override a newer page navigation', async () => {
  const { viewer } = await setup();
  const waiting = deferred();
  viewer.pdf = { getDestination: () => waiting.promise };
  viewer.pageCount = 3; viewer.pageEls = [pageElement(), pageElement(), pageElement()];
  const old = viewer.goToDest('old-link', true);
  viewer.goToPage(3, { push: true });
  waiting.resolve([0]); await old;
  assert.equal(viewer.currentPage, 3);
});

test('back navigation cancels a pending search jump', async () => {
  const { viewer, history, wrapEl } = await setup();
  viewer.pdf = pdf('A'); viewer.pageCount = 2; viewer.pageEls = [pageElement(), pageElement()];
  wrapEl.scrollTop = 20; history.reset(viewer.getState());
  viewer.pageEls[1].offsetTop = 1000;
  viewer.goToPage(2, { push: true, instant: true });
  viewer.hits = [{ pageNumber: 1, offset: 0, length: 1 }];
  const waiting = deferred(); viewer.renderPage = () => waiting.promise;
  const jumping = viewer.jumpToHit(0, { push: true });
  viewer.back(); waiting.resolve(); await jumping;
  assert.equal(wrapEl.scrollTop, 20);
  assert.equal(history.index, 0);
});


test('page cache evicts offscreen canvases and retains visible pages', async () => {
  const { viewer, wrapEl } = await setup();
  viewer.pageEls = Array.from({ length: 12 }, (_, i) => {
    const el = pageElement(); el.offsetTop = i * 900; el.offsetHeight = 800;
    el.querySelector('canvas').width = 600; el.querySelector('canvas').height = 800;
    el.dataset.renderedZoom = '1.500'; return el;
  });
  let cleaned = 0;
  for (let i = 1; i <= 12; i++) {
    viewer.renderedPages.set(i, { cleanup() { cleaned++; } });
    viewer.textMappings.set(i, { entries: [] });
  }
  const evicted = viewer.pageEls[0].querySelector("canvas");
  wrapEl.scrollTop = 10 * 900;
  viewer.trimCache();
  assert.equal(viewer.renderedPages.size, 8);
  assert.equal(cleaned, 4);
  assert.equal(evicted.width, 0);
  assert.equal(viewer.pageEls[0].querySelector('canvas'), undefined);
  assert.equal(viewer.renderedPages.has(11), true);
  assert.equal(viewer.textMappings.has(1), false);
});

test('index exposes early page results while a later page is still pending', async () => {
  const { viewer } = await setup();
  const slow = deferred(), indexed = deferred();
  viewer.pdf = { numPages: 2, getPage: async n => ({ getTextContent: () => n === 1 ? Promise.resolve(content('early')) : slow.promise }) };
  viewer.onIndex = () => { if (viewer.indexedPages === 1) indexed.resolve(); };
  const job = viewer.indexText();
  await indexed.promise;
  assert.equal(viewer.pageTexts[0].text, 'early');
  assert.equal(viewer.indexedPages, 1);
  slow.resolve(content('late')); await job;
  assert.equal(viewer.indexedPages, 2);
});

test('highlight refresh without jump does not cancel an in-flight search jump', async () => {
  const { viewer, wrapEl } = await setup();
  viewer.pdf = pdf('ABC'); viewer.pageCount = 1; viewer.pageEls = [pageElement()];
  wrapEl.scrollTop = 20;
  viewer.hits = [{ pageNumber: 1, offset: 1, length: 1 }];
  viewer.query = 'B';
  viewer.hitGeneration = 3;
  const waiting = deferred();
  viewer.renderPage = () => waiting.promise;
  const jumping = viewer.jumpToHit(0, { push: true });
  await viewer.showHits(
    [{ pageNumber: 1, offset: 1, length: 1 }, { pageNumber: 1, offset: 2, length: 1 }],
    'B',
    0,
    { jump: false },
  );
  assert.equal(viewer.hitGeneration, 3);
  waiting.resolve();
  await jumping;
  assert.equal(wrapEl.scrollTop, 736);
});

test('highlight refresh without jump does not cancel an outline destination', async () => {
  const { viewer } = await setup();
  const waiting = deferred();
  const page = await pdf('A').getPage(1);
  viewer.pdf = { getDestination: () => waiting.promise, getPage: async () => page };
  viewer.pageCount = 3;
  viewer.pageEls = [pageElement(), pageElement(), pageElement()];
  const dest = viewer.goToDest('outline', true);
  await viewer.showHits([{ pageNumber: 1, offset: 0, length: 1 }], 'A', 0, { jump: false });
  waiting.resolve([2]);
  await dest;
  assert.equal(viewer.currentPage, 3);
});

test('outline XYZ destination scrolls to the requested position', async () => {
  const { viewer, wrapEl } = await setup();
  viewer.pageCount = 1;
  viewer.zoom = 1;
  viewer.pageSizes = [{ width: 600, height: 800 }];
  viewer.pageEls = [pageElement()];
  wrapEl.scrollTop = 0;
  viewer.pdf = {
    getDestination: async () => [0, 'XYZ', 100, 500, null],
    getPage: async () => ({
      getViewport: () => ({
        convertToViewportPoint: (x, y) => [x, 800 - y],
      }),
      cleanup() {},
    }),
  };
  await viewer.goToDest('chapter', true);
  assert.equal(wrapEl.scrollTop, 336);
  assert.equal(wrapEl.scrollLeft, 68);
});

test('XYZ zoom records pre-destination state before changing scale', async () => {
  const { viewer, history, wrapEl } = await setup();
  viewer.pageCount = 1;
  viewer.zoom = 1;
  viewer.zoomMode = '100';
  viewer.pageSizes = [{ width: 600, height: 800 }];
  viewer.pageEls = [pageElement()];
  wrapEl.scrollTop = 42;
  wrapEl.scrollLeft = 7;
  history.reset(viewer.getState());
  viewer.pdf = {
    getDestination: async () => [0, 'XYZ', null, null, 2],
    getPage: async () => ({
      getViewport: () => ({ convertToViewportPoint: () => [0, 0] }),
      cleanup() {},
    }),
  };
  viewer.setZoom = (mode) => {
    viewer.zoomMode = mode;
    viewer.zoom = Number(mode) / 100;
  };
  await viewer.goToDest('zoomed', true);
  assert.equal(history.index, 1);
  assert.equal(history.stack[0].scrollTop, 42);
  assert.equal(history.stack[0].scrollLeft, 7);
  assert.equal(history.stack[0].zoom, '100');
});

test('open prefetches remaining page sizes after first-page layout', async () => {
  let layoutPageCalls = 0;
  const { viewer } = await setup(() => ({
    promise: Promise.resolve({
      numPages: 4,
      destroy() {},
      getPage: async (n) => {
        if (n > 1) layoutPageCalls += 1;
        if (n > 1) await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          getViewport: () => ({ width: 500 + n * 10, height: 700 }),
          getTextContent: async () => ({ items: [{ str: 'x', width: 1, height: 10, transform: [10, 0, 0, 10, 0, 0] }] }),
          cleanup() {},
        };
      },
    }),
    destroy() {},
  }));
  const opened = await viewer.open({ name: 'multi' });
  assert.ok(opened);
  assert.equal(viewer.pageSizes.length, 4);
  assert.equal(viewer.pageSizes[0].width, 510);
  assert.equal(viewer.pageSizes[3], undefined);
  assert.ok(layoutPageCalls < 3);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(layoutPageCalls >= 3);
  assert.equal(viewer.pageSizes[3].width, 540);
});

test('setPageSize keeps scroll anchored when a page above the viewport grows', async () => {
  const { viewer, wrapEl } = await setup();
  viewer.zoom = 1;
  viewer.pageSizes = [{ width: 600, height: 400 }, { width: 600, height: 400 }];
  const second = pageElement();
  // Mirror normal flow: resizing the first placeholder moves the next one.
  Object.defineProperty(second, 'offsetTop', { get: () => viewer.pageSizes[0].height });
  second.offsetHeight = 400;
  viewer.pageEls = [pageElement(), second];
  wrapEl.scrollTop = 500;
  viewer.setPageSize(0, { width: 600, height: 700 });
  assert.equal(wrapEl.scrollTop, 800);
});

test('setPageSize does not shift scroll when the resized page is below the viewport', async () => {
  const { viewer, wrapEl } = await setup();
  viewer.zoom = 1;
  const second = pageElement();
  second.offsetTop = 400;
  second.offsetHeight = 400;
  viewer.pageEls = [pageElement(), second];
  wrapEl.scrollTop = 50;
  viewer.setPageSize(1, { width: 600, height: 900 });
  assert.equal(wrapEl.scrollTop, 50);
});

test('each page placeholder uses its own viewport size', async () => {
  const { viewer, document } = await setup();
  viewer.pageCount = 3;
  viewer.pageSizes = [{ width: 400, height: 600 }, { width: 800, height: 400 }];
  document.createDocumentFragment = () => ({ appendChild() {} });
  document.createElement = tag => {
    assert.equal(tag, 'div', 'canvas allocated before rendering');
    return { dataset: {}, style: { setProperty(key, value) { this[key] = value; } } };
  };
  Object.getPrototypeOf(viewer).buildPlaceholders.call(viewer);
  assert.equal(viewer.pageEls.length, 3);
  assert.equal(viewer.pageEls[2].innerHTML, undefined);
  assert.equal(viewer.pageEls[0].style['--pdf-width'], '400px');
  assert.equal(viewer.pageEls[0].style['--pdf-height'], '600px');
  assert.equal(viewer.pageEls[1].style['--pdf-width'], '800px');
  assert.equal(viewer.pageEls[1].style['--pdf-height'], '400px');
});

test('getDocument receives the ICC profile URL with other pdf.js asset URLs', async () => {
  let options;
  const { viewer } = await setup(src => {
    options = src;
    return { promise: Promise.resolve(pdf('A')), destroy() {} };
  });
  await viewer.open({ url: 'file.pdf', name: 'A' });
  assert.match(options.cMapUrl, /cmaps\/$/);
  assert.match(options.standardFontDataUrl, /standard_fonts\/$/);
  assert.match(options.wasmUrl, /wasm\/$/);
  assert.match(options.iccUrl, /iccs\/$/);
});

test('link annotations render without convertToViewportRectangle', async () => {
  const { viewer } = await setup();
  const linkLayer = layer();
  const page = {
    getAnnotations: async () => [{
      subtype: 'Link',
      rect: [72, 720, 200, 740],
      dest: [0, { name: 'XYZ' }, 0, 700],
    }],
  };
  await viewer.renderLinks(page, viewport, linkLayer);
  assert.equal(linkLayer.children.length, 1);
  assert.match(linkLayer.children[0].style.left, /^\d/);
});

test('link annotations execute only supported named page actions', async () => {
  const { viewer } = await setup();
  viewer.pageCount = 4;
  viewer.currentPage = 2;
  const calls = [];
  viewer.goToPage = (page, options) => calls.push([page, options]);
  const linkLayer = layer();
  const page = {
    getAnnotations: async () => [
      { subtype: 'Link', rect: [0, 0, 10, 10], action: 'NextPage' },
      { subtype: 'Link', rect: [0, 0, 10, 10], action: 'JavaScript' },
    ],
  };
  await viewer.renderLinks(page, viewport, linkLayer);
  linkLayer.children[0].listeners.click({ preventDefault() {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 3);
  assert.equal(calls[0][1].push, true);
  assert.equal(calls[0][1].instant, true);
  assert.equal(typeof linkLayer.children[1].listeners.click, 'function');
  linkLayer.children[1].listeners.click({ preventDefault() {} });
  assert.equal(calls.length, 1);
});

test('zoom invalidates geometry and hides stale text even on offscreen pages', async () => {
  const { viewer } = await setup();
  viewer.pageEls = [pageElement(), pageElement()];
  let hidden = 0;
  for (let n = 1; n <= 2; n++) {
    viewer.textLayers.set(n, { hide() { hidden++; }, cancel() {} });
    viewer.pageEls[n - 1].querySelector('.hlLayer').children.push({});
    viewer.pageEls[n - 1].dataset.renderedZoom = '1.000';
  }
  viewer.renderVisible = async () => {};
  Object.getPrototypeOf(viewer).setZoom.call(viewer, '200', { silent: true });
  assert.equal(hidden, 2);
  assert.equal(viewer.textMappings.size, 0);
  for (const el of viewer.pageEls) {
    assert.equal(el.querySelector('.hlLayer').children.length, 0);
    assert.equal(el.dataset.renderedZoom, undefined);
  }
});

function manyPages(count) {
  return Array.from({ length: count }, (_, i) => {
    const el = pageElement();
    el.dataset.pageNumber = String(i + 1);
    el.offsetTop = i * 900;
    el.offsetHeight = 800;
    return el;
  });
}

function surfHits(count, startPage = 1) {
  return Array.from({ length: count }, (_, i) => ({
    pageNumber: startPage + i,
    offset: 0,
    length: 3,
  }));
}

function trackRenders(viewer) {
  const rendered = [];
  viewer.renderPage = async (n) => {
    rendered.push(n);
    const el = viewer.pageEls[n - 1];
    el.dataset.renderedZoom = viewer.zoom.toFixed(3);
    const canvas = el.querySelector('canvas');
    canvas.width = 600;
    canvas.height = 800;
    viewer.renderedPages.set(n, { cleanup() {} });
    viewer.textLayers.set(n, { cancel() {} });
    await viewer.paintHighlights(n);
  };
  return rendered;
}

test('showHits with 445 hits does not render every hit page', async () => {
  const { viewer } = await setup();
  viewer.pdf = pdf('surf');
  viewer.pageCount = 720;
  viewer.pageEls = manyPages(720);
  const rendered = trackRenders(viewer);
  const hits = surfHits(445, 10);
  const t0 = Date.now();
  await viewer.showHits(hits, 'surf');
  const ms = Date.now() - t0;
  assert.ok(rendered.length <= 3, `renderPage called ${rendered.length} times: ${rendered}`);
  assert.deepEqual([...new Set(rendered)], [10]);
  assert.ok(ms < 200, `showHits took ${ms}ms`);
  assert.ok(viewer.renderedPages.size <= viewer.maxCachedPages);
  assert.equal(viewer.renderJobs.size, 0);
  const canvases = viewer.pageEls.filter((el) => el.querySelector('canvas').width > 0).length;
  assert.ok(canvases <= viewer.maxCachedPages);
  assert.ok(canvases < 20);
});

test('index refresh does not render newly found hit pages', async () => {
  const { viewer } = await setup();
  viewer.pdf = pdf('surf');
  viewer.pageCount = 720;
  viewer.pageEls = manyPages(720);
  const rendered = trackRenders(viewer);
  await viewer.showHits(surfHits(10, 1), 'surf');
  rendered.length = 0;
  await viewer.showHits(surfHits(445, 1), 'surf', 0, { jump: false });
  assert.equal(rendered.length, 0);
  assert.equal(viewer.hits.length, 445);
});

test('clearing search does not call renderPage', async () => {
  const { viewer } = await setup();
  viewer.pdf = pdf('surf');
  viewer.pageCount = 720;
  viewer.pageEls = manyPages(720);
  const rendered = trackRenders(viewer);
  await viewer.showHits(surfHits(445, 5), 'surf');
  const before = rendered.length;
  await viewer.showHits([], '');
  assert.equal(rendered.length, before);
  viewer.clearHits();
  assert.equal(rendered.length, before);
});

test('four typing clears do not start page renders', async () => {
  const { viewer } = await setup();
  viewer.pdf = pdf('surf');
  viewer.pageCount = 720;
  viewer.pageEls = manyPages(720);
  const rendered = trackRenders(viewer);
  for (let i = 0; i < 4; i++) viewer.clearHits();
  assert.equal(rendered.length, 0);
  await viewer.showHits(surfHits(445, 1), 'surf');
  assert.ok(rendered.length <= 3);
  assert.deepEqual([...new Set(rendered)], [1]);
});

test('next-result only renders the new target page', async () => {
  const { viewer } = await setup();
  viewer.pdf = pdf('surf');
  viewer.pageCount = 720;
  viewer.pageEls = manyPages(720);
  const rendered = trackRenders(viewer);
  const hits = [{ pageNumber: 1, offset: 0, length: 3 }, { pageNumber: 80, offset: 0, length: 3 }, ...surfHits(443, 81)];
  await viewer.showHits(hits, 'surf');
  rendered.length = 0;
  await viewer.jumpToHit(1, { push: true });
  assert.deepEqual(rendered, [80]);
});

test('rendering a hit page after search paints highlights on demand', async () => {
  const { viewer } = await setup();
  viewer.pdf = pdf('ABC');
  viewer.pageCount = 120;
  viewer.pageEls = manyPages(120);
  viewer.jumpToHit = async () => {};
  const hits = surfHits(80, 20);
  await viewer.showHits(hits, 'ABC');
  assert.equal(viewer.pageEls[49].querySelector('.hlLayer').children.length, 0);
  viewer.pageEls[49].dataset.renderedZoom = '';
  await Object.getPrototypeOf(viewer).renderPage.call(viewer, 50);
  assert.ok(viewer.pageEls[49].querySelector('.hlLayer').children.length >= 1);
});

test('showHits and jumpToHit do not batch over all hit pages', async () => {
  const source = await readFile(new URL('../web/js/viewer.js', import.meta.url), 'utf8');
  const showHits = source.slice(source.indexOf('async showHits'), source.indexOf('async jumpToHit'));
  const jumpToHit = source.slice(source.indexOf('async jumpToHit'));
  assert.equal(/this\.hits\.map/.test(showHits), false);
  assert.equal(/Promise\.all/.test(showHits), false);
  assert.equal(/this\.hits\.map/.test(jumpToHit), false);
  assert.equal(/Promise\.all/.test(jumpToHit), false);
});


test('zoom redraw keeps the old bitmap until the new render completes', async () => {
  const { viewer } = await setup();
  const rendered = deferred();
  const started = deferred();
  const page = {
    getViewport: () => viewport,
    render() { started.resolve(); return { promise: rendered.promise, cancel() {} }; },
    getTextContent: async () => content('ABC'),
    getAnnotations: async () => [],
  };
  viewer.pdf = { getPage: async () => page };
  viewer.pageEls = [pageElement()];
  const original = viewer.pageEls[0].querySelector('canvas');
  original.width = 600;
  original.height = 800;
  const job = viewer.renderPage(1, true);
  await started.promise;
  assert.equal(viewer.pageEls[0].querySelector('canvas'), original);
  assert.equal(original.width, 600);
  assert.equal(original.height, 800);
  rendered.resolve();
  await job;
  assert.notEqual(viewer.pageEls[0].querySelector('canvas'), original);
});

test('bumpZoom FLIP animates visible pages and preserves its return value', async () => {
  const { viewer, wrapEl } = await setup();
  let size = 100;
  let cancelled = 0;
  let frames;
  const page = {
    getBoundingClientRect() { return { left: size === 100 ? 10 : 30, top: size === 100 ? 20 : 40, right: (size === 100 ? 10 : 30) + size, bottom: (size === 100 ? 20 : 40) + size * 2, width: size, height: size * 2 }; },
    animate(keyframes, options) {
      frames = { keyframes, options };
      return { finished: Promise.resolve(), cancel() { cancelled += 1; } };
    },
  };
  viewer.pdf = {};
  viewer.zoom = 1;
  viewer.pageEls = [page];
  wrapEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600 });
  viewer.setZoom = () => { size = 200; viewer.zoom = 1.1; };

  assert.equal(viewer.bumpZoom(1), '125');
  assert.equal(frames.options.duration, 170);
  assert.equal(frames.keyframes[0].transform, 'translate(-20px, -20px) scale(0.5, 0.5)');
  assert.equal(frames.keyframes[1].transform, 'none');
  viewer.setZoom('125');
  viewer.cancelZoomAnimations();
  assert.equal(cancelled, 1);
});

test('mouse wheel uses preset steps, not a relative 10% of current zoom', async () => {
  const { viewer, wrapEl } = await setup();
  viewer.pdf = {};
  viewer.pagesEl = { style: {} };
  viewer.pageEls = [pageElement()];
  wrapEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
  viewer.zoom = 1.5;
  viewer.zoomMode = '150';
  viewer.pinchZoom({ deltaY: -100, deltaMode: 0, clientX: 100, clientY: 100 });
  assert.equal(viewer.pinch.target, 1.75, '150% notch in should match toolbar + to 175%');
  viewer.pinch = null;
  viewer.zoom = 3;
  viewer.zoomMode = '300';
  viewer.pinchZoom({ deltaY: -100, deltaMode: 0, clientX: 100, clientY: 100 });
  assert.equal(viewer.pinch.target, 3.25, '300% notch in should add 25pp, not 30 relative');
  viewer.pinch = null;
  viewer.zoom = 1.5;
  viewer.pinchZoom({ deltaY: 120, deltaMode: 0, clientX: 100, clientY: 100 });
  assert.equal(viewer.pinch.target, 1.25, 'one notch out from 150% should land on 125%');
  viewer.pinch = null;
  viewer.zoom = 1.5;
  viewer.pinchZoom({ deltaY: -1, deltaMode: 0, clientX: 100, clientY: 100 });
  assert.ok(Math.abs(viewer.pinch.target - 1.5 * Math.exp(0.01)) < 1e-9);
});

test('native gesture scale uses the exact incremental multiplier and clamps bounds', async () => {
  const { viewer, wrapEl } = await setup();
  viewer.pdf = {};
  viewer.pagesEl = { style: {} };
  viewer.pageEls = [pageElement()];
  wrapEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
  viewer.zoom = 1;
  viewer.pinchZoom({ scaleFactor: 0.9, clientX: 100, clientY: 100 });
  assert.equal(viewer.pinch.target, 0.9);
  viewer.pinchZoom({ scaleFactor: 1.389, clientX: 100, clientY: 100 });
  assert.ok(Math.abs(viewer.pinch.target - 1.2501) < 1e-9);
  viewer.pinchZoom({ scaleFactor: 10, clientX: 100, clientY: 100 });
  assert.equal(viewer.pinch.target, 5);
  viewer.pinchZoom({ scaleFactor: 0.01, clientX: 100, clientY: 100 });
  assert.equal(viewer.pinch.target, 0.25);
});

test('finishPinch calls onPinchCommit', async () => {
  const commits = [];
  const { viewer, wrapEl } = await setup();
  viewer.onPinchCommit = () => commits.push(1);
  viewer.pdf = {};
  viewer.pagesEl = { style: {} };
  const page = pageElement();
  viewer.pageEls = [page];
  viewer.zoom = 1;
  viewer.zoomMode = '100';
  wrapEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
  viewer.pinchZoom({ deltaY: -50, deltaMode: 0, clientX: 100, clientY: 100 });
  Object.getPrototypeOf(viewer).finishPinch.call(viewer);
  assert.equal(commits.length, 1);
});

test('page-width zoom follows viewer-wrap client width', async () => {
  const { viewer, wrapEl } = await setup();
  viewer.pdf = {};
  viewer.pageSizes = [{ width: 600, height: 800 }];
  viewer.currentPage = 1;
  wrapEl.clientWidth = 1000;
  viewer.setZoom = (mode) => {
    viewer.zoomMode = mode;
    viewer.zoom = viewer.computeZoom();
  };
  viewer.setZoom('page-width', { silent: true });
  assert.ok(Math.abs(viewer.zoom - (1000 - 48) / 600) < 0.001);
  wrapEl.clientWidth = 700;
  viewer.setZoom('page-width', { silent: true });
  assert.ok(Math.abs(viewer.zoom - (700 - 48) / 600) < 0.001);
});

test('a new viewer starts in page-fit so the first layout is not 150%', async () => {
  const { viewer } = await setup();
  assert.equal(viewer.zoomMode, 'page-fit');
});

test('page images use an isolated bounded canvas and release it after encoding', async () => {
  const { viewer, document } = await setup();
  const canvas = { width: 0, height: 0, getContext() { return {}; }, toDataURL(type) { assert.equal(type, 'image/jpeg'); return 'data:image/jpeg;base64,test'; } };
  document.createElement = () => canvas;
  let scale;
  viewer.pageCount = 1;
  viewer.pdf = { getPage: async () => ({
    getViewport({ scale: s }) { scale = s; return { width: 2000 * s, height: 3000 * s }; },
    render() { assert.ok(canvas.height <= 1400); return { promise: Promise.resolve(), cancel() {} }; },
  }) };
  const result = await viewer.getPageImage(1);
  assert.equal(result, 'data:image/jpeg;base64,test');
  assert.ok(scale < 1);
  assert.equal(canvas.width, 0);
  assert.equal(canvas.height, 0);
});

test('cancelling image rendering cancels the PDF task and clears the canvas', async () => {
  const { viewer, document } = await setup();
  const controller = new AbortController();
  const pending = deferred();
  const canvas = { width: 0, height: 0, getContext() { return {}; } };
  document.createElement = () => canvas;
  let cancelled = false;
  viewer.pageCount = 1;
  viewer.pdf = { getPage: async () => ({ getViewport: () => ({ width: 600, height: 800 }),
    render() { return { promise: pending.promise, cancel() { cancelled = true; pending.reject(new Error('render cancelled')); } }; } }) };
  const image = viewer.getPageImage(1, controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(image, /cancelled/);
  assert.equal(cancelled, true);
  assert.equal(canvas.width, 0);
});


test('rapid zoom defers scroll and observer raster work until the final scale', async () => {
  const { viewer } = await setup();
  viewer.pdf = pdf('ABC');
  viewer.pageEls = manyPages(779);
  viewer.captureScrollAnchor = () => null;
  viewer.notify = () => {};
  let renders = 0, cancels = 0;
  viewer.tasks.set(1, { cancel() { cancels++; } });
  const original = viewer.pdf.getPage;
  viewer.pdf.getPage = (...args) => { renders++; return original(...args); };
  const setZoom = Object.getPrototypeOf(viewer).setZoom.bind(viewer);
  for (const scale of ['125', '150', '175', '150']) {
    setZoom(scale);
    await viewer.renderPage(1); // IntersectionObserver bypassed the old timer.
    await viewer.renderVisible(); // Scroll callbacks bypassed it too.
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(renders, 0);
  assert.equal(cancels, 4);
  await new Promise(resolve => setTimeout(resolve, 210));
  assert.ok(renders > 0);
  assert.equal(viewer.zoom, 1.5);
  assert.equal(viewer.pageEls[0].dataset.renderedZoom, '1.500');
});

test('visible render scan finishes layout reads before any layer mutation', async () => {
  const { viewer } = await setup();
  let started = false, reads = 0;
  viewer.pageEls = manyPages(779);
  for (const el of viewer.pageEls) {
    const top = el.offsetTop;
    Object.defineProperty(el, 'offsetTop', { get() {
      assert.equal(started, false, 'layout read after render mutation');
      reads++;
      return top;
    } });
  }
  viewer.renderPage = async () => { started = true; };
  await viewer.renderVisible();
  assert.ok(reads > 0 && reads < 20, `read ${reads} page positions`);
  assert.equal(started, true);
});

test('zoom animation reads all destination rectangles before starting animations', async () => {
  const { viewer } = await setup();
  let started = false;
  const previous = new Map();
  viewer.pageEls = Array.from({length: 3}, () => {
    const rect = {left: 0, top: 0, width: 100, height: 200};
    const page = {
      getBoundingClientRect() { assert.equal(started, false); return rect; },
      animate() { started = true; return {finished: Promise.resolve()}; },
    };
    previous.set(page, rect);
    return page;
  });
  viewer.animateZoomRects(previous);
  assert.equal(viewer.zoomAnimations.size, 3);
});

test('reading and scrolling near the end of a mixed-size document avoid a full scan', async () => {
  const { viewer, wrapEl } = await setup();
  viewer.pageCount = 8000;
  let top = 16, reads = 0;
  viewer.pageEls = manyPages(viewer.pageCount);
  for (const [index, el] of viewer.pageEls.entries()) {
    const y = top;
    Object.defineProperty(el, 'offsetTop', { get() { reads++; return y; } });
    el.offsetHeight = index % 2 ? 700 : 550;
    top += el.offsetHeight + 12;
  }
  wrapEl.scrollTop = viewer.pageEls[7890].offsetTop - 64;
  assert.equal(viewer.getReadingPoint().page, 7891);
  wrapEl.scrollTop--;
  assert.equal(viewer.getReadingPoint().page, 7890);
  viewer.onScroll();
  clearTimeout(viewer.scrollTimer);
  assert.equal(viewer.currentPage, 7891);
  const pages = [];
  viewer.renderPage = n => pages.push(n);
  await viewer.renderVisible();
  assert.deepEqual(pages, [7889, 7890, 7891, 7892]);
  assert.ok(reads < 100, `read ${reads} page positions`);
});

test('size prefetch skips layout reads and preserves a matching rendered page', async () => {
  const { viewer } = await setup();
  viewer.zoom = 1.25;
  const el = pageElement();
  el.dataset.renderedZoom = '1.250';
  Object.defineProperty(el, 'offsetHeight', { get() { throw Error('forced layout'); } });
  viewer.pageEls = [el];
  const size = { width: 612, height: 792, viewBox: [0, 0, 612, 792] };
  viewer.setPageSize(0, size);
  assert.equal(viewer.pageSizes[0], size);
  assert.equal(el.dataset.renderedZoom, '1.250');
});

test('raster rendering lets the PDF.js text layer handle extraction', async () => {
  const { viewer } = await setup();
  const page = await pdf('ABC').getPage(1);
  page.getTextContent = () => { throw Error('redundant extraction'); };
  viewer.pdf = { getPage: async () => page };
  viewer.pageEls = [pageElement()];
  await viewer.renderPage(1);
  assert.equal(viewer.textMappings.get(1).entries[0].end, 3);
});

test('cached hit navigation reuses measured boxes for unsorted citations and releases them on clear', async () => {
  const { viewer } = await setup();
  viewer.pdf = pdf('ABC');
  viewer.pageCount = 2;
  viewer.pageEls = manyPages(2);
  let reads = 0;
  for (let i = 1; i <= 2; i++) {
    viewer.pageEls[i - 1].dataset.renderedZoom = '1.000';
    viewer.renderedPages.set(i, {});
    const layer = viewer.pageEls[i - 1].querySelector('.hlLayer');
    layer.getBoundingClientRect = () => { reads++; return {top: 0, left: 0}; };
  }
  await viewer.showHits([2, 1, 2].map((pageNumber, offset) => ({pageNumber, offset, length: 1})), 'A');
  const boxes = viewer.pageEls[1].querySelector('.hlLayer').children;
  const measured = reads;
  assert.equal(boxes[0].className, 'hl current');
  await viewer.jumpToHit(1);
  assert.equal(boxes[0].className, 'hl');
  await viewer.jumpToHit(2);
  assert.equal(boxes[1].className, 'hl current');
  assert.equal(reads, measured);
  viewer.clearHits();
  assert.equal(viewer.highlightedPages.size, 0);
  assert.equal(viewer.pageEls[1].querySelector('.hlLayer').children.length, 0);
});

test('a cancelled first render cannot strand its canvas outside the cache', async () => {
  const { viewer } = await setup();
  const pending = deferred(), started = deferred();
  const page = await pdf('ABC').getPage(1);
  page.getAnnotations = () => { started.resolve(); return pending.promise; };
  viewer.pdf = { getPage: async () => page };
  viewer.pageEls = manyPages(2);
  viewer.maxCachedPages = 1;
  const first = viewer.renderPage(2);
  await started.promise;
  viewer.zoomPending = true;
  pending.resolve([]);
  await first;
  viewer.zoomPending = false;
  await viewer.renderPage(1);
  assert.equal(viewer.textLayers.has(2), false);
  assert.equal(viewer.textMappings.has(2), false);
  assert.equal(viewer.pageEls[1].querySelector('canvas')?.width || 0, 0);
});

test('reapplying the same fit after layout leaves rendered pages intact unless DPR changes', async () => {
  const { viewer, wrapEl, window } = await setup();
  viewer.pdf = pdf('ABC');
  viewer.pageEls = manyPages(1);
  viewer.pageSizes = [viewport];
  wrapEl.clientWidth = 850;
  const fit = () => Object.getPrototypeOf(viewer).setZoom.call(viewer, 'page-fit', {silent: true});
  fit();
  await viewer.renderVisible();
  const first = viewer.pageEls[0].querySelector('canvas');
  fit();
  await viewer.renderVisible();
  assert.ok(first === viewer.pageEls[0].querySelector('canvas'));
  window.devicePixelRatio = 2;
  fit();
  await viewer.renderVisible();
  assert.ok(first !== viewer.pageEls[0].querySelector('canvas'));
});

test('fast scrolling cancels obsolete prefetch but never a pending search target', async () => {
  const { viewer } = await setup();
  viewer.pageEls = manyPages(3);
  const pending = [deferred(), deferred()];
  const started = [deferred(), deferred()];
  const cancelled = [], cleaned = [], canvases = [];
  viewer.pdf = { getPage: async n => ({
    getViewport: () => viewport,
    getAnnotations: async () => [],
    cleanup() { cleaned.push(n); },
    render({ canvas }) {
      canvases[n] = canvas;
      started[n - 1].resolve();
      return { promise: pending[n - 1].promise, cancel() { cancelled.push(n); } };
    },
  }) };
  Object.getPrototypeOf(viewer).observe.call(viewer);
  const observe = isIntersecting => viewer.observer.callback(
    viewer.pageEls.slice(0, 2).map(target => ({ target, isIntersecting })),
  );
  observe(true);
  await Promise.all(started.map(item => item.promise));
  const first = viewer.renderJobs.get(1).promise;
  viewer.hits = [{ pageNumber: 2, offset: 0, length: 1 }];
  const jump = viewer.jumpToHit(0);
  observe(false);
  for (const item of pending) item.resolve();
  await Promise.all([first, jump]);
  assert.deepEqual(cancelled, [1]);
  assert.deepEqual(cleaned, [1]);
  assert.equal(canvases[1].width, 0);
  assert.equal(canvases[1].height, 0);
  assert.ok(canvases[2].width > 0 && canvases[2].height > 0);
  assert.equal(viewer.currentPage, 2);
  assert.equal(viewer.renderedPages.has(1), false);
  assert.equal(viewer.renderedPages.has(2), true);
});

test('newly indexed pages reuse earlier search highlights without measuring them again', async () => {
  const { viewer } = await setup();
  viewer.pageEls = manyPages(2);
  viewer.renderedPages.set(1, {});
  viewer.renderedPages.set(2, {});
  const first = { pageNumber: 1, offset: 0, length: 1 };
  const second = { pageNumber: 2, offset: 1, length: 1 };
  await viewer.showHits([first], 'A', 0, { jump: false });
  const box = viewer.highlightAt(0).boxes[0];
  const layer = viewer.pageEls[0].querySelector('.hlLayer');
  layer.getBoundingClientRect = () => { throw Error('measured unchanged page'); };
  await viewer.showHits([first, second], 'A', 0, { jump: false, appendOnly: true });
  assert.equal(viewer.highlightAt(0).boxes[0], box);
  assert.equal(box.className, 'hl current');
  assert.equal(viewer.highlightAt(1).boxes[0].className, 'hl');
  assert.equal(viewer.hitIndicesByPage.get(1).length, 1);
});

function mixedLayout(viewer, wrapEl) {
  const portrait = { width: 600, height: 800, viewBox: [0, 0, 600, 800] };
  wrapEl.clientWidth = 1048;
  wrapEl.clientHeight = 648;
  viewer.pageCount = 5;
  viewer.baseWidth = 600;
  viewer.baseHeight = 800;
  viewer.pageSizes = [portrait];
  viewer.pageEls = Array.from({ length: 5 }, (_, i) => {
    const el = pageElement();
    Object.defineProperty(el, 'offsetTop', { get() {
      let top = 16;
      for (let n = 1; n <= i; n++) top += 12 + viewer.pageLayout(n).height * viewer.zoom;
      return top;
    } });
    return el;
  });
  delete viewer.setZoom;
  viewer.renderVisible = async () => {};
  viewer.pdf = { getPage: async () => ({getViewport: () => portrait}) };
  viewer.setZoom('150', {silent: true});
}

test('restore uses the target page before earlier page dimensions are known', async () => {
  const { viewer, wrapEl } = await setup();
  mixedLayout(viewer, wrapEl);
  const saved = {page: 4, zoom: '150', anchor: {page: 4, pdfX: 300, pdfY: 700, scrollTop: 2538}};
  await viewer.applyReadingPosition(saved);
  assert.equal(viewer.getReadingPoint().page, 4);
  assert.equal(viewer.getReadingPoint().pdfY, 700);
  for (const index of [1, 2]) {
    viewer.setPageSize(index, {width: 600, height: 400, viewBox: [0, 0, 600, 400]});
    assert.equal(viewer.getReadingPoint().page, 4);
    assert.equal(viewer.getReadingPoint().pdfY, 700);
  }
});

test('a pending restore cannot save a placeholder or win over manual navigation', async () => {
  const { viewer, wrapEl } = await setup();
  mixedLayout(viewer, wrapEl);
  const late = deferred();
  viewer.pdf.getPage = () => late.promise;
  const restoring = viewer.applyReadingPosition({page: 5, zoom: '150', anchor: {page: 5, pdfX: 300, pdfY: 230}});
  assert.equal(viewer.restoringPosition, true);
  viewer.goToPage(2, {push:true});
  late.resolve({getViewport: () => viewer.pageSizes[0]});
  assert.equal(await restoring, false);
  assert.equal(viewer.restoringPosition, false);
  assert.equal(viewer.getReadingPoint().page, 2);
});

test('explicit jumps recompute fit for the destination, including unknown dimensions and history', async () => {
  const { viewer, wrapEl, history } = await setup();
  mixedLayout(viewer, wrapEl);
  const landscape = {width: 1200, height: 400, viewBox: [0, 0, 1200, 400]};
  viewer.pdf.getPage = async n => ({getViewport: () => n === 4 ? landscape : viewer.pageSizes[0]});
  viewer.setZoom('page-width', {silent: true});
  history.reset(viewer.getState());
  await viewer.goToPage(4, {push:true});
  assert.equal(viewer.zoom, 1000 / 1200);
  viewer.setZoom('page-fit', {silent: true});
  await viewer.goToPage(5, {push:true});
  assert.equal(viewer.zoom, 600 / 800);
  viewer.back();
  assert.equal(viewer.currentPage, 4);
  assert.equal(viewer.zoom, 1000 / 1200);
  viewer.forward();
  assert.equal(viewer.zoom, 600 / 800);
  viewer.setZoom('175', {silent: true});
  viewer.goToPage(4, {push:true});
  assert.equal(viewer.zoom, 1.75);
});

test('search while zoom is settling waits for the final text layer, latest jump wins', async () => {
  const { viewer, wrapEl } = await setup();
  mixedLayout(viewer, wrapEl);
  viewer.pdf = pdf('ABC');
  viewer.hits = [1, 2, 3].map(pageNumber => ({pageNumber, offset: 0, length: 1}));
  viewer.query = 'A';
  viewer.hitIndex = 0;
  viewer.setZoom('175');
  const first = viewer.jumpToHit(1);
  const last = viewer.jumpToHit(2);
  viewer.setZoom('200');
  await Promise.all([first, last]);
  assert.equal(viewer.currentPage, 3);
  assert.equal(viewer.pageEls[2].dataset.renderedZoom, '2.000');
  assert.equal(wrapEl.scrollTop, viewer.pageEls[2].offsetTop + 700 - 64);
});

test('history restores the search cursor and painted boxes only within the same search', async () => {
  const { viewer, wrapEl, history } = await setup();
  mixedLayout(viewer, wrapEl);
  viewer.pdf = pdf('ABC');
  const hits = [1, 2, 3].map(pageNumber => ({pageNumber, offset: 0, length: 1}));
  history.reset(viewer.getState());
  await viewer.showHits(hits, 'A');
  await viewer.jumpToHit(1, {push:true});
  await viewer.jumpToHit(2, {push:true});
  viewer.back();
  assert.equal(viewer.currentPage, 2);
  assert.equal(viewer.hitIndex, 1);
  assert.equal(viewer.highlightAt(1).boxes[0].className, 'hl current');
  assert.equal(viewer.highlightAt(2).boxes[0].className, 'hl');
  viewer.forward();
  assert.equal(viewer.hitIndex, 2);
  await viewer.showHits(hits, 'A', 0, {jump:true});
  viewer.back();
  assert.equal(viewer.hitIndex, 0, 'a new query or option change must not resurrect an old cursor');
});

test('a late measurement preserves the position within the page being read', async () => {
  const { viewer, wrapEl } = await setup();
  mixedLayout(viewer, wrapEl);
  viewer.goToPage(2, { instant: true });
  wrapEl.scrollTop += 100;
  const original = wrapEl.scrollTop;
  const anchor = viewer.captureScrollAnchor();
  viewer.setPageSize(1, { width: 800, height: 600, viewBox: [0, 0, 600, 800], rotation: 90 });
  assert.equal(wrapEl.scrollTop, original);
  viewer.setPageSize(0, { width: 600, height: 400, viewBox: [0, 0, 600, 400] });
  const adjusted = wrapEl.scrollTop;
  wrapEl.scrollTop = 0;
  viewer.restoreScrollAnchor(anchor);
  assert.equal(wrapEl.scrollTop, adjusted, 'unmeasured anchors are relative to the target page');
});

test('rotated document coordinates survive a resized automatic fit', async () => {
  const { viewer, wrapEl } = await setup();
  mixedLayout(viewer, wrapEl);
  viewer.pageSizes[2] = { width: 800, height: 600, viewBox: [0, 0, 600, 800], rotation: 90 };
  viewer.setZoom('page-width', { silent: true });
  await viewer.goToPage(3, { instant: true });
  wrapEl.scrollTop += 250;
  const state = viewer.getState();
  wrapEl.clientWidth -= 160;
  await viewer.applyReadingPosition(state);
  const after = viewer.getState();
  assert.equal(after.page, 3);
  assert.equal(viewer.zoom, (wrapEl.clientWidth - 48) / 800);
  assert.ok(Math.abs(after.anchor.pdfX - state.anchor.pdfX) < 1);
  assert.ok(Math.abs(after.anchor.pdfY - state.anchor.pdfY) < 1);
});

test('manual scrolling while a zoom is pending cancels the search jump', async () => {
  const { viewer, wrapEl } = await setup();
  mixedLayout(viewer, wrapEl);
  viewer.pdf = pdf('ABC');
  viewer.hits = [1, 2].map(pageNumber => ({pageNumber, offset: 0, length: 1}));
  viewer.query = 'A';
  viewer.hitIndex = 0;
  viewer.setZoom('175');
  const request = viewer.jumpToHit(1);
  viewer.onUserNavigation({ type: 'wheel' });
  wrapEl.scrollTop = 220;
  await request;
  assert.equal(viewer.resumeZoomJump, null);
  assert.equal(viewer.currentPage, 1);
  assert.equal(viewer.hitIndex, 0);
  assert.equal(wrapEl.scrollTop, 220);
  viewer.close();
});

test('showing an empty in-progress search does not count as navigating away from it', async () => {
  const { viewer } = await setup();
  viewer.clearHits();
  const origin = viewer.navigationGeneration;
  await viewer.showHits([], 'unindexed', -1, { jump: true, session: {} });
  assert.equal(viewer.navigationGeneration, origin);
});

test('fractional placeholder heights do not accumulate scroll rounding across hundreds of pages', async () => {
  const { viewer, wrapEl } = await setup();
  let y = 0;
  Object.defineProperty(wrapEl, 'scrollTop', {
    get: () => y,
    set: value => { y = Math.round(value); },
  });
  viewer.zoom = 1.835;
  viewer.pageCount = viewer.currentPage = 300;
  viewer.pageSizes = new Array(viewer.pageCount);
  viewer.pageEls = Array.from({ length: viewer.pageCount }, (_, i) => {
    const el = pageElement();
    Object.defineProperty(el, 'offsetTop', { get() {
      let top = 16;
      for (let n = 1; n <= i; n++) top += 10 + viewer.pageLayout(n).height * viewer.zoom;
      return Math.round(top);
    } });
    return el;
  });
  const target = viewer.pageEls.at(-1);
  wrapEl.scrollTop = target.offsetTop + 84;
  for (let i = 1; i < viewer.pageCount - 1; i++) {
    viewer.setPageSize(i, { width: 600, height: 900 });
  }
  assert.equal(wrapEl.scrollTop - target.offsetTop, 84);
});
