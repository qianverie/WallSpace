'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: turn } = require('node:timers/promises');
const { harness, monitors, source } = require('../test-support/renderer');

function detail(overrides) {
  const writes = [], exports = [], originals = [];
  const h = harness({
    readStatus: async () => ({ ok: true, monitors }),
    apply: async p => { writes.push(p); return { ok: true, style: p.style, targetCount: 2 }; },
    exportFramedWallpaper: async p => { exports.push(p); return { ok: true }; },
    saveImageAs: async i => { originals.push(i); return { ok: true }; },
    ...overrides
  });
  const submit = async () => {
    await h.run('applyCurrent()');
    await h.run('exportFramedWallpaper()');
  };
  const enabled = ready => {
    assert.equal(h.$('#apply-bar').disabled, !ready);
    assert.equal(h.$('#btn-export-framed').disabled, !ready);
  };
  return { ...h, writes, exports, originals, submit, enabled };
}

test('first display query confirms two physical displays before either submission can leave the renderer', async () => {
  const status = Promise.withResolvers();
  const h = detail({ readStatus: () => status.promise });
  h.state.monitors = [];
  await h.open('first')[1].onload();
  h.enabled(false);
  assert.equal(h.$('#preview-status').hidden, true);
  assert.match(h.$('#btn-monitor').textContent, /正在确认显示器/);
  assert.equal(h.run('previewLayout'), null);
  await h.submit();
  assert.equal(h.writes.length + h.exports.length, 0);
  // A queued success from an earlier read cannot briefly unlock a one-screen crop.
  h.events.get('displays:changed')({ ok: true, monitors: [monitors[0]] });
  h.enabled(false);
  h.events.get('displays:changed')({ ok: true, monitors });
  h.enabled(false);
  status.resolve({ ok: true, monitors });
  await turn();
  h.enabled(true);
  h.$('#preview-monitor').fire('click');
  await h.submit();
  assert.equal(h.exports[0].previewDisplayId, 'portrait');
  assert.deepEqual(Array.from(h.writes[0].topology, m => m.id), ['primary', 'portrait']);
});

test('new details and native failure events invalidate earlier queries, including a later positive reply', async () => {
  const pending = [];
  const h = detail({ readStatus: () => {
    const p = Promise.withResolvers();
    pending.push(p);
    return p.promise;
  } });
  await h.open('old')[1].onload();
  await h.open('new', 1)[1].onload();
  pending[0].resolve({ ok: true, monitors: [monitors[0]] });
  await turn();
  h.enabled(false);
  h.events.get('displays:changed')({ ok: false, error: 'offline' });
  pending[1].resolve({ ok: true, monitors });
  await turn();
  h.enabled(false);
  assert.equal(h.$('#btn-display-retry').hidden, false);
  h.$('#btn-display-retry').fire('click');
  pending[2].resolve({ ok: true, monitors: [] });
  await turn();
  h.enabled(false);
  await h.submit();
  assert.equal(h.writes.length + h.exports.length, 0);
  h.events.get('displays:changed')({ ok: true, monitors });
  h.enabled(true);
  h.events.get('displays:changed')({ ok: false });
  h.enabled(false);
});

