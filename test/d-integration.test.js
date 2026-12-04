'use strict';

const test = require('node:test');
const { directoryResponse, tagResponse } = require('../test-support/wallhaven-directory');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { compileFunction } = require('node:vm');
const { execFileSync } = require('node:child_process');
const { fixtureWorker } = require('../test-support/fixture-worker');
const { harness } = require('../test-support/renderer');
const { Store } = require('../core/store');

const root = path.join(__dirname, '..');
const fromMain = createRequire(path.join(root, 'main.js'));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aONsAAAAASUVORK5CYII=', 'base64');

function accessScope(mask = '100', key = '') {
  return require('../core/providers').wallhavenScope({ mask, key });
}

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

function openApp(base, engine, dialogFile, { modules, fetch, onInvoke, transport = {}, windowEvents, screen = new EventEmitter() } = {}) {
  const handlers = new Map();
  const windows = new Map();
  function connect(id) {
    const listeners = new EventEmitter();
    const sender = Object.assign(new EventEmitter(), {
      id, session: { fetch }, isDestroyed: () => false,
      send(channel, data) {
        const deliver = () => listeners.emit(channel, {}, structuredClone(data));
        if (transport.notify) transport.notify(channel, deliver);
        else deliver();
      }
    });
    const ipc = Object.assign(listeners, {
      sendSync(channel, ...args) {
        const event = { sender };
        handlers.get(channel)(event, ...structuredClone(args));
        return structuredClone(event.returnValue);
      },
      send(channel, ...args) {
        const deliver = () => handlers.get(channel)({ sender }, ...structuredClone(args));
        if (transport.send) transport.send(channel, deliver);
        else deliver();
      },
      async invoke(channel, ...args) {
        const payload = structuredClone(args);
        onInvoke?.(channel, ...payload);
        const deliver = () => handlers.get(channel)({ sender }, ...payload);
        return structuredClone(await (transport.invoke ? transport.invoke(channel, deliver) : deliver()));
      }
    });
    return { sender, ipc };
  }
  const { sender, ipc } = connect(1);
  let bridge;
  const electron = {
    // Main registers IPC before taking its single-instance lock. Stop before
    // window creation, tray registration, timers and provider warmup.
    app: { requestSingleInstanceLock: () => false, quit() {}, on() {}, setAppUserModelId() {}, getPath: () => base },
    protocol: { registerSchemesAsPrivileged() {} },
    session: { defaultSession: { fetch } },
    contextBridge: { exposeInMainWorld(_name, value) { bridge = value; } },
    ipcMain: { on: (channel, fn) => handlers.set(channel, fn), handle: (channel, fn) => handlers.set(channel, fn) },
    ipcRenderer: ipc,
    screen: Object.assign(screen, { getPrimaryDisplay: () => ({
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1
    }) }),
    dialog: {
      showSaveDialog: async () => ({ filePath: dialogFile }),
      showOpenDialog: async () => ({ filePaths: [dialogFile] })
    }
  };
  if (windowEvents) {
    electron.BrowserWindow = class extends EventEmitter {
      constructor() {
        super();
        this.webContents = sender;
        this.visible = true;
        windowEvents.window = this;
      }
      isDestroyed() { return false; }
      isMinimized() { return false; }
      isVisible() { return this.visible; }
      show() { this.visible = true; windowEvents.onShow?.(); }
      hide() { this.visible = false; }
      focus() {}
      loadFile() {}
      setAspectRatio() {}
    };
    electron.globalShortcut = { register: (key, fn) => windowEvents.shortcuts.set(key, fn) };
  }
  electron.BrowserWindow ||= class {};
  electron.BrowserWindow.fromWebContents = contents => windows.get(contents);
  const doubles = {
    electron,
    './renderer/search': require('../renderer/search'),
    './core/wallpaper': engine,
    './core/providers': { wallhavenAccess: require('../core/providers').wallhavenAccess,
      loadCached: () => ({ items: [], sources: [] }) },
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
    const setup = windowEvents ? 'createWindow(); registerShortcuts();' : 'win = windowDouble; bindDisplayEvents();';
    const attachWindow = name === 'main.js' ? '\n' + setup : '';
    compileFunction(fs.readFileSync(filename, 'utf8') + attachWindow, ['require', '__dirname', 'process', 'windowDouble'], { filename })(
      load, root, fakeProcess, { isDestroyed: () => false, webContents: sender }
    );
  }
  windows.set(sender, windowEvents?.window || { isVisible: () => true });
  if (windowEvents) windowEvents.peer = () => {
    const peer = connect(windows.size + 1);
    windows.set(peer.sender, { isVisible: () => true });
    const boundary = { ...electron, ipcRenderer: peer.ipc };
    compileFunction(fs.readFileSync(path.join(root, 'preload.js'), 'utf8'), ['require'])(() => boundary);
    return bridge;
  };
  return bridge;
}

test('native display removal locks the old single-screen target across a reconnect inside 250 ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = tempDir(t);
  const source = path.join(dir, 'fixture.png');
  fs.writeFileSync(source, png);
  const screen = new EventEmitter();
  const monitors = screens('left', 'primary').map((m, index) => ({ ...m, active: true, index }));
  const engine = fakeDesktop(monitors);
  const api = openApp(dir, engine, null, { screen });
  let attempts = 0;
  const h = harness({ on: api.on, readStatus: api.readStatus, apply(payload) { attempts++; return api.apply(payload); } });
  const item = { id: 'fixture', localPath: source, fullUrl: 'wsp://local/' + encodeURIComponent(source) };
  h.run('openDetail')(item, null);
  await h.images.at(-1).onload();
  await new Promise(setImmediate);
  h.$('#btn-monitor').fire('click');
  const old = h.run('framedPayload()');
  assert.equal(old.monitorId, 'left');
  const detached = monitors.shift();
  screen.emit('display-removed', {}, { id: 7 });
  assert.equal(h.$('#apply-bar').disabled, true);
  await h.run('applyCurrent()');
  t.mock.timers.tick(125);
  monitors.unshift(detached);
  screen.emit('display-added', {}, { id: 7 });
  t.mock.timers.tick(250);
  await new Promise(setImmediate);
  assert.equal(h.$('#apply-bar').disabled, true);
  await h.run('applyCurrent()');
  assert.equal(attempts, 0);
  assert.equal((await api.apply(old)).code, 'DESKTOP_CHANGED');
  assert.equal(engine.batches.length, 0);
  h.$('#btn-monitor').fire('click');
  assert.equal(h.state.monitorId, 'left');
  assert.equal(h.$('#apply-bar').disabled, false);
  await h.run('applyCurrent()');
  assert.equal(attempts, 1);
  assert.deepEqual(engine.batches[0].map(change => change.id), ['left']);
});

test('unplugging during writer identification cancels the undispatched apply without leaving pending recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const removeAt of [1, 2]) {
    const dir = tempDir(t), screen = new EventEmitter();
    const monitors = screens('left', 'main');
    const engine = fakeDesktop(monitors);
    let identified = 0;
    engine.writerIdentity = async () => {
      if (++identified === removeAt) {
        monitors.shift();
        screen.emit('display-removed', {}, { id: 5 });
      }
      return { writerPid: 23, writerCreated: '134000000000000000' };
    };
    const api = openApp(dir, engine, null, { screen });
    const source = path.join(dir, 'fixture.png');
    fs.writeFileSync(source, png);
    const result = await api.apply({ item: { localPath: source }, monitorId: 'left', style: 'fill',
      topology: structuredClone(monitors), removalRevision: 0 });
    assert.equal(result.code, 'DESKTOP_CHANGED');
    assert.equal(result.pendingRecovery, false);
    assert.equal(engine.batches.length, 0);
  }
});

test('ordinary character search shares cancellation, deadlines and cooldowns with the web results', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const providers = require('../core/providers');
  const network = require('../core/fetch');
  const cooldown = network.createCooldown();
  const ready = { id: 'local:miku', title: 'Hatsune Miku', source: 'local' };
  const sources = [{ id: 'local', search: () => [ready] }];
  const slow = Promise.withResolvers();
  let limited = 0;
  const signals = [];
  const api = openApp(tempDir(t), fakeDesktop(screens('left')), null, {
    modules: {
      './core/providers': { wallhavenAccess: providers.wallhavenAccess,
        searchOnline: (...args) => providers.searchOnline(...args, { sources }) },
      './core/fetch': network,
      './core/ai-search': { search: opts => require('../core/ai-search').search({ ...opts, cooldown }) }
    },
    fetch: async (url, opts) => {
      if (new URL(url).hostname === 'safebooru.org') {
        limited++;
        return new Response('', { status: 429, headers: { 'retry-after': '180' } });
      }
      if (new URL(url).hostname === 'konachan.net') { signals.push(opts.signal); return slow.promise; }
      return Response.json({});
    }
  });
  const first = api.searchSources('初音', 'characters', { animeOnly: true });
  await new Promise(setImmediate);
  const next = api.searchSources('Hatsune Miku', 'people', { animeOnly: true });
  await new Promise(setImmediate);
  assert.equal((await first).canceled, true);
  assert.equal(signals[0].aborted, true);
  t.mock.timers.tick(12000);
  const result = await next;
  assert.equal(result.status, 'timeout');
  assert.deepEqual(result.items, []);
  assert.ok(result.issues.some(e => e.code === 'COOLDOWN' && Number.isFinite(e.retryAt)));
  assert.ok(result.issues.some(e => e.code === 'TIMEOUT'));
  assert.equal(limited, 1);
  slow.resolve(new Response('late'));
});

test('similar IPC settles at the shared deadline even when a tag reader ignores abort', async t => {
  const pending = Promise.withResolvers();
  const timers = new Map();
  t.mock.method(AbortSignal, 'timeout', ms => {
    const limit = new AbortController();
    timers.set(ms, limit);
    return limit.signal;
  });
  const api = openApp(tempDir(t), fakeDesktop(screens('left')), null, { modules: {
    './core/fetch': require('../core/fetch'), './core/similar': require('../core/similar'),
    './core/providers': { wallhavenAccess: require('../core/providers').wallhavenAccess, wallhavenScope: require('../core/providers').wallhavenScope,
      wallhavenPage: async options => {
        assert.equal(options.recall, true);
        assert.equal(options.query, 'like:one');
        assert.equal(options.signal.aborted, false);
        return { items: [{ id: 'wallhaven:two', source: 'wallhaven' }] };
      },
      wallhavenTags: () => pending.promise }
  } });
  const result = api.findSimilar({ id: 'wallhaven:one', source: 'wallhaven', purity: 'sfw', evidence: { scope: accessScope() } }, [], {});
  await new Promise(setImmediate);
  timers.get(8000).abort(new DOMException('timeout', 'TimeoutError'));
  assert.deepEqual(await result, []);
  pending.resolve([{ name: 'Hatsune Miku', category: 'Characters' }]);
  await new Promise(setImmediate);
});

for (const [previous, mask] of [['pending', '100'], ['visible', '100'], ['pending', '101']]) {
  const change = mask === '100' ? 'saving rating 100' : 'changing only the Wallhaven key';
  test(change + ' revokes ' + previous + ' rating 101 similar results through preload and renderer', async t => {
    const dir = tempDir(t);
    new Store(path.join(dir, 'data')).setWallhaven('101', 'fixture-key');
    const reads = [], replies = [];
    const cached = { items: [], sources: [{ id: 'wallhaven', configured: true }] };
    const api = openApp(dir, fakeDesktop(screens('left', 'primary')), null, { modules: {
      './core/fetch': require('../core/fetch'),
      './core/providers': { wallhavenAccess: require('../core/providers').wallhavenAccess, wallhavenScope: require('../core/providers').wallhavenScope, wallhavenGenres: [],
        loadCached: () => cached, loadAll: async () => cached },
      './core/similar': { ...require('../core/similar'), findSimilar(opts) {
        const read = Promise.withResolvers();
        reads.push({ ...read, ...opts });
        return read.promise; // Deliberately completes even after its signal is aborted.
      } }
    } });
    const h = harness({ on: api.on, setWallhaven: api.setWallhaven, startSources: api.startSources,
      beginSimilar: api.beginSimilar, similarCurrent: api.similarCurrent, cancelSimilar: api.cancelSimilar, findSimilar(...args) {
        const reply = api.findSimilar(...args);
        replies.push(reply);
        return reply;
      } });
    h.state.settings.wallhavenPurity = '101';
    h.state.credentials.wallhaven = true;
    const dialog = h.$('#similar-dialog'), grid = h.$('#similar-grid');
    dialog.showModal = () => { dialog.open = true; };
    const painted = [];
    grid.appendChild = button => { painted.push(button.children[1].textContent); grid.append(button); };
    let scope = accessScope('101', 'fixture-key');
    const row = purity => ({ item: { id: 'wallhaven:' + purity, source: 'wallhaven', purity, title: purity,
      medium: 'photo', evidence: { scope, tags: ['photography'] } }, shared: ['sky'] });
    h.open('seed');
    const first = h.run('openSimilar()');
    assert.equal(reads[0].allowed(row('nsfw').item), true);
    let oldButton;
    if (previous === 'visible') {
      reads[0].resolve([row('nsfw')]);
      await first;
      assert.deepEqual(painted, ['nsfw']);
      oldButton = grid.children[0];
      painted.length = 0;
    }
    h.document.querySelectorAll('.rating-word').forEach((word, i) => word.setAttribute('aria-pressed', String(mask[i] === '1')));
    if (mask === '101') h.$('#cred-wallhaven').value = 'replacement-key';
    h.$('#btn-save-rating').fire('click');
    assert.equal(grid.children.length, 0);
    assert.equal(reads.length, 2);
    assert.equal(reads[1].allowed(row('nsfw').item), false);
    scope = accessScope(mask, mask === '101' ? 'replacement-key' : 'fixture-key');
    assert.equal(reads[1].allowed(row('nsfw').item), mask === '101');
    if (previous === 'pending') {
      assert.equal(reads[0].signal.aborted, true);
      reads[0].resolve([row('nsfw')]);
      assert.deepEqual(await replies[0], []);
      await first;
    } else {
      oldButton.fire('click');
      assert.equal(h.state.current.id, 'seed');
    }
    reads[1].resolve(mask === '100' ? [row('sfw'), row('nsfw')] : [row('sfw')]);
    assert.deepEqual((await replies[1]).map(r => r.item.purity), ['sfw']);
    await new Promise(setImmediate);
    assert.deepEqual(painted, ['sfw']);
    assert.equal(grid.children.length, 1);
  });
}

