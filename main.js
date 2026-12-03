'use strict';
const {
  app, BrowserWindow, ipcMain, Tray, Menu, globalShortcut, nativeImage,
  protocol, screen, shell, dialog, session
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { Store } = require('./core/store');
const { normalPlacement, WindowMode } = require('./core/window-mode');
const providers = require('./core/providers');
const wallpaper = require('./core/wallpaper');
const { createDesktop } = require('./core/desktop');
const { createBackup } = require('./core/backup');
const { exportImage } = require('./core/image-export');
const { createMotion } = require('./core/motion');
const aiSearch = require('./core/ai-search');
const { favoriteNameMatches, terms, normalizeGenre, characterQuery, matchesGenre, matchesAnimeStyle } = require('./renderer/search');
const { download, searchStatus, within } = require('./core/fetch');

const ROOT = __dirname;
const APP_ICON = path.join(ROOT, 'assets', 'wallscape.ico');
const IN_ASAR = ROOT.includes('app.asar');
// Portable build: app.asar is read-only, so all writable state lives beside
// the runtime, not inside the archive. WSP_BASE is set by 启动.cmd.
const BASE = process.env.WSP_BASE
  ? path.resolve(process.env.WSP_BASE)
  : (IN_ASAR ? path.resolve(ROOT, '..', '..', '..') : ROOT);
const DATA = path.join(BASE, 'data');
const CACHE = path.join(BASE, 'cache');

const SELFTEST = Boolean(
  process.env.WS_SHOT === '1' || process.env.WS_SELFTEST === '1' ||
  process.env.WS_SEARCH || process.env.WS_MODE
);
// Self-check runs coexist with a user-launched instance: isolate BOTH the
// Electron userData (single-instance lock / Chromium cache) AND the app state,
// so a probe never reads or overwrites the user's filters and window bounds.
if (SELFTEST) app.setPath('userData', path.join(DATA, 'selftest-profile'));
const STATE_DIR = SELFTEST ? path.join(DATA, 'selftest-state') : DATA;
fs.mkdirSync(STATE_DIR, { recursive: true });
const store = new Store(STATE_DIR);
fs.mkdirSync(CACHE, { recursive: true });
app.isQuitting = false;
if (process.platform === 'win32') app.setAppUserModelId('Wallspace.Desktop');

protocol.registerSchemesAsPrivileged([
  { scheme: 'wsp', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
]);

let win = null;
let tray = null;
let items = [];
let sourcesState = [];
let wallhavenPending = null, wallhavenSeedTimer = null, wallhavenSeedsStarted = false;
const wallhavenFirstPages = new Map();
const wallhavenFirstRequests = new Map();
let sourcesRevision = 0;
let wallhavenRevision = 0;
let wallhavenAccessRevision = 0;
let lastAppliedId = null;
let applying = false;
let displayTimer;
let displayStatus = null;
let displayRead = null;
let displayRevision = 0;
let removalRevision = 0;
let modeController = null;
let windowMode = store.state.settings.windowMode === 'window' ? 'window' : 'immersive';
// Self-check override: WS_MODE=window proves the regular window renders.
if (process.env.WS_MODE === 'window' || process.env.WS_MODE === 'immersive') {
  windowMode = process.env.WS_MODE;
}

/* ---------- current wallpaper as an in-memory data URL for the paper layer ---------- */
function wallpaperCandidates(preferred) {
  const transcoded = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper');
  return [...new Set([preferred, store.state.settings.lastWallpaperPath, transcoded].filter(Boolean))];
}

function currentWallpaperDataUrl(preferred) {
  for (const p of wallpaperCandidates(preferred)) {
    try {
      if (!fs.existsSync(p)) continue;
      let img = nativeImage.createFromPath(p);
      if (img.isEmpty()) {
        const hinted = path.join(CACHE, 'paper-hint.jpg');
        fs.copyFileSync(p, hinted);
        img = nativeImage.createFromPath(hinted);
      }
      if (img.isEmpty()) continue;
      const w = img.getSize().width;
      return (w > 1400 ? img.resize({ width: 1400 }) : img).toDataURL();
    } catch (e) { /* try next candidate */ }
  }
  return null;
}

async function loadStartupPaper() {
  for (const file of wallpaperCandidates()) {
    try {
      const size = { width: 1000, height: 1000 };
      let thumbnail;
      try { thumbnail = await nativeImage.createThumbnailFromPath(file, size); }
      catch { thumbnail = nativeImage.createFromBuffer(await fs.promises.readFile(file)); }
      if (thumbnail.isEmpty()) continue;
      if (thumbnail.getSize().width > size.width) thumbnail = thumbnail.resize({ width: size.width });
      return 'data:image/jpeg;base64,' + thumbnail.toJPEG(76).toString('base64');
    } catch { /* Try the remaining wallpaper candidates. */ }
  }
  return null;
}

/* ---------- window: immersive (frameless fullscreen) or standard window ---------- */
function primaryDisplayMetrics() {
  const display = screen.getPrimaryDisplay();
  const b = display.bounds;
  const sf = display.scaleFactor || 1;
  const rawAspect = b.height > 0 ? b.width / b.height : 16 / 9;
  const aspect = Math.max(0.5, Math.min(3.6, rawAspect));
  return {
    bounds: b,
    aspect,
    physicalWidth: Math.round(b.width * sf),
    physicalHeight: Math.round(b.height * sf)
  };
}

function saveWindowSettings(patch) {
  try { store.setSettings(patch); }
  catch (error) { console.warn('[window] Unable to save preferences:', error.message); }
}

function createWindow() {
  if (win && !win.isDestroyed()) return;
  const immersive = windowMode !== 'window';
  const metrics = primaryDisplayMetrics();
  const { bounds, aspect } = metrics;
  const saved = store.state.settings.windowBounds;
  const normal = normalPlacement(screen, saved, aspect);
  const opts = {
    ...(immersive ? bounds : normal.bounds),
    ...(!immersive && { minWidth: normal.minWidth, minHeight: normal.minHeight }),
    frame: false,
    fullscreen: immersive,
    resizable: !immersive && saved?.resizable !== false,
    backgroundColor: '#000000',
    show: false,
    title: 'WALL／SCAPE',
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    }
  };
  const window = new BrowserWindow(opts);
  const state = similarState(window.webContents);
  win = window;
  const controller = new WindowMode(window, screen, {
    initialMode: windowMode, saved,
    remember: windowBounds => saveWindowSettings({ windowBounds }),
    getAspect: () => primaryDisplayMetrics().aspect,
    canRestoreNormal: (atTarget = true) => win === window && !app.isQuitting && !state.pendingClear &&
      (!state.hidden || (state.showTarget === 'window' && atTarget)),
    onMode(mode) {
      windowMode = mode;
      saveWindowSettings({ windowMode: mode, pendingFeedback: '' });
    },
    onSettled(ok, mode) {
      if (win !== window || window.isDestroyed() || app.isQuitting) return;
      if (mode && !window.webContents.isDestroyed()) window.webContents.send('window:resized', { mode });
      // A queued mode request owns the next reveal, independently of this result.
      if (!state.showTarget || state.pendingMode) return;
      if (!ok || state.showTarget !== controller.toggleBase) state.showTarget = null;
      else if (!state.pendingClear) presentWindow(window, state);
    }
  });
  modeController = controller;
  window.on('focus', () => refreshDisplayStatus(true));
  if (!immersive) window.setAspectRatio(aspect);
  if (SELFTEST) {
    fs.writeFileSync(path.join(DATA, 'selfcheck-window.json'), JSON.stringify({
      mode: windowMode, frame: opts.frame, fullscreen: opts.fullscreen,
      resizable: opts.resizable, width: opts.width, height: opts.height
    }, null, 2));
  }
  window.once('ready-to-show', () => {
    revealWindow(window);
    controller.start();
  });
  window.on('hide', () => {
    if (!window.isVisible()) revokeSimilarWindow(window);
  });
  window.on('close', e => {
    controller.saveNormal();
    if (!app.isQuitting) { e.preventDefault(); hideWindow(window); }
  });
  window.once('closed', () => {
    finishDeferredMode(state);
    if (win === window) { win = null; modeController = null; }
  });
  window.on('moved', () => controller.saveNormal());
  for (const event of ['resized', 'maximize', 'unmaximize', 'restore']) {
    window.on(event, () => {
      controller.saveNormal();
      window.webContents.send('window:resized');
    });
  }
  window.loadFile(path.join(ROOT, 'renderer', 'index.html'));
}

function setWindowMode(mode) {
  if (app.isQuitting) return { ok: false, mode: windowMode };
  if (!win || win.isDestroyed()) createWindow();
  const next = mode === 'window' ? 'window' : 'immersive';
  const state = similarState(win.webContents);
  const changed = next !== (state.pendingMode?.target ?? modeController.toggleBase);
  // Restoring normal placement can reveal the window through maximize().
  // Hold the native transition itself until this renderer acknowledges cleanup.
  let pending;
  if (state.pendingClear) {
    state.pendingMode ??= Promise.withResolvers();
    pending = state.pendingMode;
    pending.target = next;
  }
  if (changed) {
    dragOrigin = null;
    if (modeController.ready && (win.isMinimized() || !win.isVisible())) {
      state.showTarget = next;
      if (pending) win.webContents.send('similar:before-show', state.pendingClear);
    }
  }
  return pending ? pending.promise : modeController.request(next);
}

function toggleWindowMode() {
  const current = win && !win.isDestroyed()
    ? similarState(win.webContents).pendingMode?.target ?? modeController.toggleBase : windowMode;
  return setWindowMode(current === 'window' ? 'immersive' : 'window');
}

function finishDeferredMode(state, controller) {
  const pending = state.pendingMode;
  if (!pending) return;
  state.pendingMode = null;
  pending.resolve(controller ? controller.request(pending.target) : { ok: false, mode: windowMode });
}

function revokeSimilarWindow(window) {
  const sender = window.webContents;
  const state = similarState(sender);
  if (state.hidden) return;
  state.showTarget = null;
  state.hidden = true;
  const revoked = state.ticket;
  state.generation++;
  state.ticket = null;
  similarJobs.get(sender.id)?.abort();
  if (revoked) {
    state.pendingClear = revoked;
    sender.send('similar:hidden', revoked);
  }
}

function hideWindow(window) {
  const state = similarState(window.webContents);
  state.showTarget = null;
  finishDeferredMode(state);
  revokeSimilarWindow(window);
  window.hide();
}

function showWindow() {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  revealWindow(win);
}

function revealWindow(window) {
  const state = similarState(window.webContents);
  state.showTarget = state.pendingMode?.target ?? modeController.toggleBase;
  if (state.pendingClear) {
    window.webContents.send('similar:before-show', state.pendingClear);
    return;
  }
  modeController.prepareShow();
}

function presentWindow(window, state) {
  state.showTarget = null;
  state.hidden = false;
  if (window.isMinimized()) window.restore();
  if (!window.isVisible()) window.show();
  try { window.moveTop(); } catch (e) { /* ignore */ }
  window.focus();
}

/* ---------- tray + shortcuts ---------- */
function buildTray() {
  tray = new Tray(APP_ICON);
  tray.setToolTip('WALL／SCAPE — 双击显示');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示 / 隐藏', click: () => win && (win.isVisible() ? hideWindow(win) : showWindow()) },
    { label: '窗口模式 / 沉浸模式', click: toggleWindowMode },
    { type: 'separator' },
    { label: '下一张', click: () => step(1) },
    { label: '上一张', click: () => step(-1) },
    { label: '收藏当前', click: () => favoriteCurrent() },
    { type: 'separator' },
    { label: '退出', click: () => { app.isQuitting = true; app.quit(); } }
  ]));
  tray.on('double-click', () => showWindow());
}

