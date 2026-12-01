'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const geometry = require('../renderer/framing');

const source = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const monitors = [
  { active: true, index: 0, id: 'primary', x: 0, y: 0, width: 1920, height: 1080 },
  { active: true, index: 1, id: 'portrait', x: -1080, y: -420, width: 1080, height: 1920 }
];
const item = id => ({ id, title: id, fullUrl: 'original/' + id, thumbUrl: 'thumb/' + id });

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Exercise app.js and its registered listeners with deterministic DOM, IPC, image and clock substitutes.
class Surface extends EventTarget {
  constructor() {
    super();
    const classes = new Set();
    this.classList = {
      add: (...values) => values.forEach(v => classes.add(v)),
      remove: (...values) => values.forEach(v => classes.delete(v)),
      contains: v => classes.has(v),
      toggle: (v, on) => on ? classes.add(v) : classes.delete(v)
    };
    this.dataset = {};
    this.style = { setProperty(k, v) { this[k] = v; } };
    this.children = [];
    this.nodes = new Map();
    this.clientWidth = 1600;
    this.clientHeight = 900;
    this.scrollTop = 0;
    this.value = '';
    this.attributes = new Map();
    this.isConnected = true;
  }
  get childElementCount() { return this.children.length; }
  setPointerCapture(id) { this.pointer = id; }
  hasPointerCapture(id) { return this.pointer === id; }
  releasePointerCapture() { this.pointer = null; }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, bottom: this.clientHeight };
  }
  querySelector(s) {
    if (!this.nodes.has(s)) this.nodes.set(s, new Surface());
    return this.nodes.get(s);
  }
  querySelectorAll() { return []; }
  closest() { return null; }
  contains(el) { return this.children.includes(el); }
  setAttribute(k, v) { this.attributes.set(k, v); }
  removeAttribute(k) { this.attributes.delete(k); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); }
  insertBefore(node) { this.append(node); }
  replaceChildren(...nodes) { this.children = nodes; }
  cloneNode() { return new Surface(); }
  before() {}
  remove() { this.isConnected = false; }
  animate() { return { cancel() {} }; }
  blur() {}
  focus() {}
  fire(type, values = {}) {
    const event = new Event(type, { cancelable: true });
    Object.assign(event, values);
    this.dispatchEvent(event);
    return event;
  }
}

function harness(overrides = {}, reduced = true) {
  const document = new Surface(), window = new Surface();
  document.documentElement = new Surface();
  document.createElement = () => new Surface();
  const $ = sel => document.querySelector(sel);
  const modeWords = ['window', 'immersive'].map(mode => {
    const word = document.createElement('span');
    word.dataset.mode = mode;
    return word;
  });
  document.querySelectorAll = selector => selector === '.mode-word' ? modeWords : [];
  const timers = new Map(), frames = new Map(), events = new Map();
  let serial = 0;
  const schedule = map => fn => { map.set(++serial, fn); return serial; };
  const images = [];
  const media = Object.assign(new Surface(), { matches: reduced });
  const api = {
    bootstrap: () => new Promise(() => {}),
    readStatus: async () => ({}),
    on: (name, fn) => events.set(name, fn),
    aiCancel() {},
    ...overrides
  };
  const context = vm.createContext({
    window, document, screen: { width: 1920, height: 1080 }, devicePixelRatio: 1,
    requestAnimationFrame: schedule(frames), cancelAnimationFrame: id => frames.delete(id),
    setTimeout: schedule(timers), clearTimeout: id => timers.delete(id),
    localStorage: { getItem: () => null, setItem() {} }, matchMedia: () => media,
    getComputedStyle: () => ({}), HTMLButtonElement: class {}, CSS: { escape: s => s },
    Image: class {
      constructor() { this.naturalWidth = 1600; this.naturalHeight = 1000; images.push(this); }
      async decode() {}
    },
    ResizeObserver: class { observe() {} },
    IntersectionObserver: class { observe() {} unobserve() {} }
  });
  Object.assign(window, { wsp: api, framingGeometry: geometry, innerWidth: 1600, innerHeight: 900 });
  context.framingGeometry = geometry;
  const run = code => vm.runInContext(code, context);
  run(source('renderer/search.js'));
  run(source('renderer/app.js'));
  run('bind(); bindWindowDrag(); bindApiEvents();');
  const state = run('S');
  state.monitors = monitors;
  // Discard only the startup layout frame.
  frames.clear();
  const open = (id, dir = 0) => {
    state.filtered = [item(id)];
    run('openDetail')(state.filtered[0], null, dir);
    return images.slice(-2);
  };
  const tick = () => {
    for (const [id, fn] of [...frames]) {
      frames.delete(id);
      fn(serial * 16);
    }
  };
  return { $, document, window, media, events, state, run, frames, timers, tick, images, open };
}