test('changing a Wallhaven key fences an old first-page cache fill even with the same rating mask', async t => {
  const reads = [];
  const api = openApp(tempDir(t), fakeDesktop(screens('left')), null, { modules: {
    './core/fetch': require('../core/fetch'),
    './core/providers': {
      wallhavenAccess: require('../core/providers').wallhavenAccess,
      loadCached: () => ({ items: [], sources: [] }),
      wallhavenPage(opts) {
        const read = Promise.withResolvers();
        reads.push({ ...read, key: opts.access.key });
        return read.promise;
      }
    }
  } });
  const page = () => api.wallhavenMore('', 1, 'landscape', { animeOnly: true });
  const old = page();
  await api.setWallhaven('100', 'fixture-key');
  const current = page();
  reads[0].resolve({ items: [{ id: 'old' }], nextPage: null });
  await old;
  const same = page();
  assert.equal(reads.length, 2);
  assert.equal(reads[1].key, 'fixture-key');
  reads[1].resolve({ items: [{ id: 'new' }], nextPage: null });
  for (const result of await Promise.all([current, same, page()])) {
    assert.deepEqual(result.items.map(i => i.id), ['new']);
  }
  assert.equal(reads.length, 2);
});

function isolatedProviders(json) {
  const filename = fromMain.resolve('./core/providers');
  const fromProvider = createRequire(filename);
  const module = { exports: {} };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
    id => id === './fetch' ? { ...fromProvider(id), json } : fromProvider(id), module);
  return module.exports;
}

function wallhavenApp(dir, json) {
  return openApp(dir, fakeDesktop(screens('left', 'primary')), null, { modules: {
    './core/fetch': require('../core/fetch'),
    './core/providers': { ...isolatedProviders(json), wallhavenGenres: [] } // Skip background genre warmup.
  } });
}

function nextBootstrap(api) {
  return new Promise(resolve => {
    const off = api.on('bootstrap:ready', result => { off(); resolve(result); });
  });
}

function wallhavenResponse(prefix, page, lastPage, purity = 'sfw') {
  const id = prefix + page;
  return { data: [{ id, purity, category: 'general', path: 'https://w.wallhaven.cc/full/' + id,
    thumbs: { original: 'https://th.wallhaven.cc/' + id }, dimension_x: 1920, dimension_y: 1080 }],
    meta: { total: lastPage, last_page: lastPage } };
}

function checkHome(result, ids, nextPage) {
  assert.deepEqual(result.items.filter(i => i.source === 'wallhaven').map(i => i.id), ids.map(id => 'wallhaven:' + id));
  assert.equal(result.sources.find(s => s.id === 'wallhaven').nextPage, nextPage);
}

test('home rows and pagination survive restart only for the matching Wallhaven key and rating', async t => {
  const dir = tempDir(t), data = path.join(dir, 'data');
  const keyA = 'private-fixture-A', keyB = 'private-fixture-B';
  new Store(data).setWallhaven('101', keyA);
  const legacy = { version: 4, at: Date.now(), nextPage: 19,
    data: [{ id: 'wallhaven:legacy', source: 'wallhaven', purity: 'nsfw' }] };
  for (const name of ['wallhaven-index.json', 'wallhaven-index-101.json']) {
    fs.writeFileSync(path.join(data, name), JSON.stringify(legacy));
  }
  const request = async (url, opts) => {
    const query = new URL(url).searchParams, page = Number(query.get('page'));
    const a = opts.headers['X-API-Key'] === keyA;
    return wallhavenResponse(a ? 'a' : 'b', page, a ? 8 : 3, a ? 'nsfw' : 'sfw');
  };
  let api = wallhavenApp(dir, request);
  checkHome(await api.bootstrap(), [], null);
  let ready = nextBootstrap(api);
  api.startSources(true);
  checkHome(await ready, ['a1', 'a2', 'a3'], 4);
  assert.equal((await api.wallhavenMore('', 4, 'all', {})).status.nextPage, 5);
  checkHome(await api.setWallhaven('101', keyB), [], null);
  ready = nextBootstrap(api);
  api.startSources(true);
  checkHome(await ready, ['b1', 'b2', 'b3'], null);
  api = wallhavenApp(dir, () => { throw Error('unexpected network read on restart'); });
  checkHome(await api.bootstrap(), ['b1', 'b2', 'b3'], null);
  checkHome(await api.setWallhaven('100', keyA), [], null);
  checkHome(await api.setWallhaven('101', keyA), ['a1', 'a2', 'a3', 'a4'], 5);
  const indexes = fs.readdirSync(data).filter(name => /^wallhaven-index-101-[0-9a-f]{64}\.json$/.test(name));
  assert.equal(indexes.length, 2);
  for (const name of indexes) {
    const bytes = fs.readFileSync(path.join(data, name), 'utf8');
    for (const key of [keyA, keyB]) assert.ok(!(name + bytes).includes(key));
  }
});

test('imported files and legacy saved snapshots reach the default grid without invented photo metadata', t => {
  const dir = tempDir(t), local = path.join(dir, 'illustration-folder');
  fs.mkdirSync(local);
  const filenames = ['IMG_1234.jpg', 'Mountain.jpg', 'Anime girl.png', 'digital_art.jpg', 'CGI render.jpg'];
  for (const name of filenames) fs.writeFileSync(path.join(local, name), png);
  const { items } = require('../core/providers').loadCached(dir, {}, [local]);
  const h = harness();
  h.state.items = items;
  h.run('indexCatalog(); renderSearch()');
  const visibleFiles = () => Array.from(h.state.filtered, i => path.basename(i.localPath)).sort();
  assert.deepEqual(visibleFiles(), ['IMG_1234.jpg', 'Mountain.jpg']);
  assert.ok(h.state.filtered.every(i => !i.medium));
  h.state.animeOnly = true;
  h.run('renderSearch()');
  assert.deepEqual(visibleFiles(), ['Anime girl.png', 'digital_art.jpg']);

  const favorites = [{ id: 'old', title: 'Summer', source: 'wallhaven', tags: ['general'] },
    { id: 'art', title: 'Winter', tags: ['digital art'] }, { id: 'cgi', title: 'CGI portrait' }];
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ favorites }));
  h.run('setFavorites')(new Store(dir).state.favorites);
  h.state.scope = 'saved';
  for (const animeOnly of [false, true]) {
    h.state.animeOnly = animeOnly;
    h.run('renderSearch()');
    assert.deepEqual(Array.from(h.state.filtered, i => i.id), [animeOnly ? 'art' : 'old']);
  }
  h.state.animeOnly = false;
  h.state.scope = 'all';
  h.state.items = [{ id: 'unverified', source: 'aiweb', title: 'Summer' }];
  h.run('indexCatalog(); renderSearch()');
  assert.equal(h.state.filtered.length, 0);
});

test('a tagless abstract page admits only verified General details and preserves its next page', async () => {
  const detailReads = [];
  const ids = ['empty', 'geometry', 'reclassified', 'beyondlimit'];
  const providers = isolatedProviders(async url => {
    const { pathname } = new URL(url);
    if (pathname.includes('/w/')) {
      const id = pathname.split('/').pop();
      detailReads.push(id);
      return { data: { id, category: id === 'reclassified' ? 'anime' : 'general', purity: 'sfw',
        tags: id === 'empty' ? [] : [{ name: 'geometric light and shadow' }] } };
    }
    const row = wallhavenResponse('base', 1, 3).data[0];
    return { data: ids.map(id => ({ ...row, id })), meta: { total: 12, last_page: 3 } };
  });
  const page = () => providers.wallhavenPage({ genre: 'abstract', animeOnly: false });
  for (let i = 0; i < 2; i++) {
    const result = await page();
    assert.deepEqual(result.items.map(item => item.id), ['wallhaven:geometry']);
    assert.equal(result.nextPage, 2);
  }
  assert.deepEqual(detailReads, ids.slice(0, 3));
});

test('an abstract detail 404 leaves the next list page reachable through the renderer and IPC', async t => {
  const pages = [], details = [];
  const server = require('node:http').createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (pathname.includes('/w/')) {
      const id = pathname.split('/').pop();
      details.push(id);
      if (id === 'missing1') return res.writeHead(404).end();
      return res.end(JSON.stringify({ data: { id, category: 'general', purity: 'sfw', tags: [] } }));
    }
    const page = Number(searchParams.get('page'));
    pages.push(page);
    const list = wallhavenResponse(page === 1 ? 'missing' : 'found', page, 2);
    if (page === 1) list.data.push({ ...list.data[0], id: 'untagged' });
    else list.data[0].tags = ['geometric gradient'];
    res.end(JSON.stringify(list));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const transport = require('../core/fetch');
  const api = wallhavenApp(tempDir(t), (url, options) => {
    const { pathname, search } = new URL(url);
    return transport.json('http://127.0.0.1:' + server.address().port + pathname + search, options);
  });
  const h = harness({ wallhavenMore: api.wallhavenMore });
  h.state.genre = 'abstract';
  h.state.sources = [{ id: 'wallhaven', configured: true }];
  await h.run('loadMoreWallhaven()');
  assert.deepEqual(Array.from(h.state.filtered), []);
  assert.equal(h.run('wallhavenMorePage()'), 2);
  assert.equal(h.run('autoLoadFailures'), 0);
  await h.run('loadMoreWallhaven()');
  assert.deepEqual(pages, [1, 2]);
  assert.deepEqual(details, ['missing1', 'untagged']);
  assert.deepEqual(Array.from(h.state.filtered, item => item.id), ['wallhaven:found2']);
  assert.equal(h.run('wallhavenMorePage()'), null);
});

test('abstract detail cancellation and rate limits propagate alongside missing or verified rows', async () => {
  for (const fatal of [new DOMException('Canceled', 'AbortError'),
    Object.assign(new Error('HTTP 429'), { code: 'COOLDOWN', status: 429, retryAt: 1234 })]) {
    const providers = isolatedProviders(async url => {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/gone')) throw Object.assign(new Error('HTTP 404 from wallhaven.cc'), { status: 404 });
      if (pathname.endsWith('/stopped')) throw fatal;
      if (pathname.endsWith('/good')) return { data: { id: 'good', category: 'general', purity: 'sfw',
        tags: [{ name: 'geometry' }] } };
      const page = wallhavenResponse('sample', 1, 2);
      page.data = ['gone', 'good', 'stopped'].map(id => ({ ...page.data[0], id }));
      return page;
    });
    await assert.rejects(providers.wallhavenPage({ genre: 'abstract', animeOnly: false }), err => err === fatal);
  }
});

for (const planning of ['no key', 'rejected request', 'timeout', 'off-style model queries']) {
  test('photo search sends clean terms to every image endpoint after ' + planning, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const requests = [];
    function capture(url, options = {}) {
      const { hostname, searchParams } = new URL(url);
      const query = options.body ? JSON.parse(options.body).q :
        ['q', 'word', 'gsrsearch', 'query'].map(key => searchParams.get(key)).find(Boolean);
      requests.push({ hostname, query });
      return hostname === 'wallhaven.cc' ? { data: [], meta: {} } : {};
    }
    const proposed = { webQueries: ['Alice character illustration'], zhQueries: ['Alice 厚涂'],
      wallhavenQueries: ['Alice digital_art', 'Alice CGI'] };
    let plannerCalls = 0;
    const pending = require('../core/ai-search').search({
      prompt: 'Alice character illustration digital.art anime/style CGI 厚涂 8K wallpaper', context: { genre: 'people', animeOnly: false },
      credentials: { aiApiKey: planning === 'no key' ? '' : 'fixture', serperKey: 'fixture', braveKey: 'fixture',
        pexels: 'fixture', unsplash: 'fixture' }, providers: isolatedProviders(capture), timeoutMs: 200,
      fetchFn: async (url, options) => {
        if (new URL(url).hostname === 'danbooru.donmai.us') return Response.json([]);
        if (new URL(url).hostname !== 'api.openai.com') return Response.json(capture(url, options));
        plannerCalls++;
        if (planning === 'timeout') return new Promise(() => {});
        if (planning === 'rejected request') return new Response('refused', { status: 403 });
        return Response.json({ choices: [{ message: { content: JSON.stringify(proposed) } }] });
      }
    });
    await new Promise(setImmediate);
    if (planning === 'timeout') t.mock.timers.tick(100);
    const result = await pending;
    assert.equal(plannerCalls, planning === 'no key' ? 0 : 1);
    assert.equal(result.planningDegraded, planning === 'timeout' || planning === 'rejected request');
    if (planning === 'timeout') assert.equal(result.planningIssue.code, 'TIMEOUT');
    assert.deepEqual(new Set(requests.map(r => r.hostname)), new Set(['www.bing.com', 'image.baidu.com',
      'google.serper.dev', 'api.search.brave.com', 'api.openverse.org', 'commons.wikimedia.org',
      'wallhaven.cc', 'api.unsplash.com', 'api.pexels.com']));
    for (const { hostname, query } of requests) {
      assert.match(query, /Alice/, hostname);
      assert.match(query, /8K/i, hostname);
      const positive = hostname === 'wallhaven.cc' ? query.split(' ').filter(q => !q.startsWith('-')).join(' ') : query;
      assert.doesNotMatch(positive, /character|illustration|digital|anime|\bstyle\b|cgi|厚涂/i, hostname);
    }
  });
}

