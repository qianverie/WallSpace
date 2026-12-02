'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { identify } = require('../core/character-catalog');
const { search } = require('../core/ai-search');
const { createCooldown } = require('../core/fetch');
const { harness } = require('../test-support/renderer');

const names = [
  ['togawa_sakiko', '丰川祥子', '豐川祥子', '豊川 祥子', 'Sakiko Togawa', '小祥'],
  ['hatsune_miku', '初音未来', '初音未來', '初音ミク', 'Miku Hatsune', '葱公主'],
  ['frieren', '芙莉莲', '芙莉蓮', 'フリーレン', 'Frieren', '葬送的芙莉莲 芙芙'],
  ['firefly_hsr', '崩铁 流萤', '星穹鐵道 流螢', 'スターレイル ホタル', 'Firefly (Honkai: Star Rail)', '崩铁 格拉默铁骑']
];
const ctx = { genre: 'all', animeOnly: true };
function row(tags, id, rating, host) {
  return { id, tags, rating, width: 3840, height: 2160, file_url: 'https://' + host + '/image/' + id + '.jpg' };
}

test('exact multilingual names, nicknames, work locks and conservative near matches', () => {
  for (const [id, ...aliases] of names) for (const name of aliases) {
    const intent = identify(name);
    assert.equal(intent?.id, id, name);
    assert.equal(intent.pending, false, name);
  }
  for (const s of ['流萤', 'Firefly', 'ホタル', '芙芙', '丰川翔子', 'Sakiko Togava',
    'Toyokawa Sakiko', 'Hatsune Miky', 'フリーレソ', '原神 流萤', 'BanG Dream Hatsune Miku']) {
    assert.equal(identify(s)?.pending, true, s);
  }
  assert.equal(identify('mountain landscape'), null);
});

test('each site requires exact character AND copyright tokens and an explicitly general rating in every receipt', async () => {
  for (const [, name] of names) {
    const intent = identify(name), snapshots = [], calls = [];
    const fetchFn = async url => {
      const u = new URL(url); calls.push(u);
      if (u.hostname === 'wallhaven.cc') {
        assert.equal(u.searchParams.get('q'), 'id:3');
        return Response.json({ data: [3, 30, null].map((id, i) => ({ id: 'wall' + i, category: 'anime',
          purity: i === 2 ? 'unknown' : 'sfw', tags: [{ id }], dimension_x: 3840, dimension_y: 2160,
          path: 'https://w.wallhaven.cc/full/' + i + '.jpg' })) });
      }
      const safe = u.hostname === 'safebooru.org', source = safe ? 'safebooru' : 'konachan';
      assert.equal(u.hostname, safe ? 'safebooru.org' : 'konachan.net');
      const [tag, work] = intent[source], rating = safe ? 'general' : 's';
      assert.ok(u.searchParams.get('tags').split(' ').includes(tag));
      return Response.json([row(tag + ' ' + work, 1, rating, u.hostname),
        row(tag + '_cosplay ' + work, 2, rating, u.hostname), row(tag, 3, rating, u.hostname),
        row(tag + ' ' + work, 4, 'unknown', u.hostname), row(tag + ' ' + work, 5, 'q', u.hostname),
        row(tag + ' ' + work, 6, safe ? 's' : 'g', u.hostname)]);
    };
    const result = await search({ prompt: name, context: ctx, fetchFn, onProgress: r => snapshots.push(r) });
    assert.equal(result.items.length, intent.wallhavenTag ? 3 : 2);
    assert.ok(snapshots.length >= 2);
    assert.ok(calls.length >= 2);
    for (const r of [...snapshots, result]) assert.ok(r.items.every(i => ['safebooru:1', 'konachan:1', 'wallhaven:wall0'].includes(i.id)));
  }
});

test('photo mode never dispatches character or photo requests and first rendered frame discards landscape and background', async () => {
  const h = harness({ aiSearch: async () => ({ ok: true, items: [{ id: 'photo', source: 'bing', title: 'Sakiko Togawa mountain photograph' }] }),
    searchSources: async () => ({ items: [], failed: [], characterStatus: 'characterEmpty' }), setSettings() {} });
  const scene = { id: 'mountain', title: 'Sakiko Togawa mountain photograph', source: 'bing', tags: [] };
  h.state.items = [scene];
  h.run('renderSearch()');
  assert.equal(h.state.filtered.length, 1);
  h.state.aiMode = true;
  h.$('#search').value = 'Sakiko Togawa';
  h.$('#search').fire('input');
  assert.equal(h.state.filtered.length, 0);
  assert.equal(h.$('#paper-image').hidden, true);
  assert.equal(h.$('#btn-character-style').hidden, false);
  await h.run('submitAiSearch()');
  assert.equal(h.state.filtered.length, 0);
  assert.match(h.$('#empty-state span').textContent, /摄影/);
  h.$('#btn-character-style').fire('click');
  await new Promise(setImmediate);
  assert.equal(h.state.filtered.length, 0);
  assert.equal(h.state.animeOnly, false);
  const results = await search({ prompt: 'Sakiko Togawa', credentials: { aiApiKey: 'key' },
    context: { animeOnly: false }, fetchFn: assert.fail });
  assert.equal(results.characterStatus, 'characterPhoto');
});