function registerShortcuts() {
  const pairs = [
    ['CommandOrControl+Alt+W', () => win && (win.isVisible() ? hideWindow(win) : showWindow())],
    ['CommandOrControl+Alt+M', toggleWindowMode],
    ['CommandOrControl+Alt+Right', () => step(1)],
    ['CommandOrControl+Alt+Left', () => step(-1)],
    ['CommandOrControl+Alt+S', () => favoriteCurrent()]
  ];
  for (const [acc, fn] of pairs) {
    try { globalShortcut.register(acc, fn); } catch (e) { /* occupied */ }
  }
}

/* ---------- image materialisation ---------- */
const imageDownloads = new Map();

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_GC_INTERVAL_MS = 12 * 60 * 60 * 1000;
let cacheGcStartupTimer = null;
let cacheGcInterval = null;

function touchFile(file) {
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
  } catch (e) { /* ignore */ }
}

function downloadImage(url, dest) {
  if (!imageDownloads.has(dest)) {
    const browserSession = win?.webContents.session || session.defaultSession;
    const pending = download(url, dest, (input, options) => browserSession.fetch(input, options))
      .finally(() => imageDownloads.delete(dest));
    imageDownloads.set(dest, pending);
  }
  return imageDownloads.get(dest);
}

function extFor(url) {
  const m = String(url).split('?')[0].match(/\.(jpe?g|png|webp|bmp)$/i);
  return m ? (m[1].toLowerCase() === 'jpeg' ? '.jpg' : '.' + m[1].toLowerCase()) : '.jpg';
}

function cachedImagePath(item) {
  const url = item.fullUrl;
  const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 18);
  const ext = /^\.(?:jpe?g|png|webp|bmp|gif|avif)$/i.test(item.ext) ? item.ext : extFor(url);
  return path.join(CACHE, hash + ext);
}

