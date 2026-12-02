'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalPlacement, WindowMode } = require('../core/window-mode');
const { harness, source } = require('../test-support/renderer');

const primary = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 };
const left = { id: 2, bounds: { x: -1600, y: -120, width: 1600, height: 1000 },
  workArea: { x: -1600, y: -120, width: 1600, height: 960 }, scaleFactor: 1.5 };
const secondaryBounds = { x: -1450, y: 30, width: 1200, height: 675 };

function fakeScreen() {
  return Object.assign(new EventEmitter(), {
    displays: structuredClone([primary, left]),
    getPrimaryDisplay() { return this.displays[0]; },
    getAllDisplays() { return this.displays; },
    getDisplayMatching(rect) { return this.displays.find(d => rect.x >= d.bounds.x &&
      rect.x < d.bounds.x + d.bounds.width) || this.displays[0]; }
  });
}

class FakeWindow extends EventEmitter {
  constructor(opts, screen) {
    super();
    const { x, y, width, height } = opts;
    this.screen = screen;
    this.bounds = this.normal = { x, y, width, height };
    this.fullscreen = opts.fullscreen;
    this.resizable = opts.resizable;
    this.requests = [];
    this.loads = [];
    this.events = [];
    this.webContents = { isDestroyed: () => this.isDestroyed(), send: (...args) => this.events.push(args) };
  }
  getBounds() { return this.bounds; }
  getNormalBounds() { return this.normal; }
  isFullScreen() { return this.fullscreen; }
  isDestroyed() { return !!this.destroyed; }
  isMinimized() { return false; }
  isMaximized() { return !!this.maximized; }
  isResizable() { return this.resizable; }
  isVisible() { return !!this.visible; }
  setResizable(value) { this.resizable = value; }
  setAspectRatio(value) { this.aspect = value; }
  setMinimumSize(width, height) { this.minSize = [width, height]; }
  setBounds(rect) {
    this.normal = this.bounds = { ...rect };
    this.emit('moved');
    this.emit('resized');
  }
  maximize() {
    this.maximized = true;
    this.bounds = this.screen.getDisplayMatching(this.normal).workArea;
    this.emit('maximize');
  }
  unmaximize() { this.maximized = false; this.bounds = this.normal; this.emit('unmaximize'); }
  setFullScreen(flag) { this.requests.push(flag); }
  complete(flag) {
    this.fullscreen = flag;
    this.maximized = false;
    this.bounds = flag ? this.screen.getDisplayMatching(this.normal).bounds : this.normal;
    this.emit('resized');
    this.emit(flag ? 'enter-full-screen' : 'leave-full-screen');
  }
  show() { this.visible = true; }
  hide() { this.visible = false; }
  focus() {}
  moveTop() {}
  loadFile(file) { this.loads.push(file); }
  destroy() { this.destroyed = true; this.emit('closed'); }
}

