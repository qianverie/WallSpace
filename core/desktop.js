'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { createHash, randomUUID } = require('node:crypto');
const { openTransactions, atomicWrite, privateFrame } = require('./desktop-transactions');
const { DEFAULT_FRAMING, imagePlacement, monitorBounds, framingViewport } = require('../renderer/framing');

const WINDOWS_STYLES = ['center', 'tile', 'stretch', 'fit', 'fill', 'span'];
const keyOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const samePath = (a, b) => (a || '').toLowerCase() === (b || '').toLowerCase();
const topologyKey = monitors => keyOf(monitors.map(m => [m.id.toLowerCase(), m.x, m.y, m.width, m.height]).sort());

function pinnedStateFiles(state, activeDesktop, transactions = state.desktop) {
  const pinned = new Set();
  const keep = p => { if (p) pinned.add(path.resolve(p).toLowerCase()); };
  const collect = snapshot => {
    for (const m of snapshot?.monitors || []) { keep(m.wallpaper); keep(m.backup); }
  };
  collect(activeDesktop);
  keep(state.settings.lastWallpaperPath);
  keep(state.settings.lastLockWallpaperPath);
  for (const item of [...state.favorites, ...(state.history || [])]) keep(item.localPath);
  for (const receipt of [transactions.undo, transactions.pending?.receipt]) {
    collect(receipt?.before);
    collect(receipt?.after);
  }
  for (const profile of Object.values(state.desktop.profiles || {})) collect(profile);
  return pinned;
}

function matchDisplayLayout(saved, connected) {
  if (saved.length !== connected.length) return null;
  const geometry = ({ x, y, width, height }) => [x, y, width, height].join(',');
  const byGeometry = new Map(connected.map(monitor => [geometry(monitor), monitor]));
  const matches = saved.map(monitor => byGeometry.get(geometry(monitor)));
  return matches.every(Boolean) && new Set(matches).size === connected.length ? matches : null;
}
function touchFile(file) {
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
  } catch (e) { /* ignore */ }
}

function sameDesktop(a, b) {
  return a.position === b.position && a.color === b.color && topologyKey(a.monitors) === topologyKey(b.monitors) &&
    a.monitors.every(m => b.monitors.some(n => n.id === m.id && samePath(m.wallpaper, n.wallpaper)));
}

function validateFraming(framing = DEFAULT_FRAMING) {
  if (![framing.zoom, framing.x, framing.y].every(Number.isFinite) ||
      framing.zoom < 0.25 || framing.zoom > 5 || Math.abs(framing.x) > 100 || Math.abs(framing.y) > 100) {
    throw new Error('Invalid framing');
  }
  return framing;
}

function placementFor(image, bounds, style, framing, viewport) {
  const usePreview = Number.isFinite(viewport?.width) && Number.isFinite(viewport?.height) &&
    viewport.width > 0 && viewport.height > 0;
  const frame = usePreview ? framingViewport(bounds, viewport.width, viewport.height) : framingViewport(bounds);
  return imagePlacement(image, bounds, style, framing, frame);
}

function displayError() {
  return Object.assign(new Error('所选显示器或布局已改变，请重新选择显示器。'), { code: 'DESKTOP_CHANGED' });
}

function validTopology(monitors) {
  if (!Array.isArray(monitors) || !monitors.length) return false;
  const ids = new Set();
  for (const m of monitors) {
    if (!m || m.active === false || typeof m.id !== 'string' || !m.id.trim() ||
        ![m.x, m.y, m.width, m.height].every(Number.isSafeInteger) || m.width <= 0 || m.height <= 0) return false;
    const id = m.id.toLowerCase();
    if (ids.has(id)) return false;
    ids.add(id);
  }
  return true;
}

function selectTargets(before, options) {
  if (options.targetCurrent && !options.targetCurrent()) throw displayError();
  const id = options.monitorId;
  const monitors = before.monitors;
  if ((options.requireTopology || options.topology != null) && (!validTopology(options.topology) ||
      topologyKey(options.topology) !== topologyKey(monitors))) throw displayError();
  if (id === null) return monitors;
  const monitor = monitors.find(m => m.id === id);
  if (!monitor || options.style === 'span') throw displayError();
  return [monitor];
}

