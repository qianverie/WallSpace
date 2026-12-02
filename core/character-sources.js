'use strict';

const { resolutionTier, normalize } = require('../renderer/search');
const { within, searchStatus } = require('./fetch');
const { wallhavenFields, wallhavenRequest, wallhavenScope } = require('./providers');

function imageUrl(value, host) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password &&
      (u.hostname === host || u.hostname.endsWith('.' + host)) ? u.href : null;
  } catch { return null; }
}

async function searchCharacter({ intent, context, access, fetchFn, signal, parent, onProgress, ratioOf, planned }) {
  const tasks = [];
  const buckets = [];
  const issues = [];
  let completed = 0, resolved = Boolean(intent.id);
  const blocked = intent.pending ? 'characterPending' : context.animeOnly === false ? 'characterPhoto' :
    !['people', 'all', 'anime'].includes(context.genre) ? 'characterEmpty' : '';
  const name = intent.name;
  function snapshot() {
    const items = buckets.flatMap(b => b.items).sort((a, b) =>
      Number(b.width >= 3840 && b.height >= 2160 && b.width > b.height) -
      Number(a.width >= 3840 && a.height >= 2160 && a.width > a.height) ||
      Math.min(b.width, b.height) - Math.min(a.width, a.height));
    return { ...planned, ok: true, items, completed, total: tasks.length, issues: [...issues],
      channels: buckets.map(b => ({ name: b.label, count: b.items.length })),
      failed: issues.map(i => i.channel), status: searchStatus(items, issues, tasks.length),
      characterStatus: blocked || (items.length ? '' : issues.length ? 'characterUnavailable' : resolved ? 'characterEmpty' : 'characterPending') };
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
    if (context.resolution && context.resolution !== 'any' && resolutionTier({ width, height }) !== context.resolution) return null;
    const ratio = ratioOf(width, height);
    if (context.ratio && context.ratio !== 'any' && context.ratio !== ratio) return null;
    return { id: source + ':' + row.id, source, sourceLabel: source.toUpperCase(), title: name,
      purity: 'sfw', tags, genres: ['anime', 'people'], medium: 'illustration', width, height, ratio,
      fullUrl, originalUrl: fullUrl, thumbUrl: thumbUrl || fullUrl, pageUrl };
  }
  async function booru(source, tokens) {
    const safe = source === 'safebooru';
    const host = safe ? 'safebooru.org' : 'konachan.net';
    const [tag, work] = tokens;
    const query = tag + (safe ? ' rating:general' : ' rating:s');
    const params = new URLSearchParams({ tags: query, limit: '80' });
    const url = safe ? 'https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1&' :
      'https://konachan.net/post.json?';
    const response = await read(url + params);
    const rows = Array.isArray(response) ? response : response?.post;
    if (!Array.isArray(rows)) throw new Error('Invalid post list');
    return rows.flatMap(row => {
      if (!(safe ? ['general', 'g'] : ['s']).includes(row?.rating) || !/^\d+$/.test(row.id)) return [];
      const tags = String(row.tags || '').split(/\s+/);
      if (!tags.includes(tag) || !tags.includes(work) ||
          tags.some(t => ['photo', 'photograph', 'cosplay', 'real_life'].includes(t) || t.endsWith('_(cosplay)'))) return [];
      const full = imageUrl(row.file_url, host);
      if (!safe && (row.width <= row.height || row.width < 1280 || row.height < 720)) return [];
      const result = item(source, row, tags, full, imageUrl(row.preview_url, host),
        safe ? 'https://safebooru.org/index.php?page=post&s=view&id=' + row.id : 'https://konachan.net/post/show/' + row.id);
      return result ? [result] : [];
    });
  }
  async function wallhaven(publish) {
    const id = intent.wallhavenTag.id;
    const options = wallhavenRequest(access);
    const scope = wallhavenScope(access);
    const { data } = await read('https://wallhaven.cc/api/v1/search?' +
      new URLSearchParams({ q: 'id:' + id, purity: '100', categories: '010' }), options);
    if (!Array.isArray(data)) throw new Error('Invalid Wallhaven page');
    const items = [];
    // List rows generally omit tags. Never attribute a query tag to every row.
    for (const row of data.filter(r => r?.purity === 'sfw' && r.category === 'anime' &&
        typeof r.id === 'string' && /^[a-z0-9]+$/.test(r.id)).slice(0, 8)) {
      let detail = row;
      if (!Array.isArray(row.tags)) {
        try { detail = (await read('https://wallhaven.cc/api/v1/w/' + row.id, options)).data; }
        catch (error) {
          if (!items.length) throw error;
          issues.push(issue('Wallhaven', error));
          break;
        }
      }
      if (detail?.tags?.some(t => ['photography', 'cosplay', 'photo'].includes(t.name?.toLowerCase()))) continue;
      if (detail?.id !== row.id || detail.category !== 'anime' || detail.purity !== 'sfw' ||
        !detail.tags?.some(t => t.id === id)) continue;
      const result = item('wallhaven', { id: row.id, width: detail.dimension_x, height: detail.dimension_y },
        ['wallhaven:id:' + id, intent.wallhavenTag.name], imageUrl(detail.path, 'wallhaven.cc'),
        imageUrl(detail.thumbs?.small, 'wallhaven.cc'), 'https://wallhaven.cc/w/' + row.id);
      if (result && !signal.aborted) {
        result.evidence = { ...wallhavenFields(detail, detail === row ? 'wallhaven-list' : 'wallhaven-detail'), scope };
        items.push(result);
        publish(items);
      }
    }
    return items;
  }
  if (!blocked) {
    for (const source of ['safebooru', 'konachan']) {
      if (intent[source]) tasks.push([source, () => booru(source, intent[source])]);
    }
    if (intent.wallhavenTag && access.mask[0] === '1') tasks.push(['Wallhaven', wallhaven]);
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
