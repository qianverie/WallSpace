'use strict';
// Persistent worker wrapper around wallpaper.ps1. Compiles the Win32/GDI+ C#
// bridge once per session instead of spawning powershell.exe on every call.
// Always returns a structured receipt; a failed Win32/WinRT call is never
// reported as success.

const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

// powershell.exe cannot read files inside app.asar; the portable build keeps
// this script beside the runtime and points at it via WSP_ENGINE.
const SCRIPT = process.env.WSP_ENGINE
  ? path.resolve(process.env.WSP_ENGINE)
  : (__dirname.includes('app.asar')
      ? path.resolve(__dirname, '..', '..', '..', '..', 'engine', 'wallpaper.ps1')
      : path.join(__dirname, 'wallpaper.ps1'));

const REQUEST_TIMEOUT_MS = 45000;

// A timed-out writer can still be inside COM. Keep its slot until close so
// verification and recovery can never run beside a retiring writer.
function createEngine({ spawnWorker = spawn, timeoutMs = REQUEST_TIMEOUT_MS, stopMs = 3000 } = {}) {
  let worker = null;
  let disposed = false;
  let nextId = 0;

  function settle(instance, quiet) {
    for (const entry of instance.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, action: entry.action, engine: 'powershell', error: instance.failure, quiet });
    }
    instance.pending.clear();
  }

  function retire(instance, reason) {
    if (instance.failure) return;
    instance.failure = reason;
    instance.stopTimer = setTimeout(() => settle(instance, false), stopMs);
    try { instance.child.kill(); } catch { /* close or stopTimer settles pending requests */ }
  }

  function ensureWorker() {
    if (disposed) return null;
    if (worker) return worker;
    const child = spawnWorker('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive',
      '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Action', 'worker'],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const instance = { child, pending: new Map(), failure: null, stopTimer: null };
    worker = instance;
    child.stderr.resume();
    child.stdin.on('error', error => retire(instance, error.message));
    child.once('error', error => retire(instance, error.message));
    child.once('exit', (code, signal) => retire(instance, 'Engine exited: ' + (signal || code)));
    child.once('close', () => {
      clearTimeout(instance.stopTimer);
      instance.failure ||= 'Engine closed';
      settle(instance, true);
      if (worker === instance) worker = null;
    });
    createInterface({ input: child.stdout }).on('line', line => {
      if (instance.failure) return;
      let result;
      try { result = JSON.parse(line); } catch { return; }
      const entry = instance.pending.get(result?.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      instance.pending.delete(result.id);
      delete result.id;
      entry.resolve(result);
    });
    return instance;
  }

  function run(action, args = {}) {
    return new Promise(resolve => {
      let instance;
      try { instance = ensureWorker(); }
      catch (error) { return resolve({ ok: false, action, error: error.message }); }
      if (!instance || instance.failure) {
        return resolve({ ok: false, action, error: instance?.failure || 'Engine disposed', quiet: false });
      }
      const id = ++nextId;
      const timer = setTimeout(() => retire(instance, 'Engine request timed out'), timeoutMs);
      instance.pending.set(id, { action, timer, resolve });
      try { instance.child.stdin.write(JSON.stringify({ ...args, id, action }) + '\n'); }
      catch (error) { retire(instance, error.message); }
    });
  }

  // A replacement main process can start before an orphaned COM writer exits.
  // The journal records its PID before enqueueing the native batch.
  function writerPid() { return ensureWorker()?.child.pid; }
  function canResumeWriter(pid) {
    if (worker?.child.pid === pid) return !worker.failure;
    try { process.kill(pid, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  }
  return { run, writerPid, canResumeWriter, warmup() { try { ensureWorker(); } catch { /* retry on request */ } },
    dispose() { disposed = true; if (worker) retire(worker, 'Engine disposed'); } };
}

module.exports = { ...createEngine(), createEngine };
