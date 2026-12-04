'use strict';

const { resolutionTier, resolutionFloors, selectedBuckets, matchesGenre, matchesAnimeStyle, matchesTone, normalize } = require('../renderer/search');
const { discoverWallhavenTag, tagNames, isSeries, compatibleWork } = require('./wallhaven-identity');
const { within, searchStatus } = require('./fetch');
const { upstreamSize, wallhavenRequest, toneFrom } = require('./providers');

function imageUrl(value, host) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password &&
      (u.hostname === host || u.hostname.endsWith('.' + host)) ? u.href : null;
  } catch { return null; }
}

async function searchCharacter({ intent, context, access, fetchFn, signal, parent, onProgress, ratioOf, planned }) {
  const ratios = selectedBuckets(context.ratio), tiers = selectedBuckets(context.resolution);
  const floor = tiers.length ? Math.min(...tiers.map(t => resolutionFloors[t] || 0)) : 0;
  const passesSize = item => (!ratios.length || ratios.includes(item.ratio)) &&
    (!tiers.length || tiers.includes(resolutionTier(item)));
  const visible = item => passesSize(item) && matchesTone(item, context.tone);
  let revokedWallhavenTagId;
  const tasks = [];
  const buckets = [];
  const issues = [];
  const unmapped = new Set();
  let completed = 0;
  const blocked = intent.status === 'ambiguous_character' ? 'characterAmbiguous' : intent.pending ? 'characterPending' : context.animeOnly === false ? 'characterPhoto' :
    (intent.category === undefined || intent.category === 4) && !['people', 'all', 'anime'].includes(context.genre) ? 'characterEmpty' : '';
  const name = (intent.scope === 'work' ? intent.workName : intent.characterName) || intent.name;
  function snapshot() {
    const candidates = buckets.flatMap(b => b.items).filter(item => matchesTone(item, context.tone)).sort((a, b) =>
      Number(b.width >= 3840 && b.height >= 2160 && b.width > b.height) -
      Number(a.width >= 3840 && a.height >= 2160 && a.width > a.height) ||
      Math.min(b.width, b.height) - Math.min(a.width, a.height));
    const items = candidates.filter(passesSize);
    const available = tasks.length - unmapped.size;
    const allFailed = completed === tasks.length && issues.length > 0 && issues.length === available;
    return { ...planned, identity: intent, scope: intent.scope, excludedBySize: candidates.filter(i => !passesSize(i)), ok: true, items, completed, total: tasks.length, issues: [...issues],
      ...(revokedWallhavenTagId && { revokedWallhavenTagId }),
      channels: buckets.map(b => ({ name: b.label, count: b.items.filter(visible).length })),
      failed: issues.map(i => i.channel), status: searchStatus(items, issues, available),
      characterStatus: blocked || (candidates.length ? '' : allFailed ? 'characterUnavailable' :
        intent.category === 4 || intent.status === 'exact_character' ? 'characterEmpty' : 'workEmpty') };
  }
  function issue(channel, error) {
    const code = error.code || error.cause?.code;
    return { channel, code: error.name === 'TimeoutError' || /TIMEOUT|TIMEDOUT/.test(code || '') ? 'TIMEOUT' : code || 'FAILED',
      retryAt: error.retryAt };
  }
  async function read(url, options = {}, textOnly = false) {
    const r = await fetchFn(url, { ...options, redirect: 'error', signal });
    if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { code: 'HTTP_' + r.status });
    const body = await r.text();
    return textOnly ? body : JSON.parse(body);
  }
  function item(source, row, tags, fullUrl, thumbUrl, pageUrl, sourceTags = tags) {
    const width = Number(row.width), height = Number(row.height);
    if (!fullUrl || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null;
    const ratio = ratioOf(width, height);
    return { id: source + ':' + row.id, source, sourceLabel: source.toUpperCase(), title: name,
      purity: 'sfw', tags, tone: toneFrom(sourceTags), genres: ['anime', ...([0, 3].includes(intent.category) ? [] : ['people'])], medium: 'illustration', width, height, ratio,
      fullUrl, originalUrl: fullUrl, thumbUrl: thumbUrl || fullUrl, pageUrl };
  }
  const eligible = row => (context.genre === 'anime' || matchesGenre(row, context.genre)) &&
    matchesAnimeStyle(row, context.animeOnly, context.genre);
  const fold = tag => tag.toLowerCase().replace(/ou/g, 'o').replace(/uu/g, 'u');
  async function konaTag(token, category) {
    // Query both spellings. Accept only typed, uniquely equivalent site tags.
    for (const name of new Set([token, token.replace(/ou/g, 'o'), token.replace(/uu/g, 'u'), fold(token)])) {
      const list = await read('https://konachan.net/tag.json?' + new URLSearchParams({ name, limit: '100' }));
      const hits = list.filter(r => r.type != null && Number(r.type) === category && !r.ambiguous && fold(r.name) === fold(token));
      if (hits.some(r => r.name === token)) return token;
      if (hits.length === 1) return hits[0].name;
      if (hits.length > 1) return null;
    }
    return null;
  }
  async function booru(source, tokens, publish = () => {}) {
    const safe = source === 'safebooru';
    const host = safe ? 'safebooru.org' : 'konachan.net';
    if (!safe && intent.dynamic) {
      tokens = await Promise.all(tokens.map((tag, i) => konaTag(tag, i ? 3 : intent.category)));
      if (tokens.some(t => !t)) { unmapped.add(source); return []; }
      intent.konachan = tokens;
    }
    const found = new Map();
    const endpoint = safe ? 'https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1&' :
      'https://konachan.net/post.json?';
    const exactRatios = safe ? [] : ratios.filter(r => /^\d+:\d+$/.test(r));
    const phases = [...exactRatios.map(ratio => ({ ratio, min: floor })), { min: floor }];
    if (floor) phases.push({ min: 0 });
    for (const { ratio, min } of phases) {
      const tags = [tokens[0], safe ? 'rating:general' : 'rating:s'];
      if (ratio) tags.push('ratio:' + ratio);
      if (min) tags.push('width:>=' + min, 'height:>=' + min);
      for (let page = 0; page < 3; page++) {
        const params = new URLSearchParams({ tags: tags.join(' '), limit: '80' });
        params.set(safe ? 'pid' : 'page', String(safe ? page : page + 1));
        const response = await read(endpoint + params);
        const rows = Array.isArray(response) ? response : response?.post;
        if (!Array.isArray(rows)) throw new Error('Invalid post list');
        for (const row of rows) {
          if (!(safe ? ['general', 'g'] : ['s']).includes(row?.rating) || !/^\d+$/.test(row.id)) continue;
          const evidence = String(row.tags || '').split(/\s+/);
          if (!tokens.every(t => evidence.includes(t)) || evidence.some(t =>
            ['photo', 'photograph', 'cosplay', 'real_life'].includes(t) || t.endsWith('_(cosplay)'))) continue;
          const result = item(source, row, evidence, imageUrl(row.file_url, host), imageUrl(row.preview_url, host),
            safe ? 'https://safebooru.org/index.php?page=post&s=view&id=' + row.id : 'https://konachan.net/post/show/' + row.id);
          if (result && eligible(result)) found.set(result.id, result);
        }
        const values = [...found.values()];
        publish(values);
        if (values.filter(visible).length >= 12) return values;
        if (rows.length < 80) break;
      }
      if (!ratio && [...found.values()].some(visible)) break;
    }
    return [...found.values()];
  }
  async function wallhaven(publish) {
    const options = wallhavenRequest(access);
    const base = { purity: '100', categories: '010' };
    async function list(params) {
      const result = await read('https://wallhaven.cc/api/v1/search?' + new URLSearchParams({ ...base, ...params }), options);
      if (!Array.isArray(result.data)) throw new Error('Invalid Wallhaven page');
      return result;
    }
    const valid = r => r?.purity === 'sfw' && r.category === 'anime' && typeof r.id === 'string' && /^[a-z0-9]+$/.test(r.id);
    const detailFor = async row => {
      const d = Array.isArray(row.tags) ? row : (await read('https://wallhaven.cc/api/v1/w/' + row.id, options)).data;
      return valid(d) && d.id === row.id && Array.isArray(d.tags) ? d : null;
    };
    const qualifier = intent.tag?.match(/^(.+)_\((.+)\)$/);
    const work = intent.dynamic && intent.category === 4 && (intent.safebooru[1] || qualifier?.[2]);
    const workMatches = detail => !work || detail.tags.some(t => isSeries(t) &&
      tagNames(t).some(name => normalize(name) === normalize(work)));
    if (!intent.wallhavenTag) {
      const tag = await discoverWallhavenTag(intent, read, options);
      if (!tag) { unmapped.add('Wallhaven'); return []; }
      intent.wallhavenTag = tag;
    }
    const { id, name: label } = intent.wallhavenTag;
    const conflicts = tags => Array.isArray(tags) && tags.some(t => t?.id === id && !compatibleWork(t, work));
    function revoke() {
      revokedWallhavenTagId = id;
      delete intent.wallhavenTag;
      publish([]);
      return [];
    }
    const found = new Map(), seen = new Set();
    const strict = upstreamSize(context.ratio, context.resolution);
    const phases = [strict];
    if (strict.ratios) phases.push(strict.atleast ? { atleast: strict.atleast } : {});
    if (floor) phases.push({});
    let pagesRead = 0;
    for (const filters of phases) {
      for (let page = 1; pagesRead < 3; page++) {
        pagesRead++;
        const batch = await list({ q: 'id:' + id, ...filters, page });
        // Inline evidence is already available, including on duplicates and rows beyond the result cap.
        if (batch.data.some(row => conflicts(row?.tags))) return revoke();
        for (const row of batch.data.filter(valid)) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          const detail = await detailFor(row);
          if (conflicts(detail?.tags)) return revoke();
          if (!detail?.tags.some(t => t.id === id) ||
            detail.tags.some(t => ['photography', 'cosplay', 'photo'].includes(t.name?.toLowerCase()))) continue;
          if (intent.category === 3 && !detail.tags.some(t => t.id === id && isSeries(t) &&
              tagNames(t).some(n => normalize(n) === normalize(intent.tag) || normalize(n) === normalize(label)))) continue;
          if (!workMatches(detail)) continue;
          const sourceTags = detail.tags.map(t => t.name).filter(Boolean);
          const tags = ['wallhaven:id:' + id, label, ...sourceTags];
          if (work) tags.push(work); // Confirmed above by a typed series name or alias.
          const result = item('wallhaven', { id: row.id, width: detail.dimension_x, height: detail.dimension_y },
            tags, imageUrl(detail.path, 'wallhaven.cc'), imageUrl(detail.thumbs?.small, 'wallhaven.cc'), 'https://wallhaven.cc/w/' + row.id, sourceTags);
          if (result && eligible(result) && !signal.aborted) {
            found.set(result.id, result);
            publish([...found.values()]);
          }
          if ([...found.values()].filter(visible).length >= 12) return [...found.values()];
        }
        if (!(page < batch.meta?.last_page)) break;
      }
      if (!filters.ratios && [...found.values()].some(visible)) break;
    }
    return [...found.values()];
  }
  if (!blocked) {
    for (const source of ['safebooru', 'konachan']) {
      const tokens = intent.dynamic ? intent.safebooru : intent[source];
      if (tokens) tasks.push([source, publish => booru(source, tokens, publish)]);
    }
    if ((intent.wallhavenTag || intent.dynamic) && access.mask[0] === '1') tasks.push(['Wallhaven', wallhaven]);
  }
  if (!tasks.length && !signal.aborted) onProgress?.(snapshot());
  await Promise.all(tasks.map(async ([label, run]) => {
    const bucket = { label, items: [] };
    buckets.push(bucket);
    const publish = items => {
      if (signal.aborted) return;
      bucket.items = items;
      onProgress?.(snapshot());
    };
    try { bucket.items = await within(run(publish), signal); }
    catch (e) { issues.push(issue(label, e)); }
    completed++;
    if (!signal.aborted) onProgress?.(snapshot());
  }));
  parent?.throwIfAborted();
  return snapshot();
}
module.exports = { searchCharacter };
