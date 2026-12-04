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
    if (u.hostname === 'danbooru.donmai.us') return Response.json([]);
    if (u.hostname === 'api.bgm.tv') return Response.json({ data: [], total: 0 });
    if (u.hostname === 'www.wikidata.org') return Response.json({ search: [] });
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
  assert.ok(calls.every(u => !u.searchParams.get('tags')?.includes('1girl')));
});

test('an opaque name with only generic model expansions never reaches image engines', async () => {
  const result = await search({ prompt: '幻璃', context: ctx, credentials: { aiApiKey: 'fixture' },
    fetchFn: async url => {
      if (new URL(url).hostname === 'danbooru.donmai.us') return Response.json([]);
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
    if (u.hostname === 'danbooru.donmai.us') return Response.json([]);
    if (u.hostname === 'api.bgm.tv') return Response.json({ data: [], total: 0 });
    if (u.hostname === 'www.wikidata.org') return Response.json({ search: [] });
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


test('unlisted model identities require whole names and matching character qualifiers in every frame', async () => {
  for (const [prompt, candidate] of [['Malice from Wonderland', 'alice'], ['Alice from Wonderland', 'alice_(other_work)']]) {
    const frames = [], posts = [];
    const fetchFn = async url => {
      const u = new URL(url);
      if (u.hostname === 'danbooru.donmai.us') return Response.json([]);
      if (u.hostname === 'api.bgm.tv') return Response.json({ data: [], total: 0 });
      if (u.hostname === 'www.wikidata.org') return Response.json({ search: [] });
      if (u.hostname === 'api.openai.com') return Response.json({ choices: [{ message: { content: JSON.stringify({
        character: 'Alice', series: 'Wonderland', characterTag: candidate, workTag: 'wonderland'
      }) } }] });
      if (u.pathname === '/autocomplete.php') return Response.json([{ value: candidate }]);
      if (u.searchParams.get('s') === 'tag') {
        const name = u.searchParams.get('name');
        return new Response('<tag type="' + (name === 'wonderland' ? 3 : 4) + '" name="' + name + '"/>');
      }
      posts.push(url);
      return Response.json([row(candidate + ' wonderland other_work', 33, 'general', u.hostname)]);
    };
    const result = await search({ prompt, context: ctx, credentials: { aiApiKey: 'fixture' },
      fetchFn, onProgress: f => frames.push(f) });
    assert.ok(frames.length > 0);
    for (const f of [...frames, result]) assert.deepEqual(f.items, [], prompt);
    assert.deepEqual(posts, []);
  }
});

test('verified Wallhaven detail is published before the second detail times out and survives the deadline', async () => {
  const frames = [], started = Promise.withResolvers();
  const timer = new Map();
  const clock = { setTimeout(fn, ms) { timer.set(ms, fn); return ms; }, clearTimeout(ms) { timer.delete(ms); } };
  const searchJob = search({ prompt: 'Hatsune Miku', context: ctx, timeoutMs: 1000, clock,
    onProgress: f => frames.push(f), fetchFn: async url => {
      const u = new URL(url);
      if (u.hostname !== 'wallhaven.cc') return Response.json([]);
      if (u.pathname.endsWith('/search')) return Response.json({ data: ['a', 'b'].map(id => ({ id, category: 'anime', purity: 'sfw' })) });
      if (u.pathname.endsWith('/b')) { started.resolve(); return new Promise(() => {}); }
      return Response.json({ data: { id: 'a', category: 'anime', purity: 'sfw', tags: [{ id: 3 }],
        dimension_x: 3840, dimension_y: 2160, path: 'https://w.wallhaven.cc/a.png' } });
    } });
  await started.promise;
  assert.ok(frames.some(f => f.completed < f.total && f.items.some(i => i.id === 'wallhaven:a')));
  timer.get(1000)();
  const final = await searchJob;
  assert.equal(final.status, 'timeout');
  assert.deepEqual(final.items.map(i => i.id), ['wallhaven:a']);
});

const { identityIndex } = require('../test-support/identity-index');

test('OpenAI-compatible and Gemini proposals reach the same independent verifier after a pending lookup', async () => {
  const name = '希澄', series = '群星环', tag = 'kisumi_(star_ring)', work = 'star_ring';
  for (const provider of ['openai', 'gemini']) {
    for (const problem of ['none', 'wrong name', 'foreign work', 'wrong category', 'planner timeout']) {
      let plans = 0;
      const suggested = problem === 'foreign work' ? 'kisumi_(elsewhere)' : tag;
      const { calls, fetchFn } = identityIndex({ types: { [suggested]: problem === 'wrong category' ? 0 : 4, [work]: 3 },
        articles: { [suggested]: [problem === 'wrong name' ? '另一个角色' : name], [work]: [series] },
        serve: (u, options) => {
          if (/generativelanguage\.googleapis\.com|api\.openai\.com/u.test(u.hostname)) {
            plans++;
            assert.ok(options.signal);
            if (problem === 'planner timeout') throw new DOMException('Timeout', 'TimeoutError');
            const text = JSON.stringify({ character: name, series, characterTag: suggested, workTag: work });
            return Response.json(provider === 'gemini' ? { candidates: [{ content: { parts: [{ text }] } }] } :
              { choices: [{ message: { content: text } }] });
          }
          if (u.host === 'safebooru.org') return Response.json([row(tag + ' ' + work, 9, 'general', u.host)]);
        } });
      const result = await search({ prompt: '《群星环》希澄', credentials: { aiProvider: provider, aiApiKey: 'local-fixture' },
        context: ctx, fetchFn, identityCache: new Map() });
      assert.equal(plans, 1);
      assert.equal(result.identity.status, problem === 'none' ? 'exact_character' : 'unconfirmed', problem);
      assert.deepEqual(result.items.map(i => i.id), problem === 'none' ? ['safebooru:9'] : []);
      assert.equal(calls.some(c => c.u.searchParams.has('tags')), problem === 'none');
    }
  }
});

test('work scope requires work and general rating before applying short-edge, ratio and tone filters', async () => {
  const { fetchFn } = identityIndex({ pages: { 镜之都: [{ title: 'mirror_city', tag: { category: 3 }, other_names: ['镜之都'] }] },
    serve: u => {
      if (u.host !== 'safebooru.org') return;
      return Response.json([
        { id: 1, width: 3840, height: 2160 }, { id: 2, width: 3840, height: 2159 },
        { id: 3, width: 2160, height: 3840 }, { id: 4, tags: 'mirror_city night' },
        { id: 5, tags: 'foreign sunset' }, { id: 6, rating: 'q' }
      ].map(r => ({ width: 3840, height: 2160, tags: 'mirror_city sunset', rating: 'general',
        file_url: 'https://safebooru.org/image.jpg', ...r })));
    } });
  const out = await search({ prompt: '《镜之都》陌生人', context: { ...ctx, resolution: 'uhd', ratio: '16:9', tone: 'warm' },
    fetchFn, identityCache: new Map() });
  assert.equal(out.scope, 'work');
  assert.deepEqual(out.items.map(i => i.id), ['safebooru:1']);
  assert.deepEqual(out.excludedBySize.map(i => i.id).sort(), ['safebooru:2', 'safebooru:3']);
});

test('a paired miss cannot dispatch image guesses, while ordinary subject searches retain their provider route', async () => {
  const { fetchFn, calls } = identityIndex();
  for (const prompt of ['夜李 辰界', '《未知作品》未知角色']) {
    const result = await search({ prompt, context: ctx, identityCache: new Map(), fetchFn, fallbackSearch: assert.fail });
    assert.equal(result.identity.status, 'unconfirmed');
    assert.deepEqual(result.items, []);
  }
  assert.ok(calls.every(c => !c.u.searchParams.has('tags')));
  const inPhotoMode = await search({ prompt: '《未知作品》未知角色', context: { ...ctx, animeOnly: false },
    fallbackSearch: assert.fail, fetchFn: assert.fail });
  assert.equal(inPhotoMode.identity.status, 'unconfirmed');
  assert.deepEqual(inPhotoMode.items, []);
  for (const prompt of ['秋日森林', '动物', '城市建筑', 'mountain landscape']) {
    const result = await search({ prompt, context: ctx, fetchFn: assert.fail, fallbackSearch: () => ({ items: [{ id: prompt }] }) });
    assert.equal(result.items[0].id, prompt);
  }
});

test('one reachable image source can confirm a filtered empty result when its peer is rate limited', async () => {
  const out = await search({ prompt: 'Frieren', context: ctx, cooldown: createCooldown(), fetchFn: async url =>
    url.startsWith('https://konachan.net') ? new Response('', { status: 429 }) : Response.json([]) });
  assert.equal(out.characterStatus, 'characterEmpty');
  assert.equal(out.status, 'partial');
  assert.deepEqual(out.failed, ['konachan']);
});

function searchIpc(t, fetch, generic, configuredModel = false) {
  const fs = require('node:fs'), path = require('node:path');
  const { openApp } = require('../test-support/main-ipc');
  const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wsp-identity-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const store = new (require('../core/store').Store)(path.join(base, 'data'));
  if (configuredModel) store.setCredentials({ aiApiKey: 'fixture-only' });
  const receipts = [];
  const bridge = openApp(base, {}, null, { fetch, onInvoke: (channel, payload) => receipts.push({ channel, payload }), modules: {
    './core/ai-search': require('../core/ai-search'), './core/providers': { ...require('../core/providers'), searchOnline: generic }
  } });
  return { bridge, receipts };
}

for (const mode of ['ordinary', 'AI']) {
  test('review 4 two verified works block a configured character planner in ' + mode + ' IPC', async t => {
    const word = mode === 'ordinary' ? '镜之环' : '镜之轮', tag = 'rim_(mirror)';
    const { calls, fetchFn } = identityIndex({ pages: { [word]: ['east', 'west'].map(title =>
      ({ title, other_names: [word], tag: { category: 3 } })) }, types: { [tag]: 4, mirror: 3 }, articles: { [tag]: [word], mirror: ['镜'] },
      serve: u => u.host === 'api.openai.com' ? Response.json({ choices: [{ message: { content:
        JSON.stringify({ character: word, series: '镜', characterTag: tag, workTag: 'mirror' }) } }] }) : undefined });
    const { bridge } = searchIpc(t, fetchFn, assert.fail, true);
    const result = mode === 'ordinary' ? await bridge.searchSources(word, 'all', ctx) : await bridge.aiSearch(1, word, ctx);
    const images = calls.filter(c => c.u.searchParams.has('tags') || c.u.pathname === '/api/v1/search').length;
    t.diagnostic(JSON.stringify({ status: result.identity.status, images, model: calls.filter(c => c.u.host === 'api.openai.com').length }));
    assert.equal(images, 0);
    assert.equal(result.identity.status, 'ambiguous_work');
    assert.deepEqual(result.items, []);
  });
}

test('review 8 Enter routes an anime name containing 鹿 through main and keeps the animal theme route', async t => {
  const name = '鹿汐', theme = '动物', generic = [];
  const animal = { id: 'animal', title: '鹿', medium: 'illustration' };
  const { calls, fetchFn } = identityIndex({ pages: { [name]: ['north', 'south'].map(work =>
    ({ title: 'tide_(' + work + ')', other_names: [name], tag: { category: 4 } })) }, types: { north: 3, south: 3 } });
  const app = searchIpc(t, fetchFn, (_, q) => { generic.push(q); return { items: [animal], failed: [] }; });
  let job;
  const h = harness({ searchSources: (...args) => job = app.bridge.searchSources(...args), setSettings() {} });
  Object.assign(h.state, { ...ctx, sources: [{ configured: true, searchable: true }] });
  const input = h.document.activeElement = h.$('#search');
  async function enter(q) {
    input.value = q; input.fire('input');
    h.document.fire('keydown', { key: 'Enter' });
    const result = await job;
    await new Promise(setImmediate);
    return result;
  }
  const conflict = await enter(name);
  const cards = Array.from(h.state.filtered, i => i.id);
  const themed = await enter(theme);
  const words = calls.map(c => c.u.searchParams.get('search[other_names_match]')).filter(Boolean);
  t.diagnostic(JSON.stringify({ words, generic, cards }));
  assert.deepEqual(app.receipts.map(r => [r.channel, r.payload.query]), [['sources:search', name], ['sources:search', theme]]);
  assert.deepEqual(words, [name]);
  assert.deepEqual(generic, [theme]);
  assert.equal(conflict.identity.status, 'ambiguous_character');
  assert.ok(calls.every(c => c.u.host === 'danbooru.donmai.us'));
  assert.deepEqual(cards, []);
  assert.deepEqual(themed.items, [animal]);
});
