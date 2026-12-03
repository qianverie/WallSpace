'use strict';

const { resolutionTier, resolutionFloors, selectedBuckets, matchesGenre, matchesAnimeStyle, normalize } = require('../renderer/search');
const { within, searchStatus } = require('./fetch');
const { upstreamSize, wallhavenFields, wallhavenRequest, wallhavenScope } = require('./providers');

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
  const tasks = [];
  const buckets = [];
  const issues = [];
  let completed = 0, resolved = Boolean(intent.id);
  const blocked = intent.pending ? 'characterPending' : context.animeOnly === false ? 'characterPhoto' :
    (intent.category === undefined || intent.category === 4) && !['people', 'all', 'anime'].includes(context.genre) ? 'characterEmpty' : '';
  const name = intent.name;
  function snapshot() {
    const candidates = buckets.flatMap(b => b.items).sort((a, b) =>
      Number(b.width >= 3840 && b.height >= 2160 && b.width > b.height) -
      Number(a.width >= 3840 && a.height >= 2160 && a.width > a.height) ||
      Math.min(b.width, b.height) - Math.min(a.width, a.height));
    const items = candidates.filter(passesSize);
    return { ...planned, identity: intent, excludedBySize: candidates.filter(i => !passesSize(i)), ok: true, items, completed, total: tasks.length, issues: [...issues],
      channels: buckets.map(b => ({ name: b.label, count: b.items.filter(passesSize).length })),
      failed: issues.map(i => i.channel), status: searchStatus(items, issues, tasks.length),
      characterStatus: blocked || (candidates.length ? '' : issues.length ? 'characterUnavailable' : resolved ? 'characterEmpty' : 'characterPending') };
  }
  function issue(channel, error) {
    const code = error.code || error.cause?.code;
    return { channel, code: error.name === 'TimeoutError' || /TIMEOUT|TIMEDOUT/.test(code || '') ? 'TIMEOUT' : code || 'FAILED',
      retryAt: error.retryAt };
  }
  async function read(url, options = {}, xml = false) {
    const r = await fetchFn(url, { ...options, redirect: 'error', signal });
    if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { code: 'HTTP_' + r.status });
    const body = await r.text();
    return xml ? body : JSON.parse(body);
  }
  function item(source, row, tags, fullUrl, thumbUrl, pageUrl) {
    const width = Number(row.width), height = Number(row.height);
    if (!fullUrl || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null;
    const ratio = ratioOf(width, height);
    return { id: source + ':' + row.id, source, sourceLabel: source.toUpperCase(), title: name,
      purity: 'sfw', tags, genres: ['anime', ...([0, 3].includes(intent.category) ? [] : ['people'])], medium: 'illustration', width, height, ratio,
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
      if (tokens.some(t => !t)) return [];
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
        if (values.filter(passesSize).length >= 12) return values;
        if (rows.length < 80) break;
      }
      if (!ratio && [...found.values()].some(passesSize)) break;
    }
    return [...found.values()];
  }
  async function wallhaven(publish) {
    const options = wallhavenRequest(access);
    const scope = wallhavenScope(access);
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
    const work = intent.dynamic && (intent.safebooru[1] || qualifier?.[2]);
    const isSeries = t => /^(?:series|(?:anime|game|manga) series|franchises?)$/.test(normalize(t.category));
    const workMatches = detail => !work || detail.tags.some(t => isSeries(t) && normalize(t.name) === normalize(work));
    if (!intent.wallhavenTag) {
      const signature = name => {
        const words = fold(normalize(name)).split(' ');
        return (intent.category === 4 ? words.sort() : words).join(' ');
      };
      const expected = signature(qualifier?.[1] || intent.tag);
      const isCharacter = t => /^(?:(?:anime|game|fictional) )?characters?$/.test(normalize(t.category));
      const typed = t => intent.category === 4 ? isCharacter(t) : intent.category === 3 ? isSeries(t) :
        Boolean(t.category) && !isSeries(t) && !isCharacter(t) && normalize(t.category) !== 'artists';
      const query = intent.tag.replace(/[_()]/g, ' ').replace(/\s+/g, ' ').trim();
      const result = await list({ q: query });
      const candidates = new Map();
      // A truncated list cannot establish a unique ID. Keep broad discovery
      // bounded and let the independently verified sources supply those hits.
      const lastPage = result.meta?.last_page || 1;
      if (lastPage > 3) return [];
      const rows = result.data.filter(valid);
      for (let page = 2; page <= lastPage; page++) {
        const next = await list({ q: query, page });
        if (next.meta?.last_page > lastPage) return [];
        rows.push(...next.data.filter(valid));
      }
      for (let start = 0; start < rows.length; start += 4) {
        const details = await Promise.all(rows.slice(start, start + 4).map(detailFor));
        for (const detail of details) {
          if (!detail || !workMatches(detail)) continue;
          for (const t of detail.tags) {
            if (typed(t) && Number.isSafeInteger(t.id) &&
                (signature(t.name) === expected || qualifier && signature(t.name) === signature(intent.tag))) {
              candidates.set(t.id, { id: t.id, name: t.name });
            }
          }
        }
      }
      if (candidates.size !== 1) return [];
      intent.wallhavenTag = candidates.values().next().value;
    }
    const { id, name: label } = intent.wallhavenTag;
    const found = new Map(), seen = new Set();
    const strict = upstreamSize(context.ratio, context.resolution);
    const phases = [strict];
    if (strict.ratios) phases.push(strict.atleast ? { atleast: strict.atleast } : {});
    if (floor) phases.push({});
    for (const filters of phases) {
      for (let page = 1; page <= 3; page++) {
        const batch = await list({ q: 'id:' + id, ...filters, page });
        for (const row of batch.data.filter(valid)) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          const detail = await detailFor(row);
          if (!detail?.tags.some(t => t.id === id) ||
            detail.tags.some(t => ['photography', 'cosplay', 'photo'].includes(t.name?.toLowerCase()))) continue;
          if (!workMatches(detail)) continue;
          const tags = ['wallhaven:id:' + id, label, ...detail.tags.map(t => t.name).filter(Boolean)];
          const result = item('wallhaven', { id: row.id, width: detail.dimension_x, height: detail.dimension_y },
            tags, imageUrl(detail.path, 'wallhaven.cc'), imageUrl(detail.thumbs?.small, 'wallhaven.cc'), 'https://wallhaven.cc/w/' + row.id);
          if (result && eligible(result) && !signal.aborted) {
            result.evidence = { ...wallhavenFields(detail, detail === row ? 'wallhaven-list' : 'wallhaven-detail'), scope };
            found.set(result.id, result);
            publish([...found.values()]);
          }
          if ([...found.values()].filter(passesSize).length >= 12) return [...found.values()];
        }
        if (!(page < batch.meta?.last_page)) break;
      }
      if (!filters.ratios && [...found.values()].some(passesSize)) break;
    }
    return [...found.values()];
  }
  if (!blocked) {
    for (const source of ['safebooru', 'konachan']) {
      const tokens = intent.dynamic ? intent.safebooru : intent[source];
      if (tokens) tasks.push([source, publish => booru(source, tokens, publish)]);
    }
    if ((intent.wallhavenTag || intent.dynamic) && access.mask[0] === '1') tasks.push(['Wallhaven', wallhaven]);
    // Unlisted model candidates need literal user identity and typed site tags
    // for BOTH the character and copyright before any post lookup.
    if (!intent.id && intent.series) tasks.push(['safebooru', async () => {
      const slug = s => s.trim().toLowerCase().replace(/\s+/g, '_');
      const proposed = planned?.plan?.candidateTags || [];
      const [candidate, copyright] = proposed;
      const names = [intent.name, ...(intent.names || [])].map(normalize);
      const works = [intent.series, ...(intent.aliases || [])].map(normalize);
      const work = copyright && works.includes(normalize(copyright)) ? copyright : slug(intent.series);
      const qualified = candidate?.match(/^([^()]+)_\(([^()]+)\)$/u);
      if (qualified && !works.includes(normalize(qualified[2]))) return [];
      const tag = candidate && names.includes(normalize(qualified?.[1] || candidate)) ? candidate : slug(intent.name);
      if (![tag, work].every(s => /^[\p{L}\p{N}_:!()-]{2,80}$/u.test(s))) return [];
      const suggestions = await read('https://safebooru.org/autocomplete.php?q=' + encodeURIComponent(tag));
      if (!Array.isArray(suggestions) || !suggestions.some(row => row.value === tag || row.value === tag + '_(' + work + ')')) return [];
      const exact = suggestions.some(row => row.value === tag + '_(' + work + ')') ? tag + '_(' + work + ')' : tag;
      async function typed(token, type) {
        const xml = await read('https://safebooru.org/index.php?page=dapi&s=tag&q=index&name=' + encodeURIComponent(token), {}, true);
        return [...xml.matchAll(/<tag\s+([^>]+)>/g)].some(([, attrs]) =>
          attrs.match(/\bname="([^"]+)"/)?.[1] === token && attrs.match(/\btype="(\d+)"/)?.[1] === type);
      }
      if (!exact.endsWith('_(' + work + ')')) return [];
      if (!await typed(exact, '4') || !await typed(work, '3')) return [];
      resolved = true;
      return booru('safebooru', [exact, work]);
    }]);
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