async function findImageSource(item, progress) {
  let source = null;
  let cachedDownload = false;
  if (item.localPath && fs.existsSync(item.localPath)) {
    source = item.localPath;
  } else {
    const url = item.fullUrl;
    if (url.startsWith('wsp://local/')) {
      const p = decodeURIComponent(new URL(url).pathname).replace(/^\//, '');
      if (!fs.existsSync(p)) throw Object.assign(new Error('Local file missing: ' + p), { code: 'IMAGE_MISSING' });
      source = p;
    } else {
      const dest = cachedImagePath(item);
      if (!fs.existsSync(dest)) {
        progress?.('download');
        await downloadImage(url, dest);
      } else {
        touchFile(dest);
      }
      source = dest;
      cachedDownload = true;
    }
  }
  return { source, cachedDownload };
}

async function normalizeImage({ source, cachedDownload }) {
  // Content/extension mismatches (WebP or PNG bytes saved as .jpg) and a
  // partially downloaded file are the main causes of a failing first apply.
  // Validate the bytes really decode, then hand Windows ONE canonical PNG.
  let img = null;
  try { img = nativeImage.createFromPath(source); } catch (e) { /* invalid */ }
  if ((!img || img.isEmpty()) && win && !win.isDestroyed()) {
    // Chromium also supports the local-library formats that nativeImage
    // cannot decode directly, including BMP and WebP.
    try {
      const bytes = fs.readFileSync(source).toString('base64');
      const png = await win.webContents.executeJavaScript(`(async () => {
        const image = new Image();
        image.src = "data:application/octet-stream;base64," + ${JSON.stringify(bytes)};
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        canvas.getContext("2d").drawImage(image, 0, 0);
        return canvas.toDataURL("image/png");
      })()`);
      img = nativeImage.createFromDataURL(png);
    } catch (e) { /* Handle undecodable input below. */ }
  }
  if (!img || img.isEmpty()) {
    if (cachedDownload && desktop.status.desktopRecovery.kind !== 'damaged') {
      try { fs.unlinkSync(source); } catch (e) { /* ignore */ }
    }
    throw Object.assign(new Error('Image is incomplete or unsupported'), { code: 'IMAGE_DECODE' });
  }
  const normalizedBytes = img.toPNG();
  const key = crypto.createHash('sha1').update(normalizedBytes).digest('hex').slice(0, 18);
  const normalized = path.join(CACHE, 'applied-' + key + '.png');
  if (!fs.existsSync(normalized)) fs.writeFileSync(normalized, normalizedBytes);
  else touchFile(normalized);
  return { source: normalized, ...img.getSize() };
}

async function prepareDesktopImage(item, progress) {
  const local = await findImageSource(item, progress);
  progress?.('prepare');
  // JPEG, PNG and BMP can go directly to the background compositor. A
  // full-resolution intermediate PNG is only needed for other formats.
  const measured = await wallpaper.run('measure', { image: local.source });
  if (measured.ok) return { source: local.source, width: measured.width, height: measured.height };
  return normalizeImage(local);
}

const desktopDirectory = path.join(STATE_DIR, 'desktop');
const desktop = createDesktop({
  directory: desktopDirectory, store, engine: wallpaper, prepareImage: prepareDesktopImage,
  async decode(file) {
    const size = await wallpaper.run('measure', { image: file });
    if (!size.ok) throw new Error(size.error || 'Unable to decode desktop image');
    return { width: size.width, height: size.height };
  }
});

const backup = createBackup({ store, desktop, currentProfile: app.getPath?.('userData'), imageDirectory: path.join(desktopDirectory, 'images') });

const motion = createMotion({
  BrowserWindow, dialog, root: ROOT, store, readDesktop: desktop.read,
  notify(active) {
    if (win && !win.isDestroyed()) win.webContents.send('motion:active', active);
  }
});

function referencedCacheFiles(activeDesktop) {
  const pinned = desktop.pinnedFiles(activeDesktop);
  for (const item of store.state.history) {
    if (typeof item.fullUrl === 'string' && /^https?:\/\//i.test(item.fullUrl)) {
      pinned.add(path.resolve(cachedImagePath(item)).toLowerCase());
    }
  }
  return pinned;
}

function cacheStats(activeDesktop = null) {
  if (desktop.status.desktopRecovery.kind === 'damaged') return { bytes: 0, count: 0 };
  let bytes = 0, count = 0;
  const pinned = referencedCacheFiles(activeDesktop);
  if (fs.existsSync(CACHE)) {
    for (const f of fs.readdirSync(CACHE)) {
      const p = path.join(CACHE, f);
      if (pinned.has(path.resolve(p).toLowerCase())) continue;
      try {
        const st = fs.statSync(p);
        if (st.isFile()) { bytes += st.size; count++; }
      } catch (e) { /* file vanished */ }
    }
  }
  const composed = desktop.reclaimableImageStats(activeDesktop);
  return { bytes: bytes + composed.bytes, count: count + composed.count };
}

async function pruneCaches(maxAgeMs = CACHE_TTL_MS) {
  const activeDesktop = await desktop.read().catch(() => null);
  if (desktop.status.desktopRecovery.kind === 'damaged') {
    return { ok: false, code: 'DESKTOP_RECOVERY_DAMAGED', removed: 0, bytes: 0, count: 0 };
  }
  if (backupBusy) return { ok: false, code: 'BACKUP_BUSY', removed: 0, bytes: 0, count: 0 };
  const pinned = referencedCacheFiles(activeDesktop);
  const now = Date.now();
  let removed = 0;
  if (fs.existsSync(CACHE)) {
    for (const f of fs.readdirSync(CACHE)) {
      const p = path.join(CACHE, f);
      if (pinned.has(path.resolve(p).toLowerCase())) continue;
      try {
        const st = fs.statSync(p);
        if (!st.isFile()) continue;
        if (maxAgeMs > 0 && now - st.mtimeMs < maxAgeMs) continue;
        fs.unlinkSync(p);
        removed++;
      } catch (e) { /* in use or vanished */ }
    }
  }
  // Only prune data/desktop/images when we have confirmed active monitor wallpapers
  if (activeDesktop) {
    removed += desktop.pruneImages({ maxAgeMs, activeDesktop }).removed;
  }
  return Object.assign({ ok: true, removed }, cacheStats(activeDesktop));
}

/* ---------- apply ---------- */
function desktopReceipt(result, snapshot) {
  const status = desktop.status;
  const receipt = { ...result, ...status };
  let background;
  if (snapshot?.monitors?.length) {
    const primary = snapshot.monitors.find(m => m.x === 0 && m.y === 0) || snapshot.monitors[0];
    if (primary.wallpaper !== store.state.settings.lastWallpaperPath) {
      try {
        store.setSettings({ lastWallpaperPath: primary.wallpaper });
        background = primary.wallpaper ? currentWallpaperDataUrl(primary.wallpaper) : null;
      } catch (error) { receipt.notificationError = error.message; }
    }
  }
  if (win && !win.isDestroyed()) {
    try {
      win.webContents.send('wallpaper:changed', {
        ...(background !== undefined ? { background } : {}), history: store.state.history, ...status
      });
    } catch (error) { receipt.notificationError = error.message; }
  }
  return receipt;
}

async function applyItem(item, opts = {}) {
  const style = opts.style || store.state.settings.style || 'fill';
  let stage = 'display';
  const progress = next => { stage = next; opts.progress?.(next); };
  let result;
  try {
    if (opts.lockScreen === true) {
      result = await desktop.applyLockScreen(item, { ...opts, style, progress });
    } else {
      result = await desktop.apply(item, { ...opts, style, progress });
    }
  } catch (error) { return desktopReceipt({ ok: false, stage, code: error.code, error: error.message }); }
  if (!result.ok) return desktopReceipt({ ...result, stage });
  if (opts.lockScreen === true) return desktopReceipt(result);
  motion.stop(style === 'span' ? null : opts.monitorId);

  let history;
  try {
    store.pushHistory(item, { style });
    history = { ok: true };
  } catch (error) { history = { ok: false, error: error.message }; }
  lastAppliedId = item.id;
  return desktopReceipt({ ok: true, item, style, targetCount: result.targetCount, history,
    ...(result.persistence && { persistence: result.persistence }) }, result.desktop);
}

async function runDesktopAction(action) {
  if (applying) return desktopReceipt({ ok: false, code: 'DESKTOP_BUSY', error: 'A wallpaper operation is already in progress' });
  applying = true;
  try {
    const result = await action();
    return result && desktopReceipt({ ok: result.ok, error: result.error, code: result.code, rollback: result.rollback,
      observations: result.observations, persistence: result.persistence }, result.ok && result.desktop);
  } catch (error) {
    return desktopReceipt({ ok: false, error: error.message, code: error.code });
  } finally { applying = false; }
}

function refreshDisplayStatus(force = false) {
  if (displayRead && !force) return displayRead;
  const revision = ++displayRevision;
  displayRead = wallpaper.run('status').then(status => {
    if (revision !== displayRevision) return null;
    displayStatus = { ...status, ...desktop.status, removalRevision };
    if (win && !win.isDestroyed()) win.webContents.send('displays:changed', displayStatus);
    if (status.ok && status.monitors?.some(m => m.active)) motion.displaysChanged(status.monitors);
    return displayStatus;
  }).finally(() => {
    if (revision === displayRevision) displayRead = null;
  });
  return displayRead;
}

function bindDisplayEvents() {
  screen.on('display-added', onDisplaysChanged);
  screen.on('display-removed', () => {
    // Electron IDs and IDesktopWallpaper device paths are different namespaces.
    // Invalidate the current single-display choice before coalescing topology reads.
    removalRevision++;
    displayRevision++;
    displayRead = null;
    displayStatus = null;
    if (win && !win.isDestroyed()) win.webContents.send('displays:removed', removalRevision);
    onDisplaysChanged();
  });
  screen.on('display-metrics-changed', (_event, _display, metrics) => {
    if (metrics.some(metric => ['bounds', 'rotation', 'scaleFactor'].includes(metric))) onDisplaysChanged();
  });
}

function framedOptions(payload) {
  return { ...payload, requireTopology: true,
    targetCurrent: () => payload?.monitorId == null || (payload.removalRevision ?? 0) === removalRevision };
}

function onDisplaysChanged() {
  clearTimeout(displayTimer);
  const allowRestore = !desktop.status.pendingRecovery;
  displayTimer = setTimeout(async () => {
    if (win && !win.isDestroyed() && windowMode === 'window') {
      try { win.setAspectRatio(primaryDisplayMetrics().aspect); } catch (e) { /* ignore */ }
    }
    const status = await refreshDisplayStatus(true);
    if (allowRestore && status?.ok && !SELFTEST && !desktop.status.pendingRecovery && Object.keys(store.state.desktop.profiles).length) {
      if (applying) { onDisplaysChanged(); return; }
      await runDesktopAction(() => desktop.restoreProfile(true));
    }
  }, 250);
}

async function step(delta) {
  if (applying || !items.length) return;
  const at = items.findIndex(i => i.id === lastAppliedId);
  const next = ((at < 0 ? 0 : at + delta) + items.length) % items.length;
  applying = true;
  try { await applyItem(items[next], { monitorId: null }); } finally { applying = false; }
}

async function favoriteCurrent() {
  const item = items.find(entry => entry.id === lastAppliedId) ||
    store.state.history.find(entry => entry.id === lastAppliedId) || items[0];
  if (!item) return;
  const r = store.toggleFavorite(item);
  if (win) win.webContents.send('tray:command', { type: 'favorite', id: item.id, favorited: r.favorited, favorites: r.favorites });
}

/* ---------- data ---------- */
function currentWallhavenAccess() {
  return providers.wallhavenAccess(store.state.settings.wallhavenPurity, store.state.credentials.wallhaven);
}

async function loadSources(onlyWallhaven = false) {
  const revision = onlyWallhaven ? sourcesRevision : ++sourcesRevision;
  const ratingRevision = ++wallhavenRevision;
  const isCurrent = () => ratingRevision === wallhavenRevision;
  const r = await providers.loadAll({
    cacheDir: DATA, onlyWallhaven, isCurrent,
    access: currentWallhavenAccess(),
    credentials: store.state.credentials,
    folders: store.state.customFolders,
    onWallhaven: ({ items: fresh, status }) => {
      if (!isCurrent()) return;
      items = withWallhavenItems(items, fresh);
      sourcesState = sourcesState.some(source => source.id === 'wallhaven')
        ? sourcesState.map(source => source.id === 'wallhaven' ? status : source)
        : sourcesState.concat(status);
      if (win && !win.isDestroyed()) win.webContents.send('wallhaven:updated', { added: fresh, status, replace: true });
    }
  });
  if (onlyWallhaven || revision !== sourcesRevision) return { items, sources: sourcesState };
  const current = wallhavenSource();
  items = withWallhavenItems(r.items, items.filter(item => item.source === 'wallhaven'));
  sourcesState = r.sources.map(source => source.id === 'wallhaven' ? current : source);
  return { items, sources: sourcesState };
}

function withWallhavenItems(catalog, wallhavenItems) {
  return catalog.filter(item => item.source === 'bing').concat(wallhavenItems,
    catalog.filter(item => item.source !== 'bing' && item.source !== 'wallhaven'));
}

function wallhavenSource() {
  return sourcesState.find(entry => entry.id === 'wallhaven');
}

function requestWallhaven(options, access = currentWallhavenAccess()) {
  const signal = AbortSignal.timeout(12000);
  return within(providers.wallhavenPage({ ...options, access, signal }), signal);
}

function appendWallhavenPage(source) {
  if (wallhavenPending?.source === source) return wallhavenPending.promise;
  const access = currentWallhavenAccess();
  const revision = wallhavenRevision;
  const isCurrent = () => revision === wallhavenRevision;
  const promise = requestWallhaven({ page: source.nextPage, animeOnly: false }, access).then(result => {
    if (!isCurrent() || !sourcesState.includes(source)) return null;
    const ids = new Set(items.map(item => item.id));
    const added = result.items.filter(item => !ids.has(item.id) && ids.add(item.id));
    items = items.concat(added);
    const status = { ...source, nextPage: result.nextPage, total: result.total || source.total,
      count: source.count + added.length, ok: true, error: null, stale: false };
    sourcesState = sourcesState.map(entry => entry === source ? status : entry);
    providers.saveWallhavenIndex(DATA, items.filter(item => item.source === 'wallhaven'), status, access, isCurrent);
    return { added, status };
  }).finally(() => { if (wallhavenPending?.promise === promise) wallhavenPending = null; });
  wallhavenPending = { source, promise };
  return promise;
}

function browseWallhaven(options, reuseFirstPage = true) {
  options = { ...options, genre: normalizeGenre(options.genre || 'all') };
  if (options.page !== 1 || options.query) return requestWallhaven(options);
  const key = JSON.stringify([wallhavenAccessRevision, options.animeOnly, options.genre || 'all', options.ratio || 'any', options.resolution || 'any',
    options.sort === 'popular' ? 'popular' : 'newest']);
  const cached = wallhavenFirstPages.get(key);
  if (reuseFirstPage && cached && Date.now() - cached.at < 5 * 60 * 1000) return Promise.resolve(cached.result);
  if (wallhavenFirstRequests.has(key)) return wallhavenFirstRequests.get(key);
  const pending = requestWallhaven(options).then(result => {
    if (wallhavenFirstRequests.get(key) !== pending) return result;
    if (result.status === 'retryable') {
      wallhavenFirstPages.delete(key);
      return result;
    }
    if (wallhavenFirstPages.size >= 48) wallhavenFirstPages.clear();
    wallhavenFirstPages.set(key, { at: Date.now(), result });
    return result;
  }).finally(() => {
    if (wallhavenFirstRequests.get(key) === pending) wallhavenFirstRequests.delete(key);
  });
  wallhavenFirstRequests.set(key, pending);
  return pending;
}

function seedWallhavenGenres() {
  if (wallhavenSeedsStarted) return;
  wallhavenSeedsStarted = true;
  const { genre, animeOnly, ratio, resolution, sort } = store.state.settings;
  // Non-people anime pages verify individual details. Spend those requests on the active genre.
  const genres = providers.wallhavenGenres.filter(g => !animeOnly || g === genre || g === 'all' || g === 'people').sort((a, b) => Number(b === genre) - Number(a === genre));
  const filters = { animeOnly, ratio, resolution: resolution === 'unknown' ? 'any' : resolution, sort };
  const schedule = (delay) => {
    if (app.isQuitting || !genres.length) return;
    wallhavenSeedTimer = setTimeout(async () => {
      wallhavenSeedTimer = null;
      if (app.isQuitting) return;
      const next = genres.shift();
      let interval = 1300;
      try { await browseWallhaven({ ...filters, genre: next, page: 1 }); }
      catch (error) {
        if (error.code === 'COOLDOWN') {
          genres.unshift(next);
          interval = Math.max(1300, Math.min(2147483647, error.retryAt - Date.now()));
        }
      }
      schedule(interval);
    }, delay);
    wallhavenSeedTimer.unref();
  };
  schedule(900);
}

function publicCredentials() {
  const c = store.state.credentials || {};
  return {
    unsplash: Boolean(c.unsplash),
    pexels: Boolean(c.pexels),
    wallhaven: Boolean(c.wallhaven),
    proxy: Boolean(c.proxy),
    aiProvider: c.aiProvider === 'gemini' ? 'gemini' : 'openai',
    aiBaseUrl: String(c.aiBaseUrl || ''),
    aiModel: String(c.aiModel || ''),
    aiApiKey: Boolean(c.aiApiKey),
    serperKey: Boolean(c.serperKey),
    braveKey: Boolean(c.braveKey)
  };
}

function bootstrapPayload() {
  const settings = Object.assign({}, store.state.settings, { windowMode });
  try { settings.autoStart = app.getLoginItemSettings().openAtLogin; } catch (e) { /* unsupported */ }
  const metrics = primaryDisplayMetrics();
  return {
    items, sources: sourcesState,
    settings,
    display: {
      width: metrics.physicalWidth,
      height: metrics.physicalHeight,
      logicalWidth: metrics.bounds.width,
      logicalHeight: metrics.bounds.height,
      aspect: metrics.aspect
    },
    favorites: store.state.favorites,
    libraryFramings: store.state.libraryFramings || [],
    history: store.state.history,
    credentials: publicCredentials(),
    folders: store.state.customFolders,
    ...desktop.status,
    runtime: { electron: process.versions.electron || 'unknown', node: process.versions.node }
  };
}

/* ---------- IPC ---------- */
ipcMain.handle('app:bootstrap', async () => {
  // Instant first paint from the local index. Network work is pushed later,
  // so a slow or offline source can no longer leave the window blank.
  const cached = providers.loadCached(DATA, store.state.credentials, store.state.customFolders, currentWallhavenAccess());
  items = cached.items;
  sourcesState = cached.sources;
  const payload = bootstrapPayload();
  const { undoAvailable, pendingRecovery, desktopRecovery } = payload;
  return { ...payload, status: displayStatus && { ...displayStatus, undoAvailable, pendingRecovery, desktopRecovery }, loading: true };
});

ipcMain.on('sources:start', ({ sender }, onlyWallhaven) => {
  seedWallhavenGenres();
  loadSources(onlyWallhaven === true).catch(error => {
    console.log('[bootstrap] online refresh failed: ' + (error.message || error));
  }).finally(() => {
    if (!sender.isDestroyed()) sender.send('bootstrap:ready', bootstrapPayload());
  });
});
ipcMain.handle('wallpaper:startupPaper', () => loadStartupPaper());

const similarJobs = new Map();
const similarWindows = new WeakMap();
function similarState(sender) {
  if (!similarWindows.has(sender)) similarWindows.set(sender, { generation: 0, sequence: 0, ticket: null, hidden: false });
  return similarWindows.get(sender);
}
function similarVisible(sender) {
  return Boolean(BrowserWindow.fromWebContents(sender)?.isVisible());
}
function currentTicket(sender, ticket) {
  const active = similarState(sender).ticket;
  return Boolean(active && ticket && active.generation === ticket.generation &&
    active.requestId === ticket.requestId && active.revision === wallhavenAccessRevision);
}
ipcMain.on('similar:begin', event => {
  const state = similarState(event.sender);
  if (!similarVisible(event.sender)) { event.returnValue = null; return; }
  state.hidden = false;
  similarJobs.get(event.sender.id)?.abort();
  state.ticket = { generation: state.generation, requestId: ++state.sequence, revision: wallhavenAccessRevision };
  event.returnValue = state.ticket;
});
ipcMain.on('similar:current', (event, ticket) => {
  event.returnValue = currentTicket(event.sender, ticket) && similarVisible(event.sender);
});
ipcMain.on('similar:cancel', ({ sender }, ticket) => {
  if (!currentTicket(sender, ticket)) return;
  similarState(sender).ticket = null;
  similarJobs.get(sender.id)?.abort();
});
ipcMain.handle('similar:find', async ({ sender }, { reference, extra = [], filters = {}, ticket }) => {
  if (!currentTicket(sender, ticket) || !similarVisible(sender)) return [];
  similarJobs.get(sender.id)?.abort();
  const job = new AbortController();
  const id = sender.id;
  similarJobs.set(id, job);
  const cancel = () => job.abort();
  sender.once('destroyed', cancel);
  const signal = AbortSignal.any([job.signal, AbortSignal.timeout(8000)]);
  const revision = wallhavenAccessRevision;
  try {
    const access = currentWallhavenAccess();
    const scope = providers.wallhavenScope(access);
    const current = () => !signal.aborted && currentTicket(sender, ticket) && similarVisible(sender) &&
      similarJobs.get(id) === job && revision === wallhavenAccessRevision &&
      scope === providers.wallhavenScope(currentWallhavenAccess());
    const allowed = item => current() && (item.source !== 'wallhaven' ||
      item.evidence?.scope === scope && access.mask[['sfw', 'sketchy', 'nsfw'].indexOf(item.purity)] === '1');
    const saved = [...store.state.favorites, ...store.state.history];
    const legacyIds = new Set(saved.filter(item => item.source === 'wallhaven' && !item.evidence?.scope &&
      /^wallhaven:[a-z0-9]+$/.test(item.id)).map(item => item.id));
    const recover = async id => {
      if (!current() || access.mask === '000') return null;
      const item = await providers.recoverWallhavenItem(id, access, signal).catch(() => null);
      return item && item.id === id && allowed(item) ? item : null;
    };
    let recoveredReference = false;
    if (!allowed(reference)) {
      if (reference.source !== 'wallhaven' || reference.evidence?.scope || !legacyIds.has(reference.id)) return [];
      const indexed = items.find(item => item.id === reference.id && item.source === 'wallhaven' && allowed(item));
      reference = indexed || await within(recover(reference.id), signal);
      if (!reference || !current()) return [];
      recoveredReference = !indexed;
    }
    const allowedCandidate = item => allowed(item) && matchesAnimeStyle(item, filters.animeOnly, filters.genre) &&
      matchesGenre(item, filters.genre || 'all');
    const wh = reference.source === 'wallhaven' && /^wallhaven:([a-z0-9]+)$/.exec(reference.id);
    const searchPage = async query => {
      const page = await providers.wallhavenPage({ query, recall: true, access, signal,
        ratio: filters.ratio, resolution: filters.resolution, genre: filters.genre, animeOnly: filters.animeOnly });
      return page.items;
    };
    const { findSimilar, evidenceProfile } = require('./core/similar');
    const found = await within(findSimilar({ reference, filters, allowed: allowedCandidate, signal,
      canRead: allowed, scope, legacyIds, recover, recoveredReference,
      nativeQuery: wh && 'like:' + wh[1], searchPage: access.mask !== '000' ? searchPage : null,
      fetch: (url, options) => sender.session.fetch(url, options),
      readTags: item => providers.wallhavenTags(item, access, signal, undefined, true),
      catalog: [...extra, ...store.state.favorites, ...items, ...store.state.history] }), signal);
    if (!current()) return [];
    return found.filter(row => allowedCandidate(evidenceProfile(row.item).clean));
  } catch (error) {
    if (signal.aborted) return [];
    throw error;
  } finally {
    sender.removeListener('destroyed', cancel);
    if (similarJobs.get(id) === job) similarJobs.delete(id);
  }
});

ipcMain.handle('sources:refresh', () => loadSources());
const sourceJobs = new Map();
ipcMain.on('sources:cancel', ({ sender }) => sourceJobs.get(sender.id)?.abort());
function favoriteSearch(query) {
  const words = terms(query);
  const items = store.state.favorites.filter(item => favoriteNameMatches(item, words));
  return items.length ? { ok: true, genericQuery: true, items, failed: [], issues: [], status: 'ok' } : null;
}
ipcMain.handle('sources:search', async ({ sender }, { query, genre, filters } = {}) => {
  aiJobs.get(sender.id)?.controller.abort();
  sourceJobs.get(sender.id)?.abort();
  const controller = new AbortController();
  const abort = () => controller.abort();
  sourceJobs.set(sender.id, controller);
  sender.once('destroyed', abort);
  try {
    const local = favoriteSearch(query);
    if (local) return local;
    const signal = controller.signal;
    const access = currentWallhavenAccess();
    if (/\p{Script=Han}/u.test(query) || characterQuery(query, filters?.animeOnly ? 'anime' : genre)) {
      return await aiSearch.search({ prompt: query, context: { ...filters, genre }, access, signal, timeoutMs: 12000,
        fallbackSearch: shared => providers.searchOnline(store.state.credentials, query, 'all', genre, { ...filters, access, signal, budgetSignal: shared }),
        fetchFn: (url, options) => sender.session.fetch(url, options) });
    }
    return await providers.searchOnline(store.state.credentials, query, 'all', genre, { ...filters, access, signal });
  } catch (error) {
    if (controller.signal.aborted) return { canceled: true, items: [], failed: [], issues: [] };
    throw error;
  } finally {
    sender.removeListener('destroyed', abort);
    if (sourceJobs.get(sender.id) === controller) sourceJobs.delete(sender.id);
  }
});

ipcMain.handle('sources:wallhavenMore', async (_e, { query, page, genre, filters, refresh } = {}) => {
  const term = typeof query === 'string' ? query.trim().slice(0, 120) : '';
  try {
    if (term || filters?.animeOnly || (genre && genre !== 'all') || (filters?.ratio && filters.ratio !== 'any') ||
        (filters?.resolution && filters.resolution !== 'any')) {
      return await browseWallhaven({ ...filters, query: term, page, genre }, refresh !== true);
    }
    const source = wallhavenSource();
    if (!source?.nextPage || source.nextPage !== page) return { added: [], status: source };
    const update = await appendWallhavenPage(source);
    return update || { added: [], status: wallhavenSource() };
  } catch (error) {
    // Electron drops custom fields from rejected invoke errors.
    if (error.code === 'COOLDOWN') return { ok: false, status: 'cooldown', retryAt: error.retryAt };
    throw error;
  }
});

ipcMain.handle('item:apply', async (event, payload = {}) => {
  if (applying) return desktopReceipt({ ok: false, code: 'DESKTOP_BUSY', error: '另一个应用操作正在进行' });
  applying = true;
  const progress = stage => {
    if (!event.sender.isDestroyed()) event.sender.send('wallpaper:applyProgress', stage);
  };
  try { return await applyItem(payload?.item, { ...framedOptions(payload), progress }); } finally { applying = false; }
});
ipcMain.handle('desktop:undo', () => runDesktopAction(desktop.undo));
ipcMain.handle('desktop:saveProfile', () => runDesktopAction(desktop.saveProfile));
ipcMain.handle('desktop:restoreProfile', () => runDesktopAction(desktop.restoreProfile));
ipcMain.handle('desktop:finishRecovery', (_event, request) => runDesktopAction(() => desktop.finishRecovery(request)));

let backupBusy = false;

async function transferBackup(operation) {
  if (backupBusy) return { ok: false, code: 'BACKUP_BUSY' };
  backupBusy = true;
  try { return await operation(); }
  catch (error) { return { ok: false, code: error.code, error: error.message }; }
  finally { backupBusy = false; }
}

const backupFilters = [{ name: 'Wallspace', extensions: ['json'] }];
ipcMain.handle('backup:export', (_event, framings) => transferBackup(async () => {
  const chosen = await dialog.showSaveDialog(win, { defaultPath: 'Wallspace-backup.json', filters: backupFilters });
  if (chosen.canceled) return { ok: false, canceled: true };
  return { ok: true, count: await backup.exportTo(chosen.filePath, framings) };
}));
ipcMain.handle('backup:import', (_event, kind, framings) => transferBackup(async () => {
  const options = kind === 'legacy' ? { properties: ['openDirectory'] } : { properties: ['openFile'], filters: backupFilters };
  const chosen = await dialog.showOpenDialog(win, options);
  if (chosen.canceled) return { ok: false, canceled: true };
  return { ok: true, ...await backup.preview(chosen.filePaths[0], kind, framings) };
}));
ipcMain.handle('backup:confirm', (_event, token) => transferBackup(async () => ({ ok: true, ...await backup.confirm(token) })));
ipcMain.handle('backup:cancel', (_event, token) => backup.cancel(token));

async function saveImage(item, framing) {
  try {
    if (framing) await desktop.framedTarget(framing);
    const original = !framing && item.originalUrl && item.originalUrl !== item.fullUrl
      ? { ...item, fullUrl: item.originalUrl, ext: undefined } : item;
    const { source } = await findImageSource(original);
    return await exportImage({ item, source,
      choose: async (filename, extension) => {
        const result = await dialog.showSaveDialog(win, {
          defaultPath: path.join(app.getPath('pictures'), filename),
          filters: [{ name: 'Images', extensions: [extension] }]
        });
        return !result.canceled && result.filePath;
      },
      compose: framing && (output => desktop.exportFramed(item, framing, output))
    });
  } catch (error) { return { ok: false, code: error.code, error: error.message }; }
}
ipcMain.handle('item:saveAs', (_event, item) => saveImage(item));
ipcMain.handle('wallpaper:measure-source', async (_event, item) => {
  try {
    const { width, height } = await prepareDesktopImage(item);
    return { ok: true, width, height };
  } catch (error) { return { ok: false, code: error.code, error: error.message }; }
});
ipcMain.handle('wallpaper:export-framed', (_event, payload) =>
  saveImage(payload?.item, framedOptions(payload)));

ipcMain.handle('item:favorite', (_e, item) => store.toggleFavorite(item));
ipcMain.handle('item:framing-asset', async (_event, id, localPath) => {
  const item = [...items, ...store.state.favorites, ...store.state.history].find(row =>
    row.source === 'local' && row.id === id && row.localPath === localPath);
  if (!item?.localPath) return null;
  const digest = crypto.createHash('sha256');
  for await (const bytes of fs.createReadStream(item.localPath)) digest.update(bytes);
  return digest.digest('hex');
});
ipcMain.handle('item:renameFavorite', (_e, { id, name }) => store.renameFavorite(id, name));
ipcMain.handle('motion:library', () => ({ items: motion.library(), active: motion.active() }));
ipcMain.handle('motion:import', () => motion.importFiles(win));
ipcMain.handle('motion:search', (_e, query, language) => motion.browse(query, language));
ipcMain.handle('motion:preview', (_e, id) => motion.preview(id));
ipcMain.handle('motion:play', async (_e, { id, monitorId }) => {
  if (applying) throw new Error('Another wallpaper operation is already in progress');
  applying = true;
  try { desktop.requireIdleTransaction(); return await motion.play(id, monitorId); }
  finally { applying = false; }
});
ipcMain.handle('motion:stop', (_e, monitorId) => {
  if (!monitorId || applying) return motion.active();
  return motion.stop(monitorId);
});
function wallhavenAccessChanged() {
  wallhavenAccessRevision++;
  wallhavenRevision++;
  for (const job of similarJobs.values()) job.abort();
  wallhavenFirstPages.clear();
  wallhavenFirstRequests.clear();
  const cached = providers.loadCached(DATA, store.state.credentials, [], currentWallhavenAccess(), true);
  items = withWallhavenItems(items, cached.items.filter(item => item.source === 'wallhaven'));
  const status = cached.sources.find(source => source.id === 'wallhaven');
  sourcesState = sourcesState.map(source => source.id === 'wallhaven' ? status : source);
  const access = { revision: wallhavenAccessRevision, mask: store.state.settings.wallhavenPurity, credentials: publicCredentials() };
  if (win && !win.isDestroyed()) win.webContents.send('wallhaven:access-changed', access);
  return { items, sources: sourcesState, ...access };
}

ipcMain.handle('settings:wallhaven', (_event, { mask, key } = {}) => {
  if (typeof mask !== 'string' || !/^[01]{3}$/.test(mask)) throw new Error('Invalid content rating');
  const newKey = typeof key === 'string' ? key.trim() : '';
  try { store.setWallhaven(mask, newKey); }
  catch { return { error: 'ratingWriteFailed' }; }
  return wallhavenAccessChanged();
});

ipcMain.handle('settings:set', (_e, patch) => {
  const oldMask = store.state.settings.wallhavenPurity;
  const settings = store.setSettings(patch);
  if (settings.wallhavenPurity !== oldMask) wallhavenAccessChanged();
  return settings;
});
ipcMain.handle('window:setMode', (_e, { mode } = {}) => setWindowMode(mode));
ipcMain.handle('window:toggleMode', toggleWindowMode);
ipcMain.handle('window:mode', () => ({ mode: windowMode }));

ipcMain.handle('settings:autostart', (_e, { enabled } = {}) => {
  const on = Boolean(enabled);
  try {
    app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: IN_ASAR ? [] : [ROOT] });
  } catch (e) {
    return { ok: false, enabled: on, actual: false, error: e.message };
  }
  store.setSettings({ autoStart: on });
  let actual = false;
  try { actual = app.getLoginItemSettings().openAtLogin; } catch (e) { /* unsupported */ }
  return { ok: true, enabled: on, actual };
});

