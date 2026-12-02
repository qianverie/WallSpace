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
