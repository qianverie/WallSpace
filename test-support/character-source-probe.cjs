'use strict';

// Opt-in metadata probe. The default regression suite uses deterministic fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const { search } = require('../core/ai-search');

for (const prompt of ['丰川祥子', '初音未来', '芙莉莲', '崩铁 流萤']) {
  test('live character sources for ' + prompt, async t => {
    const result = await search({ prompt, context: { genre: 'all', animeOnly: true },
      fetchFn: (url, options) => fetch(url, { ...options,
        headers: { ...options.headers, 'User-Agent': 'Wallscape/0.1 (Windows desktop wallpaper client)' } }) });
    const native4k = result.items.filter(i => i.source === 'konachan' && i.width >= 3840 && i.height >= 2160 && i.width > i.height);
    t.diagnostic(JSON.stringify({ prompt, channels: result.channels, issues: result.issues, native4k: native4k.length,
      example: native4k[0]?.id, wallhaven: result.items.find(i => i.source === 'wallhaven')?.id }));
    assert.ok(result.items.every(i => i.purity === 'sfw'));
    const expected = ['safebooru', 'konachan'];
    if (prompt === '初音未来') expected.push('Wallhaven');
    for (const source of expected) assert.ok(result.channels.some(c => c.name === source && c.count > 0), source);
  });
}