ipcMain.handle('cache:info', async () => {
  const activeDesktop = await desktop.read().catch(() => null);
  return Object.assign({ ok: true }, cacheStats(activeDesktop));
});
ipcMain.handle('cache:clear', () => pruneCaches(0));

ipcMain.handle('engine:lockProbe', () => wallpaper.run('probe'));

ipcMain.handle('credentials:set', async (_e, patch) => {
  const safe = patch && typeof patch === 'object' ? patch : {};
  const oldKey = store.state.credentials.wallhaven;
  store.setCredentials(safe);
  if (store.state.credentials.wallhaven !== oldKey) wallhavenAccessChanged();
  const reloadCatalog = ['unsplash', 'pexels', 'wallhaven', 'proxy'].some(k => Object.hasOwn(safe, k));
  if (reloadCatalog) {
    const r = await loadSources();
    return { ok: true, sources: r.sources, items: r.items, credentials: publicCredentials() };
  }
  return { ok: true, credentials: publicCredentials() };
});

const aiJobs = new Map();

ipcMain.on('ai:cancel', ({ sender }, id) => {
  const job = aiJobs.get(sender.id);
  if (job?.id === id) job.controller.abort();
});

ipcMain.handle('ai:search', async ({ sender }, { id, prompt, context } = {}) => {
  const senderId = sender.id;
  sourceJobs.get(senderId)?.abort();
  aiJobs.get(senderId)?.controller.abort();
  const controller = new AbortController();
  const job = { id, controller };
  aiJobs.set(senderId, job);
  const signal = controller.signal;
  const abort = () => controller.abort();
  sender.once('destroyed', abort);
  try {
    const local = favoriteSearch(prompt);
    if (local) return local;
    return await aiSearch.search({
      prompt, credentials: store.state.credentials, access: currentWallhavenAccess(), context: context || {}, providers, signal,
      fetchFn: (input, options) => sender.session.fetch(input, {
        ...options, signal: options?.signal ? AbortSignal.any([options.signal, signal]) : signal
      }),
      onProgress(result) {
        if (!signal.aborted && aiJobs.get(senderId) === job && !sender.isDestroyed()) sender.send('ai:progress', { id, result });
      }
    });
  } catch (error) {
    if (signal.aborted) return { ok: false, canceled: true };
    throw error;
  } finally {
    sender.removeListener('destroyed', abort);
    if (aiJobs.get(senderId) === job) aiJobs.delete(senderId);
  }
});

