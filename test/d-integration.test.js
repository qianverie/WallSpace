'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { compileFunction } = require('node:vm');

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
function fakeDesktop(monitors) {
  const state = { position: 4, color: 0, flags: 0, monitors };
  const batches = [];
  async function run(action, args) {
    if (action === 'desktop') return { ok: true, desktop: structuredClone(state) };
    if (action === 'measure') return { ok: true, width: 1, height: 1 };
    const plan = JSON.parse(fs.readFileSync(args.planFile, 'utf8'));
    if (action === 'compose') {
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
  return { run, batches };
}

function openApp(base, engine, backupFile) {
  const handlers = new Map();
  const listeners = new EventEmitter();
  const sender = {
    isDestroyed: () => false,
    send: (channel, data) => listeners.emit(channel, {}, structuredClone(data))
  };
  let bridge;
  const electron = {
    // Main registers IPC before taking its single-instance lock. Stop before
    // window creation, tray registration, timers and provider warmup.
    app: { requestSingleInstanceLock: () => false, quit() {}, on() {}, setAppUserModelId() {} },
    protocol: { registerSchemesAsPrivileged() {} },
    contextBridge: { exposeInMainWorld(_name, value) { bridge = value; } },
    ipcMain: { on() {}, handle: (channel, fn) => handlers.set(channel, fn) },
    ipcRenderer: Object.assign(listeners, {
      invoke: async (channel, ...args) =>
        structuredClone(await handlers.get(channel)({ sender }, ...structuredClone(args)))
    }),
    screen: { getPrimaryDisplay: () => ({
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1
    }) },
    dialog: {
      showSaveDialog: async () => ({ filePath: backupFile }),
      showOpenDialog: async () => ({ filePaths: [backupFile] })
    }
  };
  const doubles = {
    electron,
    './core/wallpaper': engine,
    './core/providers': { loadCached: () => ({ items: [], sources: [] }) },
    './core/ai-search': {},
    './core/fetch': {},
    './core/motion': { createMotion: () => ({ stop() {} }) }
  };
  function load(id) {
    if (Object.hasOwn(doubles, id)) return doubles[id];
    if (id.startsWith('node:') || ['./core/store', './core/desktop', './core/backup', './core/window-mode'].includes(id)) {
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
  const undo = await reopened.undoWallpaper();
  assert.equal(undo.ok, true, undo.error);
  assert.deepEqual(engine.batches.map(changes => changes.map(m => m.id)), [['left'], ['left']]);
  assert.deepEqual(fs.readFileSync(monitors[0].wallpaper), png);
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
