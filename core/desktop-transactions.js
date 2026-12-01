'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const fields = (v, keys) => record(v) && Object.keys(v).every(k => keys.includes(k));
const within = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const text = v => typeof v === 'string' && !v.includes('\0');
const pid = v => within(v, 1, 0x7fffffff);
const created = v => typeof v === 'string' && /^[1-9]\d{0,18}$/.test(v);
const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();
const privateFrame = (file, images) => samePath(path.dirname(file), images) &&
  /^frame-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.png$/i.test(path.basename(file));
const subset = (ids, allowed) => Array.isArray(ids) && new Set(ids).size === ids.length &&
  ids.every(id => allowed.includes(id));

function validSnapshot(s, images) {
  if (!fields(s, ['position', 'color', 'flags', 'monitors']) || !within(s.position, 0, 5) || !within(s.color, 0, 0xffffff) ||
      !within(s.flags, 0, 7) || !Array.isArray(s.monitors) || !s.monitors.length) return false;
  const seen = new Set();
  return s.monitors.every(m => {
    if (!fields(m, ['id', 'index', 'active', 'x', 'y', 'width', 'height', 'wallpaper', 'backup']) ||
        !text(m.id) || !m.id.trim() || seen.has(m.id.toLowerCase()) ||
        !text(m.wallpaper) || ![m.x, m.y].every(n => within(n, -0x80000000, 0x7fffffff)) ||
        ![m.width, m.height].every(n => within(n, 1, 0x7fffffff)) ||
        ('active' in m && m.active !== true) || ('index' in m && !within(m.index, 0, 0xffffffff))) return false;
    seen.add(m.id.toLowerCase());
    if (!('backup' in m)) return true;
    return text(m.backup) && !!m.wallpaper && samePath(path.dirname(m.backup), images) &&
      /^backup-[0-9a-f]{64}$/i.test(path.parse(m.backup).name) &&
      samePath(path.extname(m.backup), path.extname(m.wallpaper));
  });
}

function validReceipt(r, images) {
  if (!fields(r, ['before', 'after', 'ids', 'pendingRecovery', 'privateOutputs']) ||
      !validSnapshot(r.before, images) || !validSnapshot(r.after, images) ||
      r.before.color !== r.after.color || r.before.flags !== r.after.flags ||
      r.before.monitors.length !== r.after.monitors.length ||
      !subset(r.ids, r.before.monitors.map(m => m.id)) || (!r.ids.length && r.before.position === r.after.position) ||
      ('privateOutputs' in r && typeof r.privateOutputs !== 'boolean') || (r.privateOutputs && !r.ids.length) ||
      ('pendingRecovery' in r && typeof r.pendingRecovery !== 'boolean')) return false;
  const frames = new Set();
  return r.before.monitors.every(m => {
    const next = r.after.monitors.find(n => n.id === m.id);
    if (!next || 'backup' in next || !['x', 'y', 'width', 'height'].every(k => m[k] === next[k])) return false;
    const changed = r.ids.includes(m.id);
    if (changed === samePath(m.wallpaper, next.wallpaper) || (!changed && 'backup' in m)) return false;
    if (changed && m.wallpaper && !samePath(path.dirname(m.wallpaper), images) && !m.backup) return false;
    if (!changed || !r.privateOutputs) return true;
    const frame = next.wallpaper.toLowerCase();
    if (frames.has(frame)) return false;
    frames.add(frame);
    return privateFrame(frame, images);
  });
}

function validState(s, images, legacy = false) {
  // All supported journals use this unversioned envelope. Never interpret a
  // different envelope/version as the empty state.
  if (!fields(s, ['undo', 'pending', 'keptTopology']) || !(s.undo === null || validReceipt(s.undo, images)) ||
      ('keptTopology' in s && (s.pending !== null ||
        !(s.keptTopology === true || typeof s.keptTopology === 'string' && /^[a-f0-9]{64}$/.test(s.keptTopology))))) return false;
  const p = s.pending;
  if (p === null) return true;
  if (!fields(p, ['kind', 'receipt', 'remaining', 'writerPid', 'writerCreated', 'observations']) ||
      !['apply', 'profile', 'undo'].includes(p.kind) || !validReceipt(p.receipt, images) ||
      !subset(p.remaining, p.receipt.ids) || ('writerPid' in p && !pid(p.writerPid)) ||
      ('writerCreated' in p && !(pid(p.writerPid) && created(p.writerCreated)))) return false;
  if (p.kind === 'undo' && !isDeepStrictEqual(p.receipt, s.undo)) return false;
  if (p.kind === 'apply' && p.receipt.privateOutputs !== true) {
    if (p.receipt.pendingRecovery !== true || p.receipt.privateOutputs !== undefined) return false;
    // Legacy state.json kept only a pendingRecovery flag. The native recovery
    // guard still checks every private frame before writing. Migrated journal
    // checkpoints must already have passed that guard.
    if (!legacy && !validReceipt({ ...p.receipt, privateOutputs: true }, images)) return false;
  }
  if (p.kind === 'profile' && p.receipt.privateOutputs !== false) return false;
  if (!('observations' in p)) return true;
  return Array.isArray(p.observations) && subset(p.observations.map(row => row?.id), p.receipt.ids) &&
    p.observations.every(row => {
      const original = p.receipt.before.monitors.find(m => m.id === row.id);
      const expected = p.receipt.after.monitors.find(m => m.id === row.id).wallpaper;
      if (p.remaining.includes(row.id) || row.before !== original.wallpaper || row.expected !== expected ||
          !text(row.current)) return false;
      const isOriginal = samePath(row.current, original.wallpaper) || (original.backup && samePath(row.current, original.backup));
      if (row.status === 'external') return !isOriginal && !samePath(row.current, expected);
      return ['restored', 'original'].includes(row.status) && isOriginal;
    });
}

