'use strict';

const { resolutionTier, normalize, index } = require('../renderer/search');
const { sourceCooldown, within } = require('./fetch');

const { ratioOf } = require('./providers');

const fingerprints = new Map();
const commonTags = new Set(['general', 'anime', 'people', 'wallpaper', 'wallpapers', 'collection', 'local', 'art', 'artwork', 'illustration', 'digital art', 'anime girls', 'anime boys', 'women', 'men', 'sfw', '动漫', '二次元', '壁纸']);
async function fingerprint(item, fetch, signal, scope) {
  const url = item.thumbUrl || '';
  if (!url) return null;
  if (signal.aborted) return undefined;
  const key = scope + '/' + url;
  if (fingerprints.has(key)) return fingerprints.get(key);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(2200)]);
  async function read() {
    let img;
    if (item.source === 'local' && item.localPath) {
      const { nativeImage } = require('electron');
      img = await nativeImage.createThumbnailFromPath(item.localPath, { width: 64, height: 64 });
    } else {
      if (!url.startsWith('https://')) return undefined;
      const origin = new URL(url).origin;
      sourceCooldown.check(origin);
      const response = await fetch(url, { signal: deadline, credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (deadline.aborted) {
        await response.body?.cancel();
        return undefined;
      }
      if (response.status === 429) {
        sourceCooldown.limited(origin, response.headers.get('retry-after'));
        await response.body?.cancel();
        return undefined;
      }
      if (response.status === 404 || response.status === 410) {
        await response.body?.cancel();
        return null;
      }
      if (!response.body) return undefined;
      const limit = 1024 * 1024;
      if (!response.ok || Number(response.headers.get('content-length')) > limit) {
        await response.body.cancel();
        return undefined;
      }
      const reader = response.body.getReader();
      const chunks = [];
      let length = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > limit) { await reader.cancel(); return undefined; }
        chunks.push(value);
      }
      deadline.throwIfAborted();
      img = require('electron').nativeImage.createFromBuffer(Buffer.concat(chunks, length));
    }
    if (deadline.aborted || img.isEmpty()) return undefined;
    const pixels = img.resize({ width: 8, height: 8, quality: 'best' }).toBitmap();
    if (pixels.length !== 256) return undefined;
    if (fingerprints.size >= 384) fingerprints.delete(fingerprints.keys().next().value);
    const signature = describePixels(pixels);
    fingerprints.set(key, signature);
    return signature;
  }
  try {
    return await within(read(), deadline);
  } catch { return undefined; }
}

function describePixels(pixels) {
  // NativeImage on Windows returns BGRA.
  const light = [];
  for (let i = 0; i < pixels.length; i += 4) {
    light.push(pixels[i]*0.114 + pixels[i+1]*0.587 + pixels[i+2]*0.299);
  }
  const mean = light.reduce((sum, value) => sum + value, 0) / light.length;
  const centered = light.map(value => value - mean);
  const spread = Math.sqrt(centered.reduce((sum, value) => sum + value*value, 0) / light.length);
  return { pixels, centered, spread, lowTexture: spread < 8 };
}

function compareLayout(left, right) {
  if (!left || !right || left.lowTexture || right.lowTexture) return 0;
  let colorError = 0, products = 0;
  const count = left.centered.length;
  for (let i = 0; i < count; i++) {
    products += left.centered[i] * right.centered[i];
    for (let c = 0; c < 3; c++) colorError += (left.pixels[4*i+c] - right.pixels[4*i+c]) ** 2;
  }
  const error = Math.sqrt(colorError / (count * 3));
  const correlation = products / (count * left.spread * right.spread);
  return error < 48 && correlation >= 0.48 ? (1 - error/100 + correlation)/2 : 0;
}

function visualMatch(left, right) {
  return left && right ? compareLayout(describePixels(left), describePixels(right)) : 0;
}


for (const word of ['每日', '每日一图', 'bing', '风景', 'photography', 'photo', '1girl', '1boy',
  'simple background', 'looking at viewer', 'solo', 'portrait display', 'landscape', 'architecture',
  'animals', 'space', 'abstract', 'sky', 'blue eyes', 'long hair', 'high resolution', '4k', 'a', 'an', 'the', 'on', 'in', 'from', 'with', 'of', 'at', 'and', 'by',
  'daily', 'wallhaven', 'blue', 'red', 'green', 'black', 'white', 'gray', 'grey', 'landscapes', '风景', 'photo of']) commonTags.add(word);

