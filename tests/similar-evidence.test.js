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
