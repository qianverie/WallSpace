'use strict';
// Local-only persistence. No collection, history or credential ever leaves this machine.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { cleanState, salvage } = require('./state-recovery');
const { normalizeGenre } = require('../renderer/search');
const { frameOwnerKey, legacyFrameOwner } = require('../renderer/framing');

const DEFAULTS = {
  favorites: [],
  history: [],
  libraryFramings: [],
  settings: {
    style: 'fill',
    wallhavenPurity: '100',
    genre: 'all',
    animeOnly: false,
    sort: 'relevance',
    tone: 'any',
    ratio: 'any',
    query: '',
    lastWallpaper: null,
    autoStart: false
  },
  credentials: {
    unsplash: '', pexels: '', wallhaven: '', proxy: '',
    aiProvider: 'openai', aiBaseUrl: '', aiApiKey: '', aiModel: '',
    serperKey: '', braveKey: ''
  },
  desktop: { undo: null, profiles: {} },
  motionLibrary: [],
  customFolders: []
};

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    fs.mkdirSync(dir, { recursive: true });
    this.state = this._load();
  }

  _load() {
    let raw;
    try { raw = fs.readFileSync(this.file); }
    catch (error) {
      if (error.code === 'ENOENT') return structuredClone(DEFAULTS);
      throw error;
    }
    const source = raw.toString('utf8').replace(/^\uFEFF/, '');
    let parsed, malformed = false;
    try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
    catch { malformed = true; parsed = salvage(source); }
    const { state, damaged } = cleanState(parsed, DEFAULTS);
    if (malformed || damaged) {
      this.original = raw;
      try { this.backupOriginal(); }
      catch { /* Keep recovered data readable; every save retries backup first. */ }
    }
    if (state.settings.genre === 'anime') {
      state.settings.genre = 'all';
      state.settings.animeOnly = true;
    }
    state.settings.genre = normalizeGenre(state.settings.genre);
    return state;
  }

  backupOriginal() {
    if (!this.original) return;
    const backup = this.file + '.corrupt-' + randomUUID() + '.bak';
    const temp = backup + '.tmp';
    try {
      fs.writeFileSync(temp, this.original, { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temp, backup);
      this.original = null;
    } finally { fs.rmSync(temp, { force: true }); }
  }

  save() {
    this.backupOriginal();
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(tmp, this.file);
    } finally { fs.rmSync(tmp, { force: true }); }
  }

  update(patch) {
    const previous = this.state;
    this.state = { ...previous, ...patch };
    try { this.save(); }
    catch (error) { this.state = previous; throw error; }
  }

  snapshot() { return structuredClone(this.state); }

  setSettings(patch) {
    const settings = { ...this.state.settings, ...patch };
    settings.genre = normalizeGenre(settings.genre);
    this.update({ settings });
    return this.state.settings;
  }

  setCredentials(patch) {
    this.update({ credentials: { ...this.state.credentials, ...patch } });
    return { ok: true };
  }

  setWallhaven(mask, key) {
    const previous = this.state;
    this.state = {
      ...previous,
      settings: { ...previous.settings, wallhavenPurity: mask },
      credentials: { ...previous.credentials, wallhaven: key || previous.credentials.wallhaven }
    };
    try { this.save(); }
    catch (error) { this.state = previous; throw error; }
  }

  setFolders(list) {
    this.update({ customFolders: Array.isArray(list) ? list : [] });
  }

  setDesktop(patch) {
    const previous = this.state.desktop;
    this.state.desktop = { ...previous, ...patch };
    try { this.save(); }
    catch (error) { this.state.desktop = previous; throw error; }
  }

  // Rebase a prepared import on the live collections. This method is synchronous
  // through update(), so a toggle or wallpaper receipt cannot be lost at commit.
  mergeLibrary(plan, hashes, commit = false) {
    const current = this.state;
    const summary = { added: 0, duplicate: 0, conflict: 0, missing: plan.missing, overLimit: plan.overLimit, unidentified: 0 };
    function identity(item) {
      if (item.source === 'local' && item.localPath) {
        const digest = hashes.get(item.localPath);
        const asset = digest === null ? legacyFrameOwner(item.id)?.asset : digest;
        if (asset) return 'asset:' + asset;
      }
      return JSON.stringify([item.source, item.sourceId || item.id]);
    }
    const byKey = new Map(), ids = new Map();
    for (const item of [...current.favorites, ...current.history]) {
      const key = identity(item);
      if (!byKey.has(key)) byKey.set(key, item.id);
      ids.set(item.id, key);
    }
    for (const [id, frame] of [...current.libraryFramings, ...plan.localFramings]) {
      const key = frameOwnerKey(frame.owner || legacyFrameOwner(id));
      if (!ids.has(id)) ids.set(id, key);
      if (key && ids.get(id) === key && !byKey.has(key)) byKey.set(key, id);
    }
    function resolve(item) {
      const key = identity(item);
      let id = ids.get(item.id) === key ? item.id : byKey.get(key);
      if (!id) {
        id = item.id;
        if (ids.has(id) && ids.get(id) !== key) {
          summary.conflict++;
          id = item.localPath ? 'local:' + hashes.get(item.localPath) : item.source + ':' + id;
          while (ids.has(id) && ids.get(id) !== key) id += '~';
        }
        ids.set(id, key);
        byKey.set(key, id);
      }
      return id !== item.id && item.source !== 'local'
        ? { ...item, id, sourceId: item.sourceId || item.id } : { ...item, id };
    }
    function merge(existing, incoming, history, mappings) {
      const rows = existing.slice();
      const first = new Map(), byId = new Map();
      for (const [index, row] of rows.entries()) {
        const key = identity(row);
        if (!first.has(key)) first.set(key, index);
        byId.set(row.id, index);
      }
      for (const original of incoming) {
        const item = resolve(original), key = identity(original);
        const index = byId.get(item.id) ?? first.get(key);
        const local = rows[index];
        mappings.push([original, local?.id ?? item.id]);
        if (local) {
          summary.duplicate++;
          if (item.customName && local.customName && item.customName !== local.customName) summary.conflict++;
          let kept = local;
          if (item.localPath && hashes.get(local.localPath) === null) {
            kept = { ...local, localPath: item.localPath, fullUrl: item.fullUrl, thumbUrl: item.thumbUrl };
          }
          if (history && (!Number.isSafeInteger(local.at) || local.at < 0 || local.at > 8640000000000000 || item.at > local.at)) {
            kept = { ...kept, at: item.at };
          }
          rows[index] = kept;
        } else {
          first.set(key, rows.length);
          byId.set(item.id, rows.length);
          rows.push(item);
        }
      }
      return rows;
    }
    const favoriteMappings = [], historyMappings = [];
    const allFavorites = merge(current.favorites, plan.favorites, false, favoriteMappings);
    const favorites = allFavorites.slice(0, Math.max(10000, current.favorites.length));
    summary.overLimit += allFavorites.length - favorites.length;
    const history = merge(current.history, plan.history, true, historyMappings).sort((a, b) => (b.at || 0) - (a.at || 0));
    const historyLimit = Math.max(60, current.history.length);
    summary.overLimit += Math.max(0, history.length - historyLimit);
    const retainedHistory = history.slice(0, historyLimit);
    const remap = new Map(), sourceOwners = new Map();
    function recordSource(original, id) {
      const owner = original.source === 'local' ? { asset: original.asset || hashes.get(original.localPath) }
        : { source: original.source, sourceId: original.sourceId || original.id };
      const owners = remap.get(original.id) || new Map();
      const key = frameOwnerKey(owner);
      const match = { owner, id };
      if (!owners.get(key)?.id) owners.set(key, match);
      if (key && !sourceOwners.get(key)?.id) sourceOwners.set(key, match);
      remap.set(original.id, owners);
    }
    for (const skipped of plan.skippedRows) recordSource(skipped, null);
    function recordRetained(rows, mappings, previous) {
      const retainedIds = new Set(rows.map(item => item.id));
      const existingIds = new Set(previous.map(item => item.id));
      for (const id of retainedIds) if (!existingIds.has(id)) summary.added++;
      for (const [original, id] of mappings) {
        recordSource(original, retainedIds.has(id) ? id : null);
      }
    }
    recordRetained(favorites, favoriteMappings, current.favorites);
    recordRetained(retainedHistory, historyMappings, current.history);
    const savedFavorites = new Set(current.favorites);
    const savedHistory = new Set(current.history);
    const count = { favorites: favorites.filter(i => !savedFavorites.has(i)).length,
      history: retainedHistory.filter(i => !savedHistory.has(i)).length, framings: 0, profiles: 0 };
    const frames = new Map(current.libraryFramings || []);
    const localFrames = new Map(plan.localFramings);
    const retained = new Map([...favorites, ...retainedHistory].map(item => [identity(item), item.id]));
    for (const [id, frame] of [...frames, ...localFrames]) {
      const key = frameOwnerKey(frame.owner || legacyFrameOwner(id));
      if (key && ids.get(id) === key && !retained.has(key)) retained.set(key, id);
    }
    let eligible = 0;
    for (const [sourceId, frame] of plan.framings) {
      const owners = remap.get(sourceId);
      let owner = frame.owner || (!owners && legacyFrameOwner(sourceId)), id;
      const key = frameOwnerKey(owner);
      const match = owner ? owners?.get(key) || sourceOwners.get(key)
        : owners?.size === 1 && owners.values().next().value;
      if (match || (owners && (!owner || owners.has(null)))) {
        if (!match) {
          if ([...owners.values()].every(row => row.id)) summary.unidentified++;
          continue;
        }
        if (!match.id) continue;
        if (!frameOwnerKey(match.owner)) { summary.unidentified++; continue; }
        ({ owner, id } = match);
      } else {
        if (!key) { summary.unidentified++; continue; }
        id = retained.get(key) || (owner.asset ? 'local:' + owner.asset : owner.sourceId);
        if (ids.has(id) && ids.get(id) !== key) {
          summary.conflict++;
          id = owner.asset ? 'local:' + owner.asset : owner.source + ':' + owner.sourceId;
          while (ids.has(id) && ids.get(id) !== key) id += '~';
        }
      }
      if (++eligible > 10000) { summary.overLimit++; continue; }
      const resolvedKey = frameOwnerKey(owner);
      ids.set(id, resolvedKey);
      retained.set(resolvedKey, id);
      const local = localFrames.get(id) || frames.get(id);
      if (!local) {
        if (frames.size >= 10000) { summary.overLimit++; continue; }
        frames.set(id, { ...frame, owner });
        count.framings++;
        if (!match) summary.added++;
      } else if (['x', 'y', 'zoom'].some(k => frame[k] !== local[k])) summary.conflict++;
      else if (!match) summary.duplicate++;
    }
    const libraryFramings = [...frames];
    const profiles = { ...current.desktop.profiles };
    let unmatched = 0;
    function wallpaperIdentity(m) {
      return (m.backup && path.parse(m.backup).name.match(/^backup-([0-9a-f]{64})$/)?.[1]) ||
        hashes.get(m.wallpaper) || m.wallpaper || '';
    }
    for (const entry of plan.profiles) {
      const { key, profile } = entry, local = profiles[key];
      if (local) {
        const same = local.color === profile.color && local.position === profile.position &&
          profile.monitors.every(m => local.monitors.some(n => n.id.toLowerCase() === m.id.toLowerCase() &&
            wallpaperIdentity(m) === wallpaperIdentity(n)));
        summary[same ? 'duplicate' : 'conflict']++;
      } else {
        profiles[key] = profile;
        count.profiles++;
        summary.added++;
        if (entry.unmatched) unmatched++;
      }
    }
    if (commit) this.update({ favorites, history: retainedHistory, libraryFramings,
      desktop: { ...current.desktop, profiles } });
    return { favorites, history: retainedHistory, framings: libraryFramings, summary, count, unmatched };
  }

  setMotionLibrary(files) {
    const previous = this.state.motionLibrary;
    this.state.motionLibrary = files;
    try { this.save(); }
    catch (error) { this.state.motionLibrary = previous; throw error; }
  }

  isFavorite(id) { return this.state.favorites.some(f => f.id === id); }

  toggleFavorite(item) {
    const i = this.state.favorites.findIndex(f => f.id === item.id);
    const favorites = i >= 0 ? this.state.favorites.filter((_, index) => index !== i) : [pick(item, true), ...this.state.favorites];
    this.update({ favorites });
    return { favorited: i < 0, favorites: this.state.favorites };
  }

  renameFavorite(id, name) {
    const index = this.state.favorites.findIndex(item => item.id === id);
    if (index < 0) return { ok: false, code: 'NOT_FAVORITE' };
    if (typeof name !== 'string') return { ok: false, code: 'INVALID_NAME' };
    const customName = name.trim();
    if (customName.length > 60 || (customName && !/[\p{L}\p{N}]/u.test(customName)) || /[\r\n]/.test(customName)) {
      return { ok: false, code: 'INVALID_NAME' };
    }
    const previous = this.state.favorites;
    const renamed = { ...previous[index] };
    if (customName && customName !== renamed.title) renamed.customName = customName;
    else delete renamed.customName;
    this.state.favorites = previous.map((item, i) => i === index ? renamed : item);
    try { this.save(); }
    catch (error) { this.state.favorites = previous; throw error; }
    return { ok: true, favorites: this.state.favorites };
  }

  favorites() { return this.state.favorites; }

  pushHistory(item, settings = {}) {
    const history = [Object.assign({ at: Date.now() }, pick(item, true))]
      .concat(this.state.history.filter(h => h.id !== item.id)).slice(0, 60);
    this.update({ history, settings: { ...this.state.settings, ...settings, lastWallpaper: item.id } });
    return this.state.history;
  }
}

// Portable backups use the base fields. Only the local library retains access-scoped evidence.
function pick(i, keepEvidence = false) {
  return {
    id: i.id, source: i.source, ...(i.sourceId ? { sourceId: i.sourceId } : {}), purity: i.purity, title: i.title, author: i.author,
    sourceLabel: i.sourceLabel, description: i.description, license: i.license, tone: i.tone,
    tags: i.tags, tagsCn: i.tagsCn, genres: i.genres, medium: i.medium, date: i.date, stats: i.stats,
    thumbUrl: i.thumbUrl, fullUrl: i.fullUrl, originalUrl: i.originalUrl, localPath: i.localPath,
    pageUrl: i.pageUrl, width: i.width, height: i.height, ratio: i.ratio,
    ...(keepEvidence && i.source === 'wallhaven' && i.evidence && { evidence: i.evidence }),
    sizeFromThumb: i.sizeFromThumb, ext: i.ext
  };
}

module.exports = { Store, pick };
