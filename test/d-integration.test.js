'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { compileFunction } = require('node:vm');
const { harness } = require('../test-support/renderer');
const { Store } = require('../core/store');

const root = path.join(__dirname, '..');
const fromMain = createRequire(path.join(root, 'main.js'));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aONsAAAAASUVORK5CYII=', 'base64');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-d-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function screens(leftId, primaryId) {
  return [
    { id: leftId, x: -900, y: 100, width: 900, height: 1600, wallpaper: '' },
    { id: primaryId, x: 0, y: 0, width: 1920, height: 1080, wallpaper: '' }
  ];
}

// Only the OS boundary is simulated. The application generates and consumes
// its own compose, batch and undo plans and persists them via its real Store.
function fakeDesktop(monitors, size = { width: 1, height: 1 }) {
  const state = { position: 4, color: 0, flags: 0, monitors };
  const batches = [], compositions = [], locks = [];
  async function run(action, args) {
    if (action === 'desktop') return { ok: true, desktop: structuredClone(state) };
    if (action === 'status') return { ok: true, monitors: structuredClone(monitors) };
    if (action === 'measure') return { ok: true, ...size };
    if (action === 'lock') { locks.push(args.image); return { ok: true }; }
    const plan = JSON.parse(fs.readFileSync(args.planFile, 'utf8'));
    if (action === 'compose') {
      compositions.push(plan.jobs);
      for (const job of plan.jobs) fs.copyFileSync(job.source, job.output);
      return { ok: true };
    }
    assert.equal(action, 'batch');
    batches.push(plan.changes);
    for (const change of plan.changes) {
      const monitor = monitors.find(m => m.id === change.id);
      assert.ok(monitor);
      monitor.wallpaper = change.wallpaper;
    }
    state.position = plan.position;
    return { ok: true, desktop: structuredClone(state) };
  }
  return { run, batches, compositions, locks };
}

function openApp(base, engine, dialogFile, { modules, fetch, onInvoke } = {}) {
  const handlers = new Map();
  const listeners = new EventEmitter();
  const sender = Object.assign(new EventEmitter(), {
    id: 1, session: { fetch },
    isDestroyed: () => false,
    send: (channel, data) => listeners.emit(channel, {}, structuredClone(data))
  });
  let bridge;
  const electron = {
    // Main registers IPC before taking its single-instance lock. Stop before
    // window creation, tray registration, timers and provider warmup.
    app: { requestSingleInstanceLock: () => false, quit() {}, on() {}, setAppUserModelId() {}, getPath: () => base },
    protocol: { registerSchemesAsPrivileged() {} },
    contextBridge: { exposeInMainWorld(_name, value) { bridge = value; } },
    ipcMain: { on() {}, handle: (channel, fn) => handlers.set(channel, fn) },
    ipcRenderer: Object.assign(listeners, {
      invoke: async (channel, ...args) => {
        const payload = structuredClone(args);
        onInvoke?.(channel, ...payload);
        return structuredClone(await handlers.get(channel)({ sender }, ...payload));
      }
    }),
    screen: { getPrimaryDisplay: () => ({
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1
    }) },
    dialog: {
      showSaveDialog: async () => ({ filePath: dialogFile }),
      showOpenDialog: async () => ({ filePaths: [dialogFile] })
    }
  };
  const doubles = {
    electron,
    './core/wallpaper': engine,
    './core/providers': { loadCached: () => ({ items: [], sources: [] }) },
    './core/ai-search': {},
    './core/fetch': {},
    './core/motion': { createMotion: () => ({ stop() {}, displaysChanged() {} }) },
    ...modules
  };
  function load(id) {
    if (Object.hasOwn(doubles, id)) return doubles[id];
    if (id.startsWith('node:') || ['./core/store', './core/desktop', './core/backup', './core/window-mode', './core/image-export'].includes(id)) {
      return fromMain(id);
    }
    throw new Error('Unexpected main-process dependency: ' + id);
  }
  const fakeProcess = { env: { WSP_BASE: base }, platform: 'win32', versions: process.versions };
  for (const name of ['main.js', 'preload.js']) {
    const filename = path.join(root, name);
    compileFunction(fs.readFileSync(filename, 'utf8'), ['require', '__dirname', 'process'], { filename })(
      load, root, fakeProcess
    );
  }
  return bridge;
}