const vocabulary = [
  ['Hatsune Miku', '初音未来', '初音ミク', 'miku hatsune', '初音未來'],
  ['Dolomites', '多洛米蒂', 'ドロミーティ', 'dolomiti'],
  ['church', '教堂', '教会', 'churches'],
  ['brutalism', '粗野主义建筑', 'ブルータリズム建築', 'brutalist', 'brutalist architecture', '粗野主义'],
  ['barn owl', '仓鸮', 'メンフクロウ', 'barn owls', '仓鸮属'],
];
const concepts = new Map(vocabulary.flatMap(names => names.map(name => [normalize(name), normalize(names[0])])));
const canonical = text => concepts.get(normalize(text)) || normalize(text);
const entityScores = { character: 60, artist: 46, series: 36 };
const creatorSources = new Set(['bing', 'unsplash', 'pexels', 'commons', 'nekos']);
const placeholder = /^(?:unknown|anonymous|本机|bing|microsoft bing|wikimedia commons|wallhaven community|unsplash|pexels|nekos\.best)$/i;

function itemTags(item) {
  if (Array.isArray(item.evidence?.tags)) return item.evidence.tags;
  const synthesized = item.source === 'wallhaven' && item.title?.endsWith(' · ' + item.id.split(':').pop()) &&
    !item.title.startsWith('Wallhaven · ');
  return synthesized ? [] : item.tags || [];
}

function evidenceProfile(item) {
  const wall = item.source === 'wallhaven';
  const fields = item.evidence;
  const tags = new Map();
  const identities = new Map();
  function add(raw, origin) {
    const tag = typeof raw === 'string' ? { name: raw } : raw;
    if (!tag?.name) return;
    const key = canonical(tag.name);
    if (!key || commonTags.has(key) || placeholder.test(key) || /^\d+\s*(?:girls?|boys?)$/.test(key)) return;
    const category = normalize(tag.category);
    const kind = /^(?:anime |game |fictional )?characters?$/.test(category) || key === 'hatsune miku' ? 'character'
      : /^(artists?|photographers?)$/.test(category) ? 'artist'
      : /^(?:series|(?:anime|game|manga) series|franchises?)$/.test(category) ? 'series' : '';
    const entry = { key, name: tag.name, id: wall ? tag.id : null, kind, origin: tag.origin || origin,
      aliases: (tag.aliases || []).map(canonical) };
    const keys = [key, ...entry.aliases, ...(entry.id ? ['id:' + entry.id] : [])];
    const existing = keys.map(k => identities.get(k)).find(Boolean);
    const savedKey = existing || key;
    const previous = tags.get(savedKey);
    if (!previous || kind || tag.id) tags.set(savedKey, { ...entry, aliases: [...new Set([
      ...entry.aliases, ...(previous?.aliases || []), savedKey
    ])] });
    for (const identity of keys) identities.set(identity, savedKey);
  }
  // Older Wallhaven character searches inserted the query into the title and tags.
  const rawTags = itemTags(item);
  for (const tag of rawTags) add(tag, item.source || 'catalog');
  const legacyTitle = wall && item.title?.endsWith(' · ' + item.id.split(':').pop()) ? '' : item.title;
  const title = (wall && fields ? fields.title : legacyTitle) || '';
  const description = (item.source !== 'local' && (fields?.description || item.description)) || '';
  const caption = normalize(title + ' ' + description.split('©')[0]);
  for (const [alias, key] of concepts) {
    if (/[^\x00-\x7F]/.test(alias) ? caption.includes(alias) : (' ' + caption + ' ').includes(' ' + alias + ' ')) {
      if (!tags.has(key)) add(alias, 'caption');
    }
  }
  if ((item.authorRole === 'creator' || creatorSources.has(item.source)) && !wall && item.authorRole !== 'uploader' && typeof item.author === 'string' &&
      item.author.trim() && !placeholder.test(item.author.trim())) {
    add({ name: item.author, category: 'Artists' }, item.source + '-credit');
  }
  const names = rawTags.map(t => typeof t === 'string' ? t : t.name).filter(Boolean);
  if (fields?.category) names.push(fields.category);
  const clean = { ...item, title, description, author: '', tags: names.filter(t => item.source !== 'bing' || t !== '风景'),
    tagsCn: [], genres: wall ? [] : item.genres, medium: wall ? '' : item.medium };
  const { style, genres } = index(clean);
  const subjects = new Set([...genres.keys()].filter(g => g !== 'anime'));
  if (tags.has('barn owl')) subjects.add('animals');
  if (tags.has('church') || tags.has('brutalism')) subjects.add('architecture');
  return { item, clean, tags, style, subjects };
}