test('a media-only photo query sends no planner or image requests', async () => {
  const requests = [];
  const result = await require('../core/ai-search').search({ prompt: 'character illustration DIGITAL_ART / 厚涂 CGI 4K壁纸',
    context: { genre: 'people', animeOnly: false }, credentials: { aiApiKey: 'fixture', serperKey: 'fixture' },
    providers: isolatedProviders(url => { requests.push(url); return {}; }),
    fetchFn: async url => { requests.push(new URL(url).pathname); return Response.json([]); } });
  assert.deepEqual(requests, []);
  assert.equal(result.status, 'empty');
  assert.equal(result.total, 0);
});

for (const planning of ['rule fallback', 'model']) {
  test('media-only phrases generate no image requests via ' + planning, async () => {
    const formats = ['4K', '8K', '5K', '6K', '2K', '1080p', '1440p', '2160p', '720p', '1080i',
      'UHD', 'QHD', 'FHD', 'HD', 'WQHD', 'Full HD', 'Ultra HD', '1920x1080', '3840×2160',
      'high-resolution desktop', 'vertical', 'horizontal ultrawide', 'full high definition', '超高清', '高畫質'];
    const phrases = ['digital.art', 'digital/art', 'digital／art', 'anime style', 'anime-style', 'in the style of anime',
      ...formats.map(format => 'anime/style ' + format + ' wallpaper')];
    for (const phrase of phrases) {
      const model = planning === 'model';
      const images = [];
      let plannerCalls = 0;
      const result = await require('../core/ai-search').search({
        prompt: model ? 'Alice' : phrase, context: { genre: 'people', animeOnly: false },
        credentials: { aiApiKey: model ? 'fixture' : '', serperKey: 'fixture', braveKey: 'fixture',
          unsplash: 'fixture', pexels: 'fixture' },
        providers: isolatedProviders(url => { images.push(url); return { data: [] }; }),
        fetchFn: async url => {
          if (new URL(url).hostname === 'danbooru.donmai.us') return Response.json([]);
          if (new URL(url).hostname !== 'api.openai.com') {
            images.push(url);
            return Response.json({});
          }
          plannerCalls++;
          const proposed = { webQueries: [phrase], zhQueries: [phrase], wallhavenQueries: [phrase] };
          return Response.json({ choices: [{ message: { content: JSON.stringify(proposed) } }] });
        }
      });
      assert.equal(plannerCalls, model ? 1 : 0, phrase);
      assert.deepEqual(images, [], phrase);
      assert.equal(result.status, 'empty', phrase);
      assert.equal(result.total, 0, phrase);
    }
  });
}

test('the renderer builds one localized people button and applies the style switch to saved items', () => {
  for (const [language, label, artHint, photoHint] of [
    ['zh', '人物', /插画/, /实拍/], ['en', 'PEOPLE', /illustration/, /photography/], ['ja', '人物', /イラスト/, /実写/]
  ]) {
    for (const animeOnly of [true, false]) {
      const h = harness();
      h.state.genre = 'people';
      h.state.scope = 'saved';
      h.state.animeOnly = animeOnly;
      h.state.favorites = [
        { id: 'art', title: 'WLOP woman', genres: ['characters'] },
        { id: 'photo', title: 'Woman portrait photograph' },
        { id: 'scene', title: 'Mountain landscape photograph' },
        { id: 'render', title: 'CGI game character' }
      ];
      h.run('lang = ' + JSON.stringify(language) + '; buildFilters(); applyFilters()');
      const buttons = h.$('#genre-block').children;
      assert.equal(buttons.length, 7);
      assert.equal(buttons[1].textContent, label);
      assert.equal(buttons[1].getAttribute('aria-pressed'), 'true');
      const toggle = h.$('#anime-block').children[0];
      assert.equal(toggle.getAttribute('aria-checked'), String(animeOnly));
      assert.match(toggle.title, animeOnly ? artHint : photoHint);
      assert.deepEqual(Array.from(h.state.filtered, item => item.id), [animeOnly ? 'art' : 'photo']);
    }
  }
});

test('old character requests share the people page only in the same style; filtered cursors stay off disk', async t => {
  const dir = tempDir(t), data = path.join(dir, 'data');
  const calls = [];
  const request = async url => {
    const q = new URL(url).searchParams, mask = q.get('categories'), page = Number(q.get('page'));
    calls.push([mask, page]);
    const kind = { '010': 'anime', '001': 'people', '101': 'general' }[mask];
    const result = wallhavenResponse(kind, page, kind === 'general' ? 8 : 3);
    result.data[0].category = kind;
    return result;
  };
  const api = wallhavenApp(dir, request);
  const ready = nextBootstrap(api);
  api.startSources(true);
  checkHome(await ready, ['general1', 'general2', 'general3'], 4);
  const page = (genre, animeOnly, number = 1) => api.wallhavenMore('', number, genre, { animeOnly });
  for (const animeOnly of [true, false]) {
    const kind = animeOnly ? 'anime' : 'people';
    for (const genre of ['characters', 'people']) {
      const result = await page(genre, animeOnly);
      assert.deepEqual(result.items.map(i => i.id), ['wallhaven:' + kind + '1']);
      assert.equal(result.nextPage, 2);
    }
    assert.equal((await page('characters', animeOnly, 2)).items[0].id, 'wallhaven:' + kind + '2');
  }
  assert.deepEqual(calls.slice(3), [['010', 1], ['010', 2], ['001', 1], ['001', 2]]);
  checkHome(await wallhavenApp(dir, null).bootstrap(), ['general1', 'general2', 'general3'], 4);
  const index = fs.readdirSync(data).find(name => name.startsWith('wallhaven-index-'));
  const file = path.join(data, index);
  const cached = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...cached, version: 6, nextPage: 99 }));
  checkHome(await wallhavenApp(dir, null).bootstrap(), [], null);
});

test('an obsolete home load finishing last cannot write a Wallhaven index even after switching back', async t => {
  const dir = tempDir(t), data = path.join(dir, 'data');
  const keyA = 'old-fixture-key', keyB = 'new-fixture-key';
  new Store(data).setWallhaven('100', keyA);
  const old = Promise.withResolvers();
  let delayA = true, oldRequests = 0;
  const api = wallhavenApp(dir, async (url, opts) => {
    const page = Number(new URL(url).searchParams.get('page'));
    const a = opts.headers['X-API-Key'] === keyA;
    if (a && delayA) { oldRequests++; await old.promise; return wallhavenResponse('stale', page, 20); }
    return wallhavenResponse(a ? 'fresh' : 'other', page, a ? 3 : 8);
  });
  await api.bootstrap();
  api.startSources(true);
  assert.equal(oldRequests, 3);
  await api.setWallhaven('100', keyB);
  let ready = nextBootstrap(api);
  api.startSources(true);
  checkHome(await ready, ['other1', 'other2', 'other3'], 4);
  delayA = false;
  await api.setWallhaven('100', keyA);
  ready = nextBootstrap(api);
  api.startSources(true);
  checkHome(await ready, ['fresh1', 'fresh2', 'fresh3'], null);
  const files = fs.readdirSync(data).filter(name => name.startsWith('wallhaven-index-'));
  const disk = () => files.map(name => fs.readFileSync(path.join(data, name), 'utf8'));
  const before = disk();
  ready = nextBootstrap(api);
  old.resolve();
  checkHome(await ready, ['fresh1', 'fresh2', 'fresh3'], null);
  assert.equal(files.length, 2);
  assert.deepEqual(disk(), before);
  checkHome(await wallhavenApp(dir, null).bootstrap(), ['fresh1', 'fresh2', 'fresh3'], null);
});

test('a late Wallhaven page cannot advance either credential cursor after a key change', async t => {
  const dir = tempDir(t), data = path.join(dir, 'data');
  new Store(data).setWallhaven('100', 'first-key');
  const delayed = Promise.withResolvers();
  const api = wallhavenApp(dir, async (url, opts) => {
    const page = Number(new URL(url).searchParams.get('page'));
    const first = opts.headers['X-API-Key'] === 'first-key';
    if (first && page === 4) await delayed.promise;
    return wallhavenResponse(first ? 'first' : 'second', page, first ? 8 : 3);
  });
  await api.bootstrap();
  let ready = nextBootstrap(api);
  api.startSources(true);
  checkHome(await ready, ['first1', 'first2', 'first3'], 4);
  const append = api.wallhavenMore('', 4, 'all', {});
  await api.setWallhaven('100', 'second-key');
  ready = nextBootstrap(api);
  api.startSources(true);
  checkHome(await ready, ['second1', 'second2', 'second3'], null);
  delayed.resolve();
  assert.deepEqual((await append).added, []);
  const restarted = wallhavenApp(dir, null);
  checkHome(await restarted.bootstrap(), ['second1', 'second2', 'second3'], null);
  checkHome(await restarted.setWallhaven('100', 'first-key'), ['first1', 'first2', 'first3'], 4);
});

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
  assert.deepEqual(exported.count, { favorites: 1, history: 0, framings: 1, profiles: 1 });
  fs.unlinkSync(source);

  const monitors = screens('NEW-LEFT', 'NEW-PRIMARY').reverse();
  const engine = fakeDesktop(monitors);
  const target = path.join(dir, 'importer');
  const importer = openApp(target, engine, backupFile);
  const preview = await importer.importBackup();
  assert.equal((await importer.bootstrap()).favorites.length, 0);
  const imported = await importer.confirmBackup(preview.token);
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.unmatched, 0);
  const asset = require('node:crypto').createHash('sha256').update(png).digest('hex');
  assert.deepEqual(imported.framings, [[item.id, { ...framings[0][1], owner: { asset } }]]);
  assert.equal(await importer.localFramingAsset(item.id, imported.favorites[0].localPath), asset);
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

test('manual cache clear retains a remote original referenced only by history', async t => {
  const dir = tempDir(t), cache = path.join(dir, 'cache');
  const url = 'https://example.org/library-history.png';
  const store = new Store(path.join(dir, 'data'));
  store.pushHistory({ id: 'old', source: 'commons', title: 'old', fullUrl: url });
  store.pushHistory({ id: 'current', source: 'commons', title: 'current', fullUrl: url + '?2' });
  fs.mkdirSync(cache, { recursive: true });
  const digest = require('node:crypto').createHash('sha1').update(url).digest('hex').slice(0, 18);
  const file = path.join(cache, digest + '.png');
  fs.writeFileSync(file, png);
  fs.writeFileSync(path.join(cache, 'unused.png'), png);
  const api = openApp(dir, fakeDesktop(screens('left', 'primary')));
  assert.equal((await api.cacheClear()).ok, true);
  assert.deepEqual(fs.readFileSync(file), png);
  assert.ok(!fs.existsSync(path.join(cache, 'unused.png')));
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
  const firstStatus = Promise.withResolvers(), run = engine.run;
  engine.run = async (action, args) => {
    if (action === 'status') await firstStatus.promise;
    return run(action, args);
  };
  const calls = new Map();
  const api = openApp(dir, engine, output, { onInvoke: (channel, data) => calls.set(channel, data) });
  const h = harness({ measureWallpaperSource: api.measureWallpaperSource, exportFramedWallpaper: api.exportFramedWallpaper, apply: api.apply,
    on: api.on, readStatus: api.readStatus });
  h.state.monitors = [];
  h.state.filtered = [item];
  h.run('openDetail')(item, null);
  await h.images.at(-1).onload();
  assert.equal(h.$('#apply-bar').disabled, true);
  assert.equal(h.$('#btn-export-framed').disabled, true);
  await h.run('applyCurrent()');
  await h.run('exportFramedWallpaper()');
  assert.equal(calls.has('item:apply'), false);
  assert.equal(calls.has('wallpaper:export-framed'), false);
  firstStatus.resolve();
  await new Promise(setImmediate);
  assert.equal(h.$('#apply-bar').disabled, false);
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
  const lockFault = t.mock.method(fs, 'writeFileSync', (file, data, ...args) => {
    if (path.basename(file).startsWith('state.json.') && JSON.parse(data).settings.lastLockWallpaperPath) {
      throw new Error('lock settings disk full');
    }
    return write(file, data, ...args);
  });
  await h.run('applyCurrent()');
  lockFault.mock.restore();
  assert.match(h.$('#receipt').textContent, /锁屏壁纸已应用.*锁屏设置保存失败/);
  assert.equal(h.$('#receipt').title, 'lock settings disk full');
  assert.equal(calls.get('wallpaper:export-framed').previewDisplayId, primary);
  assert.equal(calls.get('item:apply').lockScreen, true);
  assert.equal(calls.get('item:apply').style, 'fill');
  assert.equal(engine.batches.length, 1);
  assert.equal(engine.locks.length, 1);
  for (const k of ['x', 'y', 'imageWidth', 'imageHeight', 'width', 'height']) {
    assert.equal(engine.compositions[2][0][k], engine.compositions[3][0][k], k);
  }
});

test('the detail recovery button consumes a real partial-write receipt and resumes without reapplying', async t => {
  const dir = tempDir(t);
  const monitors = screens('left', 'primary').map((m, index) => ({ ...m, active: true, index }));
  const engine = fakeDesktop(monitors), run = engine.run;
  let firstBatch = true;
  engine.run = (action, args) => {
    if (action === 'batch' && firstBatch) {
      firstBatch = false;
      const [written] = JSON.parse(fs.readFileSync(args.planFile)).changes;
      monitors[0].wallpaper = written.wallpaper;
      return { ok: false, quiet: false, error: 'writer interrupted' };
    }
    return run(action, args);
  };
  const source = path.join(dir, 'fixture.png');
  fs.writeFileSync(source, png);
  const item = { id: 'fixture', localPath: source, fullUrl: 'wsp://local/' + encodeURIComponent(source) };
  const api = openApp(dir, engine);
  const notices = [];
  api.on('wallpaper:changed', notice => notices.push(notice));
  let applied, undone, applyCount = 0, undoCount = 0;
  const h = harness({ readStatus: api.readStatus, on: api.on,
    apply: payload => { applyCount++; return applied = api.apply(payload); },
    undoWallpaper: () => { undoCount++; return undone = api.undoWallpaper(); }
  });
  h.state.filtered = [item];
  h.run('openDetail')(item, null);
  await h.images.at(-1).onload();
  await new Promise(setImmediate);
  await h.run('applyCurrent()');
  const failure = await applied;
  assert.equal(failure.ok, false);
  for (const state of [failure, notices.at(-1)]) {
    assert.equal(state.pendingRecovery, true);
    assert.equal(state.undoAvailable, true);
  }
  const undo = h.$('#btn-undo-wallpaper');
  assert.equal(undo.hidden, false);
  assert.equal(undo.textContent, '继续恢复');
  assert.equal(h.$('#apply-bar').disabled, true);
  await h.run('applyCurrent()');
  undo.fire('click');
  undo.fire('click');
  const result = await undone;
  await new Promise(setImmediate);
  assert.equal(result.ok, true, result.error);
  for (const state of [result, notices.at(-1)]) {
    assert.equal(state.pendingRecovery, false);
    assert.equal(state.undoAvailable, false);
  }
  assert.deepEqual([applyCount, undoCount], [1, 1]);
  assert.deepEqual(engine.batches, [[{ id: 'left', wallpaper: '' }]]);
  assert.equal(undo.hidden, true);
  assert.equal(h.$('#apply-bar').disabled, false);
  assert.match(h.$('#receipt').textContent, /已恢复/);
});