test('desktop failure retains the decoded original through retry and display change', async () => {
  const reason = 'GetMonitorRECT(portrait): HRESULT 0x80004005';
  let status = { ok: false, error: reason };
  const h = detail({ readStatus: async () => status });
  const [, full] = h.open('portrait-photo');
  full.naturalWidth = 800;
  full.naturalHeight = 1600;
  await full.onload();
  const originalCount = h.images.length;
  for (const recovery of ['retry', 'change']) {
    h.events.get('displays:changed')({ ok: false, error: reason });
    h.enabled(false);
    assert.equal(h.$('#detail-preview').children[0], full);
    assert.equal(full.className, 'preview-original');
    assert.match(source('renderer/style.css'), /\.preview-original\s*\{[^}]*object-fit:\s*contain/);
    assert.equal(h.$('#preview-status').hidden, true);
    assert.ok(h.$('#btn-monitor').textContent.includes(reason));
    assert.equal(h.$('#btn-display-retry').hidden, false);
    h.document.fire('keydown', { key: 'd' });
    assert.equal(h.originals.at(-1).id, 'portrait-photo');
    await h.submit();
    assert.equal(h.exports.length + h.writes.length, 0);
    status = { ok: true, monitors };
    if (recovery === 'retry') h.$('#btn-display-retry').fire('click');
    else h.events.get('displays:changed')(status);
    await turn();
    h.enabled(true);
    assert.equal(h.run('previewLayout').element, full);
    assert.equal(h.images.length, originalCount);
    assert.equal(h.$('#btn-display-retry').hidden, true);
  }
  const broken = h.open('broken');
  h.events.get('displays:changed')({ ok: false, error: reason });
  broken[0].onerror();
  broken[1].decode = async () => { throw Error('decode failed'); };
  await broken[1].onload();
  assert.equal(h.$('#preview-status').hidden, false);
  assert.equal(h.$('#preview-status span').textContent, h.run("t('imageUnavailable')"));
  assert.equal(h.$('#btn-preview-retry').hidden, false);
  assert.ok(h.$('#btn-monitor').textContent.includes(reason));
});

test('a new snapshot failure from apply or framed export invalidates the displayed crop', async () => {
  const failure = { ok: false, code: 'DESKTOP_UNAVAILABLE', error: 'GetWallpaper(primary): HRESULT 0x80004005' };
  const h = detail({ apply: async () => failure, exportFramedWallpaper: async () => failure });
  const [, full] = h.open('new-snapshot');
  await full.onload();
  for (const action of ['applyCurrent()', 'exportFramedWallpaper()']) {
    h.enabled(true);
    await h.run(action);
    h.enabled(false);
    assert.equal(h.$('#detail-preview').children[0], full);
    assert.ok(h.$('#btn-monitor').textContent.includes(failure.error));
    h.events.get('displays:changed')({ ok: true, monitors });
  }
});

for (const style of ['center', 'tile']) {
  test(style + ' waits for the active native measurement and keeps original byte export available', async () => {
    const pending = [];
    const h = detail({ measureWallpaperSource: i => {
      const p = Promise.withResolvers();
      pending.push({ ...p, id: i.id });
      return p.promise;
    } });
    h.state.style = style;
    await h.open('old')[0].onload();
    const [thumb, full] = h.open('current', 1);
    thumb.naturalWidth = 80;
    thumb.naturalHeight = 50;
    await thumb.onload();
    h.enabled(false);
    assert.match(h.$('#preview-status span').textContent, /读取原图尺寸/);
    await h.submit();
    assert.equal(h.writes.length + h.exports.length, 0);
    h.document.fire('keydown', { key: 'd' });
    assert.equal(h.originals[0].id, 'current');
    pending[1].resolve({ ok: true, width: 700, height: 1200 });
    await turn();
    h.enabled(true);
    pending[0].resolve({ ok: true, width: 4000, height: 2000 });
    await full.onload();
    await turn();
    assert.deepEqual(pending.map(p => p.id), ['old', 'current']);
    const layout = h.run('previewLayout');
    assert.deepEqual([layout.image.width, layout.image.height], [700, 1200]);
    assert.match(h.$('#detail-tags').textContent, /700×1200/);
    await h.submit();
    assert.equal(h.writes[0].style, style);
    assert.equal(h.exports[0].item.id, 'current');
  });
}

test('switching into native-size mode blocks immediately and a failed measurement can be retried', async () => {
  const pending = [];
  const h = detail({ measureWallpaperSource: () => {
    const p = Promise.withResolvers();
    pending.push(p);
    return p.promise;
  }, setSettings() {} });
  await h.open('ready')[1].onload();
  h.enabled(true);
  h.run('buildModes()');
  h.$('#mode-scale').children.find(el => el.dataset.value === 'center').fire('click');
  h.enabled(false);
  pending[0].resolve({ ok: false, error: 'invalid' });
  await turn();
  assert.match(h.$('#preview-status span').textContent, /无法读取原图尺寸/);
  h.$('#btn-preview-retry').fire('click');
  h.enabled(false);
  pending[1].resolve({ ok: true, width: 201, height: 317 });
  await turn();
  h.enabled(true);
});

