'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function fakeEngine({ read, write, hooks, writes, jobs = [], locks = [] }) {
  return { canResumeWriter: () => true, ...hooks.engine, async run(action, args) {
    const state = read();
    if (action === 'desktop') return hooks.desktop ? hooks.desktop(state) : { ok: true, desktop: state };
    if (action === 'status') return { ok: true, monitors: state.monitors };
    if (action === 'measure') return { ok: true, width: 100, height: 80 };
    if (action === 'lock') { locks.push(args.image); return { ok: true }; }
    const plan = JSON.parse(fs.readFileSync(args.planFile));
    if (action === 'compose') {
      jobs.push(...plan.jobs);
      for (const job of plan.jobs) fs.writeFileSync(job.output, 'composed');
      await hooks.compose?.();
      return { ok: true };
    }
    assert.equal(action, 'batch');
    assert.deepEqual(plan.before, state);
    const commit = (changes = plan.changes) => {
      for (const change of changes) {
        writes.push(change.id);
        state.monitors.find(m => m.id === change.id).wallpaper = change.wallpaper;
      }
      state.position = plan.position;
      write(state);
      return { ok: true, desktop: state };
    };
    return hooks.batch ? hooks.batch(plan, commit) : commit();
  } };
}

// The same fake engine can use a disk-backed desktop for process-exit tests.
function openApp(base, hooks = {}) {
  const file = path.join(base, 'native.json');
  const read = () => JSON.parse(fs.readFileSync(file));
  const write = desktop => fs.writeFileSync(file, JSON.stringify(desktop));
  const source = path.join(base, 'input.png');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(source, 'test image');
    write({ position: 4, color: 0, flags: 0, monitors: ['one', 'two', 'three'].map((id, i) =>
      ({ id, x: i * 800, y: 0, width: 800, height: 600, wallpaper: source })) });
  }
  const writes = [], locks = [], events = [];
  const engine = fakeEngine({ read, write, hooks, writes, locks });
  const handlers = new Map();
  const sender = { isDestroyed: () => false, send: (event, data) => events.push({ event, data }) };
  const invoke = (name, payload) => handlers.get(name)({ sender }, payload);
  let bridge;
  const electron = {
    app: { requestSingleInstanceLock: () => false, quit() {}, on() {}, setAppUserModelId() {}, getPath: () => base },
    dialog: { showSaveDialog: async () => ({ filePath: hooks.destination }) },
    contextBridge: { exposeInMainWorld(_name, api) { bridge = api; } },
    ipcRenderer: { invoke },
    ipcMain: { on() {}, handle: (name, fn) => handlers.set(name, fn) },
    protocol: { registerSchemesAsPrivileged() {} },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    screen: { getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1 }) }
  };
  const main = path.resolve(__dirname, '../main.js');
  const fromMain = createRequire(main);
  const modules = { electron, './core/wallpaper': engine, './core/motion': { createMotion: () => ({
    stop() {}, displaysChanged() {}
  }) }, './core/providers': { wallhavenAccess: require('../core/providers').wallhavenAccess,
    loadCached: () => ({ items: [], sources: [] }) } };
  let timer;
  const context = vm.createContext({ require: id => modules[id] || fromMain(id), __dirname: path.dirname(main),
    process: { env: { WSP_BASE: base }, platform: 'win32', versions: process.versions }, URL, console,
    windowDouble: { isDestroyed: () => false, webContents: sender },
    setTimeout(fn) { timer = fn; return 1; }, clearTimeout() {} });
  vm.runInContext(fs.readFileSync(main, 'utf8'), context, { filename: main });
  vm.runInContext('win = windowDouble', context);
  const preload = path.join(path.dirname(main), 'preload.js');
  vm.runInNewContext(fs.readFileSync(preload, 'utf8'), { require: () => electron }, { filename: preload });
  const apply = (options = {}) => invoke('item:apply', { item: { id: 'fixture', localPath: source },
    monitorId: null, topology: read().monitors, ...options });
  return { bridge, invoke, apply, read, write, writes, locks, events, source,
    journal: () => JSON.parse(fs.readFileSync(path.join(base, 'data', 'desktop', 'transactions.json'))),
    displayEvent() { vm.runInContext('onDisplaysChanged()', context); return timer(); } };
}

module.exports = { openApp, fakeEngine };