// Run actual main-process registration and startup with an in-memory store.
// Electron, the OS, timers and source providers are replaced at the boundary.
async function launch(settings = {}) {
  const handlers = new Map(), shortcuts = new Map(), windows = [];
  const screen = fakeScreen(), ipcMain = new EventEmitter();
  let menu;
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => true, whenReady: async () => {},
    setAppUserModelId() {}, quit() { this.emit('before-quit'); }
  });
  ipcMain.handle = (key, fn) => handlers.set(key, fn);
  const electron = {
    app, ipcMain, screen,
    protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    BrowserWindow: class extends FakeWindow {
      constructor(opts) { super(opts, screen); windows.push(this); }
      static fromWebContents(sender) { return windows.find(win => win.webContents === sender); }
    },
    Tray: class extends EventEmitter { setToolTip() {} setContextMenu(m) { menu = m; } },
    Menu: { buildFromTemplate: template => template },
    globalShortcut: { register: (key, fn) => shortcuts.set(key, fn) }
  };
  const modules = {
    electron, 'node:fs': { mkdirSync() {} },
    './renderer/search': require('../renderer/search'),
    './core/window-mode': { normalPlacement, WindowMode },
    './core/store': { Store: class {
      constructor() { this.state = { settings }; }
      setSettings(patch) { Object.assign(settings, patch); }
    } },
    './core/wallpaper': { warmup() {}, dispose() {} },
    './core/desktop': { createDesktop: () => ({}) },
    './core/motion': { createMotion: () => ({ quit() {} }) },
    './core/backup': { createBackup: () => ({}) }
  };
  const root = path.join(__dirname, '..');
  const inertTimer = () => ({ unref() {} });
  vm.runInNewContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), {
    require(name) {
      if (Object.hasOwn(modules, name)) return modules[name];
      // Other feature IPCs are registered but never invoked by these tests.
      if (name.startsWith('./core/')) return {};
      if (name.startsWith('node:')) return require(name);
      throw new Error('Missing fake for ' + name);
    },
    __dirname: root, process: { env: {}, platform: 'win32' },
    setTimeout: inertTimer, setInterval: inertTimer, clearTimeout() {}, clearInterval() {}
  }, { filename: 'main.js' });
  await Promise.resolve();
  return { win: windows[0], windows, app, screen, settings, shortcuts, menu, ipcMain,
    invoke: (name, args) => handlers.get(name)({ sender: windows[0].webContents }, args) };
}

test('settings, F IPC, tray, global shortcut and legacy IPC operate on one loaded renderer', async () => {
  const env = await launch({ windowMode: 'window', windowBounds: secondaryBounds });
  const { win, invoke, menu, shortcuts, windows, settings } = env;
  const renderer = win.webContents;
  const request = invoke('window:setMode', { mode: 'immersive' }); // before ready
  assert.deepEqual(win.requests, []);
  win.emit('ready-to-show');
  assert.deepEqual(win.requests, [true]);
  win.complete(true);
  assert.deepEqual(await request, { ok: true, mode: 'immersive' });
  assert.equal(win.resizable, false);
  win.hide();
  for (const [toggle, expected] of [
    [menu[1].click, false], [shortcuts.get('CommandOrControl+Alt+M'), true],
    [() => invoke('window:toggleMode'), false], [() => invoke('window:fullscreen'), true]
  ]) {
    const result = toggle();
    assert.equal(win.requests.at(-1), expected);
    win.complete(expected);
    const mode = expected ? 'immersive' : 'window';
    assert.deepEqual(await result, { ok: true, mode });
    assert.equal(invoke('window:mode').mode, mode);
    assert.equal(settings.windowMode, mode);
    assert.equal(win.events.at(-1)[0], 'window:resized');
    assert.equal(win.events.at(-1)[1].mode, mode);
    win.emit('resized');
    assert.deepEqual(win.events.at(-1), ['window:resized']);
    assert.equal(win.visible, true);
  }
  assert.equal(windows.length, 1);
  assert.equal(win.loads.length, 1);
  assert.equal(win.webContents, renderer);
  assert.equal(win.destroyed, undefined);
});

