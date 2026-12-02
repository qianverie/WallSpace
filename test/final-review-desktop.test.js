'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openApp } = require('../test-support/review-desktop');
const { harness } = require('../test-support/renderer');

function fixture(t, hooks = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-final-a-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const directory = path.join(base, 'data', 'desktop');
  const file = path.join(directory, 'transactions.json');
  hooks.destination = path.join(base, 'export.png');
  const app = openApp(base, hooks);
  fs.mkdirSync(directory, { recursive: true });
  return { app, hooks, base, directory, file };
}

const finish = (app, token) => app.invoke('desktop:finishRecovery', token);
const recovery = async app => (await app.bridge.bootstrap()).desktopRecovery;
const writeJSON = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const savedCopies = (directory, suffix) => fs.readdirSync(directory)
  .filter(name => name.endsWith(suffix)).map(name => fs.readFileSync(path.join(directory, name)));

test('gallery confirmation archives the damaged on-disk transaction through preload and main', async t => {
  const { app, directory, file } = fixture(t);
  const bytes = Buffer.from('{"pending":');
  fs.writeFileSync(file, bytes);
  const bootstrap = Promise.withResolvers();
  const h = harness({ bootstrap: () => bootstrap.promise, finishDesktopRecovery: app.bridge.finishDesktopRecovery,
    startSources() {}, readStartupPaper: async () => null });
  h.run('bind = () => {}; bindWindowDrag = () => {};');
  h.document.body = h.$('body');
  const dialog = h.$('#recovery-dialog');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  bootstrap.resolve(await app.bridge.bootstrap());
  await new Promise(setImmediate);
  assert.equal(h.$('#gallery-recovery').hidden, false);
  h.$('#gallery-recovery').fire('click');
  assert.equal(dialog.open, true);
  assert.equal(h.$('#apply-bar').disabled, true);
  assert.deepEqual(fs.readFileSync(file), bytes);
  h.$('#recovery-confirm').fire('click');
  await new Promise(setImmediate);
  assert.deepEqual(savedCopies(directory, '.archived.json'), [bytes]);
  assert.equal((await app.bridge.bootstrap()).desktopRecovery.kind, 'none');
  assert.equal(h.$('#gallery-recovery').hidden, true);
  assert.deepEqual(app.writes, []);
});

for (const raw of ['{"pending":', 'null', '{}']) {
  test('bootstrap, gallery export and write gates with journal ' + raw, async t => {
    const { app, directory, file, hooks, base } = fixture(t);
    fs.writeFileSync(file, raw);
    const images = path.join(directory, 'images');
    fs.mkdirSync(images);
    const protectedFiles = [path.join(images, 'frame-evidence.png'), path.join(images, 'compose.tmp'),
      path.join(directory, 'plan.json'), path.join(base, 'cache', 'old.png')];
    for (const p of protectedFiles) fs.writeFileSync(p, 'evidence');
    const bootstrap = await app.bridge.bootstrap();
    assert.ok(Array.isArray(bootstrap.items));
    const token = bootstrap.desktopRecovery;
    assert.equal(token.kind, 'damaged');
    assert.equal(token.backupAvailable, true);
    assert.ok(token.confirmationId);
    assert.equal(bootstrap.pendingRecovery, true);
    assert.deepEqual(savedCopies(directory, '.corrupt.bak'), [Buffer.from(raw)]);
    const item = { id: 'local', localPath: app.source };
    assert.equal((await app.bridge.measureWallpaperSource(item)).ok, true);
    for (const lockScreen of [false, true]) {
      const result = await app.bridge.apply({ item, monitorId: null, topology: app.read().monitors, lockScreen });
      assert.equal(result.code, 'DESKTOP_RECOVERY_DAMAGED');
      assert.equal(result.desktopRecovery.confirmationId, token.confirmationId);
    }
    assert.equal((await app.bridge.undoWallpaper()).code, 'DESKTOP_RECOVERY_DAMAGED');
    assert.equal((await app.bridge.restoreDesktopProfile()).code, 'DESKTOP_RECOVERY_DAMAGED');
    assert.equal((await app.bridge.readStatus(true)).desktopRecovery.confirmationId, token.confirmationId);
    assert.equal(app.events.filter(e => e.event === 'wallpaper:changed').at(-1).data.desktopRecovery.kind, 'damaged');
    assert.equal((await app.bridge.cacheClear()).removed, 0);
    for (const p of protectedFiles) assert.equal(fs.readFileSync(p, 'utf8'), 'evidence');
    await app.displayEvent();
    assert.deepEqual(app.writes, []);
    assert.deepEqual(app.locks, []);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aONsAAAAASUVORK5CYII=', 'base64');
    fs.writeFileSync(app.source, bytes);
    assert.equal((await app.bridge.saveImageAs(item)).ok, true);
    assert.deepEqual(fs.readFileSync(hooks.destination), bytes);
    assert.equal((await finish(app, token)).desktopRecovery.kind, 'none');
    assert.deepEqual(savedCopies(directory, '.archived.json'), [Buffer.from(raw)]);
    assert.deepEqual(app.writes, []);
  });
}

