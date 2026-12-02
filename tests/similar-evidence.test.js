'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findSimilar, visualMatch } = require('../core/similar');

function pattern(invert) {
  const pixels = Buffer.alloc(8*8*4, 255);
  for (let i = 0; i < 64; i++) {
    const value = ((i < 32) === invert) ? 160 : 96;
    pixels.fill(value, i*4, i*4+3);
  }
  return pixels;
}

test('the same palette in opposite layouts does not qualify as a visual match', () => {
  assert.ok(visualMatch(pattern(false), pattern(false)) > 0.99);
  assert.equal(visualMatch(pattern(false), pattern(true)), 0);
});

test('related source alone cannot admit an item and shared labels reflect actual evidence', async () => {
  const item = id => ({ id: 'wallhaven:'+id, source: 'wallhaven', tags: ['anime'] });
  const reference = item('ref'), match = item('match'), miss = item('miss');
  const common = {name: 'Hatsune Miku', category: 'Characters'};
  const result = await findSimilar({reference, catalog: [], related: [miss, match], filters: {},
    allowed: () => true, signal: new AbortController().signal,
    readTags: async i => i.id === miss.id ? [{name:'anime girls',category:'Characters'}] : [common]});
  assert.deepEqual(result.map(row=>row.item.id),[match.id]);
  assert.deepEqual(result[0].shared,['Hatsune Miku']);
  assert.equal(result[0].visual,false);
});

const { scoreEvidence, evidenceProfile, recallQueries } = require('../core/similar');
const photo = { medium: 'photo', width: 1920, height: 1080 };
const score = (a, b, options) => scoreEvidence(evidenceProfile(a), evidenceProfile(b), options);

test('generic labels, native rank, ratio, grey and a matching uploader cannot admit an image', () => {
  const image = { ...photo, source: 'wallhaven', author: 'same uploader', tags: ['1girl', 'simple background', 'looking at viewer'], colors: ['#777777'] };
  const result = score(image, image, { nativeRank: 1 });
  assert.equal(result.accepted, false);
  assert.deepEqual(result.dimensions, { E: 0, T: 0, M: 14, V: 0, R: 4, D: 2, L: 3 });
  const character = { ...image, tags: ['初音未来'] };
  assert.equal(score(character, { ...image, tags: ['Hatsune Miku'] }).dimensions.E, 60);
  assert.equal(visualMatch(Buffer.alloc(256, 127), Buffer.alloc(256, 128)), 0);
});

test('source credits and typed entities score only the strongest identity', () => {
  const detail = { tags: [
    { name: 'Person A', category: 'Artists', origin: 'wallhaven-detail' },
    { name: 'Series B', category: 'Series', origin: 'wallhaven-detail' }
  ] };
  const result = score({ evidence: detail }, { evidence: detail });
  assert.equal(result.dimensions.E, 46);
  assert.deepEqual(result.entity.sources, ['wallhaven-detail', 'wallhaven-detail']);
  assert.equal(score({ source: 'pexels', author: 'Unknown' }, { source: 'pexels', author: 'Unknown' }).dimensions.E, 0);
  assert.equal(score({ source: 'pexels', author: 'Credit A' }, { source: 'pexels', author: 'Credit A' }).dimensions.E, 46);
});

test('IDF counts a concept once and rejects conflicting subjects or media before admission', () => {
  const city = { ...photo, title: 'City architecture', tags: ['brutalism', 'brutalist architecture', 'church'], colors: ['#ff0088'] };
  const scored = score(city, city, { weights: new Map([['brutalism', 0.9], ['church', 0.6]]), layout: 1 });
  assert.equal(scored.dimensions.T, 39);
  assert.equal(scored.dimensions.V, 12);
  assert.equal(scored.accepted, true);
  assert.equal(score(city, { ...city, medium: 'illustration' }).reason, 'medium-conflict');
  const owl = { ...photo, title: 'Barn owl', tags: ['barn owl'], colors: city.colors };
  assert.equal(score(city, owl, { layout: 1 }).reason, 'subject-conflict');
  assert.equal(score({ source: 'bing', tags: ['bing', '每日', '风景'] }, owl).accepted, false);
});