function weightsFor(rows) {
  const samples = new Map();
  for (const row of rows) {
    if (!samples.has(row.image)) samples.set(row.image, new Set());
    const tags = samples.get(row.image);
    for (const key of row.profile.tags.keys()) tags.add(key);
  }
  const counts = new Map();
  for (const tags of samples.values()) for (const key of tags) counts.set(key, (counts.get(key) || 0) + 1);
  // Smooth small local catalogues with an unseen background of 24 wallpapers.
  const denominator = Math.log(25 + samples.size);
  return new Map([...counts].map(([key, count]) => [key, 1 - Math.log(count) / denominator]));
}

function palette(colors) {
  return (colors || []).filter(c => /^#[0-9a-f]{6}$/i.test(c))
    .map(c => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16)))
    .filter(rgb => Math.max(...rgb) - Math.min(...rgb) >= 16);
}

function scoreEvidence(left, right, { weights = new Map(), nativeRank = 0, layout = 0, lowTexture = false } = {}) {
  const matches = [], used = new Set();
  let entity;
  for (const a of left.tags.values()) {
    const b = [...right.tags.values()].find(tag => !used.has(tag.key) &&
      (a.id && tag.id ? a.id === tag.id : [a.key, ...a.aliases].some(key => key === tag.key || tag.aliases.includes(key))));
    if (!b) continue;
    used.add(b.key);
    const names = vocabulary.find(group => canonical(group[0]) === a.key);
    const labels = names && { en: names[0], zh: names[1], ja: names[2] };
    const evidence = { key: a.key, name: a.name, labels, sources: [a.origin, b.origin] };
    if (a.kind && b.kind === a.kind) {
      if (!entity || entityScores[a.kind] > entityScores[entity.kind]) entity = { ...evidence, kind: a.kind };
    } else if (!a.kind && !b.kind) matches.push({ ...evidence, weight: weights.get(a.key) ?? 1 });
  }
  matches.sort((a,b) => b.weight - a.weight);
  const themes = matches.slice(0, 3);
  const sameSubject = [...left.subjects].some(g => right.subjects.has(g));
  const incompatibleSubject = (left.subjects.has('animals') && !right.subjects.has('animals') && right.subjects.has('architecture')) ||
    (right.subjects.has('animals') && !left.subjects.has('animals') && left.subjects.has('architecture'));
  const knownStyle = left.style !== 'unknown' && right.style !== 'unknown';
  const sameStyle = knownStyle && left.style === right.style;
  const a = left.item, b = right.item;
  const tier = resolutionTier(a);
  const ratio = i => i.width > 0 && i.height > 0 && !i.sizeFromThumb ? i.width / i.height : 0;
  const colorsA = palette(a.evidence?.colors || a.colors), colorsB = palette(b.evidence?.colors || b.colors);
  let color = 0;
  if (!lowTexture && colorsA.length && colorsB.length) {
    const proximity = (p, q) => p.reduce((sum, rgb) => sum + Math.min(...q.map(other =>
      Math.hypot(...rgb.map((v, i) => v - other[i])))), 0) / p.length;
    color = Math.max(0, 1 - Math.max(proximity(colorsA, colorsB), proximity(colorsB, colorsA)) / 96);
  }
  const dimensions = {
    E: entity ? entityScores[entity.kind] : 0,
    T: Math.min(50, themes.reduce((sum, t, i) => sum + [30, 20, 12][i] * t.weight, 0)),
    M: (sameStyle ? 8 : 0) + (sameSubject ? 6 : 0),
    V: sameSubject && sameStyle ? 6 * color + 6 * Math.min(1, Math.max(0, layout)) : 0,
    R: ratio(a) && ratio(b) ? 4 * Math.max(0, 1 - Math.abs(Math.log2(ratio(b) / ratio(a)))) : 0,
    D: tier !== 'unknown' && tier === resolutionTier(b) ? 2 : 0,
    L: nativeRank ? 3 / Math.sqrt(nativeRank) : 0
  };
  const score = Object.values(dimensions).reduce((sum, n) => sum + n, 0);
  let reason = 'accepted';
  if (knownStyle && !sameStyle) reason = 'medium-conflict';
  else if (incompatibleSubject || left.subjects.size && right.subjects.size && !sameSubject) reason = 'subject-conflict';
  else if (!entity && !(themes[1]?.weight >= 0.5) && !(themes[0]?.weight >= 0.85 && sameSubject)) reason = 'weak-evidence';
  else if (score < 55) reason = 'below-threshold';
  const sourcePair = field => [a, b].map(i => i.evidence?.sources?.[field] || i.source || 'catalog');
  const sources = { E: entity?.sources || [], T: themes.map(t => t.sources),
    M: { media: [left.style, right.style], subjects: [[...left.subjects], [...right.subjects]] },
    V: { palette: color ? sourcePair('colors') : [], layout: layout > 0 ? 'thumbnail' : null },
    R: sourcePair('width'), D: sourcePair('height'), L: nativeRank || null };
  return { dimensions, sources, entity, themes, score, reason, accepted: reason === 'accepted',
    shared: [entity, ...themes].filter(Boolean).map(t => t.name), visual: dimensions.V > 0 };
}

