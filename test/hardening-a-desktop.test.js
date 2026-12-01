'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { createDesktop } = require('../core/desktop');
const { createEngine } = require('../core/wallpaper');
const { Store } = require('../core/store');

function fixture(t, count = 3) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-a-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const image = path.join(dir, 'original.jpg');
  fs.writeFileSync(image, 'fixture');
  const state = { position: 4, color: 0, flags: 0, monitors: Array.from({ length: count }, (_, i) =>
    ({ id: 'device-' + i, x: (i - 1) * 800, y: 0, width: 800, height: 600, wallpaper: image })) };
  const jobs = [], writes = [];
  const store = new Store(dir);
  const hooks = {};
  const engine = { async run(action, args) {
    if (action === 'desktop') return { ok: true, desktop: structuredClone(state) };
    const plan = JSON.parse(fs.readFileSync(args.planFile));
    if (action === 'compose') {
      jobs.push(...plan.jobs);
      for (const job of plan.jobs) fs.writeFileSync(job.output, 'composed');
      await hooks.compose?.();
      return { ok: true };
    }
    assert.equal(action, 'batch');
    assert.deepEqual(plan.before, state);
    if (hooks.batch) return hooks.batch(plan);
    for (const c of plan.changes) {
      state.monitors.find(m => m.id === c.id).wallpaper = c.wallpaper;
      writes.push(c.id);
    }
    state.position = plan.position;
    return { ok: true, desktop: structuredClone(state) };
  } };
  const desktop = createDesktop({ directory: dir, store, engine,
    prepareImage: async () => ({ source: image, width: 1200, height: 500 }) });
  return { dir, image, state, hooks, jobs, writes, desktop, store,
    apply: (args = {}) => desktop.apply({}, { monitorId: null, style: 'fill', ...args }) };
}

test('invalid IDs, ambiguous mappings and unplug during composition leave every display untouched', async t => {
  const { apply, state, writes, hooks, store } = fixture(t);
  for (const id of ['gone', undefined, '', 0, false, 'all']) {
    assert.equal((await apply({ monitorId: id })).code, 'DESKTOP_CHANGED');
  }
  assert.equal((await apply({ monitorId: 'device-1', style: 'span' })).code, 'DESKTOP_CHANGED');
  assert.equal((await apply({ topology: state.monitors.slice(1) })).code, 'DESKTOP_CHANGED');
  state.monitors[2].id = state.monitors[1].id;
  assert.equal((await apply()).code, 'DESKTOP_CHANGED');
  state.monitors[2].id = 'device-2';
  hooks.compose = () => state.monitors.pop();
  assert.equal((await apply({ monitorId: 'device-2' })).code, 'DESKTOP_CHANGED');
  assert.deepEqual(writes, []);
  assert.equal(store.state.desktop.undo, null);
});

test('timeout recovery preserves external changes, continues after a restore failure and supports guarded undo', async t => {
  const { apply, state, hooks, desktop, writes, image } = fixture(t, 4);
  let stage = 0;
  hooks.batch = plan => {
    if (stage++ === 0) {
      for (const c of plan.changes.slice(0, 3)) state.monitors.find(m => m.id === c.id).wallpaper = c.wallpaper;
      state.monitors[0].wallpaper = 'external.jpg';
      return { ok: false, error: 'timed out' };
    }
    delete hooks.batch;
    assert.equal(plan.changes[0].id, 'device-1');
    return { ok: false, error: 'temporary failure' };
  };
  const result = await apply();
  assert.equal(result.rollback, false);
  assert.deepEqual(result.observations.map(row => row.status), ['external', 'unverified', 'restored', 'original']);
  assert.deepEqual(writes, ['device-2']);
  assert.equal(state.monitors[0].wallpaper, 'external.jpg');
  assert.equal((await desktop.undo()).ok, true);
  assert.deepEqual(state.monitors.map(m => m.wallpaper), ['external.jpg', image, image, image]);
});

test('duplicate operations cannot overlap and identical inputs get independent write identities', async t => {
  const { apply, hooks, state } = fixture(t);
  let unblock, entered;
  const started = new Promise(resolve => { entered = resolve; });
  hooks.compose = () => new Promise(resolve => { unblock = resolve; entered(); });
  const pending = apply();
  await started;
  assert.equal((await apply()).code, 'DESKTOP_BUSY');
  unblock();
  assert.equal((await pending).ok, true);
  delete hooks.compose;
  const first = state.monitors.map(m => m.wallpaper);
  assert.equal((await apply()).ok, true);
  const second = state.monitors.map(m => m.wallpaper);
  assert.equal(new Set([...first, ...second]).size, 6);
});

test('framed export matches desktop placement on selected span tile within one physical pixel', async t => {
  const { dir, desktop, store, apply, jobs, writes } = fixture(t, 2);
  const options = { style: 'span', monitorId: null, previewDisplayId: 'device-1',
    framing: { zoom: 1.25, x: 0.1, y: -0.2 }, viewport: { width: 800, height: 450 } };
  const snapshot = store.snapshot();
  assert.equal((await desktop.exportFramed({}, options, path.join(dir, 'export.png'))).ok, true);
  const preview = jobs[0];
  assert.deepEqual(store.snapshot(), snapshot);
  assert.deepEqual(writes, []);
  assert.equal((await apply(options)).ok, true);
  const applied = jobs.at(-1);
  // 1600x600 desktop, 1600x900 preview viewport, source 1200x500.
  const expected = { x: -840, y: 300 + (-100 / 3 - 300) * 1.25 - 180, imageWidth: 2000, imageHeight: 2500 / 3 };
  for (const k of Object.keys(expected)) {
    assert.ok(Math.abs(preview[k] - expected[k]) < 1, k + ': ' + preview[k]);
    assert.equal(preview[k], applied[k]);
  }
  assert.deepEqual([preview.width, preview.height], [800, 600]);
});

function fakeChild() {
  const child = new EventEmitter();
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  return child;
}

test('timed-out worker fails all pending calls, excludes replacement until close, then recovers', async () => {
  const children = [];
  const engine = createEngine({ timeoutMs: 10, stopMs: 20, spawnWorker() {
    const child = fakeChild();
    children.push(child);
    child.kill = () => true;
    return child;
  } });
  const pending = [engine.run('batch'), engine.run('status')];
  for (const r of await Promise.all(pending)) { assert.equal(r.ok, false); assert.equal(r.quiet, false); }
  assert.equal((await engine.run('desktop')).quiet, false);
  const queuedBytes = children[0].stdin.readableLength;
  assert.equal((await engine.run('batch')).quiet, false);
  assert.equal(children[0].stdin.readableLength, queuedBytes);
  assert.equal(children.length, 1);
  children[0].emit('close');
  const retry = engine.run('desktop');
  assert.equal(children.length, 2);
  children[1].emit('exit', 1, null);
  children[1].emit('close');
  assert.equal((await retry).quiet, true);
  engine.dispose();
});

test('Windows native batch rechecks before each write with an isolated fake monitor API',
  { skip: process.platform !== 'win32' }, () => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(__dirname, 'hardening-a-native.ps1')], { encoding: 'utf8', timeout: 12000, windowsHide: true });
    assert.equal(r.status, 0, r.stderr || r.error?.message);
  });
