'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { legacyFramings, isWithin } = require('./legacy-framings');
const { pick } = require('./store');
const { topologyKey, matchDisplayLayout, pinnedStateFiles } = require('./desktop');
const { legacyFrameOwner, frameOwnerKey } = require('../renderer/framing');

const FORMAT = 'wallspace-library';
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_ASSET_BYTES = 90 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const list = value => Array.isArray(value);
const record = value => value && typeof value === 'object' && !list(value);
const text = (value, limit) => typeof value === 'string' && value.length <= limit;
const assetId = value => text(value, 64) && /^[0-9a-f]{64}$/.test(value);

function check(condition, code = 'BACKUP_INVALID') {
  if (!condition) throw Object.assign(new Error(code), { code });
}

function imageExtension(bytes) {
  if (bytes.length < 16) return null;
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return '.jpg';
  if (bytes.toString('ascii', 0, 2) === 'BM') return '.bmp';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return null;
}

function validHttps(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}

function framingEntries(value) {
  check(list(value));
  return value.map(entry => {
    check(list(entry) && entry.length === 2);
    const [id, frame] = entry;
    check(text(id, 8192) && id && record(frame) &&
      [frame.x, frame.y, frame.zoom].every(Number.isFinite) &&
      frame.zoom >= 0.25 && frame.zoom <= 5 && Math.abs(frame.x) <= 100 && Math.abs(frame.y) <= 100);
    let owner;
    if (frame.owner !== undefined) {
      check(record(frame.owner));
      if (assetId(frame.owner.asset)) owner = { asset: frame.owner.asset };
      else {
        const { source, sourceId } = frame.owner;
        check(text(source, 100) && source && source !== 'local' && text(sourceId, 8192) && sourceId);
        owner = { source, sourceId };
      }
    }
    return [id, { x: frame.x, y: frame.y, zoom: frame.zoom, ...(owner && { owner }) }];
  });
}

// A renderer edit supersedes the saved geometry for that image, including
// edits made under a provider's original ID after import assigned an alias.
function combinedFramings(saved, edits) {
  const frames = new Map(), keysById = new Map();
  for (const [id, frame] of [...framingEntries(saved), ...framingEntries(edits)]) {
    const anonymous = 'id:' + id;
    const key = frameOwnerKey(frame.owner) || anonymous;
    const previous = keysById.get(id);
    if (previous && (key === anonymous || previous === anonymous)) frames.delete(previous);
    keysById.set(id, key);
    frames.set(key, [id, frame]);
  }
  return [...frames.values()];
}

function favoriteFields(item) {
  check(record(item) && text(item.id, 8192) && item.id && text(item.title, 8192) && text(item.source, 100));
  const favorite = pick(item);
  for (const [key, value] of Object.entries(favorite)) {
    if (['tags', 'tagsCn', 'genres'].includes(key)) {
      if (value != null) check(list(value) && value.every(word => text(word, 8192)));
      favorite[key] = value;
    } else if (key === 'stats') {
      if (value != null) check(record(value) && Object.values(value).every(Number.isFinite));
    } else if (key === 'ext') {
      favorite.ext = typeof value === 'string' && /^\.(?:jpg|jpeg|png|webp|bmp)$/i.test(value) ? value : undefined;
    } else if (key !== 'localPath' && value != null) {
      if (key === 'width' || key === 'height') check(Number.isFinite(value) && value > 0);
      else if (key === 'sizeFromThumb') check(typeof value === 'boolean');
      else check(text(value, 16384));
    }
  }
  delete favorite.localPath;
  if (text(item.customName, 60) && /[\p{L}\p{N}]/u.test(item.customName) && !/[\r\n]/.test(item.customName)) {
    favorite.customName = item.customName;
  }
  return favorite;
}