async function paintedImmersiveWindow(firstEdge = 'maximize') {
  const env = await launch({ windowMode: 'window', windowBounds: {
    ...secondaryBounds, maximized: true, resizable: false
  } });
  const { win, invoke, ipcMain, settings } = env;
  win.emit('ready-to-show');
  const entering = invoke('window:setMode', { mode: 'immersive' });
  win.complete(true);
  await entering;
  assert.equal(settings.windowBounds.maximized, true);
  win.normal = { ...primary.bounds }; // A native exit can leave transient geometry.

  const event = { sender: win.webContents };
  const sync = (channel, ticket) => { ipcMain.emit(channel, event, ticket); return event.returnValue; };
  const h = harness({
    beginSimilar: () => sync('similar:begin'),
    similarCurrent: ticket => sync('similar:current', ticket),
    findSimilar: async () => [{ item: { id: 'old', title: 'Old' }, shared: [] }]
  });
  const dialog = h.$('#similar-dialog'), grid = h.$('#similar-grid');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  h.open('seed');
  await h.run('openSimilar()');
  assert.equal(grid.children[0].children[1].textContent, 'Old');

  const edges = [], frames = [], placements = [];
  function edge(method, shows) {
    edges.push(method);
    if (!shows || win.isVisible()) return;
    win.visible = true;
    frames.push({ method, fullscreen: win.isFullScreen(), mode: invoke('window:mode').mode,
      bounds: { ...win.getBounds() }, normal: { ...win.getNormalBounds() }, maximized: win.isMaximized(),
      resizable: win.isResizable(), aspect: win.aspect, open: dialog.open, rows: grid.children.length });
  }
  win.setBounds = rect => { placements.push({ ...rect }); FakeWindow.prototype.setBounds.call(win, rect); };
  win.maximize = () => { FakeWindow.prototype.maximize.call(win); edge('maximize', firstEdge === 'maximize'); };
  win.isMinimized = () => firstEdge === 'restore' && !win.isVisible();
  win.restore = () => edge('restore', true);
  win.show = () => edge('show', true);
  const clearPanel = ticket => h.events.get('similar:hidden')(ticket);
  const acknowledge = ticket => sync('similar:cleared', ticket);
  function hide() {
    env.menu[0].click();
    const [channel, ticket] = win.events.at(-1);
    assert.equal(channel, 'similar:hidden');
    return ticket;
  }
  return { ...env, frames, edges, placements, hide, acknowledge, clearPanel, dialog, openPanel: () => h.run('openSimilar()') };
}

function assertRestoredFrame(frames, method) {
  assert.deepEqual(frames, [{ method, fullscreen: false, mode: 'window', bounds: left.workArea,
    normal: secondaryBounds, maximized: true, resizable: false, aspect: 16 / 9, open: false, rows: 0 }]);
}

for (const [entry, firstEdge] of [['tray', 'maximize'], ['Ctrl+Alt+M', 'restore'], ['Ctrl+Alt+M', 'show']]) {
  test(entry + ' restores the complete saved layout at first visibility via ' + firstEdge, async () => {
    const { win, menu, shortcuts, hide, clearPanel, acknowledge, edges, frames, dialog } =
      await paintedImmersiveWindow(firstEdge);
    const ticket = hide();
    const toggle = entry === 'tray' ? menu[1].click : shortcuts.get('CommandOrControl+Alt+M');
    const restoring = toggle();
    acknowledge({ ...ticket, generation: ticket.generation - 1 });
    assert.deepEqual(win.requests, [true]);
    assert.deepEqual(edges, []);
    assert.equal(win.isVisible(), false);
    assert.equal(dialog.open, true);
    assert.deepEqual(win.events.at(-1), ['similar:before-show', ticket]);

    clearPanel(ticket);
    assert.equal(win.isVisible(), false); // Cleanup alone has not acknowledged the ticket.
    acknowledge(ticket);
    assert.deepEqual(win.requests, [true, false]);
    assert.deepEqual(edges, []); // The native exit has been requested, but has not completed.
    win.complete(false);
    assert.deepEqual(await restoring, { ok: true, mode: 'window' });
    assert.deepEqual(win.requests, [true, false]);
    assertRestoredFrame(frames, firstEdge);
  });
}

