'use strict';

function hasBounds(rect) {
  return rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger) &&
    rect.width > 0 && rect.height > 0;
}

// BrowserWindow bounds and screen work areas are both in DIP, including on
// displays to the left of the primary. Never convert these via scaleFactor.
function normalPlacement(screen, saved, aspect) {
  const primary = screen.getPrimaryDisplay();
  const validSize = saved && [saved.width, saved.height].every(n => Number.isSafeInteger(n) && n > 0);
  let display = primary;
  let center = true;
  if (hasBounds(saved)) {
    const previous = screen.getAllDisplays().find(d => d.id === saved.displayId);
    const match = previous || screen.getDisplayMatching(saved);
    const b = match.bounds;
    const overlaps = saved.x < b.x + b.width && saved.x + saved.width > b.x &&
      saved.y < b.y + b.height && saved.y + saved.height > b.y;
    if (previous || (saved.displayId == null && overlaps)) {
      display = match;
      center = false;
    }
  }
  const wa = display.workArea;
  const widthLimit = Math.max(900, Math.round(wa.width * 0.78));
  const heightLimit = Math.max(600, Math.round(wa.height * 0.78));
  const defaultWidth = Math.max(1, Math.min(wa.width, widthLimit, Math.round(Math.min(wa.height, heightLimit) * aspect)));
  const defaultHeight = Math.max(1, Math.min(wa.height, Math.round(defaultWidth / aspect)));
  let width = defaultWidth, height = defaultHeight;
  if (validSize) {
    const scale = Math.min(1, wa.width / saved.width, wa.height / saved.height);
    const fittedWidth = Math.round(saved.width * scale);
    const fittedHeight = Math.round(saved.height * scale);
    // Validate after fitting. A corrupt, very wide saved rect can otherwise
    // become a one-pixel strip even when both stored dimensions look usable.
    const minWidth = Math.min(defaultWidth, 900, Math.round(600 * aspect));
    const minHeight = Math.min(defaultHeight, 560, Math.round(minWidth / aspect));
    if (fittedWidth >= minWidth && fittedHeight >= minHeight) {
      width = fittedWidth;
      height = fittedHeight;
    } else {
      center = true;
    }
  }
  const oldX = Number.isFinite(saved?.workArea?.x) ? saved.workArea.x : wa.x;
  const oldY = Number.isFinite(saved?.workArea?.y) ? saved.workArea.y : wa.y;
  const offsetX = center ? (wa.width - width) / 2 : saved.x - oldX;
  const offsetY = center ? (wa.height - height) / 2 : saved.y - oldY;
  const x = wa.x + Math.max(0, Math.min(wa.width - width, Math.round(offsetX)));
  const y = wa.y + Math.max(0, Math.min(wa.height - height, Math.round(offsetY)));
  const minWidth = Math.min(width, 960, Math.round(600 * aspect));
  return {
    bounds: { x, y, width, height }, minWidth,
    minHeight: Math.min(height, 640, Math.round(minWidth / aspect))
  };
}

// Serialize native transitions on one window. A toggle during an animation
// reverses the last request, even if the first native event hasn't fired.
class WindowMode {
  constructor(win, screen, { initialMode, saved, remember, getAspect, onMode }) {
    this.win = win;
    this.screen = screen;
    this.remember = remember;
    this.getAspect = getAspect;
    this.onMode = onMode;
    this.saved = saved;
    this.mode = initialMode;
    this.desired = initialMode;
    this.waiters = [];
    this.ready = false;
    this.pending = null;
    // A native event may arrive inside setFullScreen. Finish its native stack
    // before restoring bounds or starting a transition in the other direction.
    for (const [event, mode] of [['enter-full-screen', 'immersive'], ['leave-full-screen', 'window']]) {
      win.on(event, () => queueMicrotask(() => this.nativeChanged(mode)));
    }
    win.once('closed', () => {
      this.ready = false;
      clearTimeout(this.timer);
      this.finish(false);
    });
  }