function recallQueries(profile, weights) {
  const entries = [...profile.tags.values()].filter(t => t.kind || (weights.get(t.key) ?? 1) >= 0.5);
  entries.sort((a,b) => (entityScores[b.kind] || 0) - (entityScores[a.kind] || 0) ||
    (weights.get(b.key) ?? 1) - (weights.get(a.key) ?? 1));
  const strongest = entries.find(tag => tag.kind);
  const topics = entries.filter(tag => !tag.kind);
  const queries = strongest ? [strongest, ...(topics.length ? topics : entries.filter(tag => tag !== strongest))] : topics;
  return queries.slice(0, 2).map(t => Number.isSafeInteger(t.id) && t.id > 0 ? 'id:' + t.id : t.key);
}

async function eachLimit(rows, limit, signal, work) {
  let next = 0;
  async function run() {
    while (!signal.aborted && next < rows.length) await work(rows[next++]);
  }
  await Promise.all(Array.from({ length: Math.min(limit, rows.length) }, run));
}

function withDetails(item, details) {
  if (!details || Array.isArray(details) && !details.length) return item;
  const fields = Array.isArray(details) ? { tags: details } : details;
  const prior = item.evidence || {};
  const original = itemTags(item);
  const distinct = new Map();
  for (const tag of [...original, ...fields.tags]) {
    const key = typeof tag === 'string' ? tag : JSON.stringify([tag.id, tag.name, tag.category, tag.aliases, tag.origin]);
    distinct.set(key, tag);
  }
  const tags = [...distinct.values()];
  const evidence = { ...prior, ...fields, tags, sources: { ...prior.sources, ...fields.sources } };
  for (const field of ['category', 'title', 'description', 'width', 'height', 'colors']) {
    if (!fields[field] || Array.isArray(fields[field]) && !fields[field].length) {
      evidence[field] = prior[field];
      evidence.sources[field] = prior.sources?.[field] || item.source || 'catalog';
    }
  }
  const width = fields.width || item.width, height = fields.height || item.height;
  return { ...item, evidence, tags: [...new Set([evidence.category, ...tags.map(t => typeof t === 'string' ? t : t.name)].filter(Boolean))],
    width, height, ratio: ratioOf(width, height) || item.ratio };
}