for (const intent of ['show', 'show after timeout', 'stay hidden', 'hide again', 'return to immersive']) {
  test('native exit before panel cleanup respects the latest intent to ' + intent, async t => {
    const { win, menu, invoke, hide, clearPanel, acknowledge, edges, placements, frames } =
      await paintedImmersiveWindow();
    const restore = t.mock.method(WindowMode.prototype, 'restoreNormal');
    if (intent === 'show after timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    const exit = invoke('window:setMode', { mode: 'window' });
    assert.deepEqual(win.requests, [true, false]);
    const ticket = hide();
    if (intent !== 'stay hidden') menu[0].click();
    if (intent === 'hide again') assert.equal(invoke('window:hide', ticket.generation + 1), true);
    if (intent === 'show after timeout') {
      win.fullscreen = false;
      t.mock.timers.tick(2500);
    } else win.complete(false);
    win.emit('leave-full-screen');
    await exit;
    win.emit('moved'); // Saving the transient geometry would overwrite the deferred layout.
    acknowledge({ ...ticket, generation: ticket.generation - 1 });
    assert.equal(restore.mock.callCount(), 0);
    assert.deepEqual(placements, []);
    assert.deepEqual(edges, []);
    assert.equal(win.isVisible(), false);

    const reversal = intent === 'return to immersive' && menu[1].click();
    clearPanel(ticket);
    acknowledge(ticket);
    acknowledge(ticket);
    if (reversal) {
      assert.deepEqual(win.requests, [true, false, true]);
      assert.deepEqual(edges, []);
      win.complete(true);
      await reversal;
      assert.equal(restore.mock.callCount(), 0);
      assert.deepEqual(placements, []);
      assert.deepEqual(edges, ['show']);
      assert.equal(frames[0].fullscreen, true);
      assert.equal(frames[0].mode, 'immersive');
      assert.equal(frames[0].rows, 0);
      return;
    }
    if (intent === 'stay hidden' || intent === 'hide again') {
      assert.equal(restore.mock.callCount(), 0);
      assert.deepEqual(placements, []);
      assert.deepEqual(edges, []);
      assert.equal(win.isVisible(), false);
      menu[0].click();
    }
    win.emit('leave-full-screen');
    await Promise.resolve();
    assert.equal(restore.mock.callCount(), 1);
    assert.deepEqual(placements, [secondaryBounds]);
    assert.deepEqual(edges, ['maximize']);
    assertRestoredFrame(frames, 'maximize');
  });
}

for (const receipt of ['before timeout', 'after timeout']) {
  test('ignored native exit cancels reveal with cleanup ' + receipt, async t => {
    const { win, menu, invoke, hide, clearPanel, acknowledge, edges, placements, frames } =
      await paintedImmersiveWindow();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const exit = invoke('window:setMode', { mode: 'window' });
    assert.deepEqual(win.requests, [true, false]);
    const ticket = hide();
    menu[0].click();
    assert.deepEqual(win.events.at(-1), ['similar:before-show', ticket]);

    function assertHidden(fullscreen) {
      assert.equal(win.isFullScreen(), fullscreen);
      assert.deepEqual(edges, []); // Includes every show, restore and maximize call.
      assert.deepEqual(frames, []);
      assert.deepEqual(placements, []);
      assert.equal(win.isVisible(), false);
    }
    function deliverReceipt() {
      clearPanel(ticket);
      acknowledge(ticket);
      assertHidden(true);
    }
    assertHidden(true);
    t.mock.timers.tick(2499);
    if (receipt === 'before timeout') deliverReceipt();
    t.mock.timers.tick(1);
    assert.deepEqual(await exit, { ok: false, mode: 'immersive' });
    assertHidden(true);
    if (receipt === 'after timeout') deliverReceipt();
    win.complete(false);
    await Promise.resolve();
    assert.equal(invoke('window:mode').mode, 'window');
    assertHidden(false);

    menu[0].click();
    assertRestoredFrame(frames, 'maximize');
  });
}

test('an older exit timeout preserves an explicit retry queued behind cleanup', async t => {
  const { win, menu, invoke, hide, clearPanel, acknowledge, edges, frames } = await paintedImmersiveWindow();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const exit = invoke('window:setMode', { mode: 'window' });
  const ticket = hide();
  menu[0].click();
  const retry = invoke('window:setMode', { mode: 'window' });
  t.mock.timers.tick(2500);
  assert.deepEqual(await exit, { ok: false, mode: 'immersive' });
  clearPanel(ticket);
  acknowledge(ticket);
  assert.deepEqual(win.requests, [true, false, false]);
  assert.deepEqual(edges, []);
  assert.equal(win.isVisible(), false);
  win.complete(false);
  assert.deepEqual(await retry, { ok: true, mode: 'window' });
  assertRestoredFrame(frames, 'maximize');
});

test('an acknowledged mode change hidden again cannot reveal a subsequent hide generation', async () => {
  const { win, invoke, openPanel, hide, acknowledge, clearPanel, frames, edges, placements, menu } =
    await paintedImmersiveWindow();
  const old = hide();
  menu[0].click();
  clearPanel(old);
  acknowledge(old);
  assert.equal(win.isVisible(), true);
  edges.length = frames.length = 0;
  await openPanel();
  const current = hide();
  assert.ok(current.generation > old.generation);
  const exit = menu[1].click();
  acknowledge(old);
  assert.deepEqual(win.requests, [true]);
  clearPanel(current);
  acknowledge(current);
  assert.deepEqual(win.requests, [true, false]);
  assert.equal(invoke('window:hide', current.generation + 1), true);
  win.complete(false);
  await exit;
  acknowledge(current);
  assert.deepEqual([edges, placements, frames], [[], [], []]);
  menu[0].click();
  assertRestoredFrame(frames, 'maximize');
});

test('destroying a hidden window discards its queued native exit and cleanup receipt', async () => {
  const { win, app, windows, invoke, hide, acknowledge, frames, edges, placements, menu } =
    await paintedImmersiveWindow();
  const exit = invoke('window:toggleMode');
  const ticket = hide();
  menu[0].click();
  win.complete(false);
  win.destroy(); // The native completion is queued on the old controller.
  app.emit('second-instance');
  const replacement = windows[1];
  acknowledge(ticket);
  assert.deepEqual(await exit, { ok: false, mode: 'immersive' });
  assert.deepEqual([placements, edges, frames], [[], [], []]);
  assert.equal(replacement.isVisible(), false);
  assert.deepEqual(replacement.requests, []);
});

test('rapid toggles coalesce at native boundaries, ignoring duplicate events and transition resizes', async () => {
  const { win, invoke, settings } = await launch({ windowMode: 'window', windowBounds: secondaryBounds });
  win.emit('ready-to-show');
  const a = invoke('window:toggleMode'), b = invoke('window:toggleMode');
  assert.deepEqual(win.requests, [true]);
  win.emit('leave-full-screen'); // stale duplicate
  win.complete(true);
  win.emit('enter-full-screen');
  await Promise.resolve();
  assert.deepEqual(win.requests, [true, false]);
  const c = invoke('window:setMode', { mode: 'window' });
  win.complete(false);
  for (const result of await Promise.all([a, b, c])) assert.deepEqual(result, { ok: true, mode: 'window' });
  assert.deepEqual(win.bounds, secondaryBounds);
  assert.equal(settings.windowBounds.displayId, left.id);
  assert.equal(win.resizable, true);
});

test('restores maximized state, normal bounds and non-resizable preference on changed mixed-DPI display', async () => {
  const { win, invoke, screen } = await launch({
    windowMode: 'window', windowBounds: { ...secondaryBounds, resizable: false, maximized: true }
  });
  win.emit('ready-to-show');
  assert.equal(win.maximized, true);
  const entering = invoke('window:toggleMode');
  win.complete(true);
  await entering;
  Object.assign(screen.displays[1], { scaleFactor: 2, bounds: { x: 1920, y: 0, width: 1300, height: 800 },
    workArea: { x: 1950, y: 20, width: 1250, height: 750 } });
  const leaving = invoke('window:toggleMode');
  win.complete(false);
  await leaving;
  assert.equal(win.maximized, true);
  assert.equal(win.resizable, false);
  win.unmaximize();
  assert.deepEqual(win.bounds, { x: 2000, y: 95, width: 1200, height: 675 });
});

test('disconnected screen centers and fits on primary on fullscreen exit and reopen', async () => {
  const settings = { windowMode: 'window', windowBounds: secondaryBounds };
  const env = await launch(settings);
  env.win.emit('ready-to-show');
  const pending = env.invoke('window:toggleMode');
  env.win.complete(true);
  await pending;
  env.invoke('window:quit');
  env.win.emit('close', { preventDefault: assert.fail });
  env.win.destroy();
  const reopened = await launch(settings);
  reopened.screen.displays.pop();
  reopened.screen.displays[0].workArea = { x: 10, y: 10, width: 800, height: 600 };
  const win = reopened.win;
  assert.equal(win.isFullScreen(), true);
  win.emit('ready-to-show');
  const result = reopened.invoke('window:toggleMode');
  win.complete(false);
  await result;
  assert.deepEqual(win.bounds, { x: 10, y: 85, width: 800, height: 450 });
  assert.ok(win.minSize[0] <= 800 && win.minSize[1] <= 450);
  let prevented = false;
  win.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(win.visible, false);
  reopened.app.emit('second-instance');
  assert.equal(win.visible, true);
  assert.equal(reopened.windows.length, 1);
});

test('initial fullscreen exits to regular default size and interrupted IPC resolves on close', async () => {
  const { win, invoke } = await launch();
  win.emit('ready-to-show');
  const request = invoke('window:toggleMode');
  win.complete(false);
  await request;
  assert.ok(win.bounds.width < primary.workArea.width);
  assert.equal(win.resizable, true);
  const pending = invoke('window:toggleMode');
  win.destroy();
  assert.deepEqual(await pending, { ok: false, mode: 'window' });
});

test('startup retries an ignored fullscreen flag without saving the primary fullscreen dimensions', async () => {
  const settings = { windowMode: 'immersive', windowBounds: secondaryBounds };
  const { win, invoke } = await launch(settings);
  win.fullscreen = false;
  win.emit('ready-to-show');
  assert.deepEqual(win.requests, [true]);
  assert.deepEqual(win.bounds, primary.bounds);
  assert.deepEqual(settings.windowBounds, secondaryBounds);
  win.complete(true);
  await Promise.resolve();
  const result = invoke('window:toggleMode');
  win.complete(false);
  assert.deepEqual(await result, { ok: true, mode: 'window' });
  assert.deepEqual(win.bounds, secondaryBounds);
});

test('pre-ready exit from ignored initial fullscreen reports window mode to every caller', async () => {
  const { win, invoke, settings } = await launch({ windowMode: 'immersive', windowBounds: secondaryBounds });
  win.fullscreen = false;
  const result = invoke('window:toggleMode');
  win.emit('ready-to-show');
  assert.deepEqual(await result, { ok: true, mode: 'window' });
  assert.equal(invoke('window:mode').mode, 'window');
  assert.equal(settings.windowMode, 'window');
  assert.deepEqual(win.bounds, secondaryBounds);
});

test('native exit and synchronous re-entry events update the live renderer', async () => {
  const { win, invoke } = await launch();
  win.emit('ready-to-show');
  win.complete(false);
  await Promise.resolve();
  const bounds = { ...win.bounds };
  assert.equal(invoke('window:mode').mode, 'window');
  win.setFullScreen = function (flag) { this.complete(flag); };
  assert.deepEqual(await invoke('window:toggleMode'), { ok: true, mode: 'immersive' });
  assert.deepEqual(await invoke('window:toggleMode'), { ok: true, mode: 'window' });
  assert.deepEqual(win.bounds, bounds);
  assert.equal(win.events.at(-1)[1].mode, 'window');
});

test('old size-only preferences retain their dimensions and center on the primary work area', () => {
  assert.deepEqual(normalPlacement(fakeScreen(), { width: 1000, height: 600 }, 16 / 9).bounds,
    { x: 460, y: 220, width: 1000, height: 600 });
});

test('unusable saved dimensions reopen at the normal default size', async () => {
  const fallback = (await launch({ windowMode: 'window' })).win.bounds;
  for (const [width, height] of [[1, 1], [400000, 600]]) {
    const { win } = await launch({ windowMode: 'window', windowBounds: { width, height } });
    assert.deepEqual(win.bounds, fallback);
  }
});

test('missing native event resolves from actual state and an ignored transition can be retried', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { win, invoke } = await launch({ windowMode: 'window' });
  win.emit('ready-to-show');
  const ignored = invoke('window:toggleMode');
  t.mock.timers.tick(3000);
  assert.deepEqual(await ignored, { ok: false, mode: 'window' });
  const retry = invoke('window:toggleMode');
  win.fullscreen = true;
  t.mock.timers.tick(3000);
  assert.deepEqual(await retry, { ok: true, mode: 'immersive' });
});