// A JPEG APP1 segment containing a single inline EXIF Orientation (SHORT).
function orientedJpeg(jpeg, orientation, littleEndian) {
  const app1 = littleEndian
    ? Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000000000000000000', 'hex')
    : Buffer.from('ffe100224578696600004d4d002a00000008000101120003000000010000000000000000', 'hex');
  if (littleEndian) app1.writeUInt16LE(orientation, 28);
  else app1.writeUInt16BE(orientation, 28);
  return Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)]);
}

test('source measurement, framed pixels and original export agree for EXIF and distinct thumbnails',
  { skip: process.platform !== 'win32' }, async t => {
    const dir = tempDir(t);
    const fixtures = (action, input) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'test-support', 'orientation-images.ps1'), action, dir],
    { input, encoding: 'utf8', windowsHide: true });
    fixtures('generate');
    const jpeg = fs.readFileSync(path.join(dir, 'quadrants.jpg'));
    const native = require('../core/wallpaper').createEngine({ spawnWorker: fixtureWorker(t) });
    t.after(() => native.dispose());
    const monitor = { id: 'fixture', active: true, index: 0, x: 0, y: 0, width: 512, height: 480, wallpaper: '' };
    const fake = fakeDesktop([monitor]);
    const engine = { run(action, args) {
      if (action === 'measure' || action === 'compose') return native.run(action, args);
      return fake.run(action, args);
    } };
    const thumbnail = path.join(dir, 'thumb.jpg');
    const urls = new Map(), requests = [];
    const io = { modules: { './core/fetch': require('../core/fetch') }, fetch: async url => {
      requests.push(url);
      assert.ok(urls.has(url), 'unexpected fixture URL: ' + url);
      return new Response(urls.get(url), { headers: { 'content-type': 'image/jpeg' } });
    } };
    const app = openApp(dir, engine, undefined, io);
    assert.deepEqual(await app.measureWallpaperSource({ localPath: thumbnail }), { ok: true, width: 32, height: 20 });
    const missing = await app.measureWallpaperSource({ fullUrl: 'wsp://local/' + encodeURIComponent(path.join(dir, 'missing.jpg')) });
    assert.equal(missing.code, 'IMAGE_MISSING');
    assert.equal(missing.ok, false);

    // Visible corners in reading order, from EXIF orientation 1 through 8.
    const cases = ['RGBY', 'GRYB', 'YBGR', 'BYRG', 'RBGY', 'BRYG', 'YGBR', 'GYRB'];
    const colors = { R: [255, 0, 0], G: [0, 255, 0], B: [0, 0, 255], Y: [255, 255, 0], K: [0, 0, 0] };
    const samples = [];
    const options = { style: 'center', monitorId: monitor.id, previewDisplayId: monitor.id, topology: [monitor],
      viewport: { width: monitor.width, height: monitor.height }, framing: { x: 1 / 16, y: -1 / 16, zoom: 1 } };
    for (const [index, corners] of cases.entries()) {
      const orientation = index + 1;
      const bytes = orientedJpeg(jpeg, orientation, orientation % 2 === 1);
      const item = { id: 'same-id', title: 'Quadrants', thumbUrl: 'https://fixture.invalid/thumbnail.jpg', width: 32, height: 20 };
      if (orientation === 1 || orientation === 6) {
        item.fullUrl = 'https://fixture.invalid/source.jpg?variant=' + orientation;
        urls.set(item.fullUrl, bytes);
      } else {
        item.localPath = path.join(dir, 'fixture-' + orientation + '.jpg');
        fs.writeFileSync(item.localPath, bytes);
      }
      const width = orientation <= 4 ? 384 : 240, height = orientation <= 4 ? 240 : 384;
      const measured = await Promise.all([app.measureWallpaperSource(item), app.measureWallpaperSource(item)]);
      for (const result of measured) assert.deepEqual(result, { ok: true, width, height }, 'orientation ' + orientation);
      const name = 'frame-' + orientation + '.png';
      const exporter = openApp(dir, engine, path.join(dir, name), io);
      const exported = await exporter.exportFramedWallpaper({ item, ...options });
      assert.equal(exported.ok, true, exported.error);
      const x = (monitor.width - width) / 2 + 32, y = (monitor.height - height) / 2 - 30;
      const points = [[x + 8, y + 8], [x + width - 9, y + 8], [x + 8, y + height - 9], [x + width - 9, y + height - 9],
        [x - 1, y + 8], [x, y + 8], [x + width - 1, y + 8], [x + width, y + 8],
        [x + 8, y - 1], [x + 8, y], [x + 8, y + height - 1], [x + 8, y + height]];
      const [topLeft, topRight, bottomLeft] = corners;
      samples.push({ name, points, expected: [...corners,
        'K', topLeft, topRight, 'K', 'K', topLeft, bottomLeft, 'K'] });
      if (orientation === 6) {
        const applied = await app.apply({ item, ...options });
        assert.equal(applied.ok, true, applied.error);
        assert.deepEqual(fs.readFileSync(monitor.wallpaper), fs.readFileSync(exported.path));
        assert.deepEqual(requests, [...urls.keys()]);
        item.originalUrl = 'https://fixture.invalid/camera.jpg';
        const original = orientedJpeg(jpeg, 6, true);
        urls.set(item.originalUrl, original);
        const rawExporter = openApp(dir, engine, path.join(dir, 'raw.jpg'), io);
        const shownFile = path.join(dir, 'preview-oriented.png');
        const framed = openApp(dir, engine, shownFile, io);
        let measurement, save;
        const h = harness({ readStatus: framed.readStatus, on: framed.on,
          measureWallpaperSource: selected => (measurement = framed.measureWallpaperSource(selected)),
          exportFramedWallpaper: framed.exportFramedWallpaper,
          saveImageAs: selected => (save = rawExporter.saveImageAs(selected)) });
        Object.assign(h.$('#detail-preview'), { clientWidth: monitor.width, clientHeight: monitor.height });
        h.state.style = 'center';
        h.state.filtered = [item];
        h.run('openDetail')(item, null);
        const thumb = h.images[0];
        Object.assign(thumb, { naturalWidth: 32, naturalHeight: 20 });
        await thumb.onload();
        await measurement;
        await new Promise(setImmediate);
        assert.match(h.$('#detail-tags').textContent, /240×384/);
        h.run('setTargetFraming')(options.framing, true);
        await h.run('exportFramedWallpaper()');
        assert.deepEqual(fs.readFileSync(shownFile), fs.readFileSync(exported.path));
        h.document.fire('keydown', { key: 'd' });
        const raw = await save;
        assert.equal(raw.ok, true, raw.error);
        assert.deepEqual(fs.readFileSync(raw.path), original);
      }
    }
    assert.deepEqual(requests, [...urls.keys()]);
    const frames = JSON.parse(fixtures('sample', JSON.stringify(samples)));
    assert.equal(frames.length, samples.length);
    for (const [index, frame] of frames.entries()) {
      assert.deepEqual([frame.width, frame.height], [monitor.width, monitor.height]);
      assert.equal(frame.pixels.length, samples[index].points.length);
      frame.pixels.forEach((pixel, n) => {
        const expected = colors[samples[index].expected[n]];
        assert.ok(expected.every((value, i) => Math.abs(value - pixel[i]) < 16),
          frame.name + ' at ' + samples[index].points[n] + ': expected ' + expected + ', got ' + pixel);
      });
    }
  });

test('framed export rejects absent or stale topology before composing and keeps the destination intact on unplug', async t => {
  const dir = tempDir(t), source = path.join(dir, 'source.png'), output = path.join(dir, 'frame.png');
  fs.writeFileSync(source, png);
  fs.writeFileSync(output, 'existing file');
  const monitors = screens('left', 'primary'), engine = fakeDesktop(monitors);
  const app = openApp(dir, engine, output);
  const payload = { style: 'fill', monitorId: null, previewDisplayId: 'primary', item: { id: 'source', localPath: source } };
  for (const topology of [undefined, null, [], monitors.slice(1)]) {
    // Invalid requests must be refused even before looking up the source.
    const result = await app.exportFramedWallpaper({ ...payload, item: {}, topology, requireTopology: false });
    assert.equal(result.code, 'DESKTOP_CHANGED');
  }
  assert.deepEqual(engine.compositions, []);
  const run = engine.run;
  engine.run = async (action, args) => {
    const result = await run(action, args);
    if (action === 'compose') monitors.shift();
    return result;
  };
  const result = await app.exportFramedWallpaper({ ...payload, topology: structuredClone(monitors) });
  assert.equal(result.code, 'DESKTOP_CHANGED');
  assert.deepEqual(engine.batches, []);
  assert.deepEqual(engine.locks, []);
  assert.equal(fs.readFileSync(output, 'utf8'), 'existing file');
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
  const ready = { id: 'ready', title: 'cat', source: 'local', medium: 'photo', fullUrl: 'https://fixture.invalid/cat' };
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
      './core/providers': { wallhavenAccess: providers.wallhavenAccess,
        searchOnline: (...args) => providers.searchOnline(...args, { sources, timeoutMs: 100 }) },
      './core/ai-search': aiSearch
    },
    fetch: async url => {
      const host = new URL(url).hostname;
      if (host === 'www.bing.com') return slow();
      if (host === 'api.openai.com') throw new Error('offline planner');
      const data = host === 'image.baidu.com' ? { data: [{ fromPageTitleEnc: 'Cat photograph', replaceUrl: [{ ObjURL: ready.fullUrl }], width: 1920, height: 1080 }] } : {};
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

test('anime animal pages verify every list slot across cursors before it can reach the grid', async t => {
  const pages = [], details = [];
  const provider = wallhavenApp(tempDir(t), async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.includes('/w/')) {
      const id = pathname.split('/').pop();
      details.push(id);
      if (id === 'a0') throw Object.assign(Error('HTTP 404'), { status: 404 });
      const tags = { a1: ['anime girls', 'cats'], a2: ['1girl', 'raven'], a3: ['fox girl', 'fox'],
        a4: ['Tingyun', 'animals'], a6: ['cats'], a8: ['dragon'], b0: ['whale'] }[id] || [];
      return { data: { id, purity: 'sfw', category: id === 'a6' ? 'general' : 'anime', tags: tags.map(name => ({ name })) } };
    }
    const page = Number(searchParams.get('page'));
    assert.equal(searchParams.get('purity'), '100');
    assert.equal(searchParams.get('categories'), '010');
    assert.match(searchParams.get('q'), /-girls/);
    pages.push(page);
    const row = { ...wallhavenResponse('base', 1, 2).data[0], category: 'anime' };
    return { data: Array.from({ length: page === 1 ? 10 : 1 }, (_, i) =>
      ({ ...row, title: i === 6 ? 'Anime cat' : '', id: (page === 1 ? 'a' : 'b') + i })), meta: { total: 11, last_page: 2 } };
  });
  const h = harness({ wallhavenMore: provider.wallhavenMore });
  h.state.genre = 'animals';
  h.state.animeOnly = true;
  h.state.sources = [{ id: 'wallhaven', configured: true }];
  h.state.items = [{ id: 'neko', source: 'nekos', title: 'Fox in the forest', tags: ['animals'] }];
  for (const [nextPage, ids] of [[2, []], [4, ['a8']], [null, ['a8', 'b0']]]) {
    await h.run('loadMoreWallhaven()');
    assert.deepEqual(Array.from(h.state.filtered, i => i.id).sort(), ids.map(id => 'wallhaven:' + id));
    assert.equal(h.run('wallhavenMorePage()'), nextPage);
  }
  assert.deepEqual(pages, [1, 2]);
  assert.equal(details.length, 11);
  assert.equal(new Set(details).size, 11);
  h.state.genre = 'people';
  h.run('renderSearch()');
  assert.ok(Array.from(h.state.filtered, i => i.id).includes('neko'));
});

function animePageRows(ids, lastPage = 1) {
  const row = { ...wallhavenResponse('sample', 1, lastPage).data[0], category: 'anime' };
  return { data: ids.map(id => ({ ...row, id })), meta: { total: ids.length, last_page: lastPage } };
}

function animeDetail(id, tags) {
  return { data: { id, purity: 'sfw', category: 'anime', tags: tags.map(name => ({ name })) } };
}

test('Wallhaven verifies orientation-only labels even when the listing claims an anime cat', async () => {
  const reads = [];
  const provider = isolatedProviders(async url => {
    const { pathname } = new URL(url);
    if (pathname.includes('/w/')) {
      const id = pathname.split('/').pop();
      reads.push(id);
      return animeDetail(id, { girl: ['1girl', 'cat'], blank: ['portrait display'], good: ['chinchilla'] }[id]);
    }
    const list = animePageRows(['girl', 'blank', 'good', 'tagged']);
    for (const row of list.data) {
      row.title = 'Anime cat';
      row.tags = row.id === 'tagged' ? ['cat'] : ['portrait display', '4K'];
    }
    return list;
  });
  const result = await provider.wallhavenPage({ genre: 'animals', animeOnly: true });
  assert.deepEqual(reads.sort(), ['blank', 'girl', 'good']);
  assert.deepEqual(result.items.map(i => i.id), ['wallhaven:good', 'wallhaven:tagged']);
});

