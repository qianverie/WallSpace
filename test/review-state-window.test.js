'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Store } = require('../core/store');
const { WindowMode } = require('../core/window-mode');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a malformed extension alone triggers an immediate original-byte backup', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'state.json');
  const bytes = Buffer.from('{"favorites":[{"id":"only","title":"keep","ext":{"toString":null}}]}\n');
  fs.writeFileSync(file, bytes);
  assert.deepEqual(new Store(dir).favorites(), [{ id: 'only', title: 'keep' }]);
  const backups = fs.readdirSync(dir).filter(name => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(dir, backups[0])), bytes);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('Store backs up parseable state byte-for-byte before replacing malformed fields', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'state.json');
  const invalid = { toString: null };
  const original = {
    favorites: [{ id: 'f', title: '晚霞', ext: invalid, width: 1920, tags: [invalid] },
      { id: 'good', ext: '.JPG', tags: ['landscape'] }],
    history: [{ id: 'h', ext: ['.png'], at: 471, localPath: 'saved.bmp' }],
    settings: { language: 'ja', style: invalid, query: '夕方' }
  };
  const bytes = Buffer.from('\uFEFF' + JSON.stringify(original, null, '\t') + '\r\n');
  fs.writeFileSync(file, bytes);

  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest.endsWith('.bak')) throw new Error('backup unavailable');
    return rename(src, dest);
  });
  const store = new Store(dir);
  const recovered = store.snapshot();
  assert.deepEqual(recovered.favorites, [{ id: 'f', title: '晚霞', width: 1920 }, original.favorites[1]]);
  assert.deepEqual(recovered.history, [{ id: 'h', at: 471, localPath: 'saved.bmp' }]);
  assert.equal(recovered.settings.language, 'ja');
  assert.equal(recovered.settings.style, 'fill');
  assert.equal(recovered.settings.query, '夕方');
  assert.throws(() => store.setSettings({ sort: 'newest' }), /backup unavailable/);
  assert.deepEqual(store.snapshot(), recovered);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);

  fault.mock.restore();
  store.setSettings({ sort: 'newest' });
  const backups = fs.readdirSync(dir).filter(name => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(dir, backups[0])), bytes);
  recovered.settings.sort = 'newest';
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), recovered);
  assert.deepEqual(new Store(dir).snapshot(), recovered);
  assert.equal(fs.readdirSync(dir).length, 2);
});

function windowFixture(t, initial, physical = initial) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = tempDir(t);
  const store = new Store(dir);
  store.setSettings({ windowMode: initial });
  const bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  const display = { id: 1, bounds, workArea: bounds };
  const screen = {
    getPrimaryDisplay: () => display, getDisplayMatching: () => display, getAllDisplays: () => [display]
  };
  const requests = [], notifications = [];
  const win = Object.assign(new EventEmitter(), {
    fullscreen: physical === 'immersive',
    isDestroyed: () => false, isMaximized: () => false, isMinimized: () => false, isResizable: () => true,
    isFullScreen() { return this.fullscreen; },
    getBounds: () => bounds, getNormalBounds: () => bounds,
    setAspectRatio() {}, setMinimumSize() {}, setResizable() {}, setBounds() {},
    setFullScreen(value) { requests.push(value ? 'immersive' : 'window'); }
  });
  const controller = new WindowMode(win, screen, {
    initialMode: initial, remember: windowBounds => store.setSettings({ windowBounds }), getAspect: () => 16 / 9,
    onMode(mode) { notifications.push(mode); store.setSettings({ windowMode: mode }); }
  });
  controller.start();
  async function event(mode, changePhysicalMode = true) {
    if (changePhysicalMode) win.fullscreen = mode === 'immersive';
    win.emit(mode === 'immersive' ? 'enter-full-screen' : 'leave-full-screen');
    await Promise.resolve();
  }
  return {
    win, controller, requests, notifications, event,
    persisted: () => new Store(dir).state.settings.windowMode, timeout: () => t.mock.timers.tick(2500)
  };
}