// Index every alias of a component so a later row can join two existing components.
function recallComponents() {
  const aliases = new Map(), rows = new Set();
  const wallhavenIds = new Set();
  function collect(item, source, nativeRank = 0) {
    if (!item?.id) return;
    const wall = item.source === 'wallhaven';
    const id = wall ? item.id.toLowerCase() : item.id;
    if (wall) wallhavenIds.add(id);
    const boundary = JSON.stringify([item.source || '', item.purity || '', item.evidence?.scope || '']);
    const original = item.originalUrl || item.fullUrl;
    const keys = [boundary + '/id/' + id];
    if (/^https:\/\//i.test(original)) keys.push(boundary + '/url/' + original);
    const matches = [...new Set(keys.map(key => aliases.get(key)).filter(Boolean))];
    const row = matches[0] || { item, keys: new Set(), originals: new Set(), ids: new Set(), sources: new Set(), nativeRank: 0 };
    function mergeItem(other) {
      row.item = withDetails(row.item, { width: other.width, height: other.height,
        ...other.evidence, tags: itemTags(other) });
      if (!row.item.originalUrl && other.originalUrl) row.item.originalUrl = other.originalUrl;
    }
    for (const donor of matches.slice(1)) {
      mergeItem(donor.item);
      for (const url of donor.originals) row.originals.add(url);
      for (const alias of donor.ids) row.ids.add(alias);
      for (const key of donor.keys) { row.keys.add(key); aliases.set(key, row); }
      for (const origin of donor.sources) row.sources.add(origin);
      if (donor.nativeRank) row.nativeRank = Math.min(row.nativeRank || Infinity, donor.nativeRank);
      rows.delete(donor);
    }
    if (matches.length) mergeItem(item);
    row.ids.add(id);
    // Older Wallhaven and Bing web records stored the provider's original in fullUrl.
    if (/^https:\/\//i.test(original) && (item.originalUrl || wall ||
        item.source === 'aiweb' && id.startsWith('web:'))) row.originals.add(original);
    row.sources.add(source);
    row.targeted = row.sources.has('directed');
    if (nativeRank) row.nativeRank = Math.min(row.nativeRank || Infinity, nativeRank);
    for (const key of keys) { row.keys.add(key); aliases.set(key, row); }
    rows.add(row);
  }
  function candidates() {
    // Group image identities globally, but keep every evidence row within its own boundary.
    const byUrl = new Map();
    for (const row of rows) {
      let group = new Set([row]);
      row.image = group;
      for (const url of row.originals) {
        const other = byUrl.get(url)?.image;
        if (other && other !== group) {
          const smaller = group.size <= other.size ? group : other;
          if (smaller === group) group = other;
          for (const member of smaller) { group.add(member); member.image = group; }
        }
        byUrl.set(url, row);
      }
    }
    const reference = [...rows].find(row => row.sources.has('reference'));
    return [...rows].filter(row => row.image !== reference?.image);
  }
  return { collect, candidates, wallhavenIds };
}