for (const failure of ['HTTP 503', 'timeout']) {
  test('anime detail ' + failure + ' retries once and keeps the grid cursor until recovery', async t => {
    let unavailable = true, listReads = 0, detailReads = 0, cachedReads = 0;
    const server = require('node:http').createServer((_req, res) => {
      if (unavailable) res.writeHead(503).end();
      else res.end(JSON.stringify(animeDetail('whale', ['blue whale'])));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const app = wallhavenApp(tempDir(t), async (url, options) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/confirmed')) {
        cachedReads++;
        return animeDetail('confirmed', ['cat']);
      }
      if (pathname.endsWith('/whale')) {
        detailReads++;
        if (failure === 'timeout' && unavailable) throw new DOMException('detail timed out', 'TimeoutError');
        return require('../core/fetch').json('http://127.0.0.1:' + server.address().port + pathname, options);
      }
      listReads++;
      return animePageRows(['confirmed', 'whale'], 2);
    });
    const replies = [];
    const h = harness({ wallhavenMore: async (...args) => {
      const reply = await app.wallhavenMore(...args);
      replies.push(reply);
      return reply;
    } });
    h.state.animeOnly = true;
    h.state.genre = 'animals';
    h.state.sources = [{ id: 'wallhaven', configured: true }];
    await h.run('loadMoreWallhaven()');
    assert.equal(replies[0].status, 'retryable');
    assert.equal(replies[0].code, failure === 'timeout' ? 'TIMEOUT' : 'DETAIL_UNAVAILABLE');
    assert.equal(replies[0].nextPage, 1);
    assert.equal(h.run('wallhavenMorePage()'), 1);
    assert.equal(h.run('autoLoadFailures'), 1);
    assert.equal(detailReads, 2);
    assert.equal(h.state.filtered.length, 0);
    unavailable = false;
    await h.run('loadMoreWallhaven()');
    assert.deepEqual(Array.from(h.state.filtered, i => i.id).sort(), ['wallhaven:confirmed', 'wallhaven:whale']);
    assert.equal(h.run('wallhavenMorePage()'), 4);
    assert.equal(h.run('autoLoadFailures'), 0);
    assert.equal(detailReads, 3);
    assert.equal(cachedReads, 1);
    assert.equal(listReads, 1);
  });
}

test('anime detail cancellation and 429 propagate without retry while 404 skips only its own row', async () => {
  for (const fault of ['cancel', 'cooldown', 'gone', 'recover']) {
    const controller = new AbortController();
    const fatal = fault === 'cancel' ? new DOMException('canceled', 'AbortError')
      : Object.assign(Error('limited'), { status: 429, code: 'COOLDOWN', retryAt: 9234 });
    let attempts = 0;
    const provider = isolatedProviders(async url => {
      if (url.endsWith('/fault')) {
        attempts++;
        if (fault === 'cancel') controller.abort(fatal);
        if (fault === 'gone') throw Object.assign(Error('gone'), { status: 404 });
        if (fault === 'recover') {
          if (attempts === 1) throw Object.assign(Error('gateway'), { status: 502 });
          return animeDetail('fault', ['whale']);
        }
        throw fatal;
      }
      if (url.endsWith('/good')) return animeDetail('good', ['chinchilla']);
      return animePageRows(['fault', 'good'], 2);
    });
    const page = provider.wallhavenPage({ genre: 'animals', animeOnly: true, signal: controller.signal });
    if (fault === 'cancel' || fault === 'cooldown') await assert.rejects(page, err => err === fatal);
    else {
      const result = await page;
      assert.deepEqual(result.items.map(i => i.id), fault === 'gone' ? ['wallhaven:good'] : ['wallhaven:fault', 'wallhaven:good']);
      assert.equal(result.nextPage, 4);
    }
    assert.equal(attempts, fault === 'recover' ? 2 : 1);
  }
});

test('AI keeps a single Wallhaven query and finds the ninth anime animal after an empty batch', async () => {
  const cursors = [], reads = [];
  let listReads = 0;
  const provider = isolatedProviders(async url => {
    const { pathname } = new URL(url);
    if (pathname.includes('/w/')) {
      const id = pathname.split('/').pop();
      reads.push(id);
      return animeDetail(id, id === 'slot9' ? ['blue whale'] : ['cat', '1girl']);
    }
    listReads++;
    return animePageRows(Array.from({ length: 17 }, (_, i) => 'slot' + (i + 1)));
  });
  const result = await require('../core/ai-search').search({ prompt: 'whale', context: { genre: 'animals', animeOnly: true },
    fetchFn: async () => Response.json({}), providers: { wallhavenPage: options => {
      cursors.push([options.query, options.ratio, options.page]);
      return provider.wallhavenPage(options);
    } } });
  assert.deepEqual(cursors, [['whale', 'any', 1], ['whale', 'any', 2]]);
  assert.deepEqual(result.items.map(i => i.id), ['wallhaven:slot9']);
  assert.equal(listReads, 1);
  assert.equal(reads.length, 16);
});

test('landscape layout metadata alone cannot replace verified landscape tags', async () => {
  const reads = [];
  const provider = isolatedProviders(async url => {
    if (url.includes('/w/')) {
      const id = url.split('/').pop();
      reads.push(id);
      return animeDetail(id, id === 'real' ? ['mountain landscape'] : ['landscape orientation']);
    }
    const list = animePageRows(['layout', 'real']);
    for (const item of list.data) Object.assign(item, { title: 'Anime landscape', tags: ['landscape display'] });
    return list;
  });
  const result = await provider.wallhavenPage({ genre: 'landscape', animeOnly: true });
  assert.deepEqual(reads, ['layout', 'real']);
  assert.deepEqual(result.items.map(item => item.id), ['wallhaven:real']);
});

test('AI uses its original deadline when an empty anime batch leads to a slow next page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pages = [], started = Promise.withResolvers();
  const pending = require('../core/ai-search').search({ prompt: 'whale', context: { genre: 'animals', animeOnly: true },
    timeoutMs: 1000, fetchFn: async () => Response.json({}), providers: { wallhavenPage: ({ page, signal }) => {
      pages.push(page);
      if (page === 1) return Promise.resolve({ items: [], nextPage: 2 });
      started.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    } } });
  await started.promise;
  t.mock.timers.tick(1000);
  const result = await pending;
  assert.deepEqual(pages, [1, 2]);
  assert.equal(result.status, 'timeout');
  assert.ok(result.issues.some(issue => issue.channel === 'Wallhaven' && issue.code === 'TIMEOUT'));
});

test('ordinary and AI search expose a retryable detail failure without consuming the cursor again', async () => {
  const pages = [];
  const retry = async ({ page }) => {
    pages.push(page);
    return { items: [], total: 48, nextPage: page, status: 'retryable', code: 'DETAIL_UNAVAILABLE' };
  };
  const context = { genre: 'animals', animeOnly: true };
  const ordinary = await require('../core/providers').searchOnline({}, 'whale', 'all', 'animals', context, { sources: [
    { id: 'wallhaven', paged: true, search: () => retry({ page: 1 }) }
  ] });
  assert.deepEqual(ordinary.failed, ['wallhaven']);
  assert.equal(ordinary.issues[0].code, 'DETAIL_UNAVAILABLE');
  assert.equal(ordinary.wallhavenNextPage, 1);
  const ai = await require('../core/ai-search').search({ prompt: 'whale', context,
    fetchFn: async () => Response.json({}), providers: { wallhavenPage: retry } });
  assert.ok(ai.issues.some(issue => issue.channel === 'Wallhaven' && issue.code === 'DETAIL_UNAVAILABLE'));
  assert.deepEqual(pages, [1, 1]);
});

test('keyword search keeps page one loadable when the outer deadline expires during a Wallhaven detail', async t => {
  let recovered = false, detailSignal;
  const requests = [], more = [];
  const server = require('node:http').createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    requests.push(pathname);
    if (pathname.endsWith('/search')) {
      const send = () => res.end(JSON.stringify(animePageRows(['whale'])));
      if (recovered) send();
      else setTimeout(send, 200);
    } else if (recovered) res.end(JSON.stringify(animeDetail('whale', ['blue whale'])));
    // The first detail stays in flight until the search deadline closes the socket.
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const provider = isolatedProviders((url, options) => {
    const { pathname, search } = new URL(url);
    if (!recovered && pathname.includes('/w/')) detailSignal = options.signal;
    return require('../core/fetch').json('http://127.0.0.1:' + server.address().port + pathname + search, options);
  });
  const app = openApp(tempDir(t), fakeDesktop(screens('left', 'main')), null, { modules: {
    './core/fetch': require('../core/fetch'),
    './core/providers': { ...provider, searchOnline: (...args) => provider.searchOnline(...args, { timeoutMs: 600 }) }
  } });
  const h = harness({ searchSources: app.searchSources, wallhavenMore: (...args) => {
    more.push(args.slice(0, 2));
    return app.wallhavenMore(...args);
  } });
  h.state.sources = [{ id: 'wallhaven', configured: true, searchable: true }];
  h.state.animeOnly = true;
  h.state.genre = 'animals';
  h.state.query = 'whale';
  await h.run('submitSearch()');
  assert.deepEqual(requests, ['/api/v1/search', '/api/v1/w/whale']);
  assert.equal(detailSignal.reason.name, 'TimeoutError');
  const receipt = h.run('onlineMeta');
  assert.equal(receipt.status, 'timeout');
  assert.equal(receipt.issues[0].code, 'TIMEOUT');
  assert.equal(receipt.issues[0].retryable, true);
  assert.equal(receipt.wallhavenNextPage, 1);
  assert.equal(h.$('#btn-wallhaven-more').hidden, false);
  recovered = true;
  await h.run('loadMoreWallhaven()');
  assert.deepEqual(more, [['whale', 1]]);
  assert.deepEqual(Array.from(h.state.filtered, row => row.id), ['wallhaven:whale']);
  assert.equal(h.run('wallhavenMorePage()'), null);
});

test('a parent abort or another source reaching the deadline does not turn Wallhaven cooldown into a retry page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const search = require('../core/providers').searchOnline;
  const stalled = () => new Promise(() => {});
  const limited = { id: 'wallhaven', paged: true, search: () => {
    throw Object.assign(new Error('HTTP 429'), { status: 429, code: 'COOLDOWN', retryAt: 12345 });
  } };
  const pending = search({}, 'whale', 'all', 'animals', {}, { timeoutMs: 100, sources: [limited, { id: 'slow', search: stalled }] });
  await new Promise(setImmediate);
  t.mock.timers.tick(100);
  const result = await pending;
  assert.equal(result.wallhavenNextPage, null);
  assert.deepEqual(result.issues.find(issue => issue.channel === 'wallhaven'), { channel: 'wallhaven', code: 'COOLDOWN', retryAt: 12345 });
  assert.ok(result.issues.some(issue => issue.channel === 'slow' && issue.code === 'TIMEOUT'));
  const parent = new AbortController();
  const canceled = search({}, 'whale', 'all', 'animals', { signal: parent.signal },
    { sources: [{ ...limited, search: stalled }] });
  const reason = new DOMException('caller stopped the search', 'AbortError');
  parent.abort(reason);
  await assert.rejects(canceled, error => error === reason);
});

test('a failed first-page browse refresh reports the failure while load-more continues at page four', async () => {
  const sources = [{ id: 'wallhaven', configured: true }], requests = [];
  const row = id => ({ id, title: 'Anime whale', tags: ['anime', 'animals'] });
  const h = harness({ refreshSources: async () => ({ items: [], sources }),
    wallhavenMore: async (query, page, genre, _filters, refresh = false) => {
      assert.equal(query, '');
      assert.equal(genre, 'animals');
      requests.push([page, refresh]);
      if (refresh) return { status: 'retryable', code: 'DETAIL_UNAVAILABLE', items: [], nextPage: 1 };
      return { items: [row('w' + page)], nextPage: page === 1 ? 4 : null };
    } });
  h.state.sources = sources;
  h.state.animeOnly = true;
  h.state.genre = 'animals';
  await h.run('loadMoreWallhaven()');
  assert.equal(h.run('wallhavenMorePage()'), 4);
  await h.run('refresh()');
  assert.equal(h.run('wallhavenMorePage()'), 4);
  assert.equal(h.run('wallhavenBrowseFeeds.get(wallhavenBrowseKey()).nextPage'), 4);
  assert.equal(h.run('autoLoadFailures'), 0);
  assert.equal(h.$('#btn-refresh').title, h.run("t('searchUnavailable')"));
  assert.equal(h.$('#btn-wallhaven-more').hidden, false);
  await h.run('loadMoreWallhaven()');
  assert.deepEqual(requests, [[1, false], [1, true], [4, false]]);
  assert.deepEqual(Array.from(h.state.filtered, item => item.id).sort(), ['w1', 'w4']);
  assert.equal(h.run('wallhavenMorePage()'), null);
  await h.run('refresh()');
  assert.equal(h.run('wallhavenMorePage()'), null);
  assert.equal(h.$('#btn-wallhaven-more').hidden, true);
});

