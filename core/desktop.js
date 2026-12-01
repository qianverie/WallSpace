'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DEFAULT_FRAMING, imagePlacement, monitorBounds, framingViewport } = require('../renderer/framing');

const WINDOWS_STYLES = ['center', 'tile', 'stretch', 'fit', 'fill', 'span'];
const keyOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const samePath = (a, b) => (a || '').toLowerCase() === (b || '').toLowerCase();
const topologyKey = monitors => keyOf(monitors.map(m => [m.id.toLowerCase(), m.x, m.y, m.width, m.height]).sort());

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

function selectTargets(before, options) {
  const id = options.monitorId;
  const monitors = before.monitors;
  if (options.topology != null && (!Array.isArray(options.topology) ||
      options.topology.some(m => typeof m?.id !== 'string') ||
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

  let busy = false;
  function exclusive(action) {
    return async (...args) => {
      if (busy) return { ok: false, code: 'DESKTOP_BUSY', error: '另一个桌面操作正在进行。' };
      busy = true;
      try { return await action(...args); }
      catch (error) {
        if (error.code === 'DESKTOP_CHANGED') return { ok: false, code: error.code, error: error.message };
        throw error;
      } finally { busy = false; }
    };
  }

  async function runPlan(action, plan) {
    fs.mkdirSync(directory, { recursive: true });
    const planFile = path.join(directory, randomUUID() + '.json');
    try {
      fs.writeFileSync(planFile, JSON.stringify(plan));
      return await engine.run(action, { planFile });
    } finally { fs.rmSync(planFile, { force: true }); }
  }

  async function read() {
    const result = await engine.run('desktop');
    if (!result.ok) throw new Error(result.error);
    const monitors = result.desktop?.monitors;
    if (!Array.isArray(monitors) || !monitors.length ||
        monitors.some(m => !m || m.active === false || typeof m.id !== 'string' || !m.id.trim() ||
          ![m.x, m.y, m.width, m.height].every(Number.isSafeInteger) || m.width <= 0 || m.height <= 0 ||
          typeof m.wallpaper !== 'string') ||
        new Set(monitors.map(m => m.id.toLowerCase())).size !== monitors.length) throw displayError();
    return result.desktop;
  }

  function backup(desktop, ids) {
    fs.mkdirSync(images, { recursive: true });
    return { ...desktop, monitors: desktop.monitors.map(m => {
      if (!ids.has(m.id) || !m.wallpaper || managedImage(m.wallpaper)) return m;
      const bytes = fs.readFileSync(m.wallpaper);
      const hash = createHash('sha256').update(bytes).digest('hex');
      const copy = path.join(images, 'backup-' + hash + path.extname(m.wallpaper));
      if (!fs.existsSync(copy)) fs.writeFileSync(copy, bytes);
      else touchFile(copy);
      return { ...m, backup: copy };
    }) };
  }

  function originalOrBackup(monitor) {
    if (!monitor.wallpaper) return '';
    if (!monitor.backup) return monitor.wallpaper;
    try {
      const original = fs.readFileSync(monitor.wallpaper);
      if (original.equals(fs.readFileSync(monitor.backup))) return monitor.wallpaper;
    } catch (error) { /* Recover from the saved copy. */ }
    return monitor.backup;
  }

  async function batch(before, position, changes) {
    try { return await runPlan('batch', { before, position, changes }); }
    catch (error) { return { ok: false, error: error.message }; }
  }

  // Only operation-private wallpaper paths prove ownership. A profile or an
  // undo can point at a file independently chosen by the user.
  async function recover(prior, after, changes, owned) {
    const observations = [];
    const layout = topologyKey(prior.monitors);
    let layoutLost = false;
    const inspect = async () => {
      const desktop = await read().catch(() => null);
      if (!desktop || topologyKey(desktop.monitors) !== layout) layoutLost = true;
      return desktop;
    };
    let current = await inspect();
    if (prior.position !== after.position && current && sameDesktop(current, after) && owned && changes.length) {
      await batch(current, prior.position, []);
    }
    for (const change of changes) {
      current = await inspect();
      const observed = current?.monitors.find(m => m.id === change.id);
      const original = prior.monitors.find(m => m.id === change.id);
      const row = { id: change.id, before: original.wallpaper, expected: change.wallpaper,
        current: observed?.wallpaper ?? null, status: 'unverified' };
      observations.push(row);
      if (!observed) continue;
      if (samePath(observed.wallpaper, original.wallpaper)) { row.status = 'original'; continue; }
      if (!samePath(observed.wallpaper, change.wallpaper)) { row.status = 'external'; continue; }
      if (!owned || layoutLost) continue;
      const restore = originalOrBackup(original);
      await batch(current, current.position, [{ id: change.id, wallpaper: restore }]);
      const checked = (await inspect())?.monitors.find(m => m.id === change.id);
      row.current = checked?.wallpaper ?? null;
      if (checked && samePath(checked.wallpaper, restore)) row.status = 'restored';
      else if (checked && !samePath(checked.wallpaper, change.wallpaper)) row.status = 'external';
    }
    current = await inspect();
    for (const row of observations) {
      const final = current?.monitors.find(m => m.id === row.id);
      if (!final) row.status = 'unverified';
      else if (!samePath(final.wallpaper, row.current)) {
        if (samePath(final.wallpaper, row.before)) row.status = 'original';
        else row.status = samePath(final.wallpaper, row.expected) ? 'unverified' : 'external';
      }
      row.current = final?.wallpaper ?? null;
    }
    const complete = !layoutLost && current?.position === prior.position && observations.every(row => row.status !== 'unverified');
    const rollback = complete && observations.every(row => row.status !== 'external');
    return { rollback, complete, observations, current };
  }

  async function change(before, position, changes, owned = false) {
    changes = changes.filter(change => !samePath(change.wallpaper, before.monitors.find(m => m.id === change.id).wallpaper));
    if (!changes.length && before.position === position) return { ok: true, desktop: before };
    const existingUndo = store.state.desktop.undo;
    const after = { ...before, position, monitors: before.monitors.map(m => {
      const next = changes.find(change => change.id === m.id);
      return next ? { ...m, wallpaper: next.wallpaper } : m;
    }) };
    const prior = backup(before, new Set(changes.map(m => m.id)));
    const undo = { before: prior, after, ids: changes.map(m => m.id) };
    store.setDesktop({ undo });
    const result = await batch(before, position, changes);
    if (result.ok) return result;
    if (result.quiet === false) {
      if (owned) store.setDesktop({ undo: { ...undo, pendingRecovery: true } });
      return { ...result, rollback: false };
    }
    const { rollback, complete, observations, current } = await recover(prior, after, changes, owned);
    if (complete) store.setDesktop({ undo: existingUndo });
    else if (owned) store.setDesktop({ undo: { ...undo, pendingRecovery: true } });
    return { ...result, rollback, observations, position: {
      before: prior.position, expected: after.position, current: current?.position ?? null
    } };
  }

  async function apply(item, options) {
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
        outputs.forEach((job, index) => fs.renameSync(job.output, jobs[index].output));
      } finally {
        outputs.forEach(job => fs.rmSync(job.output, { force: true }));
      }
    }
    options.progress?.('write');
    if (!sameDesktop(before, await read())) throw displayError();
    const result = await change(before, position, changes, true);
    return { ...result, source, targetCount: targets.length };
  }

  async function exportFramed(item, options, output) {
    if (!WINDOWS_STYLES.includes(options.style)) throw new Error('Unknown wallpaper style');
    const before = await read();
    const targets = selectTargets(before, options);
    const preview = targets.find(m => m.id === options.previewDisplayId);
    if (!preview || (options.lockScreen && (options.monitorId !== null || preview !== primaryMonitor(before.monitors)))) {
      throw displayError();
    }
    if (options.lockScreen && options.style === 'span') options = { ...options, style: 'fill' };
    const image = await prepareImage(item);
    const bounds = options.style === 'span' ? monitorBounds(before.monitors) : preview;
    const job = frameJob(image, preview, bounds, options, validateFraming(options.framing || DEFAULT_FRAMING));
    return runPlan('compose', { jobs: [{ ...job, output }] });
  }

  async function applyLockScreen(item, options) {
    if (options.monitorId !== null) throw displayError();
    const { width, height } = options.topology != null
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
      const result = await engine.run('lock', { image: output });
      applied = result.ok;
      if (applied) store.setSettings({ lastLockWallpaperPath: output });
      return { ...result, lockScreen: true };
    } finally {
      if (!applied) await fs.promises.rm(output, { force: true });
    }
  }

  async function undo() {
    const previous = store.state.desktop.undo;
    if (!previous) throw new Error('No wallpaper change to undo');
    const current = await read();
    if (previous.pendingRecovery === true) {
      if (topologyKey(current.monitors) !== topologyKey(previous.before.monitors)) throw displayError();
      const changes = previous.after.monitors.filter(m => previous.ids.includes(m.id));
      // Only private apply outputs can be retried after a partial write. Old
      // receipts and user-selected profile paths keep the strict snapshot guard.
      if (!changes.every(m => managedImage(m.wallpaper) && /^frame-[0-9a-f-]{36}\.png$/i.test(path.basename(m.wallpaper)))) {
        throw displayError();
      }
      const { complete, rollback, observations, current: desktop } = await recover(previous.before, previous.after, changes, true);
      if (complete) store.setDesktop({ undo: null });
      return { ok: complete, desktop, rollback, observations, error: complete ? undefined : 'Desktop recovery is incomplete' };
    }
    if (!sameDesktop(current, previous.after)) throw new Error('Desktop or display layout changed after the last application');
    const changes = previous.before.monitors.filter(m => previous.ids.includes(m.id))
      .map(m => ({ id: m.id, wallpaper: originalOrBackup(m) }));
    const result = await runPlan('batch', { before: current, position: previous.before.position, changes });
    if (result.ok) store.setDesktop({ undo: null });
    return result;
  }

  async function saveProfile() {
    const desktop = await read();
    if (desktop.flags & 6) throw new Error('A Windows slideshow cannot be saved as a static layout');
    const profile = backup(desktop, new Set(desktop.monitors.map(m => m.id)));
    store.setDesktop({ profiles: { ...store.state.desktop.profiles, [topologyKey(desktop.monitors)]: profile } });
    return { ok: true, desktop };
  }

  async function restoreProfile(quiet = false) {
    const current = await read();
    const profiles = store.state.desktop.profiles;
    let profile = profiles[topologyKey(current.monitors)];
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
    const pinned = new Set();
    const keep = p => { if (p) pinned.add(path.resolve(p).toLowerCase()); };
    const collect = snapshot => {
      if (!snapshot || !Array.isArray(snapshot.monitors)) return;
      for (const m of snapshot.monitors) {
        keep(m.wallpaper);
        keep(m.backup);
      }
    };
    collect(activeDesktop);
    keep(store.state.settings.lastWallpaperPath);
    keep(store.state.settings.lastLockWallpaperPath);
    for (const item of store.state.favorites) keep(item.localPath);
    const undoState = store.state.desktop.undo;
    if (undoState) {
      collect(undoState.before);
      collect(undoState.after);
    }
    const profiles = store.state.desktop.profiles || {};
    for (const profile of Object.values(profiles)) collect(profile);
    return pinned;
  }

  function pruneImages({ maxAgeMs = 0, activeDesktop = null } = {}) {
    if (busy || !activeDesktop || !fs.existsSync(images)) return { removed: 0, freedBytes: 0 };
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
    if (!fs.existsSync(images)) return { bytes: 0, count: 0 };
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

  return {
    read, apply: exclusive(apply), exportFramed, applyLockScreen: exclusive(applyLockScreen),
    undo: exclusive(undo), saveProfile: exclusive(saveProfile), restoreProfile: exclusive(restoreProfile),
    resolveWallpaper: originalOrBackup, pinnedFiles, pruneImages, reclaimableImageStats
  };
}

module.exports = { createDesktop, topologyKey, matchDisplayLayout };