test('only missing files migrate from legacy state; invalid parents and unreadable files hold the gate', async t => {
  const { base, app, directory, file } = fixture(t);
  assert.equal((await recovery(app)).kind, 'none');
  fs.rmdirSync(directory);
  fs.writeFileSync(directory, 'regular file');
  const brokenPath = openApp(base);
  const first = await recovery(brokenPath);
  assert.equal(first.kind, 'damaged');
  assert.equal(first.backupAvailable, false);
  assert.equal((await brokenPath.apply()).ok, false);
  fs.unlinkSync(directory);
  fs.mkdirSync(directory);
  fs.mkdirSync(file);
  const blocked = await recovery(brokenPath);
  assert.equal(blocked.kind, 'damaged');
  assert.equal((await finish(brokenPath, blocked)).ok, false);
  fs.rmdirSync(file);
  const restarted = openApp(base);
  assert.equal((await recovery(restarted)).kind, 'damaged');
  assert.equal((await finish(restarted, await recovery(restarted))).ok, false);
  assert.deepEqual(restarted.writes, []);
});

test('backup and archive failures retain the original bytes and make confirmation retryable', async t => {
  const { app, directory, file, base } = fixture(t);
  const bytes = Buffer.from([123, 34, 255, 10]);
  fs.writeFileSync(file, bytes);
  let reject = '.corrupt.bak.';
  const originalWrite = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (name, ...args) => {
    if (reject && String(name).includes(reject)) throw Error('disk full');
    return originalWrite(name, ...args);
  });
  const token = await recovery(app);
  assert.equal(token.backupAvailable, false);
  assert.equal((await finish(app, token)).ok, false);
  assert.deepEqual(fs.readFileSync(file), bytes);
  const next = openApp(base), token2 = await recovery(next);
  reject = '.archived.json.';
  assert.equal((await finish(next, token2)).ok, false);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(savedCopies(directory, '.corrupt.bak'), [bytes]);
  assert.equal((await next.apply()).code, 'DESKTOP_RECOVERY_DAMAGED');
  reject = null;
  assert.equal((await finish(next, token2)).ok, true);
  assert.deepEqual(savedCopies(directory, '.archived.json'), [bytes]);
  assert.deepEqual(next.writes, []);
});

test('every malformed envelope, plan, identity and checkpoint is detected independently', async t => {
  const hooks = { batch(_plan, commit) { commit(); return { ok: false, quiet: false }; } };
  const { app, base, file } = fixture(t, hooks);
  await app.apply();
  const actual = app.journal();
  const cases = [
    s => { s.version = 2; }, s => { s.id = ''; }, s => { delete s.undo; },
    s => { delete s.pending; }, s => { s.undo = {}; }, s => { s.pending.kind = 'other'; },
    s => { delete s.pending.receipt.before; }, s => { s.pending.receipt.after.flags = null; },
    s => { s.pending.receipt.after.monitors[0].id = 'two'; },
    s => { s.pending.receipt.after.monitors[0].width++; }, s => { s.pending.receipt.ids.pop(); },
    s => { s.pending.receipt.before.monitors[0].backup = app.source; },
    s => { s.pending.receipt.privateOutputs = 'true'; }, s => { s.pending.receipt.after.monitors[0].wallpaper = app.source; },
    s => { s.pending.remaining = ['one', 'one']; }, s => { s.pending.remaining = ['four']; },
    s => { s.pending.writerPid = null; }, s => { s.pending.writerPid = 1.5; },
    s => { s.pending.writerCreated = '1234'; }, s => { s.pending.writerPid = 5; s.pending.writerCreated = '01'; },
    s => { s.pending.writerPid = 5; s.pending.writerCreated = '3'.repeat(20); },
    s => { s.pending.observations = [{ id: 'one', status: 'external', current: null }]; }
  ];
  for (const change of cases) {
    const input = structuredClone(actual);
    change(input);
    writeJSON(file, input);
    const next = openApp(base);
    assert.equal((await recovery(next)).kind, 'damaged', change.toString());
    assert.equal((await next.apply()).code, 'DESKTOP_RECOVERY_DAMAGED');
    assert.deepEqual(next.writes, []);
    fs.unlinkSync(path.dirname(file) + '.transactions-blocked');
  }
});