test('model generic terms cannot identify a character; typed autocomplete also requires an exact work', async () => {
  const calls = [];
  const fake = async url => {
    const u = new URL(url); calls.push(u);
    if (u.hostname === 'api.openai.com') return Response.json({ choices: [{ message: { content: JSON.stringify({
      characterTag: '1girl', workTag: 'anime', tags: ['wallpaper'], webQueries: ['generic landscape']
    }) } }] });
    assert.equal(u.hostname, 'safebooru.org');
    if (u.pathname === '/autocomplete.php') return Response.json([{ value: 'alice' }]);
    assert.equal(u.searchParams.get('s'), 'tag');
    return new Response('<tags><tag type="0" name="alice"/></tags>');
  };
  const result = await search({ prompt: '“Alice” Wonderland', context: ctx, credentials: { aiApiKey: 'fixture' }, fetchFn: fake });
  assert.equal(result.items.length, 0);
  assert.equal(result.characterStatus, 'characterPending');
  assert.ok(calls.some(u => u.searchParams.get('q') === 'alice'));
  assert.ok(calls.every(u => !u.href.includes('1girl')));
});

test('an opaque name with only generic model expansions never reaches image engines', async () => {
  const result = await search({ prompt: '幻璃', context: ctx, credentials: { aiApiKey: 'fixture' },
    fetchFn: async url => {
      assert.equal(new URL(url).hostname, 'api.openai.com');
      return Response.json({ choices: [{ message: { content: JSON.stringify({ webQueries: ['anime girl 4k wallpaper'],
        zhQueries: ['动漫少女高清壁纸'], tags: ['anime', '1girl'] }) } }] });
    } });
  assert.deepEqual(result.items, []);
  assert.equal(result.characterStatus, 'characterPending');
});

test('Wallhaven detail must confirm the requested post, safe rating and exact tag ID', async () => {
  const fetchFn = async url => {
    const u = new URL(url);
    if (u.hostname !== 'wallhaven.cc') return Response.json([]);
    if (u.pathname.endsWith('/search')) return Response.json({ data: ['a','b','c','d'].map(id => ({ id, category: 'anime', purity: 'sfw' })) });
    const id = u.pathname.split('/').pop();
    return Response.json({ data: { id: id === 'c' ? 'other' : id, category: 'anime', purity: id === 'd' ? 'sketchy' : 'sfw',
      tags: [{ id: id === 'b' ? 30 : 3 }], dimension_x: 4000, dimension_y: 2250, path: 'https://w.wallhaven.cc/full/' + id + '.png' } });
  };
  const result = await search({ prompt: 'Hatsune Miku', context: ctx, fetchFn });
  assert.deepEqual(result.items.map(i => i.id), ['wallhaven:a']);
});

test('a qualified site suggestion passes only with exact character and copyright tag types and post evidence', async () => {
  const fetchFn = async url => {
    const u = new URL(url);
    if (u.pathname === '/autocomplete.php') return Response.json([{ value: 'alice_(wonderland)' }]);
    if (u.searchParams.get('s') === 'tag') {
      const token = u.searchParams.get('name');
      const type = token === 'wonderland' ? 3 : 4;
      return new Response('<tags><tag type="' + type + '" name="' + token + '"/></tags>');
    }
    assert.equal(u.searchParams.get('tags'), 'alice_(wonderland) rating:general');
    return Response.json([row('alice_(wonderland) wonderland', 22, 'general', u.hostname),
      row('alice_(elsewhere) wonderland', 23, 'general', u.hostname)]);
  };
  const result = await search({ prompt: '“Alice” Wonderland', context: ctx, fetchFn });
  assert.deepEqual(result.items.map(i => i.id), ['safebooru:22']);
});

test('rate limits, forbidden responses and deadlines remain distinct from a reachable empty source', async () => {
  for (const [status, code] of [[429, 'COOLDOWN'], [403, 'HTTP_403'], [0, 'TIMEOUT'], [200, null]]) {
    const result = await search({ prompt: 'Frieren', context: ctx, cooldown: createCooldown(), timeoutMs: 100,
      fetchFn: () => status === 0 ? new Promise(() => {}) : Promise.resolve(new Response('[]', { status })) });
    assert.equal(result.characterStatus, code ? 'characterUnavailable' : 'characterEmpty');
    assert.ok(result.issues.every(issue => issue.code === code));
    assert.equal(result.issues.length, code ? 2 : 0);
  }
});