function frameJob(image, monitor, bounds, options, framing) {
  const p = placementFor(image, bounds, options.style, framing, options.viewport);
  return { source: image.source, width: monitor.width, height: monitor.height, color: 0,
    x: p.x - monitor.x, y: p.y - monitor.y, imageWidth: p.width, imageHeight: p.height, tile: p.tile };
}

function primaryMonitor(monitors) {
  return monitors.find(m => m.x === 0 && m.y === 0) || monitors[0];
}

function createDesktop({ directory, store, engine, decode, prepareImage }) {
  const images = path.join(directory, 'images');
  const managedImage = file => samePath(path.dirname(file), images);
  const transactions = openTransactions(directory, () => store.state.desktop.undo);
  const damaged = () => transactions.inspect().recovery.kind === 'damaged';
  function requireIdleTransaction() {
    if (transactions.read().pending) {
      throw Object.assign(new Error('请先恢复未完成的桌面操作。'), { code: 'DESKTOP_RECOVERY_PENDING' });
    }
  }
  function currentWriter() {
    return engine.writerIdentity ? engine.writerIdentity() : { writerPid: engine.writerPid?.() };
  }
  async function begin(kind, receipt, targetCurrent) {
    const { undo } = transactions.read();
    const writer = await currentWriter();
    if (targetCurrent && !targetCurrent()) throw displayError();
    transactions.write({ undo, pending: { kind, receipt, remaining: receipt.ids, ...writer } });
  }

  let busy = false;
  function exclusive(action) {
    return async (...args) => {
      if (busy) return { ok: false, code: 'DESKTOP_BUSY', error: '另一个桌面操作正在进行。' };
      busy = true;
      try { return await action(...args); }
      catch (error) {
        if (error.code === 'DESKTOP_CHANGED' || error.code?.startsWith('DESKTOP_RECOVERY_')) {
          return { ok: false, code: error.code, error: error.message };
        }
        throw error;
      } finally { busy = false; }
    };
  }

  async function runPlan(action, plan, expectedWriter) {
    fs.mkdirSync(directory, { recursive: true });
    const planFile = path.join(directory, randomUUID() + '.json');
    try {
      fs.writeFileSync(planFile, JSON.stringify(plan));
      if (action === 'batch' && !transactions.read().pending) throw displayError();
      return await engine.run(action, { planFile }, expectedWriter);
    } finally { if (!damaged()) fs.rmSync(planFile, { force: true }); }
  }

  async function read() {
    const result = await engine.run('desktop');
    if (!result.ok) throw Object.assign(new Error(result.error), { code: 'DESKTOP_UNAVAILABLE' });
    const monitors = result.desktop?.monitors;
    if (!validTopology(monitors) || monitors.some(m => typeof m.wallpaper !== 'string')) throw displayError();
    return result.desktop;
  }

  function backup(desktop, ids) {
    fs.mkdirSync(images, { recursive: true });
    return { ...desktop, monitors: desktop.monitors.map(m => {
      if (!ids.has(m.id) || !m.wallpaper || managedImage(m.wallpaper)) return m;
      const bytes = fs.readFileSync(m.wallpaper);
      const hash = createHash('sha256').update(bytes).digest('hex');
      const copy = path.join(images, 'backup-' + hash + path.extname(m.wallpaper));
      if (!fs.existsSync(copy) || !fs.readFileSync(copy).equals(bytes)) atomicWrite(copy, bytes);
      else touchFile(copy);
      return { ...m, backup: copy };
    }) };
  }

  function originalOrBackup(monitor) {
    if (!monitor.wallpaper) return '';
    if (!monitor.backup) return monitor.wallpaper;
    const savedHash = path.parse(monitor.backup).name.slice('backup-'.length);
    const matches = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex') === savedHash;
    try {
      if (matches(monitor.wallpaper)) return monitor.wallpaper;
    } catch (error) { /* Recover from the saved copy. */ }
    if (matches(monitor.backup)) return monitor.backup;
    throw new Error('The saved wallpaper backup failed verification');
  }

  async function batch(before, position, changes, targetCurrent) {
    const { undo, pending } = transactions.read();
    const writer = await currentWriter();
    if (targetCurrent && !targetCurrent()) {
      // This apply has not dispatched a batch. Retire only its own unchanged receipt.
      const current = transactions.read();
      if (isDeepStrictEqual(current.pending, pending)) transactions.write({ ...current, pending: null });
      throw displayError();
    }
    if (writer.writerPid && (writer.writerPid !== pending.writerPid || writer.writerCreated !== pending.writerCreated)) {
      transactions.write({ undo, pending: { ...pending, writerPid: writer.writerPid, writerCreated: writer.writerCreated } });
    }
    try { return await runPlan('batch', { before, position, changes }, writer.writerCreated ? writer : undefined); }
    catch (error) { return { ok: false, error: error.message }; }
  }

  const isOriginal = (file, original) => samePath(file, original.wallpaper) ||
    Boolean(original.backup && samePath(file, original.backup));

  function recoveryRows(receipt, checkpoints = []) {
    return receipt.ids.map(id => checkpoints.find(row => row.id === id) || {
      id, before: receipt.before.monitors.find(m => m.id === id).wallpaper,
      expected: receipt.after.monitors.find(m => m.id === id).wallpaper,
      current: null, status: 'unverified'
    });
  }

  // A profile or legacy undo may point at ordinary shared files. Resume those
  // writes only if the entire desktop matches the authorized undo in progress.
  function matchesRecoveryProgress(current, pending) {
    const { before, after, ids } = pending.receipt;
    return current.color === after.color && [before.position, after.position].includes(current.position) &&
      current.monitors.every(m => {
        const expected = after.monitors.find(n => n.id === m.id);
        if (!expected) return false;
        if (!ids.includes(m.id)) return samePath(m.wallpaper, expected.wallpaper);
        const original = before.monitors.find(n => n.id === m.id);
        return isOriginal(m.wallpaper, original) ||
          (pending.remaining.includes(m.id) && samePath(m.wallpaper, expected.wallpaper));
      });
  }

  // Both a failed apply and an interrupted undo move towards receipt.before.
  // Checkpoint a monitor only after observing the OS. A crash between a write
  // and its checkpoint is safe: the next read sees the original or backup.
  async function recover(manual = false) {
    const { undo, pending } = transactions.read();
    if (pending.writerPid && (await engine.canResumeWriter?.(pending.writerPid, pending.writerCreated)) !== true) {
      return { ok: false, rollback: false, observations: recoveryRows(pending.receipt),
        code: 'DESKTOP_BUSY', error: 'Could not confirm that the previous desktop writer is idle' };
    }
    const { before, after } = pending.receipt;
    const privateOutputs = (pending.kind === 'apply' || pending.receipt.privateOutputs === true) &&
      pending.receipt.ids.every(id => privateFrame(after.monitors.find(m => m.id === id).wallpaper, images));
    if (pending.kind === 'apply' && !privateOutputs) throw displayError();
    const observations = recoveryRows(pending.receipt, pending.observations);
    const layout = topologyKey(before.monitors);
    let interrupted = false;
    let snapshotError;
    let remaining = [...pending.remaining];
    const inspect = async () => {
      if (interrupted) return null;
      const desktop = await read().catch(error => { snapshotError = error; return null; });
      if (!desktop || topologyKey(desktop.monitors) !== layout || (desktop.flags & 6) ||
          before.monitors.some(m => !desktop.monitors.some(n => n.id === m.id))) {
        interrupted = true;
        return null;
      }
      return desktop;
    };
    let current = await inspect();
    if (!current) return { ok: false, rollback: false, observations: recoveryRows(pending.receipt),
      code: snapshotError?.code || 'DESKTOP_CHANGED', error: snapshotError?.message || displayError().message };
    // Position is shared by every screen. Restore it only while the whole
    // expected snapshot still matches, before restoring individual wallpapers.
    if (current.position !== before.position && sameDesktop(current, after)) {
      if (privateOutputs || manual) {
        const result = await batch(current, before.position, []);
        if (result.quiet === false) interrupted = true;
        current = await inspect();
      }
      if (current?.position !== before.position) interrupted = true;
    }
    for (const id of pending.remaining) {
      current = await inspect();
      const observed = current?.monitors.find(m => m.id === id);
      const original = before.monitors.find(m => m.id === id);
      const expected = after.monitors.find(m => m.id === id).wallpaper;
      const row = observations.find(m => m.id === id);
      row.current = observed?.wallpaper ?? null;
      if (!observed) continue;
      if (isOriginal(row.current, original)) {
        row.status = 'original';
      } else if (!samePath(row.current, expected)) {
        row.status = 'external';
      } else if (!privateOutputs && !manual) {
        // Leave a possibly applied shared profile path for explicit recovery.
        continue;
      } else if (!privateOutputs && !matchesRecoveryProgress(current, transactions.read().pending)) {
        // The shared path still matches the plan, but we cannot establish ownership.
        continue;
      } else {
        let restore;
        try { restore = originalOrBackup(original); }
        catch { continue; } // Keep this screen pending until the image is available again.
        const result = await batch(current, current.position, [{ id, wallpaper: restore }]);
        if (result.quiet === false) interrupted = true;
        const checked = (await inspect())?.monitors.find(m => m.id === id);
        row.current = checked?.wallpaper ?? null;
        if (checked && samePath(checked.wallpaper, restore)) row.status = 'restored';
        else if (checked && isOriginal(checked.wallpaper, original)) row.status = 'original';
        else if (checked && !samePath(checked.wallpaper, expected)) row.status = 'external';
      }
      if (row.status !== 'unverified') {
        remaining = remaining.filter(remainingId => remainingId !== id);
        try {
          transactions.write({ undo, pending: { ...transactions.read().pending, remaining,
            observations: observations.filter(m => m.status !== 'unverified') } });
        } catch (error) { return { ok: false, rollback: false, observations, error: error.message }; }
      }
    }
    current = await inspect();
    // A checkpoint can predate this process, or a wallpaper can change after its
    // checkpoint. Describe the final observed desktop without rewriting a finished screen.
    if (current) {
      for (const row of observations) {
        const original = before.monitors.find(m => m.id === row.id);
        const observed = current.monitors.find(m => m.id === row.id).wallpaper;
        const restored = row.status === 'restored' && samePath(row.current, observed);
        row.current = observed;
        if (isOriginal(observed, original)) row.status = restored ? 'restored' : 'original';
        else row.status = samePath(observed, row.expected) ? 'unverified' : 'external';
      }
    }
    const complete = Boolean(current && !remaining.length && observations.every(row => row.status !== 'unverified'));
    const rollback = complete && current.position === before.position && pending.receipt.ids.every(id => {
      const original = before.monitors.find(m => m.id === id);
      const actual = current.monitors.find(m => m.id === id).wallpaper;
      return isOriginal(actual, original);
    });
    if (complete) {
      try { transactions.write({ undo: pending.kind === 'undo' ? null : undo, pending: null }); }
      catch (error) { return { ok: false, rollback, observations, error: error.message }; }
    }
    return { ok: complete, desktop: current, rollback, observations,
      ...(snapshotError && { code: snapshotError.code }),
      error: complete ? undefined : snapshotError?.message || 'Desktop recovery is incomplete' };
  }

  async function change(before, position, changes, owned = false, targetCurrent) {
    requireIdleTransaction();
    changes = changes.filter(change => !samePath(change.wallpaper, before.monitors.find(m => m.id === change.id).wallpaper));
    if (!changes.length && before.position === position) return { ok: true, desktop: before };
    const after = { ...before, position, monitors: before.monitors.map(m => {
      const next = changes.find(change => change.id === m.id);
      return next ? { ...m, wallpaper: next.wallpaper } : m;
    }) };
    const ids = changes.map(m => m.id);
    const receipt = { before: backup(before, new Set(ids)), after, ids, privateOutputs: owned };
    await begin(owned ? 'apply' : 'profile', receipt, targetCurrent);
    const result = await batch(before, position, changes, targetCurrent);
    if (result.ok) {
      try { transactions.write({ undo: receipt, pending: null }); }
      catch (error) { return { ...result, persistence: { ok: false, error: error.message } }; }
      return result;
    }
    if (result.quiet === false) return { ...result, rollback: false, observations: recoveryRows(receipt) };
    let recovery;
    try { recovery = await recover(); }
    catch (error) { return { ...result, rollback: false, recoveryError: error.message }; }
    return { ...result, rollback: recovery.rollback, observations: recovery.observations, position: {
      before: before.position, expected: position, current: recovery.desktop?.position ?? null
    } };
  }

  async function apply(item, options) {
    requireIdleTransaction();
    const style = options.style;
    if (!WINDOWS_STYLES.includes(style)) throw new Error('Unknown wallpaper style');
    const framing = validateFraming(options.framing || DEFAULT_FRAMING);
    const before = await read();
    if (before.flags & 6) throw new Error('Windows slideshow or remote-session wallpaper is active');
    const targets = selectTargets(before, options);
    const selected = options.monitorId;
    const image = await prepareImage(item, options.progress);
    const { source } = image;
    options.progress?.('compose');
    const allBounds = monitorBounds(before.monitors);
    const span = style === 'span';
    const normalizePosition = !selected || before.position === 1 || before.position === 5;
    const position = normalizePosition ? 4 : before.position;
    const jobs = [];
    const changes = [];
    fs.mkdirSync(images, { recursive: true });
    function add(monitor, job) {
      const output = path.join(images, 'frame-' + randomUUID() + '.png');
      jobs.push({ ...job, output });
      changes.push({ id: monitor.id, wallpaper: output });
    }

    for (const monitor of targets) {
      add(monitor, frameJob(image, monitor, span ? allBounds : monitor, options, framing));
    }
    if (selected && normalizePosition) {
      for (const monitor of before.monitors.filter(m => m.id !== selected)) {
        const old = monitor.wallpaper;
        const placement = old
          ? imagePlacement(await decode(old), allBounds, WINDOWS_STYLES[before.position], DEFAULT_FRAMING)
          : { x: monitor.x, y: monitor.y, width: 1, height: 1, tile: false };
        add(monitor, { source: old, width: monitor.width, height: monitor.height, color: before.color,
          x: placement.x - monitor.x, y: placement.y - monitor.y, imageWidth: placement.width,
          imageHeight: placement.height, tile: placement.tile });
      }
    }
    if (jobs.length) {
      const outputs = jobs.map(job => ({ ...job, output: job.output + '.' + randomUUID() }));
      try {
        const result = await runPlan('compose', { jobs: outputs });
        if (!result.ok) return result;
        requireIdleTransaction();
        outputs.forEach((job, index) => fs.renameSync(job.output, jobs[index].output));
      } finally {
        if (!damaged()) outputs.forEach(job => fs.rmSync(job.output, { force: true }));
      }
    }
    options.progress?.('write');
    if (!sameDesktop(before, await read())) throw displayError();
    if (options.targetCurrent && !options.targetCurrent()) throw displayError();
    const result = await change(before, position, changes, true, options.targetCurrent);
    return { ...result, source, targetCount: targets.length };
  }

  async function framedTarget(options) {
    if (!WINDOWS_STYLES.includes(options.style)) throw new Error('Unknown wallpaper style');
    const before = await read();
    const targets = selectTargets(before, options);
    const preview = targets.find(m => m.id === options.previewDisplayId);
    if (!preview || (options.lockScreen && (options.monitorId !== null || preview !== primaryMonitor(before.monitors)))) {
      throw displayError();
    }
    return { before, preview };
  }

  async function exportFramed(item, options, output) {
    const { before, preview } = await framedTarget(options);
    if (options.lockScreen && options.style === 'span') options = { ...options, style: 'fill' };
    const image = await prepareImage(item);
    const bounds = options.style === 'span' ? monitorBounds(before.monitors) : preview;
    const job = frameJob(image, preview, bounds, options, validateFraming(options.framing || DEFAULT_FRAMING));
    const result = await runPlan('compose', { jobs: [{ ...job, output }] });
    // The export still lives in a temporary file. Confirm its target before
    // the caller publishes it over the chosen destination.
    if (result.ok && options.topology != null) selectTargets(await read(), options);
    return result;
  }

  async function applyLockScreen(item, options) {
    requireIdleTransaction();
    if (options.monitorId !== null) throw displayError();
    const { width, height } = options.requireTopology || options.topology != null
      ? primaryMonitor(selectTargets(await read(), options)) : options;
    const style = options.style === 'span' ? 'fill' : options.style;
    if (!WINDOWS_STYLES.includes(style)) throw new Error('Unknown wallpaper style');
    const framing = validateFraming(options.framing || DEFAULT_FRAMING);
    const image = await prepareImage(item, options.progress);
    options.progress?.('compose');
    const placement = placementFor(image, { x: 0, y: 0, width, height }, style, framing, options.viewport);
    await fs.promises.mkdir(images, { recursive: true });
    const output = path.join(images, 'lock-' + randomUUID() + '.png');
    const job = {
      source: image.source, output, width, height, color: 0,
      x: placement.x, y: placement.y, imageWidth: placement.width, imageHeight: placement.height, tile: placement.tile
    };
    let applied = false;
    try {
      const composed = await runPlan('compose', { jobs: [job] });
      if (!composed.ok) return composed;
      options.progress?.('lock');
      if (options.topology != null) selectTargets(await read(), options);
      requireIdleTransaction();
      const result = await engine.run('lock', { image: output });
      applied = result.ok;
      if (!applied) return { ...result, lockScreen: true };
      try {
        store.setSettings({ lastLockWallpaperPath: output });
        return { ...result, lockScreen: true, persistence: { ok: true } };
      } catch (error) {
        return { ...result, lockScreen: true, persistence: { ok: false, error: error.message } };
      }
    } finally {
      if (!applied && !damaged()) await fs.promises.rm(output, { force: true });
    }
  }

  async function undo() {
    const { undo: previous, pending } = transactions.read();
    if (pending) return recover(true);
    if (!previous) throw new Error('No wallpaper change to undo');
    const current = await read();
    if (!sameDesktop(current, previous.after)) throw displayError();
    await begin('undo', previous);
    return recover(true);
  }

  async function saveProfile() {
    requireIdleTransaction();
    const desktop = await read();
    requireIdleTransaction();
    if (desktop.flags & 6) throw new Error('A Windows slideshow cannot be saved as a static layout');
    const profile = backup(desktop, new Set(desktop.monitors.map(m => m.id)));
    store.setDesktop({ profiles: { ...store.state.desktop.profiles, [topologyKey(desktop.monitors)]: profile } });
    return { ok: true, desktop };
  }

  async function restoreProfile(quiet = false) {
    if (quiet && transactions.read().pending) return null;
    requireIdleTransaction();
    const current = await read();
    const state = transactions.read();
    const layout = topologyKey(current.monitors);
    if (quiet && state.keptTopology) {
      // Hotplug notifications can arrive late or repeat after relaunch. Honor
      // the desktop the user kept until a different layout is actually observed.
      if (state.keptTopology === layout) return null;
      if (state.keptTopology === true) {
        transactions.write({ ...state, keptTopology: layout });
        return null;
      }
      transactions.write({ undo: state.undo, pending: null });
    }
    const profiles = store.state.desktop.profiles;
    let profile = profiles[layout];
    if (!profile && !quiet) {
      for (const candidate of Object.values(profiles)) {
        if (!candidate.portable) continue;
        const matches = matchDisplayLayout(candidate.monitors, current.monitors);
        if (!matches) continue;
        profile = { ...candidate, monitors: candidate.monitors.map((m, i) => ({ ...m, id: matches[i].id })) };
        break;
      }
    }
    if (!profile) {
      if (quiet) return null;
      throw new Error('No saved layout for these displays');
    }
    const changes = profile.monitors.map(m => ({ id: m.id, wallpaper: originalOrBackup(m) }))
      .filter(m => !samePath(m.wallpaper, current.monitors.find(n => n.id === m.id).wallpaper));
    if (profile.color !== current.color && profile.monitors.some(m => !m.wallpaper)) {
      throw new Error('The desktop background color has changed');
    }
    return change(current, profile.position, changes);
  }

  function pinnedFiles(activeDesktop) {
    return pinnedStateFiles(store.state, activeDesktop, transactions.read());
  }

  function pruneImages({ maxAgeMs = 0, activeDesktop = null } = {}) {
    if (busy || !activeDesktop || !fs.existsSync(images) || status().desktopRecovery.kind === 'damaged') {
      return { removed: 0, freedBytes: 0 };
    }
    const pinned = pinnedFiles(activeDesktop);
    const now = Date.now();
    let removed = 0, freedBytes = 0;
    for (const name of fs.readdirSync(images)) {
      const full = path.join(images, name);
      if (pinned.has(path.resolve(full).toLowerCase())) continue;
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        if (maxAgeMs > 0 && now - st.mtimeMs < maxAgeMs) continue;
        fs.unlinkSync(full);
        removed++;
        freedBytes += st.size;
      } catch (e) { /* in use or vanished */ }
    }
    return { removed, freedBytes };
  }

  function reclaimableImageStats(activeDesktop = null) {
    if (!fs.existsSync(images) || status().desktopRecovery.kind === 'damaged') return { bytes: 0, count: 0 };
    const pinned = pinnedFiles(activeDesktop);
    let bytes = 0, count = 0;
    for (const name of fs.readdirSync(images)) {
      const full = path.join(images, name);
      if (pinned.has(path.resolve(full).toLowerCase())) continue;
      try {
        const st = fs.statSync(full);
        if (st.isFile()) { bytes += st.size; count++; }
      } catch (e) { /* vanished */ }
    }
    return { bytes, count };
  }

  function status() {
    const { state, recovery } = transactions.inspect();
    return { undoAvailable: recovery.kind !== 'damaged' && Boolean(state.undo || state.pending),
      pendingRecovery: recovery.kind !== 'none', desktopRecovery: recovery };
  }

  async function finishRecovery(request) {
    const confirmed = transactions.confirmed(request);
    const active = await read().catch(() => null);
    const writers = transactions.recordedWriters(confirmed);
    if (!writers.length) writers.push([]);
    const canFinish = engine.canFinishRecovery ?? engine.canResumeWriter;
    for (const identity of writers) {
      const safe = await canFinish?.(...identity);
      if (safe !== true) return { ok: false, code: 'DESKTOP_BUSY', error: 'The previous desktop writer has not been cleared' };
    }
    transactions.finish(request, active ? topologyKey(active.monitors) : true);
    return { ok: true };
  }

  return {
    get status() { return status(); },
    requireIdleTransaction, finishRecovery: exclusive(finishRecovery),
    read, apply: exclusive(apply), framedTarget, exportFramed, applyLockScreen: exclusive(applyLockScreen),
    undo: exclusive(undo), saveProfile: exclusive(saveProfile), restoreProfile: exclusive(restoreProfile),
    resolveWallpaper: originalOrBackup, pinnedFiles, pruneImages, reclaimableImageStats
  };
}

module.exports = { createDesktop, topologyKey, matchDisplayLayout, pinnedStateFiles };