test('the first F after a timed-out automatic exit requests window mode on the same window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { win, windows, invoke, settings } = await launch({ windowMode: 'window', windowBounds: secondaryBounds });
  const contents = win.webContents;
  win.emit('ready-to-show');
  const entering = invoke('window:setMode', { mode: 'immersive' });
  t.mock.timers.tick(2500);
  assert.deepEqual(await entering, { ok: false, mode: 'window' });
  assert.deepEqual(await invoke('window:setMode', { mode: 'window' }), { ok: true, mode: 'window' });

  win.complete(true); // Late entry starts the automatic exit.
  await Promise.resolve();
  assert.deepEqual(win.requests, [true, false]);
  t.mock.timers.tick(2500);
  assert.equal(win.isFullScreen(), true);
  assert.equal(settings.windowMode, 'window');

  let bridge, reply;
  vm.runInNewContext(source('preload.js'), { require: () => ({
    contextBridge: { exposeInMainWorld(_name, api) { bridge = api; } },
    ipcRenderer: { invoke(channel) { reply = invoke(channel); return reply; } }
  }) });
  const renderer = harness({ toggleWindowMode: bridge.toggleWindowMode });
  renderer.document.fire('keydown', { key: 'f' });
  assert.deepEqual(win.requests, [true, false, false]);
  let acknowledged = false;
  reply.then(() => { acknowledged = true; });
  await Promise.resolve();
  assert.equal(acknowledged, false);
  win.complete(false);
  assert.deepEqual(await reply, { ok: true, mode: 'window' });
  assert.equal(win.isFullScreen(), false);
  assert.deepEqual(win.bounds, secondaryBounds);

  win.emit('leave-full-screen'); // Delayed acknowledgement of the automatic exit.
  await Promise.resolve();
  assert.deepEqual(win.events.filter(([, data]) => data).map(([, data]) => data.mode), ['window']);
  assert.equal(invoke('window:mode').mode, 'window');
  assert.equal(settings.windowMode, 'window');
  assert.deepEqual(win.requests, [true, false, false]);
  assert.equal(windows.length, 1);
  assert.equal(win.loads.length, 1);
  assert.equal(win.webContents, contents);
});

test('F samples a native exit before its notification updates the saved mode', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { win, invoke, settings } = await launch({ windowMode: 'immersive' });
  win.emit('ready-to-show');
  win.complete(false);
  assert.equal(settings.windowMode, 'immersive');
  const reenter = invoke('window:toggleMode');
  assert.deepEqual(win.requests, [true]);
  win.complete(true);
  assert.deepEqual(await reenter, { ok: true, mode: 'immersive' });
  assert.equal(settings.windowMode, 'immersive');
});