test('a selected-display apply can be undone after restarting and clearing the cache', async t => {
  const dir = tempDir(t);
  const monitors = screens('left', 'primary');
  const oldFile = path.join(dir, 'original.png');
  fs.writeFileSync(oldFile, png);
  monitors[0].wallpaper = oldFile;
  const source = path.join(dir, 'replacement.png');
  const replacement = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(source, replacement);
  const item = { id: 'replacement', title: 'Replacement', source: 'local', localPath: source };
  const engine = fakeDesktop(monitors);
  const app = openApp(dir, engine);
  const stages = [];
  const unsubscribe = app.on('wallpaper:applyProgress', stage => stages.push(stage));
  const result = await app.apply({ item, style: 'fill', monitorId: 'left', topology: structuredClone(monitors) });
  unsubscribe();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.targetCount, 1);
  assert.ok(stages.includes('write'));
  assert.deepEqual(engine.batches.map(changes => changes.map(m => m.id)), [['left']]);
  assert.notEqual(monitors[0].wallpaper, oldFile);
  assert.deepEqual(fs.readFileSync(monitors[0].wallpaper), replacement);

  fs.writeFileSync(oldFile, 'new contents created outside Wallspace');
  const reopened = openApp(dir, engine);
  const beforeUndo = await reopened.bootstrap();
  assert.equal(beforeUndo.history[0].id, item.id);
  assert.equal(beforeUndo.undoAvailable, true);
  assert.equal((await reopened.cacheClear()).ok, true);
  const disconnected = monitors.shift();
  const refused = await reopened.undoWallpaper();
  assert.equal(refused.ok, false);
  assert.equal(refused.undoAvailable, true);
  assert.equal(engine.batches.length, 1);
  monitors.push(disconnected);
  const undo = await reopened.undoWallpaper();
  assert.equal(undo.ok, true, undo.error);
  assert.deepEqual(engine.batches.map(changes => changes.map(m => m.id)), [['left'], ['left']]);
  assert.deepEqual(fs.readFileSync(disconnected.wallpaper), png);
  assert.equal(fs.readFileSync(oldFile, 'utf8'), 'new contents created outside Wallspace');
  assert.equal((await reopened.bootstrap()).undoAvailable, false);
});

test('portable favorites, framings and a dual-display profile survive import, restart and cache clear', async t => {
  const dir = tempDir(t);
  const backupFile = path.join(dir, 'library.json');
  const oldMonitors = screens('OLD-LEFT', 'OLD-PRIMARY');
  const source = path.join(dir, 'Favorite.PNG');
  fs.writeFileSync(source, png);
  oldMonitors[0].wallpaper = source;
  const exporting = openApp(path.join(dir, 'exporter'), fakeDesktop(oldMonitors), backupFile);
  const item = { id: 'local-1', title: 'Original title', source: 'local', localPath: source };
  await exporting.toggleFavorite(item);
  await exporting.renameFavorite(item.id, 'Blue hour');
  assert.equal((await exporting.saveDesktopProfile()).ok, true);
  const framings = [[item.id, { x: 0.12, y: -0.2, zoom: 1.5 }]];
  const exported = await exporting.exportBackup(framings);
  assert.equal(exported.ok, true, exported.error);
  assert.deepEqual(exported.count, { favorites: 1, framings: 1, profiles: 1 });
  fs.unlinkSync(source);

  const monitors = screens('NEW-LEFT', 'NEW-PRIMARY').reverse();
  const engine = fakeDesktop(monitors);
  const target = path.join(dir, 'importer');
  const imported = await openApp(target, engine, backupFile).importBackup();
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.unmatched, 0);
  assert.deepEqual(imported.framings, framings);
  assert.equal(engine.batches.length, 0);
  const reopened = openApp(target, engine, backupFile);
  const [favorite] = (await reopened.bootstrap()).favorites;
  assert.equal(favorite.id, item.id);
  assert.equal(favorite.customName, 'Blue hour');
  assert.equal((await reopened.cacheClear()).ok, true);
  assert.deepEqual(fs.readFileSync(favorite.localPath), png);
  const restored = await reopened.restoreDesktopProfile();
  assert.equal(restored.ok, true, restored.error);
  assert.deepEqual(engine.batches, [[{ id: 'NEW-LEFT', wallpaper: favorite.localPath }]]);
});