for (const [mask, key] of [['100', 'initial'], ['101', 'replacement']]) {
  test('pending directed recall stops before candidate details after access change ' + mask, async t => {
    const dir = tempDir(t);
    new Store(path.join(dir, 'data')).setWallhaven('101', 'initial');
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const pages = [], reads = [];
    const row = id => ({ id: 'wallhaven:' + id, source: 'wallhaven', purity: 'sfw', tags: ['anime'],
      evidence: { scope: accessScope('101', 'initial') } });
    const cached = { items: [], sources: [] };
    const providers = require('../core/providers');
    const api = openApp(dir, fakeDesktop(screens('left', 'primary')), null, { modules: {
      './core/fetch': require('../core/fetch'), './core/similar': require('../core/similar'),
      './core/providers': { ...providers, loadCached: () => cached, loadAll: async () => cached,
        wallhavenPage: async options => {
          pages.push(options);
          if (options.query === 'like:one') return { items: [row('two')] };
          started.resolve();
          return pending.promise;
        },
        wallhavenTags: async (item, access, signal) => {
          reads.push({ id: item.id, signal });
          return [{ id: 3, name: 'Hatsune Miku', category: 'Characters' }];
        }
      }
    } });
    const result = api.findSimilar(row('one'), [], {});
    await started.promise;
    assert.deepEqual(pages.map(p => p.query), ['like:one', 'id:3']);
    assert.ok(pages.every(p => p.recall && p.signal === reads[0].signal));
    await api.setWallhaven(mask, key);
    assert.equal(reads[0].signal.aborted, true);
    pending.resolve({ items: [row('late')] });
    assert.deepEqual(await result, []);
    await new Promise(setImmediate);
    assert.deepEqual(reads.map(r => r.id), ['wallhaven:one']);
  });
}


test('the production similar IPC returns independently verified directed hits through the renderer', async t => {
  const providers = require('../core/providers');
  const row = (id, tags) => ({ id: 'wallhaven:' + id, source: 'wallhaven', purity: 'sfw', tags,
    title: 'Convention photography', evidence: { tags: [], category: 'anime', scope: accessScope() },
    width: 1920, height: 1080, ratio: '16:9' });
  const pages = [];
  const api = openApp(tempDir(t), fakeDesktop(screens('left', 'primary')), null, { modules: {
    './core/fetch': require('../core/fetch'), './core/similar': require('../core/similar'),
    './core/providers': { ...providers,
      wallhavenPage: async opts => {
        pages.push(opts);
        return { items: [opts.query === 'id:3' ? row('match', ['anime']) : row('generic', ['anime', '1girl'])] };
      },
      wallhavenTags: async item => item.id.endsWith(':generic') ? [] : { scope: accessScope(), category: 'anime',
        title: 'Hatsune Miku', tags: [{ id: 3, name: 'Hatsune Miku', category: 'Characters' }] }
    }
  } });
  const h = harness({ findSimilar: api.findSimilar, beginSimilar: api.beginSimilar, similarCurrent: api.similarCurrent, cancelSimilar: api.cancelSimilar });
  h.open('seed');
  h.state.current = row('seed', ['anime']);
  h.state.animeOnly = true;
  h.state.genre = 'people';
  const dialog = h.$('#similar-dialog');
  dialog.showModal = () => { dialog.open = true; };
  await h.run('openSimilar()');
  assert.deepEqual(pages.map(p => p.query), ['like:seed', 'id:3']);
  assert.ok(pages.every(p => p.animeOnly && p.genre === 'people'));
  const grid = h.$('#similar-grid');
  assert.equal(grid.children.length, 1);
  assert.equal(grid.children[0].title, '同为初音未来');
});

function wallImage(id, tags) {
  return { id, purity: 'sfw', category: 'anime', tags, dimension_x: 1920, dimension_y: 1080,
    path: 'https://w.wallhaven.cc/full/' + id, thumbs: { small: 'https://th.wallhaven.cc/' + id } };
}

for (const entry of ['sources:search', 'ai:search']) {
  test(entry + ' character result finds a scoped Wallhaven recommendation directly', async t => {
    const tag = { id: 3, name: 'Hatsune Miku', category: 'Characters', alias: 'Miku Hatsune' };
    const fromList = entry === 'ai:search';
    const origin = fromList ? 'wallhaven-list' : 'wallhaven-detail';
    const filters = { genre: 'all', animeOnly: true };
    const api = openApp(tempDir(t), {}, null, {
      fetch: async (url, options) => {
        const { hostname, pathname, searchParams } = new URL(url);
        if (hostname !== 'wallhaven.cc') return Response.json([]);
        const key = options.headers['X-API-Key'];
        assert.ok(['fixture-first', 'fixture-second'].includes(key));
        const seed = wallImage('seed', [tag]);
        if (pathname.endsWith('/search')) {
          assert.equal(searchParams.get('q'), 'id:3');
          return Response.json({ data: [fromList ? seed : { ...seed, tags: undefined }] });
        }
        assert.equal(pathname, '/api/v1/w/seed');
        return Response.json({ data: seed });
      },
      modules: {
        './core/fetch': require('../core/fetch'), './core/ai-search': require('../core/ai-search'),
        './core/similar': require('../core/similar'),
        './core/providers': isolatedProviders(async url => {
          const { pathname, searchParams } = new URL(url);
          const match = wallImage('match', [tag]);
          if (pathname.endsWith('/search')) return { data: searchParams.get('q') === 'id:3' ? [match] : [] };
          // The directed lookup needs the tag from the character search result.
          return { data: pathname.endsWith('/match') ? match : wallImage('seed', []) };
        })
      }
    });
    async function search(key) {
      await api.setWallhaven('100', key);
      const result = fromList ? await api.aiSearch('character', tag.name, filters) :
        await api.searchSources(tag.name, filters.genre, filters);
      assert.deepEqual(result.items.map(item => item.id), ['wallhaven:seed']);
      const [seed] = result.items;
      assert.equal(seed.evidence.scope, accessScope('100', key));
      assert.deepEqual(seed.evidence.tags, [{ id: 3, name: tag.name, category: tag.category, aliases: [tag.alias], origin }]);
      assert.ok(!JSON.stringify(result).includes(key));
      return seed;
    }
    const first = await search('fixture-first');
    const recommend = async (seed, ticket) => (await api.findSimilar(seed, [], filters, ticket)).map(row => row.item.id);
    assert.deepEqual(await recommend(first, api.beginSimilar()), ['wallhaven:match']);
    const second = await search('fixture-second');
    const ticket = api.beginSimilar();
    assert.equal(api.similarCurrent(ticket), true);
    assert.deepEqual(await api.findSimilar(first, [], filters, ticket), []);
    assert.deepEqual(await recommend(second, ticket), ['wallhaven:match']);
  });
}

test('like reserves its first detail and verifies a seventh hit promoted by catalog evidence', async t => {
  const reads = [], pages = [];
  let active = 0, peak = 0;
  const character = { id: 3, name: 'Hatsune Miku', category: 'Characters' };
  const providers = isolatedProviders(async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/search')) {
      const query = searchParams.get('q');
      pages.push(query);
      return { data: query === 'like:seed' ? Array.from({ length: 7 }, (_, i) => wallImage(String(i + 1), [])) : [] };
    }
    const id = pathname.split('/').pop();
    reads.push(id);
    peak = Math.max(peak, ++active);
    await new Promise(setImmediate);
    active--;
    const tags = id === 'seed' ? [character, 'night'] : id === '7' ? [character] : [];
    return { data: wallImage(id, tags) };
  });
  const api = openApp(tempDir(t), {}, null, {
    fetch: async () => new Response(null, { status: 404 }),
    modules: {
      './core/fetch': require('../core/fetch'), './core/providers': providers, './core/similar': require('../core/similar')
    }
  });
  const item = (id, tags) => ({ id: 'wallhaven:' + id, source: 'wallhaven', purity: 'sfw',
    evidence: { scope: accessScope(), category: 'anime', tags } });
  const rows = await api.findSimilar(item('seed', []), [item('7', ['night'])], { animeOnly: true });
  assert.deepEqual(pages, ['like:seed', 'id:3', 'night']);
  assert.deepEqual(reads, ['seed', '1', '7', '2', '3', '4', '5']);
  assert.equal(peak, 2);
  assert.deepEqual(rows.map(row => row.item.id), ['wallhaven:7']);
  assert.deepEqual(rows[0].recallSources, ['native', 'catalog']);
  assert.deepEqual(rows[0].entity.sources, ['wallhaven-detail', 'wallhaven-detail']);
  assert.deepEqual(rows[0].themes.map(theme => theme.key), ['night']);
});

for (const method of ['favorite', 'history']) {
  test(method + ' round trip keeps only currently scoped Wallhaven evidence in similar IPC', async t => {
    const dir = tempDir(t), data = path.join(dir, 'data');
    const providers = isolatedProviders(async (url, opts) => {
      const tags = opts.headers['X-API-Key'] === 'key-a' ? ['Hatsune Miku'] : [];
      return { data: url.includes('/search?') ? [wallImage('saved', tags)] : wallImage('saved', tags) };
    });
    const store = new Store(data);
    store.setWallhaven('100', 'key-a');
    const { items: [item] } = await providers.wallhavenPage({ access: providers.wallhavenAccess('100', 'key-a') });
    const save = row => method === 'favorite' ? store.toggleFavorite(row) : store.pushHistory(row);
    save(item);
    const { evidence, ...legacy } = item;
    save({ ...legacy, id: 'wallhaven:legacy', fullUrl: legacy.fullUrl + 'old' });
    const field = method === 'favorite' ? 'favorites' : 'history';
    const reloaded = new Store(data).state[field];
    assert.deepEqual(reloaded.find(i => i.id === item.id).evidence, evidence);
    assert.equal(evidence.scope, accessScope('100', 'key-a'));

    const api = openApp(dir, {}, null, { modules: {
      './core/fetch': require('../core/fetch'), './core/similar': require('../core/similar'),
      './core/providers': providers
    } });
    const ref = { id: 'local:miku', source: 'local', tags: ['Hatsune Miku'] };
    assert.deepEqual((await api.findSimilar(ref, [], {})).map(r => r.item.id), [item.id]);
    await api.setWallhaven('100', 'key-b');
    assert.deepEqual(await api.findSimilar(ref, reloaded, {}), []);
    assert.deepEqual(await api.findSimilar(item, [ref], {}), []);
    assert.deepEqual(await api.findSimilar(legacy, [ref], {}), []);
  });
}

for (const hide of ['close to tray', 'global shortcut']) {
  test(hide + ' aborts detail reads and invalidates the panel across hide and show', async t => {
    const pending = Promise.withResolvers(), next = Promise.withResolvers();
    const signals = [];
    const tag = { id: 3, name: 'Hatsune Miku', category: 'Characters' };
    const providers = isolatedProviders(async (url, { signal }) => {
      if (url.includes('/search?')) return { data: [] };
      signals.push(signal);
      return signals.length === 1 ? pending.promise : next.promise;
    });
    const events = { shortcuts: new Map() };
    const api = openApp(tempDir(t), {}, null, { windowEvents: events, modules: {
      './core/fetch': require('../core/fetch'), './core/providers': providers, './core/similar': require('../core/similar')
    } });
    const h = harness({ on: api.on, findSimilar: api.findSimilar, beginSimilar: api.beginSimilar, similarCurrent: api.similarCurrent, cancelSimilar: api.cancelSimilar });
    const dialog = h.$('#similar-dialog'), grid = h.$('#similar-grid');
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    h.open('seed');
    h.state.current = { id: 'wallhaven:seed', source: 'wallhaven', purity: 'sfw',
      evidence: { scope: accessScope(), category: 'anime', tags: [] } };
    h.state.animeOnly = true;
    h.state.filtered = [{ id: 'current', title: 'Current', tags: ['Hatsune Miku'] }];
    const first = h.run('openSimilar()');
    const version = h.run('similarRequest');
    const toggle = events.shortcuts.get('CommandOrControl+Alt+W');
    if (hide === 'global shortcut') toggle();
    else events.window.emit('close', { preventDefault() {} });
    assert.equal(signals[0].aborted, true);
    assert.equal(events.window.isVisible(), false);
    assert.ok(h.run('similarRequest') > version);
    assert.equal(dialog.open, false);
    if (hide === 'close to tray') {
      pending.resolve({ data: wallImage('seed', ['obsolete']) });
      await new Promise(setImmediate);
    }
    toggle();
    await first;
    assert.equal(grid.children.length, 0);
    const fresh = h.run('openSimilar()');
    assert.equal(signals.length, 2); // The late detail did not fill the provider cache.
    pending.resolve({ data: wallImage('seed', ['obsolete']) });
    dialog.fire('close'); // The previous dialog's queued close event.
    assert.equal(signals[1].aborted, false);
    next.resolve({ data: wallImage('seed', [tag]) });
    await fresh;
    assert.equal(grid.children.length, 1);
    assert.equal(grid.children[0].title, '同为初音未来');
  });
}

test('a similar reply already returned by IPC cannot repaint after hiding and reopening', async t => {
  const events = { shortcuts: new Map() };
  const api = openApp(tempDir(t), {}, null, { windowEvents: events, modules: {
    './core/fetch': require('../core/fetch'), './core/providers': isolatedProviders(async () => ({ data: [] })),
    './core/similar': require('../core/similar')
  } });
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  let calls = 0;
  const h = harness({ on: api.on, beginSimilar: api.beginSimilar, similarCurrent: api.similarCurrent, cancelSimilar: api.cancelSimilar, async findSimilar(...args) {
    const rows = await api.findSimilar(...args);
    if (++calls === 1) { arrived.resolve(rows); await release.promise; }
    return rows;
  } });
  const dialog = h.$('#similar-dialog'), grid = h.$('#similar-grid');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  h.open('seed');
  h.state.current.tags = ['Hatsune Miku'];
  h.state.animeOnly = true;
  const item = title => ({ id: title, title, tags: ['Hatsune Miku'] });
  h.state.filtered = [item('Old')];
  const old = h.run('openSimilar()');
  assert.equal((await arrived.promise)[0].item.id, 'Old');
  await api.hide();
  assert.equal(dialog.open, false);
  const toggle = events.shortcuts.get('CommandOrControl+Alt+W');
  toggle();
  h.state.filtered = [item('New')];
  await h.run('openSimilar()');
  release.resolve();
  await old;
  assert.deepEqual(grid.children.map(button => button.children[1].textContent), ['New']);
});