test('failed apply retains framing and exposes guarded recovery; a newer desktop update wins over a stale undo reply', async () => {
  let writes = 0, undos = 0;
  const pending = Promise.withResolvers();
  const h = detail({
    apply: async () => { writes++; return { ok: false, stage: 'write', error: 'partial', undoAvailable: true, pendingRecovery: true }; },
    undoWallpaper: () => { undos++; return pending.promise; }
  });
  await h.open('original')[1].onload();
  h.run('setTargetFraming({ zoom: 1.4, x: 0.2, y: 0 }); flushFraming()');
  await h.run('applyCurrent()');
  const undo = h.$('#btn-undo-wallpaper');
  assert.equal(undo.hidden, false);
  assert.equal(undo.textContent, '继续恢复');
  assert.equal(h.$('#apply-bar').disabled, true);
  assert.equal(h.$('#receipt').title, 'partial');
  await h.run('applyCurrent()');
  undo.fire('click');
  undo.fire('click');
  h.events.get('wallpaper:changed')({ undoAvailable: false, pendingRecovery: false });
  pending.resolve({ ok: true, undoAvailable: true, pendingRecovery: true });
  await turn();
  assert.equal(writes, 1);
  assert.equal(undos, 1);
  assert.equal(undo.hidden, true);
  assert.equal(h.$('#apply-bar').disabled, false);
  assert.equal(h.$('#receipt').textContent, '');
  assert.equal(h.state.current.id, 'original');
  assert.equal(h.state.framing.zoom, 1.4);
  h.events.get('wallpaper:changed')({ undoAvailable: true, pendingRecovery: true });
  assert.equal(undo.hidden, false);
  assert.equal(undo.textContent, '继续恢复');
  assert.equal(h.$('#apply-bar').disabled, true);
});

test('lock screen receipt preserves native success with a separate persistence warning and history details', async () => {
  const result = { ok: true, lockScreen: true, persistence: { ok: false, error: 'settings full' } };
  const h = detail({ apply: async () => result });
  await h.open('lock')[1].onload();
  h.state.lockScreen = true;
  await h.run('applyCurrent()');
  assert.match(h.$('#receipt').textContent, /锁屏壁纸已应用.*锁屏设置保存失败/);
  assert.equal(h.$('#receipt').title, 'settings full');
  result.history = { ok: false, error: 'history full' };
  await h.run('applyCurrent()');
  assert.match(h.$('#receipt').textContent, /锁屏设置保存失败.*历史记录保存失败/);
  assert.match(h.$('#receipt').title, /settings full.*history full/);
});

test('reduced motion skips ink allocation and press timers, and CSS suppresses the AI pulse and transition', () => {
  const h = harness();
  h.run('bindFeedback()');
  h.run('getComputedStyle = () => ({ getPropertyValue: () => "1" })');
  const stage = h.$('#stage'), timerCount = h.timers.size;
  h.document.fire('pointerdown', { clientX: 10, clientY: 20 });
  assert.equal(stage.childElementCount, 0);
  assert.equal(h.timers.size, timerCount);
  h.media.matches = false;
  h.document.fire('pointerdown', { clientX: 10, clientY: 20 });
  assert.equal(stage.children[0].className, 'ink');
  const css = source('renderer/style.css');
  const reduce = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)]
    .map(match => match[1]).join('\n');
  assert.match(reduce, /#searchbar\.is-ai-loading \.search-mark[^{}]*\{\s*animation: none/);
  assert.match(reduce, /#searchbar \.search-mark\s*\{\s*transition: none/);
});

