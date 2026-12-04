'use strict';

const { genreIds } = require('../renderer/search');

const record = value => value != null && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string';
const identifier = value => string(value) && Boolean(value.trim());
const size = m => record(m) && Number.isSafeInteger(m.width) && m.width > 0 &&
  Number.isSafeInteger(m.height) && m.height > 0;
const rect = m => size(m) && Number.isSafeInteger(m.x) && Number.isSafeInteger(m.y);

const choices = {
  style: ['center', 'tile', 'stretch', 'fit', 'fill', 'span'],
  windowMode: ['window', 'immersive'], language: ['zh', 'en', 'ja'], scope: ['all', 'saved', 'history'],
  sort: ['relevance', 'popular', 'newest'], tone: ['any', 'warm', 'cool', 'green', 'mono', 'neutral'],
  ratio: ['any', '16:9', '16:10', '4:3', '1:1', 'ultrawide', 'portrait'],
  resolution: ['any', 'sd', 'hd', 'fhd', 'qhd', 'uhd', 'unknown'],
  genre: [...genreIds, 'anime', 'characters'] // Legacy values are migrated after recovery.
};

function snapshot(value) {
  if (!record(value) || !Number.isInteger(value.position) || value.position < 0 || value.position > 5 ||
      !Number.isInteger(value.color) || !Array.isArray(value.monitors) || !value.monitors.length) return false;
  const seen = new Set();
  return value.monitors.every(m => {
    if (!rect(m) || !identifier(m.id) || !string(m.wallpaper) || (m.backup != null && !string(m.backup))) return false;
    const key = m.id.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Split a damaged container only at its direct children. Quoted strings,
// including escaped quotes and delimiters, are skipped as a unit.
function* children(source) {
  let start = 1, depth = 0, quoted = false;
  for (let i = 1; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      if (!depth) { yield source.slice(start, i); return; }
      depth--;
    } else if (c === ',' && !depth) {
      yield source.slice(start, i);
      start = i + 1;
    }
  }
  yield source.slice(start);
}

function salvage(source) {
  const result = Object.create(null);
  source = source.trimStart();
  if (!source.startsWith('{')) return result;
  for (const field of children(source)) {
    const match = /^\s*"(\w+)"\s*:\s*/.exec(field);
    if (!match) continue;
    const key = match[1], raw = field.slice(match[0].length);
    try { result[key] = JSON.parse(raw); }
    catch {
      if (['history', 'favorites'].includes(key) && raw.startsWith('[')) {
        result[key] = [];
        for (const entry of children(raw)) {
          try { result[key].push(JSON.parse(entry)); } catch { /* incomplete or damaged entry */ }
        }
      } else if (['settings', 'credentials'].includes(key) && raw.startsWith('{')) {
        result[key] = salvage(raw);
      }
    }
  }
  return result;
}

function cleanState(parsed, defaults) {
  let damaged = !record(parsed);
  const state = { ...(record(parsed) ? parsed : {}), ...structuredClone(defaults) };
  function accept(test) { if (!test) damaged = true; return test; }
  function fields(input, output, valid) {
    if (input === undefined || !accept(record(input))) return;
    for (const [key, value] of Object.entries(input)) {
      if (accept(key !== '__proto__' && valid(key, value))) output[key] = value;
    }
  }
  function list(input, clean) {
    if (input === undefined || !accept(Array.isArray(input))) return [];
    return input.flatMap(value => clean(value) ?? []);
  }
  const textFields = new Set(['source', 'sourceLabel', 'title', 'author', 'description', 'license', 'tone', 'medium',
    'date', 'fullUrl', 'originalUrl', 'thumbUrl', 'pageUrl', 'localPath', 'ratio', 'ext', 'customName']);
  function cleanItem(item) {
    if (!accept(record(item) && identifier(item.id))) return;
    const out = {};
    fields(item, out, (key, v) => {
      if (['tags', 'tagsCn', 'genres'].includes(key)) return v == null || (Array.isArray(v) && v.every(string));
      if (key === 'stats') return v == null || (record(v) && Object.values(v).every(Number.isFinite));
      if (['width', 'height', 'at'].includes(key)) return v == null || Number.isFinite(v);
      if (key === 'sizeFromThumb') return typeof v === 'boolean';
      if (key === 'purity') return v == null || ['sfw', 'sketchy', 'nsfw'].includes(v);
      if (key === 'ext') return v == null || (string(v) && /^\.[a-z0-9]{1,8}$/i.test(v));
      return !textFields.has(key) || v == null || string(v);
    });
    return out;
  }
  state.favorites = list(parsed?.favorites, cleanItem);
  state.history = list(parsed?.history, cleanItem);
  state.libraryFramings = list(parsed?.libraryFramings, entry => {
    if (!accept(Array.isArray(entry) && entry.length === 2 && identifier(entry[0]))) return;
    const frame = entry[1];
    if (accept(record(frame) && [frame.zoom, frame.x, frame.y].every(Number.isFinite) &&
        frame.zoom >= 0.25 && frame.zoom <= 5 && Math.abs(frame.x) <= 100 && Math.abs(frame.y) <= 100)) return [entry];
  });
  for (const k of ['motionLibrary', 'customFolders']) state[k] = list(parsed?.[k], v => accept(identifier(v)) ? v : null);
  fields(parsed?.credentials, state.credentials, (_k, v) => string(v));
  fields(parsed?.settings, state.settings, (k, v) => {
    if (k === 'windowBounds') return size(v) && ((v.x == null && v.y == null) || rect(v));
    if (k === 'autoStart' || k === 'lockScreenSync' || k === 'animeOnly') return typeof v === 'boolean';
    if (k === 'wallhavenPurity') return string(v) && /^[01]{3}$/.test(v);
    if (['lastWallpaper', 'lastWallpaperPath', 'lastLockWallpaperPath'].includes(k)) return v === null || string(v);
    if ((k === 'ratio' || k === 'resolution') && Array.isArray(v)) {
      return v.length >= 2 && v.length < choices[k].length && !v.includes('any') &&
        new Set(v).size === v.length && v.every(value => choices[k].includes(value));
    }
    if (Object.hasOwn(choices, k)) return choices[k].includes(v);
    if (Object.hasOwn(defaults.settings, k) || k === 'pendingFeedback') return string(v);
    return true;
  });
  if (parsed?.desktop !== undefined && accept(record(parsed.desktop))) {
    fields(parsed.desktop.profiles, state.desktop.profiles, (_k, v) => snapshot(v));
    const undo = parsed.desktop.undo;
    if (undo != null && accept(snapshot(undo.before) && snapshot(undo.after) && Array.isArray(undo.ids) &&
        undo.ids.every(id => undo.before.monitors.some(m => m.id === id) && undo.after.monitors.some(m => m.id === id)))) {
      state.desktop.undo = undo;
    }
  }
  return { state, damaged };
}

module.exports = { salvage, cleanState };