test('recall overlaps source detail with like, merges catalog evidence, verifies six rows two at a time', async () => {
  const gate = Promise.withResolvers(), nativeStarted = Promise.withResolvers();
  const item = id => ({ id: 'wallhaven:' + id, source: 'wallhaven', tags: ['anime'] });
  const tag = { id: 3, name: 'Hatsune Miku', category: 'Characters' };
  const calls = [], pages = [];
  let active = 0, peak = 0;
  const result = findSimilar({ reference: item('ref'), nativeQuery: 'like:ref',
    catalog: [{ ...item('7'), tags: ['anime', '初音未来'] }], filters: {}, allowed: () => true,
    signal: new AbortController().signal, searchPage: async query => {
      pages.push(query);
      if (query === 'like:ref') { nativeStarted.resolve(); return Array.from({ length: 8 }, (_, i) => item(String(i))); }
      return [];
    }, readTags: async image => {
      calls.push(image.id);
      if (image.id === 'wallhaven:ref') return gate.promise;
      peak = Math.max(peak, ++active);
      await new Promise(setImmediate);
      active--;
      return image.id === 'wallhaven:4' ? [tag] : [];
    } });
  await nativeStarted.promise;
  gate.resolve([tag]);
  const found = await result;
  assert.deepEqual(pages, ['like:ref', 'id:3']);
  assert.equal(peak, 2);
  assert.equal(new Set(calls).size, 7);
  assert.ok(found.some(r => r.item.id === 'wallhaven:4'));
  assert.ok(found.some(r => r.item.id === 'wallhaven:7'));
  assert.deepEqual(recallQueries(evidenceProfile({ tags: ['Dolomites', 'church', '每日'] }), new Map()), ['dolomites', 'church']);
});

function thumbnailDecoder(t) {
  const Module = require('node:module');
  const load = Module._load;
  t.mock.method(Module, '_load', function(id, ...args) {
    if (id !== 'electron') return load.call(this, id, ...args);
    return { nativeImage: { createFromBuffer: pixels => ({
      isEmpty: () => false, resize: () => ({ toBitmap: () => pixels })
    }) } };
  });
}

test('six legacy IDs leave a detail slot for the first native character hit', async () => {
  const ref = { id: 'seed', tags: ['Hatsune Miku'] };
  const hero = { id: 'wallhaven:hero', source: 'wallhaven', evidence: { tags: [] } };
  const calls = [];
  const result = await findSimilar({ reference: ref, nativeQuery: 'like:seed',
    searchPage: async query => query === 'like:seed' ? [hero] : [],
    legacyIds: [...Array.from({ length: 6 }, (_, i) => 'wallhaven:old' + i), hero.id],
    readTags: async row => { calls.push(row.id); return [{ name: 'Hatsune Miku', category: 'Characters' }]; },
    recover: async id => { calls.push(id); return null; },
    allowed: () => true, signal: new AbortController().signal });
  assert.equal(calls.length, 6);
  assert.equal(new Set(calls).size, 6);
  assert.ok(calls.some(id => id.startsWith('wallhaven:old')));
  assert.deepEqual(result.map(row => [row.item.id, row.entity.kind]), [[hero.id, 'character']]);
});

test('verified independent details determine final IDF ahead of native palette and rank', async t => {
  thumbnailDecoder(t);
  const common = ['night', 'clouds', 'moon'];
  const character = { id: 3, name: 'Hatsune Miku', category: 'Characters' };
  const row = id => ({ id: 'wallhaven:' + id, source: 'wallhaven', tags: [], fullUrl: 'https://original/' + id,
    colors: ['#aa2233'], thumbUrl: 'https://idf.test/' + id, width: 1920, height: 1080,
    evidence: { category: 'anime', tags: [] } });
  const independent = Array.from({ length: 5 }, (_, i) => row(String(i)));
  const queries = [];
  const results = await findSimilar({ reference: row('ref'), nativeQuery: 'like:ref', catalog: [
    { ...independent[0], id: 'wallhaven:alias' }
  ], allowed: () => true, signal: new AbortController().signal,
    fetch: async () => new Response(pattern(false)),
    searchPage: async query => {
      queries.push(query);
      if (query === 'like:ref') return independent;
      return query === 'id:3' ? [{ ...row('directed'), colors: [], thumbUrl: '' }] : [];
    },
    readTags: async item => ({ tags: ['people', ...(item.id.endsWith(':ref') ? [character, ...common] :
      item.id.endsWith(':directed') ? [character] : common)] })
  });
  assert.deepEqual(queries, ['like:ref', 'id:3', 'night']);
  assert.equal(results[0].item.id, 'wallhaven:directed');
  assert.equal(results[0].score, 80);
  const themeScore = 62 * (1 - Math.log(5) / Math.log(30));
  assert.ok(Math.abs(results[1].dimensions.T - themeScore) < 1e-8);
  assert.ok(Math.abs(results[1].score - (themeScore + 35)) < 1e-8);
});