test('successful desktop write with a failed journal promotion identifies the undo record in its warning', async () => {
  const h = detail({ apply: async () => ({ ok: true, style: 'fill', targetCount: 2,
    undoAvailable: true, pendingRecovery: true, persistence: { ok: false, error: 'journal full' } }) });
  await h.open('desktop')[1].onload();
  await h.run('applyCurrent()');
  assert.match(h.$('#receipt').textContent, /成功.*撤销记录保存失败/);
  assert.equal(h.$('#receipt').title, 'journal full');
  assert.equal(h.$('#btn-undo-wallpaper').textContent, '继续恢复');
  assert.equal(h.$('#apply-bar').disabled, true);
});

test('Wallhaven pagination preserves the first 429 deadline across IPC and schedules one request at expiry', async t => {
  const { EventEmitter } = require('node:events');
  const { Readable } = require('node:stream');
  const { createRequire } = require('node:module');
  const { compileFunction } = require('node:vm');
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const root = path.resolve(__dirname, '..'), load = createRequire(path.join(root, 'main.js'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-c-pages-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  let hits = 0;
  t.mock.method(require('node:https'), 'request', (url, options, respond) => {
    assert.equal(url.origin, 'https://wallhaven.cc');
    const request = new EventEmitter();
    request.end = () => {
      hits++;
      const response = Readable.from([Buffer.from('{"data":[],"meta":{"total":0}}')]);
      Object.assign(response, hits === 1
        ? { statusCode: 429, headers: { 'retry-after': '180' } }
        : { statusCode: 200, headers: {} });
      respond(response);
    };
    return request;
  });

  const handlers = new Map();
  const electron = {
    protocol: { registerSchemesAsPrivileged() {} },
    app: { requestSingleInstanceLock: () => false, quit() {}, setAppUserModelId() {}, on() {} },
    ipcMain: { on() {}, handle: (channel, fn) => handlers.set(channel, fn) }
  };
  const modules = { electron, './core/motion': { createMotion: () => ({}) },
    './core/wallpaper': { run() { throw new Error('Unexpected native request'); } } };
  compileFunction(source('main.js'), ['require', '__dirname', 'process'])(
    id => Object.hasOwn(modules, id) ? modules[id] : load(id), root,
    { env: { WSP_BASE: base }, platform: process.platform, versions: process.versions });
  const more = handlers.get('sources:wallhavenMore');
  const replies = [];
  const h = harness({ wallhavenMore: async (query, page, genre, filters) => {
    const reply = await more({}, { query, page, genre, filters });
    replies.push(reply);
    return reply;
  } });
  const delays = [];
  h.run('(now, schedule, cancel) => { Date.now = now; setTimeout = schedule; clearTimeout = cancel; }')(
    Date.now, (fn, delay) => { delays.push(delay); return setTimeout(fn, delay); }, clearTimeout);
  h.state.sources = [{ id: 'wallhaven', nextPage: 2 }];
  h.state.animeOnly = true;
  await h.run('loadMoreWallhaven()');
  assert.deepEqual(replies[0], { ok: false, status: 'cooldown', retryAt: start + 180000 });
  assert.equal(delays.at(-1), 180000);
  const cooling = await more({}, { page: 2, genre: 'landscape', filters: { animeOnly: true } });
  assert.deepEqual(cooling, replies[0]);
  assert.equal(hits, 1);
  t.mock.timers.tick(90000);
  await h.run('loadMoreWallhaven()');
  h.$('#grid').fire('scroll');
  const toggle = h.$('#btn-wallhaven-auto');
  toggle.fire('click');
  toggle.fire('click');
  assert.equal(delays.at(-1), 90000);
  t.mock.timers.tick(89999);
  await turn();
  assert.equal(hits, 1);
  assert.equal(replies.length, 1);
  assert.equal(h.run('autoLoadFailures'), 0);
  t.mock.timers.tick(1);
  await turn();
  assert.equal(hits, 2);
  assert.equal(replies.length, 2);
  assert.equal(replies[1].nextPage, null);
  assert.equal(h.run('autoLoadFailures'), 0);
  assert.equal(h.run('autoLoadTimer'), 0);
});