ipcMain.handle('ai:test', async (_e, draft = {}) => {
  const browserSession = win?.webContents.session || session.defaultSession;
  const fetchFn = (input, options) => browserSession.fetch(input, options);
  const merged = Object.assign({}, store.state.credentials);
  if (draft && typeof draft === 'object') {
    if (draft.aiProvider) merged.aiProvider = draft.aiProvider;
    if (typeof draft.aiBaseUrl === 'string') merged.aiBaseUrl = draft.aiBaseUrl.trim();
    if (typeof draft.aiModel === 'string') merged.aiModel = draft.aiModel.trim();
    if (typeof draft.aiApiKey === 'string' && draft.aiApiKey.trim()) merged.aiApiKey = draft.aiApiKey.trim();
  }
  return aiSearch.testConnection(merged, fetchFn);
});

ipcMain.handle('folders:pick', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (r.canceled) return { ok: false, folders: store.state.customFolders };
  const next = [...new Set([...store.state.customFolders, ...r.filePaths])];
  store.setFolders(next);
  const loaded = await loadSources();
  return { ok: true, folders: next, items: loaded.items, sources: loaded.sources };
});

ipcMain.handle('status:read', (_event, force) => refreshDisplayStatus(force === true));
ipcMain.handle('shell:open', (_e, url) => {
  if (/^https?:\/\//.test(url)) shell.openExternal(url);
  return true;
});
/* Native drag fallback. app-region hit-testing inside a transformed stage is
   unreliable, so the masthead drives the frameless window from the main
   process using real screen coordinates. */
let dragOrigin = null;
ipcMain.on('window:dragStart', () => {
  if (!modeController?.normal || win.isMaximized()) return;
  const b = win.getBounds();
  const p = screen.getCursorScreenPoint();
  dragOrigin = { px: p.x, py: p.y, bx: b.x, by: b.y, w: b.width, h: b.height };
});
ipcMain.on('window:dragMove', () => {
  if (!dragOrigin || !modeController?.normal || win.isMaximized()) return;
  const p = screen.getCursorScreenPoint();
  try {
    win.setBounds({
      x: dragOrigin.bx + (p.x - dragOrigin.px),
      y: dragOrigin.by + (p.y - dragOrigin.py),
      width: dragOrigin.w, height: dragOrigin.h
    });
  } catch (e) { dragOrigin = null; }
});
ipcMain.on('window:dragEnd', () => { dragOrigin = null; });

ipcMain.on('similar:cleared', ({ sender }, ticket) => {
  const state = similarState(sender);
  if (!state.pendingClear || state.pendingClear.generation !== ticket?.generation ||
      state.pendingClear.requestId !== ticket.requestId) return;
  state.pendingClear = null;
  const window = BrowserWindow.fromWebContents(sender);
  if (window && window === win && !window.isDestroyed() && !app.isQuitting) {
    if (state.pendingMode) finishDeferredMode(state, modeController);
    else if (state.showTarget) modeController.prepareShow();
  }
});
ipcMain.on('window:generation', event => {
  event.returnValue = similarVisible(event.sender) ? similarState(event.sender).generation : null;
});
ipcMain.handle('window:hide', ({ sender }, generation) => {
  const window = BrowserWindow.fromWebContents(sender);
  if (!window || generation !== similarState(sender).generation) return false;
  hideWindow(window);
  return true;
});
ipcMain.handle('window:fullscreen', toggleWindowMode);
ipcMain.handle('window:quit', () => { app.isQuitting = true; app.quit(); return true; });

/* ---------- lifecycle ---------- */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(() => {
    protocol.handle('wsp', async req => {
      const url = new URL(req.url);
      if (url.hostname === 'motion') return motion.serve(req);
      const p = decodeURIComponent(url.pathname).replace(/^\//, '');
      try {
        const st = await fs.promises.stat(p);
        if (!st.isFile()) return new Response('not found', { status: 404 });
        const ext = path.extname(p).toLowerCase();
        const ct = ext === '.png' ? 'image/png'
          : ext === '.webp' ? 'image/webp'
            : ext === '.bmp' ? 'image/bmp' : 'image/jpeg';
        return new Response(Readable.toWeb(fs.createReadStream(p)), {
          headers: { 'content-type': ct, 'content-length': String(st.size) }
        });
      } catch (e) {
        return new Response('not found', { status: 404 });
      }
    });
    wallpaper.warmup();
    if (!SELFTEST) {
      cacheGcStartupTimer = setTimeout(() => {
        cacheGcStartupTimer = null;
        pruneCaches(CACHE_TTL_MS).catch(() => {});
      }, 5000);
      cacheGcStartupTimer.unref();
      cacheGcInterval = setInterval(() => {
        pruneCaches(CACHE_TTL_MS).catch(() => {});
      }, CACHE_GC_INTERVAL_MS);
      cacheGcInterval.unref();
    }
    createWindow();
    buildTray();
    registerShortcuts();
    bindDisplayEvents();

    // Opt-in self-check hooks. Normal launches never run them.
    if (process.env.WS_SHOT === '1' || process.env.WS_SELFTEST === '1' ||
        process.env.WS_SEARCH || process.env.WS_DRAG === '1') {
      win.webContents.once('did-finish-load', () => {
        const dp = screen.getPrimaryDisplay();
        console.log('[selfcheck] display=' + JSON.stringify({
          bounds: dp.bounds, workArea: dp.workArea, scaleFactor: dp.scaleFactor
        }));
        console.log('[selfcheck] windowMode=' + windowMode +
          ' fullscreen=' + win.isFullScreen() +
          ' bounds=' + JSON.stringify(win.getBounds()));
        if (process.env.WS_DRAG === '1') {
          setTimeout(() => {
            // The probe must actually receive the OS mouse events.
            showWindow();
            try { win.setAlwaysOnTop(true); } catch (e) { /* ignore */ }
            const before = win.getBounds();
            const nh = win.getNativeWindowHandle();
            before.hwnd = nh ? Number(nh.length >= 8 ? nh.readBigUInt64LE(0) : nh.readUInt32LE(0)) : null;
            fs.writeFileSync(path.join(DATA, 'selfcheck-drag-before.json'), JSON.stringify(before));
            console.log('[selfcheck] drag before=' + JSON.stringify(before));
          }, 4500);
          setTimeout(() => {
            const after = win.getBounds();
            fs.writeFileSync(path.join(DATA, 'selfcheck-drag-after.json'), JSON.stringify(after));
            console.log('[selfcheck] drag after=' + JSON.stringify(after));
            app.isQuitting = true; app.quit();
          }, 11000);
        }
        if (process.env.WS_RESIZE === '1') {
          setTimeout(() => {
            const before = win.getBounds();
            try {
              win.setBounds({ x: before.x, y: before.y, width: 1200, height: 675 });
              console.log('[selfcheck] resize ' + JSON.stringify(before) + ' -> ' + JSON.stringify(win.getBounds()));
            } catch (e) { console.log('[selfcheck] resize failed ' + e.message); }
          }, 5000);
        }
        if (process.env.WS_LANG) {
          setTimeout(() => {
            win.webContents.executeJavaScript(`setLanguage(${JSON.stringify(process.env.WS_LANG)})`)
              .then(() => console.log('[selfcheck] language=' + process.env.WS_LANG))
              .catch(e => console.log('[selfcheck] language failed: ' + e.message));
          }, 3500);
        }
        if (process.env.WS_SEARCH) {
          setTimeout(() => {
            const q = process.env.WS_SEARCH;
            win.webContents.executeJavaScript(`(() => {
              const el = document.getElementById('search');
              el.value = ${JSON.stringify(q)};
              el.dispatchEvent(new Event('input', { bubbles: true }));
              return 'injected';
            })()`).then(() => console.log('[selfcheck] search injected: ' + q))
              .catch(e => console.log('[selfcheck] search inject failed: ' + e.message));
          }, 4000);
        }
        if (process.env.WS_SHOT === '1') {
          setTimeout(() => {
            win.webContents.executeJavaScript(`(() => {
              const cards = [...document.querySelectorAll('.card')];
              const imgs = cards.map(c => {
                const i = c.querySelector('img');
                return { src: i && i.src, state: i && i.dataset.state, loaded: !!(i && i.classList.contains('is-loaded')), complete: !!(i && i.complete), nw: i && i.naturalWidth };
              });
              const stageEl = document.getElementById('stage');
              const searchEl = document.getElementById('search');
              const refreshEl = document.getElementById('btn-refresh');
              const logoEl = document.getElementById('logotype');
              const mastheadEl = document.getElementById('masthead');
              const curtainEl = document.getElementById('boot-curtain');
              refreshEl.dispatchEvent(new PointerEvent('pointerdown', {
                clientX: 120, clientY: 120, bubbles: true
              }));
              logoEl.dispatchEvent(new MouseEvent('mousemove', {
                clientX: 300, clientY: 90, bubbles: true
              }));
              const te = document.getElementById('toast');
              te.textContent = '已关闭';
              te.classList.add('is-on');
              te.style.transition = 'none';
              te.style.opacity = '1';
              te.style.transform = 'none';
              return JSON.stringify({
                cards: cards.length,
                loaded: imgs.filter(x => x.loaded).length,
                broken: cards.filter(c => c.classList.contains('is-broken')).length,
                gridTop: getComputedStyle(document.documentElement).getPropertyValue('--grid-top'),
                stageScale: getComputedStyle(document.documentElement).getPropertyValue('--stage-s'),
                stageTransform: getComputedStyle(stageEl).transform,
                stageUserSelect: getComputedStyle(stageEl).userSelect,
                searchUserSelect: getComputedStyle(searchEl).userSelect,
                modeWords: document.querySelectorAll('.mode-word').length,
                resolutionWords: document.querySelectorAll('#resolution-block .filter-word').length,
                suggestionsOpen: document.getElementById('suggestions').classList.contains('is-on'),
                suggestionCount: document.querySelectorAll('#suggestions .suggestion').length,
                frameDragRegion: getComputedStyle(document.getElementById('frame-drag-top')).webkitAppRegion,
                inkAfterClick: document.querySelectorAll('.ink').length,
                pressedAfterClick: document.querySelectorAll('.is-pressed').length,
                toastTop: getComputedStyle(document.getElementById('toast')).top,
                toastRight: getComputedStyle(document.getElementById('toast')).right,
                toastBlend: getComputedStyle(document.getElementById('toast')).mixBlendMode,
                toastBg: getComputedStyle(document.getElementById('toast')).backgroundColor,
                mastheadRegion: getComputedStyle(mastheadEl).webkitAppRegion,
                logoShift: getComputedStyle(logoEl).getPropertyValue('--logo-shift'),
                curtainClip: curtainEl ? getComputedStyle(curtainEl).clipPath : 'removed',
                searchValue: searchEl.value,
                searchResult: document.getElementById('search-result').textContent,
                first: imgs.slice(0, 5)
              });
            })()`).then(d => {
              fs.writeFileSync(path.join(DATA, 'selfcheck-dom.json'), d);
              console.log('[selfcheck] DOM ' + d.slice(0, 1200));
              // Chain the capture, and let Chromium commit a frame first.
              return new Promise(r => setTimeout(r, 320))
                .then(() => win.webContents.capturePage());
            }).then(img => {
              fs.writeFileSync(path.join(DATA, 'selfcheck.png'), img.toPNG());
              console.log('[selfcheck] screenshot written');
            }).catch(e => console.log('[selfcheck] shot failed: ' + e.message));
          }, 9000);
        }
        if (process.env.WS_SHOT === '1' && process.env.WS_SELFTEST !== '1') {
          setTimeout(() => { app.isQuitting = true; app.quit(); }, 12500);
        }
        if (process.env.WS_SELFTEST === '1') {
          setTimeout(async () => {
            try {
              if (!items.length) await loadSources();
              const item = items.find(i => i.source === 'bing') || items[0];
              const r = item ? await applyItem(item, { style: 'fill', monitorId: null }) : { ok: false, error: 'no items' };
              fs.writeFileSync(path.join(DATA, 'selfcheck-receipt.json'), JSON.stringify(r, null, 2));
              console.log('[selfcheck] apply ok=' + r.ok + ' ' + (r.error || ''));
            } catch (e) {
              console.log('[selfcheck] apply threw: ' + e.message);
            }
          }, 11000);
          setTimeout(() => { app.isQuitting = true; app.quit(); }, 15000);
        }
      });
    }
  });
}

app.on('before-quit', () => {
  app.isQuitting = true;
  if (win && !win.isDestroyed()) finishDeferredMode(similarState(win.webContents));
  modeController?.saveNormal();
  modeController?.stop();
  clearTimeout(wallhavenSeedTimer);
  for (const job of aiJobs.values()) job.controller.abort();
  clearTimeout(cacheGcStartupTimer);
  clearInterval(cacheGcInterval);
  motion.quit();
  wallpaper.dispose();
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', e => { if (!app.isQuitting) e.preventDefault(); });
