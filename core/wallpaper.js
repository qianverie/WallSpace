'use strict';
// Persistent worker wrapper around wallpaper.ps1. Compiles the Win32/GDI+ C#
// bridge once per session instead of spawning powershell.exe on every call.
// Always returns a structured receipt; a failed Win32/WinRT call is never
// reported as success.

const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createInterface } = require('node:readline');

// powershell.exe cannot read files inside app.asar; the portable build keeps
// this script beside the runtime and points at it via WSP_ENGINE.
const SCRIPT = process.env.WSP_ENGINE
  ? path.resolve(process.env.WSP_ENGINE)
  : (__dirname.includes('app.asar')
      ? path.resolve(__dirname, '..', '..', '..', '..', 'engine', 'wallpaper.ps1')
      : path.join(__dirname, 'wallpaper.ps1'));

const REQUEST_TIMEOUT_MS = 45000;
const execFileAsync = promisify(execFile);
const validCreated = ticks => typeof ticks === 'string' && /^[1-9]\d{0,18}$/.test(ticks);

// Query a foreign PID without signalling it. Only GetProcessById's missing-ID
// exception denotes absence. Access denied, timeouts and bad output stay fenced.
async function queryProcessCreated(pid) {
  const command = "$ErrorActionPreference='Stop'; try { $p=[Diagnostics.Process]::GetProcessById(" + pid +
    ") } catch [ArgumentException] { 'absent'; exit }; try { $p.StartTime.ToFileTimeUtc() } finally { $p.Dispose() }";
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command],
    { windowsHide: true, timeout: 5000, maxBuffer: 8192 });
  const value = stdout.trim();
  return value === 'absent' ? null : value;
}

// A timed-out writer can still be inside COM. Keep its slot until close so
// verification and recovery can never run beside a retiring writer.
function createEngine({ spawnWorker = spawn, queryCreated = queryProcessCreated,
  timeoutMs = REQUEST_TIMEOUT_MS, stopMs = 3000 } = {}) {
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
    const child = spawnWorker('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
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

  function run(action, args = {}, expectedWriter) {
    return new Promise(resolve => {
      if (expectedWriter && (!worker || worker.child.pid !== expectedWriter.writerPid ||
          worker.created !== expectedWriter.writerCreated)) {
        return resolve({ ok: false, action, error: 'The journaled desktop writer has changed' });
      }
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

  function writerPid() { return ensureWorker()?.child.pid; }
  async function writerIdentity() {
    const instance = ensureWorker();
    if (!instance || instance.failure) throw new Error('Desktop writer unavailable');
    if (!instance.created) {
      const result = await run('writerIdentity');
      if (!result.ok || instance !== worker || instance.failure || !Number.isSafeInteger(result.writerPid) ||
          result.writerPid <= 0 || result.writerPid !== instance.child.pid || !validCreated(result.writerCreated)) {
        throw new Error('Could not identify the desktop writer');
      }
      instance.created = result.writerCreated;
    }
    return { writerPid: instance.child.pid, writerCreated: instance.created };
  }

  // A retired worker may have settled its promises while still inside COM.
  function locallyQuiet() { return !worker || (!worker.failure && worker.pending.size === 0); }
  async function previousWriterExited(pid, created) {
    try {
      const observed = await queryCreated(pid);
      return locallyQuiet() && (observed === null || (validCreated(observed) && observed !== created));
    } catch { return false; }
  }
  // Await the check when supplying a creation time. A foreign writer needs a
  // read-only OS lookup. No arguments check only this engine's request queue.
  function canResumeWriter(pid, created) {
    if (!locallyQuiet()) return false;
    if (arguments.length === 0) return true;
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
    if (created === undefined) {
      // Older journals only have a PID. Even reuse must wait for that PID to disappear.
      try { process.kill(pid, 0); return false; }
      catch (error) { return error.code === 'ESRCH'; }
    }
    if (!validCreated(created)) return false;
    if (worker?.child.pid === pid && worker.created === created) return true;
    return previousWriterExited(pid, created);
  }

  function canFinishRecovery(pid, created) {
    if (!locallyQuiet()) return false;
    if (arguments.length === 0) return true;
    const instance = worker;
    if (!validCreated(created) || !instance || instance.child.pid !== pid || instance.created !== created) {
      return canResumeWriter(pid, created);
    }
    // The recorded writer belongs to this engine. Retire its handle and
    // require close before discarding its journal.
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        instance.child.removeListener('close', closed);
        resolve(false);
      }, stopMs);
      function closed() {
        clearTimeout(timer);
        resolve(locallyQuiet());
      }
      instance.child.once('close', closed);
      retire(instance, 'Engine retired to finish desktop recovery');
    });
  }

  return { run, writerPid, writerIdentity, canResumeWriter, canFinishRecovery, warmup() { try { ensureWorker(); } catch { /* retry on request */ } },
    dispose() { disposed = true; if (worker) retire(worker, 'Engine disposed'); } };
}

module.exports = { ...createEngine(), createEngine };