for (const outcome of ['503', 'timeout', '404', 'shared deadline']) {
  test('reference thumbnail policy honors the shared IPC deadline for ' + outcome, async t => {
    const fetchStarted = Promise.withResolvers(), slow = Promise.withResolvers();
    const deadlines = new Map(), urls = [];
    t.mock.method(AbortSignal, 'timeout', ms => {
      const timer = new AbortController();
      deadlines.set(ms, timer);
      return timer.signal;
    });
    const api = openApp(tempDir(t), {}, null, { modules: {
      './core/fetch': require('../core/fetch'), './core/providers': isolatedProviders(async () => ({ data: [] })),
      './core/similar': require('../core/similar')
    }, fetch: async url => {
      urls.push(url);
      if (url.endsWith('/candidate')) return slow.promise;
      fetchStarted.resolve();
      if (outcome === 'timeout' || outcome === 'shared deadline') return new Promise(() => {});
      return new Response(null, { status: Number(outcome) });
    } });
    const item = id => ({ id, tags: ['Hatsune Miku'], thumbUrl: 'https://source-status.test/' + id });
    const finding = api.findSimilar(item('seed'), [item('candidate')], {});
    await fetchStarted.promise;
    if (outcome === 'shared deadline') {
      deadlines.get(8000).abort();
      assert.deepEqual(await finding, []);
      assert.deepEqual(urls, [item('seed').thumbUrl]);
      return;
    }
    if (outcome === 'timeout') deadlines.get(2200).abort();
    await new Promise(setImmediate);
    assert.deepEqual(urls, (outcome === '404' ? ['seed', 'candidate'] : ['seed']).map(id => item(id).thumbUrl));
    if (outcome === '404') slow.resolve(new Response(null, { status: 404 }));
    const [row] = await finding;
    assert.equal(row.item.id, 'candidate');
    assert.equal(row.dimensions.V, 0);
    assert.equal(deadlines.get(8000).signal.aborted, false);
  });
}

test('changing the key during a thumbnail fetch leaves the shared origin available for the new IPC job', async t => {
  const started = Promise.withResolvers(), late = Promise.withResolvers(), released = Promise.withResolvers();
  const signals = [];
  const providers = isolatedProviders(async () => ({ data: [] }));
  const api = openApp(tempDir(t), {}, null, { modules: {
    './core/fetch': require('../core/fetch'), './core/providers': providers, './core/similar': require('../core/similar')
  }, fetch: async (_url, { signal }) => {
    signals.push(signal);
    if (signals.length === 1) { started.resolve(); return late.promise; }
    return new Response(null, { status: 404 });
  } });
  const ref = { id: 'ref', tags: ['Hatsune Miku'], thumbUrl: 'https://switch-key.test/ref' };
  const find = () => api.findSimilar(ref, [{ id: 'current', tags: ref.tags }], {});
  await api.setWallhaven('100', 'key-a');
  const first = find();
  await started.promise;
  await api.setWallhaven('100', 'key-b');
  assert.equal(signals[0].aborted, true);
  late.resolve(new Response(new ReadableStream({ cancel() { released.resolve(); } }),
    { status: 429, headers: { 'retry-after': '180' } }));
  assert.deepEqual(await first, []);
  await released.promise;
  assert.deepEqual((await find()).map(row => row.item.id), ['current']);
  assert.equal(signals.length, 2);
});

test('show waits for a painted panel to clear while the hidden notification is delayed', async t => {
  const events = { shortcuts: new Map() }, delayed = {};
  const api = openApp(tempDir(t), {}, null, { windowEvents: events, transport: {
    notify(channel, deliver) { delayed[channel] = deliver; }
  }, modules: {
    './core/fetch': require('../core/fetch'), './core/providers': isolatedProviders(async () => ({ data: [] })),
    './core/similar': require('../core/similar')
  } });
  const h = harness({ ...api, bootstrap: () => new Promise(() => {}) });
  const dialog = h.$('#similar-dialog'), grid = h.$('#similar-grid');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  h.open('seed');
  h.state.current.tags = ['Hatsune Miku'];
  h.state.animeOnly = true;
  h.state.filtered = [{ id: 'old', title: 'Old', tags: ['Hatsune Miku'] }];
  await h.run('openSimilar()');
  assert.equal(grid.children.length, 1);
  await api.hide();
  let shown = 0;
  events.onShow = () => {
    shown++;
    assert.equal(dialog.open, false);
    assert.equal(grid.children.length, 0);
    assert.equal(h.run('similarTicket'), null);
  };
  events.shortcuts.get('CommandOrControl+Alt+W')();
  assert.equal(events.window.isVisible(), false);
  delayed['similar:before-show']();
  assert.equal(shown, 1);
  assert.equal(events.window.isVisible(), true);
  delayed['similar:hidden']();
});

test('delayed window:hide cannot hide the reopened window or abort its new result', async t => {
  const events = { shortcuts: new Map() };
  const delayed = Promise.withResolvers(), result = Promise.withResolvers();
  let signal;
  const api = openApp(tempDir(t), {}, null, { windowEvents: events, transport: {
    invoke(channel, deliver) { return channel === 'window:hide' ? delayed.promise.then(deliver) : deliver(); }
  }, modules: {
    './core/fetch': require('../core/fetch'), './core/providers': isolatedProviders(async () => ({ data: [] })),
    './core/similar': { ...require('../core/similar'), findSimilar(opts) { signal = opts.signal; return result.promise; } }
  } });
  const old = api.hide();
  const toggle = events.shortcuts.get('CommandOrControl+Alt+W');
  toggle();
  toggle();
  const ticket = api.beginSimilar();
  const fresh = api.findSimilar({ id: 'ref' }, [], {}, ticket);
  delayed.resolve();
  assert.equal(await old, false);
  assert.ok(events.window.isVisible() && api.similarCurrent(ticket));
  assert.equal(signal.aborted, false);
  result.resolve([{ item: { id: 'fresh' } }]);
  assert.equal((await fresh)[0].item.id, 'fresh');
});

test('late hide, find, completion and cancel stay with the originating window ticket', async t => {
  const events = { shortcuts: new Map() }, delayed = {}, reads = [];
  const api = openApp(tempDir(t), {}, null, { windowEvents: events, transport: {
    notify(channel, deliver) { if (channel === 'similar:hidden') delayed.hide = deliver; else deliver(); },
    invoke(channel, deliver) {
      if (channel === 'similar:find' && delayed.queue) {
        delayed.queue = false;
        const gate = Promise.withResolvers();
        delayed.invoke = () => gate.resolve(deliver());
        return gate.promise;
      }
      return deliver();
    },
    send(channel, deliver) { if (channel === 'similar:cancel') delayed.cancel = deliver; else deliver(); }
  }, modules: {
    './core/fetch': require('../core/fetch'), './core/providers': isolatedProviders(async () => ({ data: [] })),
    './core/similar': { ...require('../core/similar'), findSimilar(opts) {
      const gate = Promise.withResolvers();
      reads.push({ ...gate, ...opts });
      return gate.promise;
    } }
  } });
  const peer = events.peer();
  const elsewhere = peer.findSimilar({ id: 'peer' }, [], {});
  const h = harness({ ...api, bootstrap: () => new Promise(() => {}) });
  h.open('seed');
  const dialog = h.$('#similar-dialog'), grid = h.$('#similar-grid');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; dialog.fire('close'); };
  const first = h.run('openSimilar()');
  const old = h.run('similarTicket');
  dialog.close();
  delayed.queue = true;
  const queued = h.run('openSimilar()');
  const queuedTicket = h.run('similarTicket');
  await api.hide();
  assert.ok(reads[1].signal.aborted);
  assert.equal(api.beginSimilar(), null);
  assert.deepEqual(await api.findSimilar({ id: 'hidden' }, [], {}, queuedTicket), []);
  events.shortcuts.get('CommandOrControl+Alt+W')();
  const fresh = h.run('openSimilar()'); // The old hide notification is still queued.
  const next = h.run('similarTicket');
  assert.ok(next.generation > old.generation && next.requestId > queuedTicket.requestId);
  delayed.hide();
  delayed.cancel();
  delayed.invoke();
  const result = title => [{ item: { id: title, title, medium: 'photo' }, shared: [] }];
  reads[1].resolve(result('old'));
  await Promise.all([first, queued]);
  assert.ok(dialog.open);
  assert.equal(grid.children.length, 0);
  assert.equal(reads.length, 3);
  assert.ok(!reads[0].signal.aborted && !reads[2].signal.aborted);
  reads[0].resolve(result('peer'));
  reads[2].resolve(result('new'));
  assert.equal((await elsewhere)[0].item.title, 'peer');
  await fresh;
  assert.deepEqual(grid.children.map(button => button.children[1].textContent), ['new']);
});

test('unscoped saved IDs recover references and candidates only from current authorized details', async t => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'data'));
  store.setWallhaven('100', 'current-key');
  const legacy = id => ({ id: 'wallhaven:' + id, source: 'wallhaven', purity: 'sfw',
    title: 'obsolete-title', tags: ['Hatsune Miku'], fullUrl: 'https://old.invalid/old-key' });
  for (const id of ['ok', 'empty', 'denied', 'wrong']) {
    store.toggleFavorite(legacy(id));
    store.pushHistory(legacy(id));
  }
  const calls = [];
  const providers = isolatedProviders(async (url, options) => {
    assert.equal(options.headers['X-API-Key'], 'current-key');
    assert.ok(url.startsWith('https://wallhaven.cc/api/v1/'));
    if (url.includes('/search?')) return { data: [] };
    const id = url.split('/').pop();
    calls.push(id);
    return { data: { ...wallImage(id === 'wrong' ? 'other' : id, id === 'empty' ? [] : ['Hatsune Miku']),
      purity: id === 'denied' ? 'nsfw' : 'sfw' } };
  });
  const api = openApp(dir, {}, null, { modules: { './core/fetch': require('../core/fetch'),
    './core/providers': providers, './core/similar': require('../core/similar') } });
  const local = { id: 'seed', tags: ['Hatsune Miku'] };
  const [hit, ...others] = await api.findSimilar(local, [], {});
  assert.equal(others.length, 0);
  assert.equal(hit.item.id, 'wallhaven:ok');
  assert.equal(hit.item.evidence.scope, accessScope('100', 'current-key'));
  assert.equal(hit.item.fullUrl, wallImage('ok').path);
  assert.ok(hit.item.title !== 'obsolete-title');
  assert.deepEqual(calls.sort(), ['denied', 'empty', 'ok', 'wrong']);
  assert.deepEqual((await api.findSimilar(legacy('ok'), [local], {})).map(r => r.item.id), ['seed']);
  for (const id of ['empty', 'denied', 'wrong']) assert.deepEqual(await api.findSimilar(legacy(id), [local], {}), []);
});

test('untagged current index rows matching legacy IDs read fresh authorized details once', async t => {
  const dir = tempDir(t), store = new Store(path.join(dir, 'data'));
  store.setWallhaven('100', 'new-key');
  for (const id of ['current', 'empty']) store.pushHistory({ id: 'wallhaven:' + id, source: 'wallhaven',
    tags: ['Hatsune Miku', 'obsolete'] });
  const calls = [];
  const providers = isolatedProviders(async (url, { headers }) => {
    if (url.includes('/search?')) return { data: [] };
    assert.equal(headers['X-API-Key'], 'new-key');
    const id = url.split('/').pop();
    calls.push(id);
    return { data: wallImage(id, id === 'empty' ? [] : ['Hatsune Miku']) };
  });
  const scope = accessScope('100', 'new-key');
  providers.loadCached = () => ({ items: ['current', 'empty'].map(id => ({
    id: 'wallhaven:' + id, source: 'wallhaven', purity: 'sfw', evidence: { scope, tags: [] }
  })), sources: [] });
  const api = openApp(dir, {}, null, { modules: { './core/fetch': require('../core/fetch'),
    './core/providers': providers, './core/similar': require('../core/similar') } });
  const index = await api.setWallhaven('100', 'new-key');
  assert.equal(index.items.length, 2);
  const rows = await api.findSimilar({ id: 'ref', tags: ['Hatsune Miku'] }, [], {});
  assert.deepEqual(calls.sort(), ['current', 'empty']);
  assert.deepEqual(rows.map(row => row.item.id), ['wallhaven:current']);
  assert.equal(rows[0].item.evidence.scope, scope);
  assert.equal(rows[0].entity.sources[1], 'wallhaven-detail');
  assert.ok(!rows[0].item.tags.includes('obsolete'));
});

test('legacy recovery shares six candidate reads and stops pending recovery on key revocation', async t => {
  const dir = tempDir(t), store = new Store(path.join(dir, 'data'));
  store.setWallhaven('100', 'first-key');
  for (let i = 0; i < 12; i++) store.pushHistory({ id: 'wallhaven:saved' + i, source: 'wallhaven', tags: ['old'] });
  const calls = [], pending = Promise.withResolvers(), started = Promise.withResolvers();
  let hold = false;
  const providers = isolatedProviders(async (url, { headers, signal }) => {
    if (url.includes('/search?')) return { data: [wallImage('directed', ['Hatsune Miku'])] };
    const id = url.split('/').pop();
    calls.push({ id, key: headers['X-API-Key'], signal });
    if (hold) { started.resolve(); await pending.promise; }
    return { data: wallImage(id, ['Hatsune Miku']) };
  });
  const api = openApp(dir, {}, null, { modules: { './core/fetch': require('../core/fetch'),
    './core/providers': providers, './core/similar': require('../core/similar') } });
  const run = () => api.findSimilar({ id: 'seed', tags: ['Hatsune Miku'] }, [], {});
  assert.equal((await run()).length, 6);
  assert.equal(new Set(calls.map(c => c.id)).size, 6);
  assert.equal(calls.length, 6);
  await api.setWallhaven('100', 'next-key');
  hold = true;
  const old = run();
  await started.promise;
  await api.setWallhaven('100', 'last-key');
  const blocked = calls.slice(6);
  assert.equal(blocked.length, 2);
  assert.ok(blocked.every(c => c.key === 'next-key' && c.signal.aborted));
  pending.resolve();
  assert.deepEqual(await old, []);
  await new Promise(setImmediate);
  assert.equal(calls.length, 8);
});