test('finish after hot-unplug fences the writer, archives the complete journal and preserves previous undo', async t => {
  const { base, app, hooks, file, directory } = fixture(t);
  const original = app.read();
  app.write({ ...original, monitors: original.monitors.slice(0, 1) });
  assert.equal((await app.bridge.saveDesktopProfile()).ok, true);
  app.write(original);
  assert.equal((await app.apply()).ok, true);
  const undo = app.journal().undo;
  hooks.batch = (plan, commit) => { commit(plan.changes.slice(0, 1)); return { ok: false, quiet: false }; };
  await app.apply();
  const pending = app.journal();
  Object.assign(pending.pending, { writerPid: 33, writerCreated: '1234567890' });
  fs.writeFileSync(file, JSON.stringify(pending, null, 2));
  const evidence = fs.readFileSync(file);
  app.write({ ...app.read(), monitors: app.read().monitors.slice(0, 1) });
  let exited = false;
  const next = openApp(base, { engine: { async canResumeWriter(pid, created) {
    assert.equal(pid, 33); assert.equal(created, '1234567890'); return exited;
  } } });
  const token = await recovery(next);
  await next.displayEvent();
  assert.equal((await finish(next, token)).code, 'DESKTOP_BUSY');
  assert.deepEqual(fs.readFileSync(file), evidence);
  exited = true;
  const snapshot = next.read();
  assert.equal((await next.bridge.undoWallpaper()).code, 'DESKTOP_CHANGED');
  assert.equal((await next.bridge.restoreDesktopProfile()).code, 'DESKTOP_RECOVERY_PENDING');
  const done = await finish(next, token);
  assert.equal(done.ok, true);
  assert.equal(done.undoAvailable, true);
  assert.equal(done.pendingRecovery, false);
  assert.equal(done.desktopRecovery.kind, 'none');
  assert.deepEqual(savedCopies(directory, '.archived.json'), [evidence]);
  assert.deepEqual(next.journal().undo, undo);
  assert.equal((await finish(next, token)).code, 'DESKTOP_RECOVERY_STALE');
  for (let i = 0; i < 2; i++) await next.displayEvent();
  assert.deepEqual(next.read(), snapshot);
  assert.deepEqual(next.writes, []);
  const restart = openApp(base, { batch() { return { ok: false, quiet: false }; } });
  await restart.displayEvent();
  assert.deepEqual(restart.writes, []);
  assert.equal((await restart.apply()).desktopRecovery.kind, 'pending');
  assert.equal((await finish(restart, token)).code, 'DESKTOP_RECOVERY_STALE');
  assert.equal((await recovery(restart)).kind, 'pending');
});

test('confirmation checks the durable revision again after the asynchronous writer fence', async t => {
  let entered, release;
  const checking = new Promise(resolve => { entered = resolve; });
  const { app, file, base } = fixture(t, { engine: { writerPid: () => 3 }, batch() { return { ok: false, quiet: false }; } });
  await app.apply();
  const next = openApp(base, { engine: { canResumeWriter() {
    entered(); return new Promise(resolve => { release = resolve; });
  } } });
  const token = await recovery(next);
  const finishing = finish(next, token);
  await checking;
  assert.equal((await next.apply()).code, 'DESKTOP_BUSY');
  fs.writeFileSync(file, '{}');
  release(true);
  assert.equal((await finishing).code, 'DESKTOP_RECOVERY_STALE');
  assert.equal((await recovery(next)).kind, 'damaged');
  assert.deepEqual(next.writes, []);
});

test('retry returns accumulated restored, external and already-original observations across restart', async t => {
  const { app, hooks, base } = fixture(t);
  const original = app.read();
  let stage = 0;
  hooks.batch = (plan, commit) => {
    if (!stage++) {
      commit(plan.changes.slice(0, 2));
      return { ok: false };
    }
    if (plan.changes[0].id === 'two') return { ok: false, quiet: false };
    return commit();
  };
  const partial = await app.apply();
  assert.equal(partial.pendingRecovery, true);
  assert.deepEqual(partial.observations.map(m => m.status), ['restored', 'unverified', 'unverified']);
  const current = app.read();
  current.monitors[1].wallpaper = 'external.jpg';
  app.write(current);
  const reopened = openApp(base);
  const done = await reopened.bridge.undoWallpaper();
  assert.equal(done.ok, true);
  assert.equal(done.rollback, false);
  assert.deepEqual(done.observations.map(m => [m.id, m.status, m.current]), [
    ['one', 'restored', original.monitors[0].wallpaper],
    ['two', 'external', 'external.jpg'], ['three', 'original', original.monitors[2].wallpaper]
  ]);
  assert.deepEqual(reopened.writes, []);
});