function atomicWrite(file, bytes) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function damagedError() {
  return Object.assign(new Error('桌面事务记录损坏，请确认保留当前桌面后结束恢复。'), { code: 'DESKTOP_RECOVERY_DAMAGED' });
}

function openTransactions(directory, legacyUndo) {
  const file = path.join(directory, 'transactions.json');
  // A non-directory at the desktop path must not prevent recording the gate.
  const marker = directory + '.transactions-blocked';
  const images = path.join(directory, 'images');
  let latched = false, blockedSource = 'journal', lastRevision, confirmationId;

  function legacyState() {
    const receipt = legacyUndo();
    return receipt?.pendingRecovery === true
      ? { undo: null, pending: { kind: 'apply', receipt, remaining: receipt.ids } }
      : { undo: receipt ?? null, pending: null };
  }

  function preserve(bytes, suffix) {
    const target = file + '.' + digest(bytes) + suffix;
    try {
      if (fs.readFileSync(target).equals(bytes)) return;
      throw new Error('The existing transaction backup differs from its source');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    fs.mkdirSync(directory, { recursive: true });
    atomicWrite(target, bytes);
    if (!fs.readFileSync(target).equals(bytes)) throw new Error('Unable to verify transaction backup');
  }

  function inspect() {
    let state, bytes, valid = false, marked = false, legacy = false;
    try {
      marked = !!fs.lstatSync(marker, { throwIfNoEntry: false });
      if (marked) blockedSource = fs.readFileSync(marker, 'utf8');
      try { bytes = fs.readFileSync(file); blockedSource = 'journal'; }
      catch (error) {
        if (error.code !== 'ENOENT' || fs.lstatSync(file, { throwIfNoEntry: false })) throw error;
        // Windows can return ENOENT for a component that is a regular file.
        const parent = fs.statSync(directory, { throwIfNoEntry: false });
        if (parent && !parent.isDirectory()) throw error;
        if ((marked || latched) && blockedSource !== 'legacy') throw error;
        legacy = true;
        state = legacyState();
        if (state.pending || state.undo) bytes = Buffer.from(JSON.stringify(state));
        if (bytes) blockedSource = 'legacy';
      }
      if (bytes) state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      valid = validState(state, images, legacy);
    } catch { /* Keep the gallery available for unreadable or malformed journals. */ }
    latched ||= marked || !valid;
    const kind = latched ? 'damaged' : state.pending ? 'pending' : 'none';
    const revision = kind + (bytes ? digest(bytes) : '');
    if (revision !== lastRevision) {
      confirmationId = randomUUID();
      lastRevision = revision;
    }
    const recovery = kind === 'none' ? { kind } : { kind, confirmationId };
    if (latched) {
      if (!marked) {
        try { fs.writeFileSync(marker, blockedSource, { flag: 'wx', flush: true }); }
        catch { /* Original stays in place. Retry the durable latch when storage is writable. */ }
      }
      recovery.backupAvailable = false;
      if (bytes) {
        try { preserve(bytes, '.corrupt.bak'); recovery.backupAvailable = true; }
        catch { /* An explicit finish retries and checks the backup. */ }
      }
    }
    return { state, bytes, recovery };
  }

  function read() {
    const { state, recovery } = inspect();
    if (recovery.kind === 'damaged') throw damagedError();
    return state;
  }

  function write(next) {
    read();
    const json = JSON.stringify(next);
    if (!validState(JSON.parse(json), images)) throw new Error('Invalid desktop transaction');
    fs.mkdirSync(directory, { recursive: true });
    atomicWrite(file, json);
  }

  function confirmed(request) {
    const current = inspect();
    if (!request || request.kind === 'none' || current.recovery.kind !== request.kind ||
        current.recovery.confirmationId !== request.confirmationId) {
      throw Object.assign(new Error('恢复记录已改变，请重新确认。'), { code: 'DESKTOP_RECOVERY_STALE' });
    }
    if (!current.bytes || (current.recovery.kind === 'damaged' && !current.recovery.backupAvailable)) throw damagedError();
    return current;
  }

  function recordedWriters({ state, bytes }) {
    const writer = state?.pending;
    if (pid(writer?.writerPid)) {
      return [[writer.writerPid, ...(created(writer.writerCreated) ? [writer.writerCreated] : [])]];
    }
    // A truncated object may still contain a complete PID. Only trust a
    // delimited numeric value and use the conservative PID-only fence.
    const matches = (bytes?.toString('utf8') || '').matchAll(/"writerPid"\s*:\s*"?(\d+)"?\s*[,}]/g);
    return [...new Set(Array.from(matches, m => Number(m[1])).filter(pid))].map(id => [id]);
  }

  function finish(request, keptTopology) {
    const { state, bytes } = confirmed(request);
    preserve(bytes, '.archived.json');
    const undo = validReceipt(state?.undo, images) ? state.undo : null;
    atomicWrite(file, JSON.stringify({ undo, pending: null, keptTopology }));
    if (latched) fs.rmSync(marker, { force: true });
    latched = false;
    lastRevision = undefined;
  }

  return { read, write, inspect, confirmed, recordedWriters, finish };
}

module.exports = { openTransactions, atomicWrite, privateFrame };