function portableProfile(profile) {
  check(record(profile) && Number.isInteger(profile.position) && profile.position >= 0 && profile.position <= 5 &&
    Number.isInteger(profile.color) && profile.color >= 0 && profile.color <= 0xffffff &&
    list(profile.monitors) && profile.monitors.length > 0 && profile.monitors.length <= 32);
  const ids = new Set();
  return {
    position: profile.position, color: profile.color, flags: 0,
    monitors: profile.monitors.map(monitor => {
      check(record(monitor) && text(monitor.id, 2048) && monitor.id && !ids.has(monitor.id.toLowerCase()) &&
        ['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(monitor[key]) && Math.abs(monitor[key]) <= 65536) &&
        monitor.width > 0 && monitor.height > 0);
      ids.add(monitor.id.toLowerCase());
      const { id, x, y, width, height } = monitor;
      return { id, x, y, width, height };
    })
  };
}

async function atomicWrite(file, contents) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, contents, { flag: 'wx' });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

async function readJson(file) {
  const stat = await fs.stat(file);
  check(stat.isFile() && stat.size <= MAX_BYTES, 'BACKUP_TOO_LARGE');
  const source = await fs.readFile(file);
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source)); }
  catch { check(false); }
}

const validTime = at => Number.isSafeInteger(at) && at >= 0 && at <= 8640000000000000;

async function fileInInstallation(root, candidate) {
  if (!isWithin(root, candidate)) return null;
  const file = await fs.realpath(candidate).catch(() => null);
  return file && path.relative(root, file) && isWithin(root, file) ? file : null;
}

// A Windows path starting with only a separator has no recorded drive.
function absoluteInstallationPath(file) {
  return path.isAbsolute(file) && (process.platform !== 'win32' || path.parse(file).root.length > 1);
}

async function historicalInstallationRoot(root, dataDir, profiles) {
  // saveProfile records its own absolute STATE_DIR/desktop/images/backup-<sha>
  // path. A wallpaper, favorite or custom folder can point anywhere.
  const stateFolder = path.relative(root, dataDir);
  if (!['data', 'selftest-state'].includes(stateFolder.toLowerCase())) return null;
  let historicalRoot;
  const copies = new Map();
  for (const profile of Object.values(profiles)) {
    if (!list(profile?.monitors)) continue;
    for (const monitor of profile.monitors) {
      const backup = monitor?.backup;
      if (typeof backup !== 'string' || !absoluteInstallationPath(backup)) continue;
      const name = path.basename(backup);
      const digest = /^backup-([a-f0-9]{64})$/i.exec(path.parse(name).name)?.[1].toLowerCase();
      if (!digest) continue;
      const relative = path.join(stateFolder, 'desktop', 'images', name);
      const previous = path.resolve(path.dirname(backup), '..', '..', '..');
      if (path.relative(path.join(previous, relative), backup) !== '') continue;
      if (historicalRoot && path.relative(historicalRoot, previous) !== '') return null;
      historicalRoot = previous;
      copies.set(relative, digest);
    }
  }
  for (const [relative, digest] of copies) {
    const candidate = path.join(root, relative);
    const file = await fileInInstallation(root, candidate);
    if (!file || path.relative(file, candidate) !== '') continue;
    const stat = await fs.stat(file).catch(() => null);
    if (stat?.isFile() && stat.size <= MAX_ASSET_BYTES) {
      const bytes = await fs.readFile(file).catch(() => null);
      if (bytes && hash(bytes) === digest) return historicalRoot;
    }
  }
  return null;
}

function relocatedImage(root, historicalRoot, image) {
  if (!historicalRoot || !absoluteInstallationPath(image) || !isWithin(historicalRoot, image)) return null;
  return fileInInstallation(root, path.join(root, path.relative(historicalRoot, image)));
}

async function ensureImportDirectory(directory, created) {
  try {
    await fs.mkdir(directory);
    created.push(directory);
  } catch (error) {
    if (error.code === 'EEXIST' && (await fs.stat(directory)).isDirectory()) return;
    if (error.code !== 'ENOENT' || directory === path.dirname(directory)) throw error;
    await ensureImportDirectory(path.dirname(directory), created);
    await ensureImportDirectory(directory, created);
  }
}