test('a shared expected path with ambiguous ownership remains unverified and recoverable', async t => {
  const { app, hooks, base } = fixture(t);
  await app.bridge.saveDesktopProfile();
  const cleared = app.read();
  for (const m of cleared.monitors) m.wallpaper = '';
  app.write(cleared);
  hooks.batch = (plan, commit) => { commit(plan.changes.slice(0, 2)); return { ok: false, quiet: false }; };
  await app.bridge.restoreDesktopProfile();
  const current = app.read();
  current.monitors[1].wallpaper = 'external.jpg';
  app.write(current);
  const reopened = openApp(base);
  const result = await reopened.bridge.undoWallpaper();
  assert.equal(result.ok, false);
  assert.equal(result.pendingRecovery, true);
  assert.deepEqual(result.observations.map(m => m.status), ['unverified', 'external', 'original']);
  assert.deepEqual(reopened.writes, []);
  const restoredLayout = reopened.read();
  restoredLayout.monitors[1].wallpaper = '';
  reopened.write(restoredLayout);
  const done = await reopened.bridge.undoWallpaper();
  assert.equal(done.rollback, true);
  assert.deepEqual(done.observations.map(m => m.status), ['restored', 'original', 'original']);
});

test('damage that arrives during compose preserves temporary frames and the native plan', async t => {
  const { app, hooks, directory, file } = fixture(t);
  hooks.compose = () => fs.writeFileSync(file, 'null');
  assert.equal((await app.apply()).code, 'DESKTOP_RECOVERY_DAMAGED');
  assert.deepEqual(app.writes, []);
  const plan = fs.readdirSync(directory).find(name => /^[\da-f-]{36}\.json$/.test(name));
  const jobs = JSON.parse(fs.readFileSync(path.join(directory, plan))).jobs;
  await app.bridge.cacheClear();
  for (const job of jobs) assert.equal(fs.readFileSync(job.output, 'utf8'), 'composed');
});

test('a read error is sticky across restart and cannot fall back to empty or stale legacy state', async t => {
  const { app, file, base } = fixture(t);
  assert.equal((await app.apply()).ok, true);
  const bytes = fs.readFileSync(file);
  const readFile = fs.readFileSync;
  const fault = t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file) throw Object.assign(new Error('locked'), { code: 'EACCES' });
    return readFile(name, ...args);
  });
  const token = await recovery(app);
  assert.equal(token.backupAvailable, false);
  assert.equal((await finish(app, token)).ok, false);
  fault.mock.restore();
  const next = openApp(base);
  assert.equal((await next.apply()).code, 'DESKTOP_RECOVERY_DAMAGED');
  const fresh = await recovery(next);
  assert.equal(fresh.backupAvailable, true);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal((await finish(next, fresh)).undoAvailable, true);
  assert.deepEqual(next.writes, []);
});

for (const [raw, expected] of [['{"pending":', []], ['{"pending":{"writerPid":51,', [51]]]) {
  test('damaged confirmation waits for the writer with available evidence ' + raw, async t => {
    let quiet = false;
    const identities = [];
    const { app, file } = fixture(t, {
      desktop() { throw new Error('display unavailable'); },
      engine: { canResumeWriter(...identity) { identities.push(identity); return quiet; } }
    });
    fs.writeFileSync(file, raw);
    const token = await recovery(app);
    assert.equal((await finish(app, token)).code, 'DESKTOP_BUSY');
    assert.equal((await recovery(app)).kind, 'damaged');
    quiet = true;
    assert.equal((await finish(app, token)).ok, true);
    assert.deepEqual(identities, [expected, expected]);
    assert.deepEqual(app.writes, []);
  });
}

test('an altered backup cannot be written to a screen and can be recovered after the bytes return', async t => {
  const { app } = fixture(t);
  assert.equal((await app.apply()).ok, true);
  const backup = app.journal().undo.before.monitors[0].backup;
  const bytes = fs.readFileSync(backup);
  fs.writeFileSync(app.source, 'changed original');
  fs.writeFileSync(backup, 'incorrect bytes');
  const partial = await app.bridge.undoWallpaper();
  assert.equal(partial.ok, false);
  assert.equal(partial.pendingRecovery, true);
  assert.deepEqual(partial.observations.map(m => m.status), Array(3).fill('unverified'));
  assert.equal(app.writes.length, 3);
  fs.writeFileSync(backup, bytes);
  const done = await app.bridge.undoWallpaper();
  assert.equal(done.rollback, true);
  assert.deepEqual(done.observations.map(m => m.status), Array(3).fill('restored'));
});