for (const initial of ['window', 'immersive']) {
  const other = initial === 'window' ? 'immersive' : 'window';
  test(initial + ': reverse after timeout, then correct a late native change once', async t => {
    const { controller, requests, notifications, persisted, event, timeout } = windowFixture(t, initial);
    const first = controller.request(other);
    timeout();
    assert.deepEqual(await first, { ok: false, mode: initial });
    assert.deepEqual(await controller.request(initial), { ok: true, mode: initial });
    notifications.length = 0;

    await event(other);
    assert.deepEqual(requests, [other, initial]);
    const final = controller.request(initial);
    for (let i = 0; i < 3; i++) await event(other);
    assert.deepEqual(notifications, []);
    assert.equal(persisted(), initial);
    assert.deepEqual(requests, [other, initial]);
    await event(initial);
    assert.deepEqual(await final, { ok: true, mode: initial });
    await event(other, false); // duplicate notification after correction
    assert.deepEqual(notifications, [initial]);
    assert.equal(persisted(), initial);
    await event(other); // a new OS transition, after the missing completion was consumed
    assert.deepEqual(notifications, [initial, other]);
    assert.equal(persisted(), other);
  });

  test(initial + ': a timeout that sampled success still expects a late completion', async t => {
    const { win, controller, requests, notifications, persisted, event, timeout } = windowFixture(t, initial);
    const first = controller.request(other);
    win.fullscreen = other === 'immersive';
    timeout();
    assert.deepEqual(await first, { ok: true, mode: other });
    const reverse = controller.request(initial);
    await event(initial);
    assert.deepEqual(await reverse, { ok: true, mode: initial });
    notifications.length = 0;
    await event(other);
    assert.deepEqual(requests, [other, initial, initial]);
    assert.deepEqual(notifications, []);
    assert.equal(persisted(), initial);
    await event(initial);
    assert.deepEqual(notifications, [initial]);
  });

  test(initial + ': reversing during a transition publishes only the final confirmation', async t => {
    const { controller, requests, notifications, persisted, event } = windowFixture(t, initial);
    const first = controller.request(other), last = controller.request(initial);
    await event(other);
    assert.deepEqual(requests, [other, initial]);
    assert.deepEqual(notifications, []);
    assert.equal(persisted(), initial);
    await event(initial);
    assert.deepEqual(await first, { ok: true, mode: initial });
    assert.deepEqual(await last, { ok: true, mode: initial });
    assert.deepEqual(notifications, [initial]);
  });

  test(initial + ': a late completion interrupts an outstanding reverse request', async t => {
    const { win, controller, requests, notifications, event, timeout, persisted } = windowFixture(t, initial);
    const first = controller.request(other);
    win.fullscreen = other === 'immersive';
    timeout();
    await first;
    const reverse = controller.request(initial);
    win.fullscreen = initial === 'immersive'; // reversed, acknowledgement still missing
    await event(other); // earlier timed-out request physically changes it back
    await event(other);
    assert.deepEqual(requests, [other, initial]);
    timeout();
    assert.deepEqual(requests, [other, initial, initial]);
    assert.deepEqual(notifications, [other]);
    await event(initial);
    assert.deepEqual(await reverse, { ok: true, mode: initial });
    assert.deepEqual(notifications, [other, initial]);
    assert.equal(persisted(), initial);
  });
}

test('a late change still confirms the last request when the user kept its direction', async t => {
  const { controller, requests, notifications, persisted, event, timeout } = windowFixture(t, 'window');
  const first = controller.request('immersive');
  timeout();
  assert.deepEqual(await first, { ok: false, mode: 'window' });
  await event('immersive');
  assert.deepEqual(requests, ['immersive']);
  assert.equal(persisted(), 'immersive');
  assert.equal(notifications.at(-1), 'immersive');
});

test('duplicates during correction leave a second timed-out request accounted for', async t => {
  const { controller, requests, notifications, persisted, event, timeout } = windowFixture(t, 'window');
  for (let i = 0; i < 2; i++) {
    const attempt = controller.request('immersive');
    timeout();
    assert.deepEqual(await attempt, { ok: false, mode: 'window' });
  }
  await controller.request('window');
  for (let i = 0; i < 2; i++) {
    await event('immersive');
    await event('immersive');
    await event('window');
  }
  assert.deepEqual(requests, ['immersive', 'immersive', 'window', 'window']);
  assert.deepEqual(notifications, ['window', 'window']);
  assert.equal(persisted(), 'window');
  await event('immersive');
  assert.equal(persisted(), 'immersive');
});

test('a reversal before the first timeout remains authoritative after its IPC resolves', async t => {
  const { controller, requests, notifications, event, persisted, timeout } = windowFixture(t, 'window');
  const first = controller.request('immersive'), last = controller.request('window');
  timeout();
  for (const result of await Promise.all([first, last])) assert.deepEqual(result, { ok: true, mode: 'window' });
  assert.deepEqual(notifications, ['window']);
  await event('immersive');
  assert.deepEqual(requests, ['immersive', 'window']);
  const correction = controller.request('window');
  timeout(); // ignored correction must release the caller without publishing the obsolete screen
  assert.deepEqual(await correction, { ok: false, mode: 'window' });
  await event('immersive');
  timeout();
  assert.deepEqual(requests, ['immersive', 'window']);
  assert.deepEqual(notifications, ['window']);
  assert.equal(persisted(), 'window');
  await event('window');
  assert.deepEqual(notifications, ['window', 'window']);
  assert.equal(persisted(), 'window');
});

test('a failed startup retry reports the physical mode and can still complete late', async t => {
  const { controller, requests, notifications, persisted, event, timeout } = windowFixture(t, 'immersive', 'window');
  const result = controller.request('immersive');
  timeout();
  assert.deepEqual(await result, { ok: false, mode: 'window' });
  assert.deepEqual(notifications, ['window']);
  assert.equal(persisted(), 'window');
  await event('immersive');
  assert.deepEqual(notifications, ['window', 'immersive']);
  assert.equal(persisted(), 'immersive');
  assert.deepEqual(requests, ['immersive']);
});

test('shutting down releases a pending correction and ignores queued native events', async t => {
  const { controller, requests, notifications, event, timeout } = windowFixture(t, 'immersive');
  const first = controller.request('window');
  timeout();
  await first;
  await controller.request('immersive');
  await event('window');
  const final = controller.request('immersive');
  const pendingEvent = event('immersive');
  controller.stop();
  await pendingEvent;
  assert.deepEqual(await final, { ok: false, mode: 'immersive' });
  timeout();
  assert.deepEqual(requests, ['window', 'immersive']);
  assert.deepEqual(notifications, []);
});