async function findSimilar({ reference, catalog = [], related = [], filters = {}, allowed, canRead = () => true,
  scope = '', fetch, readTags, searchPage, nativeQuery, signal, legacyIds = [], recover, recoveredReference }) {
  const search = async query => {
    if (!searchPage || signal.aborted) return [];
    try { return await searchPage(query); } catch { return []; }
  };
  const detail = async item => {
    if (!readTags || item.source !== 'wallhaven' || signal.aborted) return [];
    try { return await readTags(item); } catch { return []; }
  };
  const [raw, native] = await Promise.all([recoveredReference ? [] : detail(reference), nativeQuery ? search(nativeQuery) : related]);
  if (signal.aborted || raw === null) return [];
  const base = evidenceProfile(withDetails(reference, raw));
  const pool = recallComponents();
  pool.collect(reference, 'reference');
  function collect(item, source, rank) {
    if (item?.id && canRead(item)) pool.collect(item, source, rank);
  }
  native.forEach((item, i) => collect(item, 'native', i + 1));
  catalog.forEach(item => collect(item, 'catalog'));
  const independent = pool.candidates();
  for (const row of independent) row.profile = evidenceProfile(row.item);
  const recallWeights = weightsFor(independent);
  const pages = await Promise.all(recallQueries(base, recallWeights).map(search));
  if (signal.aborted) return [];
  pages.forEach(page => page.forEach(item => collect(item, 'directed')));
  const detailBudget = 6;
  let candidates = pool.candidates();
  for (const row of candidates) {
    row.profile = evidenceProfile(row.item);
    row.preliminary = scoreEvidence(base, row.profile, { nativeRank: row.nativeRank, weights: recallWeights });
  }
  candidates.sort((a,b) => b.preliminary.score - a.preliminary.score || Number(b.targeted) - Number(a.targeted));
  const remote = candidates.filter(row => row.item.source === 'wallhaven' && (row.nativeRank || row.targeted));
  const indexed = new Map();
  for (const row of candidates) {
    if (row.item.source === 'wallhaven') for (const id of row.ids) indexed.set(id, row);
  }
  const legacy = [];
  for (const id of new Set(legacyIds)) {
    if (id === reference.id) continue;
    const row = indexed.get(id);
    if (row && !itemTags(row.item).length) legacy.push(row);
    else if (!pool.wallhavenIds.has(id)) legacy.push({ id });
  }
  const nativeRows = remote.filter(row => row.nativeRank);
  const firstRank = nativeRows.reduce((rank, row) => Math.min(rank, row.nativeRank), Infinity);
  // Guarantee the first eligible like hit a read, then use merged evidence for the remaining slots.
  nativeRows.sort((a, b) => Number(b.nativeRank === firstRank) - Number(a.nativeRank === firstRank) ||
    b.preliminary.score - a.preliminary.score || a.nativeRank - b.nativeRank);
  const directed = remote.filter(row => row.targeted);
  const jobs = new Map();
  // Take turns across recall paths, returning unused slots to the other paths.
  const queues = [nativeRows, directed, legacy].map(rows => rows.values());
  while (queues.length && jobs.size < detailBudget) {
    const queue = queues.shift();
    const { value, done } = queue.next();
    if (done) continue;
    jobs.set(value.item?.id || value.id, value);
    queues.push(queue);
  }
  const work = [...jobs.values()];
  await eachLimit(work, 2, signal, async row => {
    if (!row.item) {
      row.recovered = await recover(row.id);
      return;
    }
    const data = await detail(row.item);
    if (data === null) row.denied = true;
    else row.item = withDetails(row.item, data);
  });
  if (signal.aborted) return [];
  for (const job of work) if (job.recovered) collect(job.recovered, 'catalog');
  candidates = pool.candidates();
  for (const row of candidates) row.profile = evidenceProfile(row.item);
  const weights = weightsFor(candidates.filter(row => !row.denied &&
    (row.sources.has('catalog') || row.sources.has('native'))));
  const finalists = [];
  for (const row of candidates) {
    if (row.denied || filters.ratio && filters.ratio !== 'any' && row.item.ratio !== filters.ratio ||
      filters.resolution && filters.resolution !== 'any' && resolutionTier(row.item) !== filters.resolution) continue;
    const profile = row.profile;
    if (!allowed(profile.clean)) continue;
    const result = scoreEvidence(base, profile, { nativeRank: row.nativeRank, weights });
    if (result.accepted || result.reason === 'below-threshold' && result.score + 6 >= 55) finalists.push({ row, profile, result });
  }
  finalists.sort((a,b) => b.result.score - a.result.score);
  const referenceThumb = finalists.length ? await fingerprint(reference, fetch, signal, scope) : null;
  const thumbnails = new Map();
  if (referenceThumb !== undefined && !referenceThumb?.lowTexture) {
    const pending = [];
    for (const { row: { item } } of finalists) {
      const url = item.thumbUrl;
      if (!url || thumbnails.has(url)) continue;
      const cached = fingerprints.get(scope + '/' + url);
      if (cached) thumbnails.set(url, cached);
      else if (pending.length < 28) {
        thumbnails.set(url, null);
        pending.push(item);
      }
    }
    await eachLimit(pending, 4, signal, async item => {
      thumbnails.set(item.thumbUrl, await fingerprint(item, fetch, signal, scope));
    });
  }
  for (const finalist of finalists) {
    const url = finalist.row.item.thumbUrl;
    // null means confirmed absent, undefined means texture is unknown.
    const other = url ? thumbnails.get(url) : null;
    const unmeasured = referenceThumb === undefined || other === undefined;
    finalist.result = scoreEvidence(base, finalist.profile, { ...finalist.row, weights,
      lowTexture: referenceThumb?.lowTexture || other?.lowTexture || unmeasured,
      layout: compareLayout(referenceThumb, other) });
  }
  if (signal.aborted) return [];
  const seen = new Set();
  return finalists.filter(f => f.result.accepted).sort((a,b) => b.result.score - a.result.score ||
    a.row.item.id.localeCompare(b.row.item.id)).filter(({ row }) => {
      if (seen.has(row.image)) return false;
      seen.add(row.image);
      return true;
    }).slice(0,18).map(f => ({ item: f.row.item, recallSources: [...f.row.sources], ...f.result }));
}

module.exports = { findSimilar, visualMatch, evidenceProfile, scoreEvidence, recallQueries };
