'use strict';
// Local-only persistence. No collection, history or credential ever leaves this machine.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { cleanState, salvage } = require('./state-recovery');
const { normalizeGenre } = require('../renderer/search');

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
    const summary = { added: 0, duplicate: 0, conflict: 0, missing: plan.missing, overLimit: plan.overLimit };
    const incomingAssets = new Map([...plan.favorites, ...plan.history].filter(i => i.source === 'local' && i.localPath)
      .map(i => [i.id, hashes.get(i.localPath)]));
    function identity(item) {
      if (item.source === 'local' && item.localPath) {
        const digest = hashes.get(item.localPath);
        const asset = digest === null ? incomingAssets.get(item.id) : digest;
        if (asset) return 'asset:' + asset;
      }
      return JSON.stringify([item.source, item.sourceId || item.id]);
    }
    const byKey = new Map(), ids = new Map(), remap = new Map();
    for (const item of [...current.favorites, ...current.history]) {
      const key = identity(item);
      if (!byKey.has(key)) byKey.set(key, item.id);
      ids.set(item.id, key);
    }
    function resolve(item) {
      const key = identity(item);
      let id = byKey.get(key);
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
      if (!remap.has(item.id)) remap.set(item.id, id);
      return id !== item.id && item.source !== 'local'
        ? { ...item, id, sourceId: item.sourceId || item.id } : { ...item, id };
    }
    function merge(existing, incoming, history) {
      const rows = new Map(existing.map(i => [identity(i), i]));
      for (const original of incoming) {
        const item = resolve(original), key = identity(original), local = rows.get(key);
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
          rows.set(key, kept);
        } else {
          rows.set(key, item);
          summary.added++;
        }
      }
      return [...rows.values()];
    }
    const allFavorites = merge(current.favorites, plan.favorites, false);
    const favorites = allFavorites.slice(0, Math.max(10000, current.favorites.length));
    summary.overLimit += allFavorites.length - favorites.length;
    const history = merge(current.history, plan.history, true).sort((a, b) => (b.at || 0) - (a.at || 0));
    const historyLimit = Math.max(60, current.history.length);
    summary.overLimit += Math.max(0, history.length - historyLimit);
    const frames = new Map(current.libraryFramings || []);
    const localFrames = new Map(plan.localFramings);
    for (const [sourceId, frame] of plan.framings) {
      const id = remap.get(sourceId) || sourceId;
      const local = localFrames.get(id) || frames.get(id);
      if (!local) frames.set(id, frame);
      else if (['x', 'y', 'zoom'].some(k => frame[k] !== local[k])) summary.conflict++;
    }
    const libraryFramings = [...frames];
    if (commit) this.update({ favorites, history: history.slice(0, historyLimit), libraryFramings,
      desktop: { ...current.desktop, profiles: { ...plan.profiles, ...current.desktop.profiles } } });
    return { favorites, history: history.slice(0, historyLimit), framings: libraryFramings, summary };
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
    const favorites = i >= 0 ? this.state.favorites.filter((_, index) => index !== i) : [pick(item), ...this.state.favorites];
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
    const history = [Object.assign({ at: Date.now() }, pick(item))]
      .concat(this.state.history.filter(h => h.id !== item.id)).slice(0, 60);
    this.update({ history, settings: { ...this.state.settings, ...settings, lastWallpaper: item.id } });
    return this.state.history;
  }
}

function pick(i) {
  return {
    id: i.id, source: i.source, ...(i.sourceId ? { sourceId: i.sourceId } : {}), purity: i.purity, title: i.title, author: i.author,
    sourceLabel: i.sourceLabel, description: i.description, license: i.license, tone: i.tone,
    tags: i.tags, tagsCn: i.tagsCn, genres: i.genres, medium: i.medium, date: i.date, stats: i.stats,
    thumbUrl: i.thumbUrl, fullUrl: i.fullUrl, originalUrl: i.originalUrl, localPath: i.localPath,
    pageUrl: i.pageUrl, width: i.width, height: i.height, ratio: i.ratio,
    sizeFromThumb: i.sizeFromThumb, ext: i.ext
  };
}

module.exports = { Store, pick };