test('portrait preview, span crop and export share desktop geometry while Apply still targets all', async () => {
  const applied = [], exported = [], originals = [];
  const h = harness({
    apply: async p => { applied.push(p); return { ok: true, targetCount: 2, style: p.style, history: { ok: false, error: 'disk full' } }; },
    exportFramedWallpaper: async p => { exported.push(p); return { ok: true }; },
    saveImageAs: async i => { originals.push(i); return { ok: true }; }
  });
  const [, full] = h.open('flower');
  await full.onload();
  h.$('#preview-monitor').fire('click');
  for (const style of ['fill', 'span', 'tile']) {
    h.state.style = style;
    h.run('paintPreview(); setTargetFraming({zoom: 1.5, x: .13, y: -.2}); flushFraming();');
    const layout = h.run('previewLayout');
    const m = monitors[1];
    assert.equal(layout.monitor.id, m.id);
    const bounds = style === 'span' ? geometry.monitorBounds(monitors) : m;
    const expected = geometry.imagePlacement(h.state.previewImage, bounds, style, h.state.framing,
      geometry.framingViewport(bounds, 1600, 900));
    const x = (expected.x - m.x) * layout.scale, y = (expected.y - m.y) * layout.scale;
    if (style === 'tile') assert.equal(layout.element.style.backgroundPosition, x + 'px ' + y + 'px');
    else assert.equal(layout.element.style.transform, 'translate3d(' + x + 'px, ' + y + 'px, 0) scale(1.5)');
    await h.run('applyCurrent()');
    h.$('#btn-export-framed').fire('click');
    assert.equal(applied.at(-1).monitorId, null);
    assert.equal(exported.at(-1).previewDisplayId, 'portrait');
    const { previewDisplayId, ...fields } = exported.at(-1);
    assert.deepEqual(fields, { ...applied.at(-1) });
    assert.match(h.$('#receipt').textContent, /历史记录保存失败/);
  }
  h.document.fire('keydown', { key: 'd' });
  assert.deepEqual(originals.map(i => i.id), ['flower']);
});

test('selected display disconnect latches through reconnection until target button is used', async () => {
  const calls = [];
  const h = harness({ apply: async p => { calls.push(p); return { ok: true, style: 'fill' }; } });
  await h.open('sky')[1].onload();
  h.$('#btn-monitor').fire('click');
  h.$('#btn-monitor').fire('click');
  assert.equal(h.state.monitorId, 'portrait');
  for (const list of [[monitors[0]], [], monitors]) {
    h.events.get('displays:changed')({ ok: true, monitors: list });
    assert.equal(h.state.monitorId, 'portrait');
    assert.match(h.$('#btn-monitor').textContent, /目标已断开/);
    assert.equal(h.$('#apply-bar').disabled, true);
    await h.run('applyCurrent()');
  }
  assert.equal(calls.length, 0);
  h.$('#btn-monitor').fire('click');
  assert.equal(h.$('#apply-bar').disabled, false);
  await h.run('applyCurrent()');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].monitorId, 'portrait');
});

