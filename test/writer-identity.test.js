'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fixtureWorker } = require('../test-support/fixture-worker');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { createEngine } = require('../core/wallpaper');
const { openApp } = require('../test-support/review-desktop');

const writer = { writerPid: 123, writerCreated: '133800000000000001' };

function fakeWorker() {
  return Object.assign(new EventEmitter(), { pid: writer.writerPid, stdin: new PassThrough(),
    stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
}

test('a local quiescence check observes pending and retiring requests without spawning a worker', async t => {
  const child = fakeWorker();
  let starts = 0;
  const engine = createEngine({ spawnWorker() { starts++; return child; }, stopMs: 10 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(await engine.canResumeWriter(), true);
  assert.equal(starts, 0);
  const read = engine.run('desktop');
  assert.equal(await engine.canResumeWriter(), false);
  child.stdout.write(JSON.stringify({ ok: true, id: 1 }) + '\n');
  await read;
  assert.equal(await engine.canResumeWriter(), true);
  const batch = engine.run('batch');
  assert.equal(await engine.canResumeWriter(), false);
  engine.dispose();
  t.mock.timers.tick(10);
  assert.equal((await batch).quiet, false);
  assert.equal(await engine.canResumeWriter(), false);
  child.emit('close');
  assert.equal(await engine.canResumeWriter(), true);
  assert.equal(starts, 1);
});

test('a missing creation time stops a new transaction before the first batch', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-writer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = fakeWorker();
  const engine = createEngine({ spawnWorker: () => child });
  child.stdin.on('data', data => {
    const req = JSON.parse(data);
    assert.equal(req.action, 'writerIdentity');
    child.stdout.write(JSON.stringify({ id: req.id, ok: true, writerPid: child.pid }) + '\n');
  });
  const app = openApp(dir, { engine: { writerIdentity: engine.writerIdentity } });
  const result = await app.apply();
  assert.equal(result.ok, false);
  assert.equal(result.pendingRecovery, false);
  assert.deepEqual(app.writes, []);
  child.emit('close');
});

test('explicit recovery settlement waits for the recorded local writer to close without writing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-writer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = fakeWorker();
  const retiring = Promise.withResolvers();
  child.kill = () => retiring.resolve();
  const engine = createEngine({ spawnWorker: () => child, queryCreated: () => writer.writerCreated });
  child.stdin.on('data', data => {
    const req = JSON.parse(data);
    assert.equal(req.action, 'writerIdentity');
    child.stdout.write(JSON.stringify({ id: req.id, ok: true, ...writer }) + '\n');
  });
  const app = openApp(dir, { engine, batch: () => ({ ok: false, quiet: false }) });
  assert.equal((await app.apply()).pendingRecovery, true);
  const { desktopRecovery: { kind, confirmationId } } = await app.bridge.bootstrap();
  assert.equal(await engine.canResumeWriter(writer.writerPid, writer.writerCreated), true);
  assert.equal(await engine.canFinishRecovery(writer.writerPid, '1'), true);
  assert.equal(await engine.canResumeWriter(), true);
  const finishing = app.bridge.finishDesktopRecovery({ kind, confirmationId });
  await retiring.promise;
  assert.equal(app.journal().pending.writerPid, writer.writerPid);
  assert.equal(await engine.canResumeWriter(), false);
  assert.deepEqual(app.writes, []);
  child.emit('close');
  const result = await finishing;
  assert.equal(result.ok, true, result.error);
  assert.equal(app.journal().pending, null);
  assert.deepEqual(app.writes, []);
});

for (const [scenario, observed, allowed] of [
  ['same writer is alive', writer.writerCreated, false],
  ['PID was reused one FILETIME tick later', '133800000000000002', true],
  ['writer exited', null, true],
  ['access denied', Error('access denied'), false],
  ['unknown creation time', '', false]
]) {
  test('journal recovery after restart when ' + scenario, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-writer-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const app = openApp(dir, { engine: { writerIdentity: async () => writer },
      batch(plan, commit) {
        assert.equal(app.journal().pending.writerCreated, writer.writerCreated);
        commit(plan.changes.slice(0, 1));
        return { ok: false, quiet: false };
      } });
    assert.equal((await app.apply()).pendingRecovery, true);
    const pending = app.journal().pending;
    assert.equal(pending.writerPid, writer.writerPid);
    let queries = 0;
    const fence = createEngine({ async queryCreated(pid) {
      queries++;
      assert.equal(pid, writer.writerPid);
      if (observed instanceof Error) throw observed;
      return observed;
    } });
    const reopened = openApp(dir, { engine: { canResumeWriter: fence.canResumeWriter } });
    const result = await reopened.invoke('desktop:undo');
    assert.equal(queries, 1);
    assert.equal(result.ok, allowed);
    assert.deepEqual(reopened.writes, allowed ? ['one'] : []);
    if (allowed) assert.equal(reopened.journal().pending, null);
    else {
      assert.equal(result.code, 'DESKTOP_BUSY');
      assert.deepEqual(reopened.journal().pending, pending);
    }
  });
}

test('a Windows worker reports the creation time seen by an independent observer',
  { skip: process.platform !== 'win32' }, async t => {
    let child;
    const spawnFixture = fixtureWorker(t);
    const owner = createEngine({ spawnWorker(...args) { child = spawnFixture(...args); return child; } });
    t.after(() => owner.dispose());
    const observer = createEngine();
    const identity = await owner.writerIdentity();
    assert.equal(identity.writerPid, child.pid);
    assert.match(identity.writerCreated, /^[1-9]\d{0,18}$/);
    assert.equal(await observer.canResumeWriter(child.pid, identity.writerCreated), false);
    assert.equal(await observer.canResumeWriter(child.pid, String(BigInt(identity.writerCreated) - 1n)), true);
    assert.equal((await owner.run('writerIdentity')).writerCreated, identity.writerCreated);
    const closed = once(child, 'close');
    child.stdin.end();
    await closed;
    assert.equal(await observer.canResumeWriter(child.pid, identity.writerCreated), true);
    // A worker that exits after its identity was journaled cannot be replaced
    // while dispatching the batch. Send a read-only request to exercise that fence.
    assert.equal((await owner.run('writerIdentity', {}, identity)).ok, false);
  });