test('renderer mode switches abort both character IPC directions before late 429 responses', async t => {
  const calls = [];
  const cooldown = require('../core/fetch').createCooldown();
  const api = openApp(tempDir(t), fakeDesktop(screens('main')), null, {
    modules: { './core/ai-search': { search: opts => require('../core/ai-search').search({ ...opts, cooldown }) } },
    fetch: (url, { signal }) => {
      if (new URL(url).hostname !== 'safebooru.org') return Promise.resolve(Response.json([]));
      const pending = Promise.withResolvers();
      calls.push({ signal, pending });
      return pending.promise;
    }
  });
  const h = harness({ searchSources: api.searchSources, cancelSources: api.cancelSources,
    aiSearch: api.aiSearch, aiCancel: api.aiCancel, on: api.on });
  h.state.animeOnly = true;
  h.$('#search').value = 'Frieren';
  h.$('#search').fire('input');
  const first = h.run('submitSearch()');
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  h.$('#btn-ai-mode').fire('click');
  await new Promise(setImmediate);
  assert.ok(calls[0].signal.aborted);
  assert.equal(calls.length, 2);
  calls[0].pending.resolve(new Response('', { status: 429 }));
  await first;
  h.$('#btn-ai-mode').fire('click');
  assert.ok(calls[1].signal.aborted);
  calls[1].pending.resolve(new Response('', { status: 429 }));
  await new Promise(setImmediate);
  const third = h.run('submitSearch()');
  await new Promise(setImmediate);
  assert.equal(calls.length, 3);
  calls[2].pending.resolve(Response.json([]));
  await third;
  assert.doesNotThrow(() => cooldown.check('https://safebooru.org'));
});

function reviewSearchApp(t, { fetch, searchOnline, favorites = [] } = {}) {
  const dir = tempDir(t);
  const saved = new Store(path.join(dir, 'data'));
  for (const item of favorites) {
    saved.toggleFavorite(item);
    if (item.customName) saved.renameFavorite(item.id, item.customName);
  }
  const providers = require('../core/providers');
  const api = openApp(dir, {}, null, { fetch, modules: {
    './core/providers': { ...providers, searchOnline, loadCached: () => ({ items: [], sources: [] }) },
    './core/ai-search': require('../core/ai-search')
  } });
  const dispatched = [];
  const h = harness({ searchSources(...args) {
    const result = api.searchSources(...args);
    dispatched.push(result);
    return result;
  }, setSettings() {} });
  h.state.animeOnly = true;
  h.state.sources = [{ id: 'wallhaven', configured: true, searchable: true }];
  h.run('setFavorites')(saved.state.favorites);
  const input = h.$('#search');
  h.document.activeElement = input;
  function type(word) { input.value = word; input.fire('input'); }
  async function enter() {
    const count = dispatched.length;
    h.document.fire('keydown', { key: 'Enter' });
    const result = count < dispatched.length && await dispatched.at(-1);
    await new Promise(setImmediate);
    return result;
  }
  return { api, h, type, enter, dispatched };
}

test('ordinary Enter separates a Wiki miss, a catalog conflict, cross-work homonyms and an unavailable Wiki', async t => {
  const fallbacks = [], wikiWords = [];
  const { h, type, enter } = reviewSearchApp(t, {
    fetch: async url => {
      const u = new URL(url), q = u.searchParams.get('search[other_names_match]');
      if (q === '月霞') return new Response('', { status: 503 });
      if (q) wikiWords.push(q);
      return Response.json(q === '夏星' ? ['north', 'south'].map(work => ({
        title: 'star_(' + work + ')', other_names: [q], tag: { category: 4 }
      })) : []);
    },
    searchOnline: async (_, q) => { fallbacks.push(q); return { items: [], failed: [], issues: [] }; }
  });
  h.state.items = [{ id: 'cached:moon', title: '月霞草地', medium: 'illustration' }];
  for (const [q, expected] of [['流萤', /补充作品/], ['夏星', /补充作品/], ['月霞', /暂不可达/], ['雨滴声', /没有|未找到|无|暂无/]]) {
    type(q);
    if (q === '月霞') assert.deepEqual(Array.from(h.state.filtered, i => i.id), ['cached:moon']);
    const result = await enter();
    assert.equal(result.genericQuery === true, q === '雨滴声');
    assert.match(h.$('#empty-state span').textContent, expected);
    assert.equal(h.state.filtered.length, 0);
  }
  assert.deepEqual(fallbacks, ['雨滴声']);
  assert.ok(wikiWords.includes('夏星'));
});

for (const query of ['《原神》', '《原神》的壁纸']) {
  test('ordinary Enter resolves the work title in ' + query, async t => {
    const words = [], fallbacks = [];
    const { type, enter } = reviewSearchApp(t, {
      fetch: async url => {
        const u = new URL(url);
        if (u.pathname === '/wiki_pages.json') {
          const word = u.searchParams.get('search[other_names_match]');
          words.push(word);
          return Response.json(word === '原神' ? [{
            title: 'genshin_impact', tag: { category: 3 }, other_names: [word]
          }] : []);
        }
        if (u.pathname === '/tag/search') return directoryResponse(u, []);
        return Response.json([]);
      },
      searchOnline: async (_, q) => { fallbacks.push(q); return { items: [], failed: [], issues: [] }; }
    });
    type(query);
    const result = await enter();
    assert.deepEqual(words, ['原神']);
    assert.deepEqual(fallbacks, []);
    assert.equal(result.identity.tag, 'genshin_impact');
    assert.equal(result.identity.category, 3);
  });
}

test('ordinary Enter resolves explicit works before catalog hits and uses only character wiki attribution', async t => {
  const names = {
    明日香: ['souryuu_asuka_langley', 4], 初音未来: ['hatsune_miku', 4], 安柏: ['amber_(genshin_impact)', 4],
    原神: ['genshin_impact', 3], 福音战士: ['neon_genesis_evangelion', 3], 新世纪福音战士: ['neon_genesis_evangelion', 3]
  };
  const words = [], posts = [];
  const { h, type, enter } = reviewSearchApp(t, { searchOnline: assert.fail, fetch: async url => {
    const u = new URL(url), q = u.searchParams;
    if (u.pathname === '/wiki_pages.json') {
      const word = q.get('search[other_names_match]');
      words.push(word);
      const [title, category] = names[word];
      const body = word === '明日香' ? 'A character from [[Neon Genesis Evangelion]], daughter of [[Souryuu Kyouko Zeppelin]].\n\nAppears in a [[Genshin Impact]] crossover.' : '';
      return Response.json([{ title, tag: { category }, other_names: [word], body }]);
    }
    if (u.host === 'safebooru.org') {
      posts.push(url);
      return Response.json([{ id: 7, tags: 'souryuu_asuka_langley genshin_impact neon_genesis_evangelion amber_(genshin_impact)',
        width: 3840, height: 2160, rating: 'general', file_url: 'https://safebooru.org/crossover.jpg' }]);
    }
    if (u.pathname === '/tag/search') return directoryResponse(u, []);
    return Response.json([]);
  } });
  for (const [work, character, accepted, titled] of [
    ['新世纪福音战士', '明日香', true, true], ['原神', '明日香', false, true],
    ['福音战士', '初音未来', false, false], ['原神', '安柏', true, false]
  ]) {
    words.length = posts.length = 0;
    type((titled ? '《' + work + '》' : work) + '中的角色' + character);
    const result = await enter();
    assert.deepEqual(words.sort(), [work, character].sort());
    assert.equal(posts.length > 0, accepted);
    assert.deepEqual(Array.from(h.state.filtered, i => i.id), accepted ? ['safebooru:7'] : []);
    if (!accepted) assert.equal(result.characterStatus, 'characterPending');
  }
});

test('saved titles and custom names survive input and Enter without outbound traffic or search IPC', async t => {
  let external = 0;
  const outbound = () => { external++; throw new Error('Unexpected external request'); };
  const { api, h, type, enter, dispatched } = reviewSearchApp(t, { fetch: outbound, searchOnline: outbound,
    favorites: [{ id: 'local:1', source: 'local', title: '家庭相册', customName: '朝雾雪',
      tags: ['anime illustration'], medium: 'illustration' }] });
  for (const q of ['家庭相册', '朝雾雪']) {
    type(q);
    assert.equal(h.state.filtered[0]?.id, 'local:1');
    await enter();
    assert.equal(h.state.filtered[0]?.id, 'local:1');
    assert.equal((await api.searchSources(q, 'all', { animeOnly: true })).items[0].id, 'local:1');
    assert.equal((await api.aiSearch(1, q, { animeOnly: true })).items[0].id, 'local:1');
  }
  assert.equal(dispatched.length, 0);
  assert.equal(external, 0);
});

test('ordinary Enter searches forest online when only a saved photograph tag matches', async t => {
  const queries = [];
  const { h, type, enter } = reviewSearchApp(t, {
    favorites: [{ id: 'local:1', source: 'local', title: 'Afternoon', medium: 'photography', tags: ['forest'] }],
    searchOnline: async (_, q) => {
      queries.push(q);
      return { items: [{ id: 'forest:art', title: 'Woodland', medium: 'illustration' }], failed: [] };
    }
  });
  type('forest');
  await enter();
  assert.deepEqual(queries, ['forest']);
  assert.deepEqual(Array.from(h.state.filtered, i => i.id), ['forest:art']);
  h.state.animeOnly = false;
  h.run('renderSearch()');
  assert.deepEqual(Array.from(h.state.filtered, i => i.id), ['local:1']);
});

test('photo Enter bypasses anime discovery and reserves the switch for a confirmed local character', async t => {
  const calls = [];
  const { h, type, enter } = reviewSearchApp(t, {
    fetch: async url => { calls.push(url); return Response.json([]); },
    searchOnline: async (_, q) => { calls.push(q); return { items: [], failed: [], issues: [] }; }
  });
  h.state.animeOnly = false;
  for (const q of ['庭院摄影', '明日香', '流萤']) {
    type(q); await enter();
    assert.equal(h.$('#btn-character-style').hidden, true);
  }
  type('初音未来'); await enter();
  assert.equal(h.$('#btn-character-style').hidden, false);
  assert.deepEqual(calls, ['庭院摄影', '明日香', '流萤']);
});

test('ordinary Chinese fallback keeps fast results at the shared deadline and honors sender cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started;
  const sources = [
    { id: 'fast', search: async () => [{ id: 'fast', title: 'anime illustration', medium: 'illustration' }] },
    { id: 'slow', search: () => { started.resolve(); return new Promise(() => {}); } }
  ];
  const providers = require('../core/providers');
  const { api } = reviewSearchApp(t, { fetch: async () => Response.json([]),
    searchOnline: (...args) => providers.searchOnline(...args, { sources, timeoutMs: 30000 }) });
  for (const cancel of [false, true]) {
    started = Promise.withResolvers();
    const job = api.searchSources('雨声回响', 'all', { animeOnly: true });
    await started.promise;
    await new Promise(setImmediate);
    if (cancel) api.cancelSources();
    else t.mock.timers.tick(12000);
    const result = await job;
    if (cancel) assert.equal(result.canceled, true);
    else {
      assert.deepEqual(result.items.map(i => i.id), ['fast']);
      assert.equal(result.status, 'timeout');
      assert.equal(result.issues[0].code, 'TIMEOUT');
    }
  }
});


test('qualified natural-language Enter checks ownership, skips conflicting Wallhaven IDs and relaxes Konachan ratios', async t => {
  const lookups = [], searches = [], wall = [];
  const { h, type, enter } = reviewSearchApp(t, {
    fetch: async url => {
      const u = new URL(url), q = u.searchParams;
      if (u.pathname === '/wiki_pages.json') {
        const word = q.get('search[other_names_match]');
        lookups.push(word);
        const names = { 明日香: ['asuka', 4], 原神: ['genshin', 3], 福音战士: ['eva', 3] };
        return Response.json(names[word] ? [{ title: names[word][0], other_names: [word], tag: { category: names[word][1] } }] : []);
      }
      if (u.pathname === '/tag_aliases.json') return Response.json([]);
      if (u.pathname === '/tag_implications.json') return Response.json([
        { status: 'active', antecedent_name: 'asuka', consequent_name: 'eva' },
        { status: 'retired', antecedent_name: 'asuka', consequent_name: 'genshin' }
      ]);
      if (u.pathname === '/tag.json') {
        const name = q.get('name');
        return Response.json([{ name, type: name === 'asuka' ? 4 : 3 }]);
      }
      if (u.host === 'wallhaven.cc') {
        wall.push(u.pathname);
        if (u.pathname === '/tag/search') return directoryResponse(u, [11, 22]);
        return tagResponse({ id: Number(u.pathname.split('/').at(-1)), name: 'Asuka', category: 'Characters' });
      }
      const tags = q.get('tags'), safe = u.host === 'safebooru.org';
      searches.push([u.host, tags]);
      return Response.json([{ id: 1, tags: 'asuka eva genshin', rating: safe ? 'general' : 's', width: 3840,
        height: tags.includes('ratio:') ? 2159 : 2160, file_url: 'https://' + u.host + '/1.jpg' }]);
    }, searchOnline: assert.fail
  });
  Object.assign(h.state, { ratio: '16:9', resolution: 'uhd' });
  type('《原神》中的角色明日香的壁纸');
  assert.equal((await enter()).characterStatus, 'characterPending');
  assert.equal(searches.length, 0);
  assert.equal(wall.length, 0);
  type('《福音战士》中的角色明日香的高清壁纸');
  assert.equal((await enter()).identity.tag, 'asuka');
  assert.deepEqual(Array.from(h.state.filtered, i => i.source).sort(), ['konachan', 'safebooru']);
  assert.deepEqual(lookups, ['明日香', '原神', '明日香', '福音战士']);
  assert.deepEqual(wall, ['/tag/search', '/tag/search', '/api/v1/tag/11', '/api/v1/tag/22']);
  assert.deepEqual(searches.filter(([host]) => host === 'konachan.net').map(([, tags]) => tags.includes('ratio:16:9')), [true, false]);
  assert.ok(searches.filter(([host]) => host === 'safebooru.org').every(([, tags]) =>
    tags.includes('width:>=2160 height:>=2160') && !tags.includes('ratio:')));
});