test('detail export and apply carry the displayed physical crop through preload and main', async t => {
  const dir = tempDir(t);
  const source = path.join(dir, 'source.png'), output = path.join(dir, 'export.png');
  fs.writeFileSync(source, png);
  const item = { id: 'flower', source: 'local', title: 'Flower', localPath: source,
    fullUrl: 'wsp://local/' + encodeURIComponent(source) };
  const left = String.raw`\\?\DISPLAY#PORTRAIT#1234`, primary = String.raw`\\?\DISPLAY#PRIMARY#5678`;
  const monitors = screens(left, primary).map((m, index) => ({ ...m, index, active: true }));
  // The native snapshot is newer than the Electron screen metrics.
  monitors[1].height = 1200;
  const engine = fakeDesktop(monitors, { width: 1600, height: 1000 });
  const calls = new Map();
  const api = openApp(dir, engine, output, { onInvoke: (channel, data) => calls.set(channel, data) });
  const h = harness({ exportFramedWallpaper: api.exportFramedWallpaper, apply: api.apply,
    on: api.on, readStatus: api.readStatus });
  h.state.monitors = monitors;
  h.state.filtered = [item];
  h.run('openDetail')(item, null);
  await h.images.at(-1).onload();
  h.$('#preview-monitor').fire('click');
  h.state.style = 'span';
  h.run('paintPreview(); setTargetFraming({ zoom: 1.3, x: 0.11, y: -0.19 }); flushFraming();');
  const layout = h.run('previewLayout');
  const transform = layout.element.style.transform.match(/translate3d\(([-.\d]+)px, ([-.\d]+)px, 0\) scale\(([-.\d]+)\)/);
  const shown = { x: Number(transform[1]) / layout.scale, y: Number(transform[2]) / layout.scale,
    imageWidth: parseFloat(layout.element.style.width) * Number(transform[3]) / layout.scale,
    imageHeight: parseFloat(layout.element.style.height) * Number(transform[3]) / layout.scale };
  await h.run('exportFramedWallpaper()');
  assert.equal(fs.existsSync(output), true, h.$('#toast').textContent);
  const [exported] = engine.compositions[0];
  for (const k of Object.keys(shown)) assert.ok(Math.abs(shown[k] - exported[k]) <= 1, k);
  assert.deepEqual([exported.width, exported.height], [900, 1600]);
  assert.deepEqual(engine.batches, []);
  assert.equal((await api.bootstrap()).history.length, 0);

  // Inject an actual state-save error after the desktop batch has committed.
  const write = fs.writeFileSync;
  const fault = t.mock.method(fs, 'writeFileSync', (file, data, ...args) => {
    if (path.basename(file).startsWith('state.json.') && JSON.parse(data).history.length) {
      throw new Error('history disk full');
    }
    return write(file, data, ...args);
  });
  await h.run('applyCurrent()');
  fault.mock.restore();
  assert.match(h.$('#receipt').textContent, /已应用.*历史记录保存失败/);
  assert.equal(h.$('#receipt').title, 'history disk full');
  assert.equal((await api.bootstrap()).history.length, 0);
  const { previewDisplayId, ...payload } = calls.get('wallpaper:export-framed');
  assert.equal(previewDisplayId, left);
  assert.equal(payload.monitorId, null);
  assert.equal(payload.lockScreen, false);
  assert.deepEqual(payload, calls.get('item:apply'));
  assert.deepEqual(payload.item, item);
  assert.deepEqual(payload.topology.map(m => m.id), [left, primary]);
  assert.deepEqual(payload.viewport, { width: 1600, height: 900 });
  assert.deepEqual(payload.framing, { zoom: 1.3, x: 0.11, y: -0.19 });
  assert.deepEqual(engine.batches[0].map(m => m.id), [left, primary]);
  const matching = engine.compositions[1].find(job => job.width === exported.width);
  for (const k of Object.keys(shown)) assert.equal(matching[k], exported[k]);

  h.$('#btn-monitor').fire('click'); // Span -> lock screen, preview switches back to primary.
  await h.run('exportFramedWallpaper()');
  await h.run('applyCurrent()');
  assert.equal(calls.get('wallpaper:export-framed').previewDisplayId, primary);
  assert.equal(calls.get('item:apply').lockScreen, true);
  assert.equal(calls.get('item:apply').style, 'fill');
  assert.equal(engine.batches.length, 1);
  assert.equal(engine.locks.length, 1);
  for (const k of ['x', 'y', 'imageWidth', 'imageHeight', 'width', 'height']) {
    assert.equal(engine.compositions[2][0][k], engine.compositions[3][0][k], k);
  }
});

test('saved legacy window dimensions survive state recovery and reopening', t => {
  const dir = tempDir(t);
  const saved = { width: 1000, height: 600 };
  const store = new Store(dir);
  store.setSettings({ windowBounds: saved });
  assert.deepEqual(new Store(dir).state.settings.windowBounds, saved);
  assert.equal(fs.readdirSync(dir).some(f => f.endsWith('.bak')), false);
});