test('measured flat thumbnails exclude a palette-only admission while missing thumbnails retain palette evidence', async t => {
  thumbnailDecoder(t);
  const item = (id, thumb) => ({ ...photo, id, source: 'unsplash', title: 'City architecture',
    tags: ['brutalism'], colors: ['#aa3344'], thumbUrl: thumb && 'https://texture.test/' + thumb });
  const find = (left, right) => findSimilar({ reference: item('ref', left), catalog: [item('other', right)],
    allowed: () => true, signal: new AbortController().signal,
    fetch: async url => new Response(url.endsWith('/flat') ? Buffer.alloc(256, 128) : pattern(false)) });
  assert.equal((await find('texture', ''))[0].score, 56);
  assert.equal((await find('', ''))[0].dimensions.V, 6);
  assert.deepEqual(await find('texture', 'flat'), []);
  assert.deepEqual(await find('flat', ''), []);
});

for (const stop of ['cancel', 'thumbnail timeout']) {
  test(stop + ' releases a late thumbnail 429 without cooling the next request', async t => {
    let limit = new AbortController();
    const job = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => limit.signal);
    const origin = 'https://' + stop.replaceAll(' ', '-') + '.test';
    const reference = { id: 'ref', tags: ['Hatsune Miku'], thumbUrl: origin + '/ref' };
    const started = Promise.withResolvers(), late = Promise.withResolvers();
    let requests = 0, releases = 0;
    const limited = () => new Response(new ReadableStream({ cancel() { releases++; } }), {
      status: 429, headers: { 'retry-after': '180' } });
    const find = (signal, scope) => findSimilar({ reference, catalog: [{ id: 'other', tags: reference.tags }],
      allowed: () => true, signal, scope, fetch: async () => {
        if (++requests === 1) { started.resolve(); return late.promise; }
        return limited();
      } });
    const first = find(job.signal, 'A');
    await started.promise;
    (stop === 'thumbnail timeout' ? limit : job).abort();
    late.resolve(limited());
    await first;
    assert.equal(releases, 1);
    limit = new AbortController();
    const scope = 'A';
    const before = Date.now();
    await find(new AbortController().signal, scope);
    assert.equal(requests, 2);
    assert.equal(releases, 2);
    assert.throws(() => require('../core/fetch').sourceCooldown.check(origin),
      err => err.code === 'COOLDOWN' && err.retryAt >= before + 180000);
    await find(new AbortController().signal, scope);
    assert.equal(requests, 2);
  });
}

test('thumbnail budget rejects the 29th palette-only hit and retains an unmeasured 56-point series', async t => {
  thumbnailDecoder(t);
  const series = { name: 'City Almanac', category: 'Series' };
  const item = (id, tags) => ({ ...photo, title: 'City architecture', id, tags,
    colors: ['#aa3344'], thumbUrl: 'https://budget.test/' + id });
  const reference = item('ref', ['brutalism', series]);
  const rows = Array.from({length: 29}, (_, i) => item(String(i + 1), ['brutalism']));
  const strong = { ...item('series', [series]), colors: [] };
  const calls = [];
  const run = (pool, scope) => findSimilar({ reference, searchPage: async () => pool, scope,
    allowed: () => true, signal: new AbortController().signal, fetch: async url => {
      calls.push(url);
      return new Response(url === reference.thumbUrl ? pattern(false) : Buffer.alloc(256, 128));
    } });
  assert.equal(score(reference, rows[28]).score, 56);
  assert.equal(score(reference, rows[28], { lowTexture: true }).score, 50);
  assert.deepEqual(await run(rows, '29 candidates'), []);
  assert.equal(calls.length, 29);
  assert.ok(!calls.includes(rows[28].thumbUrl));
  calls.length = 0;
  const results = await run([...rows, strong], 'series control');
  assert.deepEqual(results.map(hit => [hit.item.id, hit.score, hit.dimensions.V]), [['series', 56, 0]]);
  assert.equal(calls.length, 29);
  assert.ok(!calls.includes(rows[28].thumbUrl) && !calls.includes(strong.thumbUrl));
  await run([...rows, strong], 'series control');
  assert.equal(calls.length, 31); // All previously decoded signatures were reused.
});

test('a missing reference thumbnail still measures flat candidates and preserves confirmed missing controls', async t => {
  thumbnailDecoder(t);
  const item = { ...photo, title: 'City architecture', colors: ['#aa3344'], tags: ['brutalism'] };
  const rows = await findSimilar({ reference: { ...item, id: 'ref' },
    searchPage: async () => ['flat', '404', '503', 'missing'].map(id =>
      ({ ...item, id, thumbUrl: id === 'missing' ? '' : 'https://missing.test/' + id })),
    allowed: () => true, signal: new AbortController().signal, fetch: async url => url.endsWith('/flat') ?
      new Response(Buffer.alloc(256, 128)) : new Response(null, { status: Number(url.split('/').pop()) }) });
  assert.deepEqual(rows.map(hit => [hit.item.id, hit.score]), [['404', 56], ['missing', 56]]);
});