test('reduced motion opens, turns and closes synchronously without a close timer', async () => {
  const h = harness();
  await h.open('a')[1].onload();
  assert.equal(h.frames.size, 0);
  assert.equal(h.$('#detail-preview').style.transform, 'none');
  await h.open('b', 1)[1].onload();
  assert.equal(h.run('previewTurn'), null);
  h.run('closeDetail()');
  assert.equal(h.state.current, null);
  assert.equal(h.$('#detail').attributes.get('aria-hidden'), 'true');
  assert.equal(h.$('#detail').classList.contains('is-open'), false);
  assert.equal(h.run('detailCloseTimer'), undefined);
  assert.equal(h.$('#grid').inert, false);
  assert.equal(h.$('#chrome').inert, false);
});

test('page turn blocks apply until current preview is visible; close invalidates pending work', async () => {
  const calls = [];
  const h = harness({ apply: async p => { calls.push(p); return { ok: true, style: 'fill' }; } }, false);
  await h.open('a')[1].onload();
  const [, full] = h.open('b', 1);
  await h.run('applyCurrent()');
  await full.onload();
  await h.run('applyCurrent()');
  assert.equal(calls.length, 0);
  h.run('previewTurn.enter.onfinish()');
  assert.equal(h.$('#apply-bar').disabled, false);
  await h.run('applyCurrent()');
  assert.equal(calls[0].item.id, 'b');
  h.run('closeDetail()');
  await h.run('applyCurrent()');
  assert.equal(calls.length, 1);
});

test('decode failure and network failure show retry for current image; late decodes are ignored', async () => {
  const h = harness();
  const [, stale] = h.open('old');
  const decode = deferred();
  stale.decode = () => decode.promise;
  const previous = stale.onload();
  const [thumb, full] = h.open('new', 1);
  thumb.decode = () => Promise.reject(new Error('bad encoding'));
  await thumb.onload();
  full.onerror();
  decode.resolve();
  await previous;
  assert.equal(h.$('#preview-status').hidden, false);
  assert.equal(h.$('#btn-preview-retry').hidden, false);
  assert.equal(h.$('#detail-preview').children.length, 0);
  assert.equal(h.state.previewImage.url, undefined);
  h.$('#btn-preview-retry').fire('click');
  assert.equal(h.$('#btn-preview-retry').hidden, true);
  await h.images.at(-1).onload();
  assert.equal(h.state.previewImage.url, 'original/new');
  assert.equal(h.$('#preview-status').hidden, true);
  assert.equal(h.$('#apply-bar').disabled, false);
});

const pointer = (pointerId, x = 0, y = 0) => ({ pointerId, button: 0, isPrimary: true, clientX: x, clientY: y });

test('window drag owns one pointer and releases on cancel, lost capture, or blur; mode IPC updates controls', () => {
  const calls = [];
  const h = harness({ dragStart: () => calls.push('start'), dragMove: () => calls.push('move'), dragEnd: () => calls.push('end') });
  const m = h.$('#masthead');
  h.events.get('window:resized')({ mode: 'window' });
  h.events.get('window:resized')();
  assert.equal(h.state.settings.windowMode, 'window');
  assert.equal(h.$('#btn-win-mode').textContent, '全屏');
  for (const stop of ['pointercancel', 'lostpointercapture', 'blur']) {
    m.fire('pointerdown', pointer(1));
    assert.equal(m.hasPointerCapture(1), true);
    m.fire('pointerdown', pointer(2));
    m.fire('pointerup', pointer(2));
    m.fire('pointermove', pointer(2));
    m.fire('pointermove', pointer(1));
    if (stop === 'blur') h.window.fire(stop);
    else m.fire(stop, pointer(1));
    m.fire('pointermove', pointer(1));
    m.fire('pointerup', pointer(1));
    assert.deepEqual(calls.splice(0), ['start', 'move', 'end']);
  }
});