test('unplug after a partial batch makes no further writes; restart and explicit undo recover only owned images', async t => {
  const dir = tempDir(t);
  const source = path.join(dir, 'input.png');
  fs.writeFileSync(source, png);
  const monitors = screens('left', 'primary');
  const engine = fakeDesktop(monitors);
  const run = engine.run;
  let disconnected;
  engine.run = async (action, args) => {
    if (action !== 'batch' || disconnected) return run(action, args);
    const [written] = JSON.parse(fs.readFileSync(args.planFile)).changes;
    monitors[0].wallpaper = written.wallpaper;
    disconnected = monitors.pop();
    return { ok: false, code: 'DESKTOP_CHANGED', error: 'unplug during batch' };
  };
  const app = openApp(dir, engine);
  const result = await app.apply({ item: { id: 'new', localPath: source }, style: 'fill',
    monitorId: null, topology: structuredClone(monitors) });
  assert.equal(result.ok, false);
  assert.deepEqual(engine.batches, []);
  const reopened = openApp(dir, engine);
  assert.equal((await reopened.undoWallpaper()).ok, false);
  assert.deepEqual(engine.batches, []);
  disconnected.wallpaper = 'external.jpg';
  monitors.push(disconnected);
  const undo = await reopened.undoWallpaper();
  assert.equal(undo.ok, true, undo.error);
  assert.deepEqual(engine.batches, [[{ id: 'left', wallpaper: '' }]]);
  assert.equal(disconnected.wallpaper, 'external.jpg');
  assert.equal((await reopened.bootstrap()).undoAvailable, false);
});

test('search views show real provider deadline and degraded AI receipts through the IPC bridge', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'data'));
  store.setCredentials({ aiApiKey: 'fixture' });
  const ready = { id: 'ready', title: 'cat', source: 'local', fullUrl: 'https://fixture.invalid/cat' };
  const slow = () => new Promise(() => {});
  let finishOld, oldSignal;
  const sources = [{ id: 'ready', search: (_credentials, term, _genre, { signal }) => {
    if (term !== 'old') return [ready];
    oldSignal = signal;
    return new Promise(resolve => { finishOld = resolve; });
  } }, { id: 'slow', search: slow }];
  const providers = require('../core/providers'), aiSearch = require('../core/ai-search');
  const api = openApp(dir, fakeDesktop(screens('left', 'main')), null, {
    modules: {
      './core/providers': { searchOnline: (...args) => providers.searchOnline(...args, { sources, timeoutMs: 100 }) },
      './core/ai-search': aiSearch
    },
    fetch: async url => {
      const host = new URL(url).hostname;
      if (host === 'www.bing.com') return slow();
      if (host === 'api.openai.com') throw new Error('offline planner');
      const data = host === 'image.baidu.com' ? { data: [{ replaceUrl: [{ ObjURL: ready.fullUrl }], width: 1920, height: 1080 }] } : {};
      return new Response(JSON.stringify(data));
    }
  });
  const h = harness({ searchSources: api.searchSources, aiSearch: api.aiSearch, on: api.on });
  h.state.sources = sources.map(({ id }) => ({ id, configured: true, searchable: true }));
  h.$('#search').value = 'old';
  h.$('#search').fire('input');
  const previous = h.run('submitSearch()');
  await new Promise(setImmediate);
  h.$('#search').value = 'cats';
  h.$('#search').fire('input');
  const ordinary = h.run('submitSearch()');
  await new Promise(setImmediate);
  t.mock.timers.tick(100);
  await ordinary;
  assert.equal(oldSignal.aborted, true);
  finishOld([{ ...ready, id: 'obsolete' }]);
  await previous;
  assert.deepEqual(Array.from(h.state.filtered, i => i.id), ['ready']);
  assert.match(h.$('#search-result').textContent, /部分图源.*搜索超时/);
  assert.match(h.$('#search-result').title, /slow TIMEOUT/);
  const search = h.run('submitAiSearch()');
  await new Promise(setImmediate);
  t.mock.timers.tick(20000);
  await search;
  assert.deepEqual(Array.from(h.state.filtered, i => i.fullUrl), [ready.fullUrl]);
  assert.match(h.$('#ai-banner-text').textContent, /搜索超时/);
  assert.match(h.$('#ai-banner-text').textContent, /规划失败/);
});