test('original URL bridges merge both components before IDF and exclude all reference aliases in either order', async () => {
  const item = (id, url, tags) => ({ ...photo, id, tags, title: 'City architecture',
    fullUrl: 'https://preview/' + id + '/' + url, originalUrl: 'https://original/' + url });
  const tags = ['Hatsune Miku', 'brutalism'];
  const ref = item('ref', 'self', tags);
  const a = item('A', 'one', tags), b = item('B', 'two', tags), bridge = item('A', 'two', []);
  for (const [native, catalog, directed] of [[a, b, bridge], [b, a, bridge], [bridge, b, a]]) {
    const rows = await findSimilar({ reference: ref, related: [native], catalog: [catalog,
      item('other', 'three', tags), item('copy', 'four', tags)], searchPage: async () => [
        directed, item('copy', 'self', []), item('different-preview', 'two', [])],
      allowed: () => true, signal: new AbortController().signal });
    assert.equal(rows.length, 2);
    const hit = rows.find(row => row.item.id !== 'other');
    assert.deepEqual(hit.recallSources.sort(), ['catalog', 'directed', 'native']);
    assert.equal(hit.dimensions.L, 3);
    assert.match(hit.item.originalUrl, /^https:\/\/original\/(one|two)$/);
    assert.ok(Math.abs(hit.dimensions.T - 30 * (1 - Math.log(2) / Math.log(27))) < 1e-8);
  }
});

test('Bing original URLs exclude Wallhaven self aliases and count each ranked image once for IDF', async () => {
  const original = id => 'https://w.wallhaven.cc/full/' + id;
  const html = ['self', 'copy'].map(id => {
    const meta = { murl: original(id), turl: 'https://thumb.test/' + id, t: 'Hatsune Miku Brutalism' };
    return '<a class="iusc" m="' + JSON.stringify(meta).replaceAll('"', '&quot;') + '">';
  }).join('');
  const { items: web } = await require('../core/ai-search').search({ prompt: 'wallpaper',
    fetchFn: async url => new Response(url.includes('www.bing.com') ? html : '{}') });
  assert.deepEqual(web.map(item => item.originalUrl).sort(), [original('copy'), original('self')]);
  const wall = id => ({ id: 'wallhaven:' + id, source: 'wallhaven', purity: 'sfw', originalUrl: original(id),
    evidence: { tags: ['Hatsune Miku', 'Brutalism'], scope: 'current' } });
  const find = (reference, catalog) => findSimilar({ reference, catalog, allowed: () => true,
    signal: new AbortController().signal, fetch: async () => new Response(null, { status: 404 }) });
  const ref = wall('self');
  const rows = await find(ref, [...web, wall('copy'), wall('other')]);
  assert.deepEqual(rows.map(hit => hit.item.originalUrl).sort(), [original('copy'), original('other')]);
  for (const hit of rows) assert.ok(Math.abs(hit.dimensions.T - 30 * (1 - Math.log(2) / Math.log(27))) < 1e-8);
  assert.deepEqual(await find(web.find(row => row.originalUrl === ref.originalUrl), [ref]), []);
  const emptyWeb = { ...web.find(row => row.originalUrl === original('copy')), title: 'unrelated' };
  const onlyWeb = await findSimilar({ reference: ref, catalog: [emptyWeb, wall('copy')],
    allowed: row => row.source === 'aiweb', signal: new AbortController().signal });
  assert.deepEqual(onlyWeb, []);
  const restricted = await findSimilar({ reference: ref, catalog: [emptyWeb, wall('copy')],
    canRead: row => row.source !== 'wallhaven', allowed: () => true, signal: new AbortController().signal });
  assert.deepEqual(restricted, []);
});

test('original URL components remain separate across ratings and evidence scopes', async () => {
  const row = (purity, scope) => ({ id: 'wallhaven:alias', source: 'wallhaven', purity,
    evidence: { scope, tags: ['Hatsune Miku'] }, originalUrl: 'https://original/one' });
  const rows = await findSimilar({ reference: { id: 'ref', tags: ['Hatsune Miku'] },
    catalog: [row('sfw', 'first'), row('nsfw', 'first'), row('sfw', 'second')],
    allowed: () => true, signal: new AbortController().signal });
  assert.equal(rows.length, 1);
  for (const [purity, scope] of [['sfw', 'first'], ['nsfw', 'first'], ['sfw', 'second']]) {
    const allowed = item => item.purity === purity && item.evidence.scope === scope;
    const copies = [row('sfw', 'first'), row('nsfw', 'first'), row('sfw', 'second')];
    copies.find(allowed).evidence.tags = [];
    const restricted = await findSimilar({ reference: { id: 'ref', tags: ['Hatsune Miku'] },
      catalog: copies, allowed, signal: new AbortController().signal });
    assert.deepEqual(restricted, []);
  }
});