test('native mode notifications update layout and controls even when older IPC replies arrive later', async () => {
  const ipcRenderer = new EventEmitter();
  const pending = [];
  ipcRenderer.invoke = (channel, payload) => {
    const request = deferred();
    pending.push({ channel, payload, ...request });
    return request.promise;
  };
  let bridge;
  vm.runInNewContext(source('preload.js'), { require: () => ({
    ipcRenderer, contextBridge: { exposeInMainWorld(_key, api) { bridge = api; } }
  }) });
  const h = harness({ on: bridge.on, toggleWindowMode: bridge.toggleWindowMode, setWindowMode: bridge.setWindowMode });
  const notify = (...args) => ipcRenderer.emit('window:resized', {}, ...args);
  const [windowWord, immersiveWord] = h.document.querySelectorAll('.mode-word');
  notify({ mode: 'window' });
  assert.equal(windowWord.classList.contains('is-active'), true);
  assert.equal(h.document.documentElement.style['--stage-s'], '1');
  h.$('#btn-win-mode').fire('click');
  windowWord.fire('click'); // Can reverse a pending toggle before the first native event.
  assert.deepEqual(pending.map(p => p.channel), ['window:toggleMode', 'window:setMode']);
  assert.equal(pending[1].payload.mode, 'window');
  notify({ mode: 'immersive' });
  notify({ mode: 'window' });
  // The main process coalesces both requests to window. The tray may then
  // initiate another transition before either invoke reply reaches this UI.
  notify({ mode: 'immersive' });
  pending[1].resolve({ ok: true, mode: 'window' });
  pending[0].resolve({ ok: true, mode: 'window' });
  await new Promise(setImmediate);
  h.window.innerWidth = 800;
  const lastToast = h.run('toastTimer');
  notify();
  assert.equal(h.document.documentElement.style['--stage-s'], '0.5');
  assert.equal(h.run('toastTimer'), lastToast);
  assert.equal(h.state.settings.windowMode, 'immersive');
  assert.equal(h.$('#btn-win-mode').textContent, '窗口');
  assert.equal(windowWord.classList.contains('is-active'), false);
  assert.equal(immersiveWord.classList.contains('is-active'), true);
});

test('a single frame handles drag followed by wheel; resize refreshes cursor coordinates', async () => {
  const h = harness();
  await h.open('p')[1].onload();
  const visual = h.$('#detail-visual');
  visual.fire('pointerdown', pointer(1));
  visual.fire('pointermove', pointer(1, 160, 0));
  visual.fire('pointerup', pointer(1));
  const wheel = { deltaX: 0, deltaY: -80, deltaMode: 0, ctrlKey: true, clientX: 800, clientY: 450 };
  h.$('#detail').fire('wheel', wheel);
  assert.equal(h.frames.size, 1);
  h.tick();
  assert.ok(h.state.framing.zoom > 1);
  assert.equal(h.state.framing.x, .1 * h.state.framing.zoom);
  visual.clientWidth = 800;
  h.events.get('window:resized')();
  assert.equal(h.run('pointerRect'), null);
  h.$('#detail').fire('wheel', wheel);
  assert.equal(h.run('pointerRect.width'), 800);
});

test('cross-image pointer events and pending framing frames cannot move the new image', async () => {
  const h = harness();
  await h.open('first')[1].onload();
  const v = h.$('#detail-visual');
  v.fire('pointerdown', pointer(4));
  v.fire('pointermove', pointer(4, 160));
  assert.ok(h.frames.size);
  await h.open('next', 1)[1].onload();
  assert.equal(h.frames.size, 0);
  assert.equal(v.hasPointerCapture(4), false);
  v.fire('pointermove', pointer(4, 640));
  assert.equal(h.state.framing.x, 0);
  for (const stop of ['pointercancel', 'lostpointercapture', 'blur']) {
    v.fire('pointerdown', pointer(7));
    v.fire('pointercancel', pointer(8));
    assert.equal(v.hasPointerCapture(7), true);
    if (stop === 'blur') h.window.fire('blur');
    else v.fire(stop, pointer(7));
    v.fire('pointermove', pointer(7, 640));
    assert.equal(h.state.framing.x, 0);
  }
});