function createBackup({ store, desktop, imageDirectory, currentProfile }) {
  let pending;
  const pinned = () => desktop.pinnedFiles?.(null) || pinnedStateFiles(store.state);
  async function portable(state, framings, legacyRoot, historicalRoot, managedImages) {
    const { favorites, history = [], desktop: { profiles = {} } = {} } = state;
    check(list(favorites) && list(history) && record(profiles));
    const issues = { missing: 0, overLimit: 0, skippedRows: [] };
    const assets = new Map(), references = new Map();
    let totalBytes = 0;
    async function collect(image, expected, managedCandidate) {
      check(typeof image === 'string' && image, 'BACKUP_IMAGE_MISSING');
      let file = managedCandidate ? await fileInInstallation(legacyRoot, managedCandidate)
        : legacyRoot ? path.resolve(legacyRoot, image) : image;
      check(file, 'BACKUP_IMAGE_MISSING');
      const reference = file;
      if (references.has(reference)) {
        const id = references.get(reference);
        check(!expected || expected === id, 'BACKUP_IMAGE_MISSING');
        return id;
      }
      let stat = await fs.stat(file).catch(() => null);
      // Portable installs can move. Recover assets beneath the selected root.
      if (!stat && legacyRoot && !managedCandidate) {
        file = await relocatedImage(legacyRoot, historicalRoot, image);
        if (file) stat = await fs.stat(file).catch(() => null);
      }
      check(stat?.isFile(), 'BACKUP_IMAGE_MISSING');
      check(stat.size <= MAX_ASSET_BYTES, 'BACKUP_TOO_LARGE');
      const bytes = await fs.readFile(file);
      check(imageExtension(bytes), 'BACKUP_IMAGE_UNSUPPORTED');
      const id = hash(bytes);
      check(!expected || expected === id, 'BACKUP_IMAGE_MISSING');
      if (!assets.has(id)) {
        check(totalBytes + bytes.length <= MAX_ASSET_BYTES, 'BACKUP_TOO_LARGE');
        totalBytes += bytes.length;
        assets.set(id, bytes.toString('base64'));
      }
      references.set(reference, id);
      return id;
    }
    function collectItemImage(image) {
      if (managedImages && typeof image === 'string' && absoluteInstallationPath(image)) {
        // Row references carry their own content proof. Use only the fixed
        // installation location, without establishing a root for other paths.
        const suffix = path.normalize(image).split(path.sep).slice(-4).join('/');
        const match = /^data\/desktop\/images\/import-([a-f0-9]{64})\.(?:png|jpe?g|bmp|webp)$/i.exec(suffix);
        if (match) return collect(image, match[1].toLowerCase(), path.join(managedImages, path.basename(image)));
      }
      return collect(image);
    }
    async function copyItems(rows, timed) {
      const items = [];
      if (rows.length > 10000) {
        check(legacyRoot, 'BACKUP_TOO_LARGE');
        issues.overLimit += rows.length - 10000;
        for (const row of rows.slice(10000)) if (row?.id) issues.skippedRows.push(row);
      }
      for (const item of rows.slice(0, 10000)) {
        const entry = favoriteFields(item);
        if (timed) {
          if (!validTime(item.at) && legacyRoot) { issues.skippedRows.push(item); continue; }
          check(validTime(item.at));
          entry.at = item.at;
        }
        try {
          if (item.localPath) {
            entry.asset = await collectItemImage(item.localPath);
            for (const key of ['fullUrl', 'thumbUrl', 'originalUrl', 'pageUrl']) {
              if (!validHttps(entry[key])) delete entry[key];
            }
          } else check(validHttps(entry.fullUrl), 'BACKUP_IMAGE_MISSING');
        } catch (e) {
          if (!legacyRoot || !['BACKUP_TOO_LARGE','BACKUP_IMAGE_MISSING','BACKUP_IMAGE_UNSUPPORTED'].includes(e.code)) throw e;
          issues[e.code === 'BACKUP_TOO_LARGE' ? 'overLimit' : 'missing']++;
          issues.skippedRows.push(item);
          continue;
        }
        items.push(entry);
      }
      return items;
    }
    const favoriteItems = await copyItems(favorites, false);
    const historyItems = await copyItems(history, true);
    const displayProfiles = [];
    for (const profile of Object.values(profiles)) {
      const layout = portableProfile(profile);
      try {
        for (const [index, monitor] of profile.monitors.entries()) {
          let asset = null;
          if (monitor.wallpaper) {
            if (!legacyRoot) asset = await collect(desktop.resolveWallpaper(monitor));
            else {
              const expected = monitor.backup && path.parse(monitor.backup).name.match(/^backup-([a-f0-9]{64})$/i)?.[1].toLowerCase();
              check(!monitor.backup || expected, 'BACKUP_IMAGE_MISSING');
              try { asset = await collect(monitor.wallpaper, expected); }
              catch (e) { if (!monitor.backup) throw e; asset = await collect(monitor.backup, expected); }
            }
          }
          layout.monitors[index].asset = asset;
        }
        displayProfiles.push(layout);
      } catch (e) {
        if (!legacyRoot) throw e;
        issues[e.code === 'BACKUP_TOO_LARGE' ? 'overLimit' : 'missing']++;
      }
    }
    const rows = new Set([...favorites, ...history].map(item => item?.id));
    const portableFrames = framingEntries(framings);
    for (const [id, frame] of portableFrames) {
      if (rows.has(id) || frame.owner) continue;
      const owner = legacyFrameOwner(id);
      if (owner) frame.owner = owner;
      else if (id.startsWith('local:') && absoluteInstallationPath(id.slice(6))) {
        // A bare local path in a JSON backup is never opened on the destination.
        // For an installation, only recover standalone files from its own tree.
        const image = id.slice(6);
        const file = legacyRoot
          ? await fileInInstallation(legacyRoot, image) || await relocatedImage(legacyRoot, historicalRoot, image)
          : await fs.realpath(image).catch(() => null);
        if (!file) continue;
        const stat = await fs.stat(file);
        if (stat.isFile() && stat.size <= MAX_ASSET_BYTES) frame.owner = { asset: hash(await fs.readFile(file)) };
      }
    }
    return { data: { format: FORMAT, version: 2, favorites: favoriteItems, history: historyItems,
      framings: portableFrames, profiles: displayProfiles, assets: Object.fromEntries(assets) }, issues };
  }

  async function exportTo(file, savedFramings = []) {
    const state = store.snapshot();
    const frames = combinedFramings(state.libraryFramings || [], savedFramings);
    check(frames.length <= 10000, 'BACKUP_TOO_LARGE');
    const { data } = await portable(state, frames);
    const contents = JSON.stringify(data);
    check(Buffer.byteLength(contents) <= MAX_BYTES, 'BACKUP_TOO_LARGE');
    await atomicWrite(file, contents);
    return { favorites: data.favorites.length, history: data.history.length, framings: frames.length, profiles: data.profiles.length };
  }

  async function legacy(directory) {
    let file = path.join(directory, 'state.json');
    try { await fs.access(file); }
    catch (e) { if (e.code !== 'ENOENT') throw e; file = path.join(directory, 'data', 'state.json'); }
    const selected = await fs.realpath(directory);
    const dataDir = await fs.realpath(path.dirname(file));
    const actualFile = await fs.realpath(file);
    check(isWithin(selected, dataDir) && isWithin(dataDir, actualFile) &&
      path.relative(path.join(await fs.realpath(store.dir), 'state.json'), actualFile) !== '');
    const state = await readJson(actualFile);
    check(record(state) && (list(state.favorites) || list(state.history)));
    const root = ['data', 'selftest-state'].includes(path.basename(dataDir).toLowerCase()) ? path.dirname(dataDir) : dataDir;
    const chromium = await legacyFramings(root, dataDir, currentProfile);
    const frames = combinedFramings(state.libraryFramings || state.framings || [], chromium);
    const historicalRoot = await historicalInstallationRoot(root, dataDir, state.desktop?.profiles || {});
    const managedImages = path.relative(path.join(root, 'data'), dataDir) === ''
      ? path.join(dataDir, 'desktop', 'images') : null;
    return portable({ ...state, favorites: state.favorites ?? [] }, frames, root, historicalRoot, managedImages);
  }

  async function prepare(backup, issues, localFramings) {
    check(record(backup) && backup.format === FORMAT && [1, 2].includes(backup.version) &&
      list(backup.favorites) && list(backup.profiles) && record(backup.assets));
    check(backup.favorites.length <= 10000 && backup.profiles.length <= 256, 'BACKUP_TOO_LARGE');
    const historyRows = backup.version === 1 ? [] : backup.history;
    check(list(historyRows));
    check(historyRows.length <= 10000, 'BACKUP_TOO_LARGE');
    const framings = framingEntries(backup.framings);
    const assets = new Map();
    const protectedPaths = Object.keys(backup.assets).length && pinned();
    let totalBytes = 0;
    for (const [id, encoded] of Object.entries(backup.assets)) {
      check(assetId(id) && typeof encoded === 'string');
      const bytes = Buffer.from(encoded, 'base64');
      totalBytes += bytes.length;
      check(totalBytes <= MAX_ASSET_BYTES, 'BACKUP_TOO_LARGE');
      const extension = imageExtension(bytes);
      check(extension && hash(bytes) === id && encoded === bytes.toString('base64'));
      let file = path.join(imageDirectory, 'import-' + id + extension);
      for (let suffix = 1; ; suffix++) {
        const stat = await fs.lstat(file).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (stat ? stat.isFile() && stat.size === bytes.length && (await fs.readFile(file)).equals(bytes)
          : !protectedPaths.has(path.resolve(file).toLowerCase())) break;
        file = path.join(imageDirectory, 'import-' + id + '-' + suffix + extension);
      }
      assets.set(id, { bytes, file });
    }
    const used = new Set(), skippedRows = issues.skippedRows || [];
    function resolveAsset(id) {
      check(assetId(id));
      check(assets.has(id), 'BACKUP_IMAGE_MISSING');
      used.add(id);
      return assets.get(id).file;
    }
    function loadItems(rows, timed) {
      return rows.flatMap(item => {
        const favorite = favoriteFields(item);
        if (timed) {
          check(validTime(item.at));
          favorite.at = item.at;
        }
        if (Object.hasOwn(item, 'asset')) {
          if (assetId(item.asset) && !assets.has(item.asset)) {
            skippedRows.push(item);
            issues.missing++;
            return [];
          }
          favorite.localPath = resolveAsset(item.asset);
          const url = 'wsp://local/' + encodeURIComponent(favorite.localPath);
          if (!validHttps(favorite.fullUrl)) favorite.fullUrl = url;
          if (!validHttps(favorite.thumbUrl)) favorite.thumbUrl = url;
        } else {
          check(validHttps(favorite.fullUrl));
          if (!validHttps(favorite.thumbUrl)) favorite.thumbUrl = favorite.fullUrl;
        }
        if (!validHttps(favorite.originalUrl)) delete favorite.originalUrl;
        if (!validHttps(favorite.pageUrl)) delete favorite.pageUrl;
        return [favorite];
      });
    }
    const favorites = loadItems(backup.favorites, false), history = loadItems(historyRows, true);
    const current = backup.profiles.length ? await desktop.read().catch(() => null) : null;
    const profiles = [];
    for (const sourceProfile of backup.profiles) {
      const profile = portableProfile(sourceProfile);
      if (sourceProfile.monitors.some(m => assetId(m.asset) && !assets.has(m.asset))) {
        issues.missing++;
        continue;
      }
      const matches = current ? matchDisplayLayout(profile.monitors, current.monitors) : null;
      profile.portable = true;
      profile.monitors.forEach((monitor, index) => {
        if (matches) monitor.id = matches[index].id;
        const asset = sourceProfile.monitors[index].asset;
        monitor.wallpaper = asset === null ? '' : resolveAsset(asset);
      });
      profiles.push({ key: topologyKey(profile.monitors), profile, unmatched: !matches });
    }
    return { favorites, history, profiles, framings, localFramings, assets, used, ...issues, skippedRows };
  }

  // Hash existing local files without blocking the UI on a disk-sized sync read.
  // Recheck the collection references after each await to include concurrent additions.
  async function merged(plan, commit) {
    const hashes = new Map([...plan.assets].map(([id, asset]) => [asset.file, id]));

    const hasLocalItems = [...plan.favorites, ...plan.history].some(i => i.localPath) ||
      plan.framings.some(([id, frame]) => (frame.owner || legacyFrameOwner(id))?.asset);
    const inspected = new Set(hashes.keys());
    for (;;) {
      const paths = new Set(hasLocalItems ? [...store.state.favorites, ...store.state.history].map(i => i.localPath).filter(Boolean) : []);
      for (const { key } of plan.profiles) {
        for (const monitor of store.state.desktop.profiles[key]?.monitors || []) {
          if (monitor.wallpaper && !monitor.backup) paths.add(monitor.wallpaper);
        }
      }
      const next = [...paths].filter(p => !inspected.has(p));
      if (!next.length) return store.mergeLibrary(plan, hashes, commit);
      for (const file of next) {
        inspected.add(file);
        try {
          const stat = await fs.stat(file);
          if (stat.isFile() && stat.size <= MAX_ASSET_BYTES) hashes.set(file, hash(await fs.readFile(file)));
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
          hashes.set(file, null);
        }
      }
    }
  }
  async function preview(file, kind = 'backup', savedFramings = []) {
    pending = null;
    const source = kind === 'legacy' ? await legacy(file) :
      { data: await readJson(file), issues: { missing: 0, overLimit: 0 } };
    const plan = await prepare(source.data, source.issues, framingEntries(savedFramings));
    const { summary } = await merged(plan, false);
    const token = randomUUID();
    pending = { token, plan };
    return { token, summary };
  }
  function cancel(token) { if (pending?.token === token) pending = null; }
  async function confirm(token) {
    check(pending && pending.token === token);
    const { plan } = pending;
    pending = null;
    const created = [];
    const directories = [];
    let result;
    try {
      if (plan.used.size) await ensureImportDirectory(imageDirectory, directories);
      const protectedPaths = plan.used.size && pinned();
      for (const id of plan.used) {
        const asset = plan.assets.get(id);
        const existing = await fs.lstat(asset.file).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (existing) {
          check(existing.isFile() && existing.size === asset.bytes.length &&
            (await fs.readFile(asset.file)).equals(asset.bytes), 'BACKUP_ASSET_CHANGED');
        } else {
          check(!protectedPaths.has(path.resolve(asset.file).toLowerCase()), 'BACKUP_ASSET_CHANGED');
          const handle = await fs.open(asset.file, 'wx');
          // From this point even a short write belongs to this import.
          created.push(asset.file);
          try { await handle.writeFile(asset.bytes); } finally { await handle.close(); }
        }
      }
      result = await merged(plan, true);
    } catch (error) {
      for (const file of created) await fs.rm(file, { force: true });
      for (const directory of directories.reverse()) {
        try { await fs.rmdir(directory); }
        catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; }
      }
      throw error;
    }
    return result;
  }
  return { exportTo, preview, cancel, confirm };
}
module.exports = { createBackup, imageExtension };
