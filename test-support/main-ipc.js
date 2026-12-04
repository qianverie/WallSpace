'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { compileFunction } = require('node:vm');
const root = path.join(__dirname, '..');
const fromMain = createRequire(path.join(root, 'main.js'));

function openApp(base, engine, dialogFile, { modules, fetch, onInvoke, screen = new EventEmitter() } = {}) {
  const handlers = new Map();
  const ipc = new EventEmitter();
  const sender = Object.assign(new EventEmitter(), {
    id: 1, session: { fetch }, isDestroyed: () => false,
    send(channel, data) { ipc.emit(channel, {}, structuredClone(data)); }
  });
  ipc.send = (channel, ...args) => handlers.get(channel)({ sender }, ...structuredClone(args));
  ipc.invoke = async (channel, ...args) => {
    const payload = structuredClone(args);
    onInvoke?.(channel, ...payload);
    return structuredClone(await handlers.get(channel)({ sender }, ...payload));
  };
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
    const attachWindow = name === 'main.js' ? '\nwin = windowDouble; bindDisplayEvents();' : '';
    compileFunction(fs.readFileSync(filename, 'utf8') + attachWindow, ['require', '__dirname', 'process', 'windowDouble'], { filename })(
      load, root, fakeProcess, { isDestroyed: () => false, webContents: sender }
    );
  }
  return bridge;
}

module.exports = { openApp };