test('held Enter, out-of-order AI progress/final, planning fallback and retry states', async () => {
  const pending = [];
  const h = harness({ aiSearch: (id, query) => {
    const request = deferred();
    pending.push({ id, query, ...request });
    return request.promise;
  } });
  h.state.aiMode = true;
  const input = h.document.activeElement = h.$('#search');
  const enter = repeat => h.document.fire('keydown', { key: 'Enter', repeat });
  input.value = 'old';
  enter(false);
  enter(true);
  assert.equal(pending.length, 1);
  assert.match(h.$('#empty-state span').textContent, /正在全网搜图/);
  input.value = 'new';
  input.fire('input');
  enter(false);
  const result = { ok: true, items: [], total: 3, completed: 3, failed: [], status: 'partial', planningDegraded: true };
  pending[1].resolve(result);
  await new Promise(setImmediate);
  h.events.get('ai:progress')({ id: pending[0].id, result: { items: [item('obsolete')] } });
  pending[0].resolve({ ok: true, items: [item('obsolete')] });
  await new Promise(setImmediate);
  assert.equal(h.state.aiMeta, result);
  assert.match(h.$('#ai-banner-text').textContent, /部分图源/);
  assert.match(h.$('#ai-banner-text').textContent, /规划失败/);
  for (const [data, expected] of [[{ items: [], failed: [] }, /没有匹配结果/], [{ ok: false }, /全部图源均失败/]]) {
    enter(false);
    pending.at(-1).resolve({ ok: true, ...data });
    await new Promise(setImmediate);
    assert.match(h.$('#ai-banner-text').textContent, expected);
    assert.match(h.$('#empty-state span').textContent, expected);
  }
});

test('ordinary search keeps latest status on stale reply, differentiating partial, empty, and total failure', async () => {
  const pending = [];
  const h = harness({ searchSources: () => { const d = deferred(); pending.push(d); return d.promise; } });
  h.state.sources = ['a', 'b'].map(id => ({ id, searchable: true, configured: true }));
  for (const [index, value] of ['old', 'new'].entries()) {
    h.$('#search').value = value;
    h.$('#search').fire('input');
    h.run('submitSearch()');
    assert.match(h.$('#search-result').textContent, /正在搜索/);
    assert.equal(pending.length, index + 1);
  }
  pending[1].resolve({ items: [], failed: ['a'] });
  await new Promise(setImmediate);
  pending[0].resolve({ items: [item('stale')], failed: [] });
  await new Promise(setImmediate);
  assert.match(h.$('#search-result').textContent, /部分图源/);
  assert.equal(h.state.filtered.length, 0);
  for (const [failed, label] of [[['a', 'b'], /全部图源均失败/], [[], /没有匹配结果/]]) {
    const done = h.run('submitSearch()');
    pending.at(-1).resolve({ items: [], failed });
    await done;
    assert.match(h.$('#search-result').textContent, label);
  }
});

test('pause prevents queued jobs and successors of an in-flight page; resume loads the next page once', async () => {
  const pending = [];
  const h = harness({ wallhavenMore: (_q, page) => { const d = deferred(); pending.push({ page, ...d }); return d.promise; } });
  h.state.sources = [{ id: 'wallhaven', nextPage: 2 }];
  h.state.genre = 'anime';
  h.run('loadGenreFeed()');
  const queued = h.timers.get(h.run('autoLoadTimer'));
  const toggle = h.$('#btn-wallhaven-auto');
  toggle.fire('click');
  queued();
  h.$('#grid').fire('scroll');
  assert.equal(pending.length, 0);
  toggle.fire('click');
  queued(); // A callback already dispatched before pause must leave the resume timer alone.
  assert.equal(pending.length, 0);
  h.timers.get(h.run('autoLoadTimer'))();
  assert.equal(pending[0].page, 1);
  toggle.fire('click');
  pending[0].resolve({ items: [], nextPage: 2 });
  await new Promise(setImmediate);
  assert.equal(h.run('wallhavenMorePage()'), 2);
  assert.equal(h.run('autoLoadTimer'), 0);
  assert.equal(toggle.textContent, '继续自动加载');
  toggle.fire('click');
  h.timers.get(h.run('autoLoadTimer'))();
  assert.deepEqual(pending.map(x => x.page), [1, 2]);
  pending[1].resolve({ items: [], nextPage: null });
  await new Promise(setImmediate);
  assert.equal(toggle.hidden, true);
});

