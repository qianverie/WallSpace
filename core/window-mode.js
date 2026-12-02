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
  constructor(win, screen, { initialMode, saved, remember, getAspect, onMode, canRestoreNormal = () => true, onSettled }) {
    this.win = win;
    this.screen = screen;
    this.remember = remember;
    this.getAspect = getAspect;
    this.onMode = onMode;
    this.canRestoreNormal = canRestoreNormal;
    this.onSettled = onSettled;
    this.saved = saved;
    this.mode = initialMode;
    this.desired = initialMode;
    this.waiters = [];
    this.ready = false;
    this.pending = null;
    // Electron's completion events carry a direction but no request ID. A
    // timeout settles the IPC, so its native completion may still be owed.
    this.missing = { immersive: 0, window: 0 };
    // A native event may arrive inside setFullScreen. Finish its native stack
    // before restoring bounds or starting a transition in the other direction.
    for (const [event, mode] of [['enter-full-screen', 'immersive'], ['leave-full-screen', 'window']]) {
      win.on(event, () => queueMicrotask(() => this.nativeChanged(mode)));
    }
    win.once('closed', () => this.stop());
  }

  start() {
    if (this.stopped) return;
    const expected = this.mode;
    this.mode = this.nativeMode();
    this.observed = this.mode;
    if (this.mode === 'window' && expected === 'window' && this.saved?.maximized) {
      if (this.canRestoreNormal()) this.win.maximize();
      else this.needsNormalRestore = true;
    }
    // If Windows ignored fullscreen:true, the constructor's bounds cover
    // the primary display. They must never become the saved normal bounds.
    const missedFullscreen = expected === 'immersive' && this.mode === 'window';
    this.startupMismatch = expected !== this.mode && this.mode !== this.desired;
    this.ready = true;
    if (expected !== this.mode && this.mode === this.desired) {
      this.settle(this.mode, true);
      return;
    }
    this.advance(missedFullscreen);
  }

  nativeMode() {
    return this.win.isFullScreen() ? 'immersive' : 'window';
  }

  // A correction can time out with the window still in the superseded mode.
  // Sample it at keypress time. Keep desired for reversals and late events.
  get toggleBase() {
    if (!this.ready || this.pending || this.win.isDestroyed()) return this.desired;
    return this.nativeMode();
  }

  get normal() {
    return this.ready && !this.win.isDestroyed() && !this.pending && !this.needsNormalRestore &&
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
    if (this.saved?.resizable === false) this.win.setResizable(false);
    if (this.saved?.maximized) this.win.maximize();
  }

  prepareShow() {
    if (this.pending) return; // finish() will deliver the outstanding reveal.
    if (this.needsNormalRestore) this.advance(true);
    else this.onSettled?.(true);
  }

  request(mode) {
    if (this.stopped || this.win.isDestroyed()) return Promise.resolve({ ok: false, mode: this.mode });
    this.desired = mode;
    const result = new Promise(resolve => this.waiters.push(resolve));
    this.advance();
    return result;
  }

  advance(skipSnapshot = false) {
    if (!this.ready || this.pending) return;
    if (this.nativeMode() === this.desired) {
      const changed = this.mode !== this.desired || this.observed !== this.desired;
      if (changed || (this.needsNormalRestore && this.canRestoreNormal())) this.settle(this.desired, true, changed);
      else this.finish(true);
      return;
    }
    const target = this.desired;
    try {
      if (this.mode === 'window' && !skipSnapshot) this.saveNormal();
      this.pending = target;
      this.interrupted = false;
      this.win.setResizable(true);
      this.win.setAspectRatio(0);
      // An ignored request or a lost event must not strand an IPC invocation.
      this.timer = setTimeout(() => {
        this.missing[target]++;
        this.reconcile();
      }, 2500);
      this.win.setFullScreen(target === 'immersive');
    } catch {
      this.reconcile();
    }
  }

  reconcile() {
    if (!this.ready || this.win.isDestroyed()) return;
    const actual = this.nativeMode();
    this.settle(actual, this.interrupted || this.pending !== this.desired || actual === this.desired);
  }

  nativeChanged(mode) {
    if (!this.ready || this.win.isDestroyed()) return;
    const actual = this.nativeMode();
    const expected = mode === this.pending && mode === actual;
    // Repeated notifications for the same physical change must not consume
    // completions still owed by other timed-out requests in that direction.
    if (!expected && actual === mode && this.correctingLate === mode) return;
    const late = !expected && this.missing[mode] > 0;
    if (late) this.missing[mode]--;
    if (actual !== mode) return;
    if (late && mode !== this.desired) this.correctingLate = mode;
    if (this.pending && !expected) {
      // Give the outstanding correction its full deadline. If the old
      // completion won the race, reconcile will send the desired mode again.
      if (late && this.pending === this.desired) this.interrupted = true;
      return;
    }
    if (!this.pending) {
      if (this.observed === mode) return;
      if (!late) this.desired = mode; // OS-initiated change
    }
    this.settle(mode, true);
  }

  settle(mode, ok, reportMode = true) {
    clearTimeout(this.timer);
    this.observed = mode;
    if (ok && mode !== this.desired) {
      // Transient geometry belongs to the superseded direction. Leave the
      // renderer and saved preferences alone until the latest choice settles.
      this.pending = null;
      this.advance(true);
      return;
    }
    this.pending = mode;
    const publish = reportMode && (mode === this.desired || this.startupMismatch);
    if (publish) {
      this.correctingLate = null;
      this.startupMismatch = false;
      this.mode = mode;
      this.onMode(mode);
    }
    try {
      // A submitted native exit or its timeout can complete after hide.
      // Hold geometry until this hide is cleared and a reveal is wanted.
      this.needsNormalRestore = mode === 'window' && !this.canRestoreNormal(mode === this.desired);
      if (mode === 'immersive') this.win.setResizable(false);
      else if (!this.needsNormalRestore) this.restoreNormal();
    } catch (error) {
      console.warn('[window] Unable to restore window properties:', error.message);
      ok = false;
    }
    this.pending = null;
    this.finish(ok, publish ? mode : undefined);
  }

  stop() {
    this.stopped = true;
    this.ready = false;
    this.pending = null;
    clearTimeout(this.timer);
    this.finish(false);
  }

  finish(ok, publishedMode) {
    for (const resolve of this.waiters.splice(0)) resolve({ ok, mode: this.mode });
    this.onSettled?.(ok, publishedMode);
  }
}

module.exports = { normalPlacement, WindowMode };
