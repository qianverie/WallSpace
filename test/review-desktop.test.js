'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { openApp } = require('../test-support/review-desktop');
const { Store } = require('../core/store');
const { createEngine } = require('../core/wallpaper');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-review-desktop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function status(result, undoAvailable, pendingRecovery) {
  assert.equal(result.undoAvailable, undoAvailable);
  assert.equal(result.pendingRecovery, pendingRecovery);
}

function failWrite(t, predicate) {
  const write = fs.writeFileSync;
  return t.mock.method(fs, 'writeFileSync', (file, bytes, ...args) => {
    if (predicate(path.basename(file), bytes)) throw Error('disk full');
    return write(file, bytes, ...args);
  });
}

test('interactive desktop and lock IPC reject missing, invalid and stale preview topology before native writes', async t => {
  const hooks = {}, app = openApp(temp(t), hooks);
  const monitors = app.read().monitors;
  for (const lockScreen of [false, true]) {
    for (const topology of [undefined, null, [], [null], monitors.slice(1), [monitors[1], monitors[1], monitors[2]],
      monitors.map(m => ({ ...m, height: -1 })), monitors.map(m => ({ ...m, active: false }))]) {
      const receipt = await app.apply({ lockScreen, topology, requireTopology: false });
      assert.equal(receipt.code, 'DESKTOP_CHANGED');
      status(receipt, false, false);
    }
    for (const monitorId of [undefined, '', 'gone']) {
      assert.equal((await app.apply({ lockScreen, monitorId })).code, 'DESKTOP_CHANGED');
    }
    hooks.compose = () => {
      const state = app.read();
      state.monitors.pop();
      app.write(state);
    };
    assert.equal((await app.apply({ lockScreen })).code, 'DESKTOP_CHANGED');
    app.write({ ...app.read(), monitors });
    delete hooks.compose;
  }
  assert.deepEqual(app.writes, []);
  assert.deepEqual(app.locks, []);
  assert.equal((await app.apply({ monitorId: 'two' })).ok, true);
  assert.deepEqual(app.writes, ['two']);
});

test('saved single and full display profiles defer repeated hotplug events until explicit recovery', async t => {
  const dir = temp(t), hooks = {}, app = openApp(dir, hooks);
  const all = app.read();
  app.write({ ...all, monitors: all.monitors.slice(0, 1) });
  assert.equal((await app.invoke('desktop:saveProfile')).ok, true);
  app.write(all);
  assert.equal((await app.invoke('desktop:saveProfile')).ok, true);
  hooks.batch = (plan, commit) => {
    commit(plan.changes.slice(0, 1));
    const state = app.read();
    app.write({ ...state, monitors: state.monitors.slice(0, 1) });
    return { ok: false, error: 'unplug' };
  };
  const failed = await app.apply();
  assert.equal(failed.ok, false);
  status(failed, true, true);
  status(app.events.filter(e => e.event === 'wallpaper:changed').at(-1).data, true, true);
  const reopened = openApp(dir);
  const journal = reopened.journal();
  for (let i = 0; i < 2; i++) await reopened.displayEvent();
  status(await reopened.invoke('desktop:restoreProfile'), true, true);
  assert.equal((await reopened.apply()).code, 'DESKTOP_RECOVERY_PENDING');
  const remaining = reopened.read().monitors[0];
  reopened.write({ ...all, monitors: [remaining, ...all.monitors.slice(1)] });
  for (let i = 0; i < 2; i++) await reopened.displayEvent();
  assert.deepEqual(reopened.writes, []);
  assert.deepEqual(reopened.journal(), journal);
  const recovered = await reopened.invoke('desktop:undo');
  assert.equal(recovered.ok, true);
  status(recovered, false, false);
  assert.deepEqual(reopened.writes, ['one']);
  const changed = reopened.read();
  changed.monitors[1].wallpaper = '';
  reopened.write(changed);
  await reopened.displayEvent();
  assert.deepEqual(reopened.writes, ['one', 'two']);
});