test('preload exposes the framed export via its dedicated IPC handler', async () => {
  let exposed, sent;
  const electron = {
    contextBridge: { exposeInMainWorld: (_key, value) => { exposed = value; } },
    ipcRenderer: { invoke: (...args) => { sent = args; return Promise.resolve(1); } }
  };
  vm.runInNewContext(source('preload.js'), { require: () => electron });
  const payload = { previewDisplayId: 'portrait' };
  assert.equal(await exposed.exportFramedWallpaper(payload), 1);
  assert.deepEqual(sent, ['wallpaper:export-framed', payload]);
});

test('turning on reduced motion releases both an in-flight page turn and a closing sheet', async () => {
  const h = harness({}, false);
  await h.open('a')[1].onload();
  await h.open('b', 1)[1].onload();
  assert.ok(h.run('previewTurn.enter'));
  h.media.matches = true;
  h.media.fire('change', { matches: true });
  assert.equal(h.run('previewTurn'), null);
  h.media.matches = false;
  h.run('closeDetail()');
  const timer = h.run('detailCloseTimer');
  assert.ok(h.timers.has(timer));
  h.media.matches = true;
  h.media.fire('change', { matches: true });
  assert.equal(h.timers.has(timer), false);
  assert.equal(h.$('#grid').inert, false);
  assert.equal(h.state.current, null);
});

test('timeout and cooldown metadata remain visible when a channel has multiple failed tasks', async () => {
  const h = harness();
  h.state.aiBusy = false;
  const issues = ['TIMEOUT', 'COOLDOWN'].map(code => ({ channel: 'source', code }));
  const show = data => {
    h.run('updateAiResults')({ ok: true, items: [], failed: ['source'], issues, ...data });
    return h.$('#ai-banner-text');
  };
  const partial = show({ status: 'timeout', total: 3 });
  assert.match(partial.textContent, /部分图源.*搜索超时/);
  const total = show({ status: 'timeout', total: 2 });
  assert.match(total.textContent, /全部图源均失败.*搜索超时/);
  const limited = show({ status: 'cooldown', total: 2, issues: [{ channel: 'site', code: 'COOLDOWN', retryAt: 60000 }] });
  assert.match(limited.textContent, /全部图源均失败.*图源限流/);
  assert.match(limited.title, /site COOLDOWN/);
});

test('a late Wallhaven supplement cannot replace a newer search or advance its page', async () => {
  const page = deferred();
  const h = harness({ wallhavenMore: () => page.promise, searchSources: async () => ({
    items: [], failed: [], wallhavenNextPage: 8
  }) });
  h.state.sources = [{ id: 'wallhaven', configured: true, searchable: true, nextPage: 2 }];
  h.state.genre = 'anime';
  const old = h.run('loadMoreWallhaven()');
  h.$('#btn-wallhaven-auto').fire('click');
  h.$('#search').value = 'new term';
  h.$('#search').fire('input');
  await h.run('submitSearch()');
  page.resolve({ items: [item('old page')], nextPage: 2 });
  await old;
  assert.equal(h.state.filtered.length, 0);
  assert.equal(h.run('wallhavenMorePage()'), 8);
  assert.equal(h.run('autoLoadTimer'), 0);
});

test('progress and history receipts belong to the open preview, including reopening the same image', async () => {
  const reply = deferred();
  const h = harness({ apply: () => reply.promise });
  await h.open('same')[1].onload();
  const pending = h.run('applyCurrent()');
  h.run('closeDetail()');
  await h.open('same')[1].onload();
  h.events.get('wallpaper:applyProgress')('write');
  assert.equal(h.$('#receipt').textContent, '');
  reply.resolve({ ok: true, style: 'fill', targetCount: 2, history: { ok: false, error: 'disk full' } });
  await pending;
  assert.equal(h.$('#receipt').textContent, '');
  assert.equal(h.$('#apply-bar').disabled, false);
});