  start() {
    const expected = this.mode;
    this.mode = this.nativeMode();
    if (this.mode === 'window' && expected === 'window' && this.saved?.maximized) {
      this.win.maximize();
    }
    // If Windows ignored fullscreen:true, the constructor's bounds cover
    // the primary display. They must never become the saved normal bounds.
    const missedFullscreen = expected === 'immersive' && this.mode === 'window';
    if (missedFullscreen && this.desired === 'window') this.restoreNormal();
    if (expected !== this.mode && this.mode === this.desired) this.onMode(this.mode);
    this.ready = true;
    this.advance(missedFullscreen);
  }

  nativeMode() {
    return this.win.isFullScreen() ? 'immersive' : 'window';
  }

  get normal() {
    return this.ready && !this.win.isDestroyed() && !this.pending &&
      this.mode === 'window' && !this.win.isFullScreen() && !this.win.isMinimized();
  }

  saveNormal() {
    if (!this.normal) return;
    const bounds = this.win.getNormalBounds();
    if (!hasBounds(bounds)) return;
    const display = this.screen.getDisplayMatching(this.win.getBounds());
    this.saved = {
      ...bounds, displayId: display.id, workArea: { x: display.workArea.x, y: display.workArea.y },
      maximized: this.win.isMaximized(), resizable: this.win.isResizable()
    };
    this.remember(this.saved);
  }

  restoreNormal() {
    const aspect = this.getAspect();
    const { bounds, minWidth, minHeight } = normalPlacement(this.screen, this.saved, aspect);
    this.win.setResizable(true);
    if (this.win.isMaximized()) this.win.unmaximize();
    this.win.setMinimumSize(minWidth, minHeight);
    this.win.setBounds(bounds);
    this.win.setAspectRatio(aspect);
    if (this.saved?.maximized) this.win.maximize();
    if (this.saved?.resizable === false) this.win.setResizable(false);
  }

  request(mode) {
    if (this.win.isDestroyed()) return Promise.resolve({ ok: false, mode: this.mode });
    this.desired = mode;
    const result = new Promise(resolve => this.waiters.push(resolve));
    this.advance();
    return result;
  }

  advance(skipSnapshot = false) {
    if (!this.ready || this.pending) return;
    if (this.mode === this.desired) {
      this.finish(true);
      return;
    }
    const target = this.desired;
    try {
      if (this.mode === 'window' && !skipSnapshot) this.saveNormal();
      this.pending = target;
      this.win.setResizable(true);
      this.win.setAspectRatio(0);
      // An ignored request or a lost event must not strand an IPC invocation.
      this.timer = setTimeout(() => this.reconcile(), 2500);
      this.win.setFullScreen(target === 'immersive');
    } catch {
      this.reconcile();
    }
  }

  reconcile() {
    if (!this.ready || this.win.isDestroyed()) return;
    const actual = this.nativeMode();
    this.settle(actual, actual === this.pending || actual === this.desired);
  }

  nativeChanged(mode) {
    if (!this.ready || this.win.isDestroyed() || this.nativeMode() !== mode || this.mode === mode) return;
    if (!this.pending) this.desired = mode; // OS-initiated change
    this.settle(mode, true);
  }

  settle(mode, ok) {
    clearTimeout(this.timer);
    this.pending = mode;
    try {
      if (mode === 'window') this.restoreNormal();
      else this.win.setResizable(false);
    } catch (error) {
      console.warn('[window] Unable to restore window properties:', error.message);
      ok = false;
    }
    this.mode = mode;
    this.pending = null;
    this.onMode(mode);
    if (ok) this.advance();
    else {
      this.desired = mode;
      this.finish(false);
    }
  }

  finish(ok) {
    for (const resolve of this.waiters.splice(0)) resolve({ ok, mode: this.mode });
  }
}

module.exports = { normalPlacement, WindowMode };