for (const checkpoint of [true, false]) {
  test('process exits after first undo write, ' + (checkpoint ? 'after' : 'before') + ' its checkpoint', async t => {
    const dir = temp(t), app = openApp(dir);
    assert.equal((await app.invoke('desktop:saveProfile')).ok, true);
    assert.equal((await app.apply()).ok, true);
    const child = spawnSync(process.execPath, ['-e', `
      const { openApp } = require(process.argv[1]);
      const app = openApp(process.argv[2], { batch(plan, commit) {
        if (plan.changes[0].id === 'two') process.exit(87);
        const result = commit();
        if (process.argv[3] === 'false') process.exit(87);
        return result;
      } });
      app.invoke('desktop:undo').then(() => process.exit(1));
    `, require.resolve('../test-support/review-desktop'), dir, String(checkpoint)], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    assert.equal(child.status, 87, child.stderr);
    const pending = app.journal().pending;
    assert.equal(pending.kind, 'undo');
    assert.deepEqual(pending.remaining, checkpoint ? ['two', 'three'] : ['one', 'two', 'three']);
    const current = app.read();
    assert.equal(current.monitors[0].wallpaper, app.source);
    current.monitors[2].wallpaper = 'external.jpg';
    app.write(current);
    const reopened = openApp(dir);
    status(await reopened.invoke('app:bootstrap'), true, true);
    await reopened.displayEvent();
    assert.deepEqual(reopened.writes, []);
    const result = await reopened.invoke('desktop:undo');
    assert.equal(result.ok, true);
    assert.equal(result.rollback, false);
    status(result, false, false);
    assert.deepEqual(reopened.writes, ['two']);
    assert.equal(reopened.read().monitors[2].wallpaper, 'external.jpg');
  });
}

test('zero native writes and a complete rollback both retain the last successful undo', async t => {
  const dir = temp(t), hooks = {}, app = openApp(dir, hooks);
  assert.equal((await app.apply()).ok, true);
  const previous = app.journal().undo;
  for (const count of [0, 1]) {
    const start = app.writes.length;
    hooks.batch = (plan, commit) => {
      assert.deepEqual(app.journal().undo, previous);
      assert.equal(app.journal().pending.kind, 'apply');
      delete hooks.batch;
      commit(plan.changes.slice(0, count));
      return { ok: false, error: 'native failure' };
    };
    const result = await app.apply();
    assert.equal(result.ok, false);
    assert.equal(result.rollback, true);
    status(result, true, false);
    assert.deepEqual(app.writes.slice(start), count ? ['one', 'one'] : []);
    assert.deepEqual(app.journal(), { undo: previous, pending: null });
  }
  assert.equal((await openApp(dir).invoke('desktop:undo')).ok, true);
});

test('an interrupted undo of a shared-file profile resumes only from its authorized partial desktop', async t => {
  const dir = temp(t), app = openApp(dir);
  assert.equal((await app.invoke('desktop:saveProfile')).ok, true);
  const initial = app.read();
  for (const m of initial.monitors) m.wallpaper = '';
  app.write(initial);
  assert.equal((await app.invoke('desktop:restoreProfile')).ok, true);
  const first = openApp(dir, { batch(plan, commit) {
    if (plan.changes[0].id === 'two') return { ok: false, quiet: false };
    return commit();
  } });
  const partial = await first.invoke('desktop:undo');
  assert.equal(partial.ok, false);
  status(partial, true, true);
  assert.deepEqual(first.writes, ['one']);
  const reopened = openApp(dir);
  assert.equal((await reopened.invoke('desktop:undo')).ok, true);
  assert.deepEqual(reopened.writes, ['two', 'three']);
});

test('partial profile application retains shared paths for explicit guarded recovery', async t => {
  const dir = temp(t), hooks = {}, app = openApp(dir, hooks);
  assert.equal((await app.invoke('desktop:saveProfile')).ok, true);
  const current = app.read();
  for (const m of current.monitors) m.wallpaper = '';
  app.write(current);
  hooks.batch = (plan, commit) => {
    commit(plan.changes.slice(0, 1));
    return { ok: false, error: 'stopped' };
  };
  const failed = await app.invoke('desktop:restoreProfile');
  assert.equal(failed.ok, false);
  status(failed, true, true);
  assert.deepEqual(app.writes, ['one']);
  const reopened = openApp(dir);
  const recovery = await reopened.invoke('desktop:undo');
  assert.equal(recovery.ok, true);
  status(recovery, false, false);
  assert.deepEqual(reopened.writes, ['one']);
});

test('pending and successful receipts pin both generations through restart and cache cleanup', async t => {
  const dir = temp(t), hooks = {}, app = openApp(dir, hooks);
  assert.equal((await app.apply()).ok, true);
  const previous = app.journal().undo;
  const backup = previous.before.monitors[0].backup;
  fs.writeFileSync(app.source, 'outside replacement');
  hooks.batch = (_plan, commit) => { commit(); return { ok: false, quiet: false, error: 'worker closing' }; };
  status(await app.apply(), true, true);
  const next = openApp(dir);
  assert.equal((await next.invoke('cache:clear')).ok, true);
  assert.equal(fs.readFileSync(backup, 'utf8'), 'test image');
  for (const m of [...previous.after.monitors, ...app.journal().pending.receipt.after.monitors]) {
    assert.ok(fs.existsSync(m.wallpaper));
  }
  const rolledBack = await next.invoke('desktop:undo');
  assert.equal(rolledBack.ok, true);
  status(rolledBack, true, false);
  assert.deepEqual(next.journal().undo, previous);
  assert.equal((await next.invoke('desktop:undo')).ok, true);
  assert.deepEqual(next.read().monitors.map(m => m.wallpaper), Array(3).fill(backup));
});

test('failed intent and promotion writes preserve their last durable recovery state', async t => {
  const dir = temp(t), app = openApp(dir);
  const isJournal = name => name.startsWith('transactions.json.');
  let fault = failWrite(t, isJournal);
  const refused = await app.apply();
  assert.equal(refused.ok, false);
  status(refused, false, false);
  assert.deepEqual(app.writes, []);
  fault.mock.restore();
  fault = failWrite(t, (name, bytes) => isJournal(name) && !JSON.parse(bytes).pending);
  const applied = await app.apply();
  assert.equal(applied.ok, true);
  assert.equal(applied.persistence.error, 'disk full');
  status(applied, true, true);
  fault.mock.restore();
  const next = openApp(dir);
  status(await next.invoke('app:bootstrap'), true, true);
  assert.equal((await next.invoke('desktop:undo')).ok, true);
});

test('a retiring writer fences recovery after relaunch until confirmed closed', async t => {
  const dir = temp(t), app = openApp(dir, { engine: { writerPid: () => 123 },
    batch(plan, commit) { commit(plan.changes.slice(0, 1)); return { ok: false, quiet: false }; } });
  status(await app.apply(), true, true);
  let closed = false;
  const reopened = openApp(dir, { engine: { canResumeWriter(pid) { assert.equal(pid, 123); return closed; } } });
  const busy = await reopened.invoke('desktop:undo');
  assert.equal(busy.code, 'DESKTOP_BUSY');
  status(busy, true, true);
  assert.deepEqual(reopened.writes, []);
  closed = true;
  assert.equal((await reopened.invoke('desktop:undo')).ok, true);
  assert.deepEqual(reopened.writes, ['one']);
});

test('native wrapper distinguishes a live prior PID from a closed child without starting a worker', async () => {
  const engine = createEngine({ spawnWorker() { throw Error('unexpected native worker'); } });
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const closed = once(child, 'close');
  await once(child, 'spawn');
  try { assert.equal(engine.canResumeWriter(child.pid), false); }
  finally { child.stdin.end(); await closed; }
  assert.equal(engine.canResumeWriter(child.pid), true);
});

for (const pendingRecovery of [false, true]) {
  test('legacy undo with pendingRecovery=' + pendingRecovery + ' remains accessible', async t => {
    const dir = temp(t), app = openApp(dir);
    assert.equal((await app.apply()).ok, true);
    const receipt = app.journal().undo;
    delete receipt.privateOutputs;
    new Store(path.join(dir, 'data')).setDesktop({ undo: { ...receipt, pendingRecovery } });
    fs.unlinkSync(path.join(dir, 'data', 'desktop', 'transactions.json'));
    const next = openApp(dir);
    status(await next.invoke('app:bootstrap'), true, pendingRecovery);
    assert.equal((await next.invoke('desktop:undo')).ok, true);
    assert.deepEqual(next.writes, ['one', 'two', 'three']);
    status(await openApp(dir).invoke('app:bootstrap'), false, false);
  });
}

test('lock IPC reports native success and settings failure separately with exactly one native call', async t => {
  const app = openApp(temp(t));
  failWrite(t, (name, bytes) => name.startsWith('state.json.') && JSON.parse(bytes).settings.lastLockWallpaperPath);
  const result = await app.apply({ lockScreen: true });
  assert.equal(result.ok, true);
  assert.equal(result.lockScreen, true);
  assert.deepEqual(result.persistence, { ok: false, error: 'disk full' });
  assert.equal(app.locks.length, 1);
  assert.ok(fs.existsSync(app.locks[0]));
  assert.deepEqual(app.writes, []);
});

test('legacy pending apply cannot claim an ordinary shared wallpaper after restart', async t => {
  const dir = temp(t), app = openApp(dir);
  assert.equal((await app.apply()).ok, true);
  const receipt = app.journal().undo;
  const shared = path.join(dir, 'shared.png');
  fs.copyFileSync(app.source, shared);
  const current = app.read();
  current.monitors[0].wallpaper = receipt.after.monitors[0].wallpaper = shared;
  app.write(current);
  delete receipt.privateOutputs;
  new Store(path.join(dir, 'data')).setDesktop({ undo: { ...receipt, pendingRecovery: true } });
  fs.unlinkSync(path.join(dir, 'data', 'desktop', 'transactions.json'));
  const next = openApp(dir);
  const refused = await next.invoke('desktop:undo');
  assert.equal(refused.code, 'DESKTOP_CHANGED');
  status(refused, true, true);
  assert.deepEqual(next.writes, []);
  assert.deepEqual(next.read(), current);
});
