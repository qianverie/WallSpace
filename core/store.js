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

  mergeLibrary(favorites, profiles) {
    const previous = this.state;
    const merged = new Map(previous.favorites.map(item => [item.id, item]));
    for (const item of favorites) {
      const existing = merged.get(item.id);
      if (!existing) merged.set(item.id, item);
      else if (item.localPath && existing.localPath && !fs.existsSync(existing.localPath)) {
        merged.set(item.id, { ...item, ...(existing.customName ? { customName: existing.customName } : {}) });
      }
    }
    this.state = {
      ...previous, favorites: [...merged.values()],
      desktop: { ...previous.desktop, profiles: { ...profiles, ...previous.desktop.profiles } }
    };
    try { this.save(); }
    catch (error) { this.state = previous; throw error; }
    return this.state.favorites;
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
    id: i.id, source: i.source, purity: i.purity, title: i.title, author: i.author,
    sourceLabel: i.sourceLabel, description: i.description, license: i.license, tone: i.tone,
    tags: i.tags, tagsCn: i.tagsCn, genres: i.genres, medium: i.medium, date: i.date, stats: i.stats,
    thumbUrl: i.thumbUrl, fullUrl: i.fullUrl, originalUrl: i.originalUrl, localPath: i.localPath,
    pageUrl: i.pageUrl, width: i.width, height: i.height, ratio: i.ratio,
    ...(keepEvidence && i.source === 'wallhaven' && i.evidence && { evidence: i.evidence }),
    sizeFromThumb: i.sizeFromThumb, ext: i.ext
  };
}

module.exports = { Store, pick };
