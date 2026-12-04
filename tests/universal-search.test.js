'use strict';

const test = require('node:test');
const { directoryResponse, tagResponse } = require('../test-support/wallhaven-directory');
const assert = require('node:assert/strict');
const { search } = require('../core/ai-search');
const { resolveTag } = require('../core/tag-identity');
const { createCooldown } = require('../core/fetch');
const { matchesCharacter } = require('../renderer/search');
const { harness, monitors } = require('../test-support/renderer');

const context = { animeOnly: true, genre: 'all', ratio: '16:9', resolution: 'uhd' };
const wiki = (title, name, category) => ({ title, other_names: [name], tag: { category } });
const signal = new AbortController().signal;
const json = Response.json.bind(Response);

test('literal wiki evidence resolves arbitrary characters, series and subjects, merging active aliases', async () => {
  for (const [word, title, category] of [['烟雨', 'misty_rain', 0], ['镜中城', 'mirror_city', 3], ['朝雾雪', 'yuki', 4]]) {
    const calls = [], cache = new Map();
    async function read(url) {
      const u = new URL(url); calls.push(u.pathname);
      assert.equal(u.host, 'danbooru.donmai.us');
      if (u.pathname === '/wiki_pages.json') {
        assert.equal(u.searchParams.get('only'), 'title,other_names,tag[category]');
        assert.equal(u.searchParams.get('search[other_names_match]'), word);
        return json([wiki('old_name', word, 0), wiki(title, word, category), wiki('irrelevant', word + '外', 4)]);
      }
      if (u.pathname === '/tags.json') return json([{ name: title, category }]);
      return json([{ antecedent_name: 'old_name', consequent_name: title, status: 'active' }]);
    }
    const result = await resolveTag(word, null, read, signal, cache);
    assert.equal(result.tag, title);
    assert.equal(result.category, category);
    assert.deepEqual(await resolveTag(word, null, assert.fail, signal, cache), result);
  }
});

test('conflicting homonyms need exact copyright evidence, in either order', async () => {
  const name = '小鹿', work = '镜中城', cache = new Map();
  const read = async url => {
    const q = new URL(url).searchParams.get('search[other_names_match]');
    return json(q === name ? [wiki('deer_(mirror_city)', name, 4), wiki('deer_(forest)', name, 4)] :
      q === work ? [wiki('mirror_city', work, 3)] : []);
  };
  assert.equal((await resolveTag(name, null, read, signal, cache)).pending, true);
  for (const prompt of [name + ' ' + work, work + ' ' + name, '《' + work + '》中的角色' + name]) {
    const id = await resolveTag(prompt, null, read, signal, cache);
    assert.deepEqual(id.safebooru, ['deer_(mirror_city)', 'mirror_city']);
  }
  assert.equal(await resolveTag(name + ' 无关作品', null, read, signal, cache), null);
});

test('timeout retries once, negative cache suppresses repeat requests, Retry-After applies across names', async () => {
  const cache = new Map();
  let calls = 0;
  const timeout = async () => { calls++; throw new DOMException('slow', 'TimeoutError'); };
  assert.equal((await resolveTag('未收录', null, timeout, signal, cache)).code, 'TIMEOUT');
  assert.equal(calls, 2);
  await resolveTag('未收录', null, assert.fail, signal, cache);
  assert.ok(cache.get('未收录').until <= Date.now() + 15000);
  calls = 0;
  const cooldown = createCooldown();
  for (const prompt of ['山月', '湖月']) {
    const result = await search({ prompt, context, identityCache: cache, cooldown, fetchFn: async () => {
      calls++;
      return new Response('', { status: 429, headers: { 'Retry-After': '90' } });
    }, fallbackSearch: () => ({ items: [] }) });
    assert.equal(result.characterStatus, 'characterUnavailable');
    assert.ok(cache.get(prompt).until >= Date.now() + 88000);
  }
  assert.equal(calls, 1);
});

const wall = (id, tag, width, height) => ({ id, category: 'anime', purity: 'sfw',
  dimension_x: width, dimension_y: height, tags: [{ id: tag, name: 'Asuka Langley Soryu', category: 'Characters' }],
  path: 'https://w.wallhaven.cc/full/' + id + '.jpg' });

test('three sites verify their own tags, refill by passing count and deduplicate across ratio relaxation', async () => {
  const calls = [], prompt = '明日香', tag = 'souryuu_asuka_langley', kona = 'soryu_asuka_langley';
  const fetchFn = async url => {
    const u = new URL(url), q = u.searchParams; calls.push(u);
    if (u.pathname === '/wiki_pages.json') return json([wiki(tag, prompt, 4)]);
    if (u.pathname === '/tag_aliases.json') return json([]);
    if (u.pathname === '/tag.json') return json(q.get('name') === kona ? [{ name: kona, type: 4 }] : []);
    if (u.host === 'wallhaven.cc') {
      if (u.pathname === '/tag/search') return directoryResponse(u, [917]);
      if (u.pathname === '/api/v1/tag/917') return tagResponse(wall('discovery', 917, 800, 600).tags[0]);
      assert.equal(q.get('q'), 'id:917');
      assert.equal(q.get('atleast'), '2160x2160');
      if (q.has('ratios')) {
        assert.equal(q.get('ratios'), '16x9');
        return json({ data: [wall('wrong', 9, 3840, 2160), wall('short', 917, 3840, 2159)],
          meta: { last_page: 2 } });
      }
      return json({ data: [wall('short', 917, 3840, 2159), wall('native', 917, 5333, 3000)] });
    }
    const safe = u.host === 'safebooru.org', expected = safe ? tag : kona;
    assert.ok(q.get('tags').startsWith(expected + ' '));
    assert.match(q.get('tags'), /width:>=2160 height:>=2160/);
    if (safe) assert.doesNotMatch(q.get('tags'), /ratio:/);
    else if (q.get('tags').includes('ratio:')) {
      assert.match(q.get('tags'), /ratio:16:9/);
      return json([]);
    }
    return json([expected, 'wrong', expected].map((tags, i) => ({ id: i === 2 ? 0 : i, tags, width: 5333, height: 3000,
      rating: safe ? 'general' : 's', file_url: 'https://' + u.host + '/test.jpg' })));
  };
  const result = await search({ prompt, context, fetchFn, identityCache: new Map() });
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.items.map(i => i.id).sort(), ['konachan:0', 'safebooru:0', 'wallhaven:native']);
  assert.deepEqual(result.excludedBySize.map(i => i.id), ['wallhaven:short']);
  assert.ok(result.items.every(i => matchesCharacter(i, result.identity)));
  const konaQueries = calls.filter(u => u.pathname === '/post.json').map(u => u.searchParams.get('tags'));
  assert.match(konaQueries[0], /ratio:16:9/);
  assert.doesNotMatch(konaQueries[1], /ratio:/);
  assert.ok(calls.some(u => u.searchParams.get('page') === '2' && u.searchParams.has('ratios')));
});

test('size-only empty state counts visible verified subjects and clears only size selections', () => {
  const h = harness({ setSettings() {} });
  const i = { source: 'safebooru', id: 'safebooru:1', medium: 'illustration', purity: 'sfw', tone: 'warm',
    tags: ['fog'], width: 3840, height: 2159 };
  const identity = { id: 'danbooru:fog', safebooru: ['fog'], dynamic: true, category: 0 };
  Object.assign(h.state, { animeOnly: true, ratio: '16:9', resolution: 'uhd', aiMode: true, tone: 'warm', query: '晨雾' });
  h.run('updateAiResults(' + JSON.stringify({ identity, items: [], excludedBySize: [i, { ...i, id: 'wrong', tags: ['other'] }] }) + ')');
  const empty = h.$('#empty-state span');
  assert.match(empty.textContent, /16:9.*2160\+/);
  const link = empty.children.at(-1);
  assert.match(link.textContent, /1 张/);
  link.fire('click');
  assert.equal(h.state.filtered[0].id, i.id);
  assert.deepEqual([h.state.ratio, h.state.resolution, h.state.tone, h.state.query], ['any', 'any', 'warm', '晨雾']);
  assert.equal(h.state.aiMeta.identity.id, identity.id);
});

test('work and general tags reach all three sites with mixed orientation and tier selections', async () => {
  for (const [prompt, tag, category] of [['花火剧场', 'firework_theater', 3], ['水墨庭院', 'ink_garden', 0]]) {
    const title = tag.replaceAll('_', ' ');
    const result = await search({ prompt, identityCache: new Map(),
      context: { ...context, ratio: ['16:10', 'portrait'], resolution: ['qhd', 'uhd'] },
      fetchFn: async url => {
        const u = new URL(url), q = u.searchParams;
        if (u.pathname === '/wiki_pages.json') return json([wiki(tag, prompt, category)]);
        if (u.pathname === '/tag_aliases.json') return json([]);
        if (u.pathname === '/tag.json') return json([{ name: tag, type: category }]);
        if (u.host === 'wallhaven.cc') {
          const post = { ...wall('land', 66, 2560, 1600), tags: [{ name: title, id: 66, category: category === 3 ? 'Series' : 'Art' }] };
          if (u.pathname === '/tag/search') return directoryResponse(u, [66]);
          if (u.pathname === '/api/v1/tag/66') return tagResponse(post.tags[0]);
          if (q.get('q') === 'id:66' && q.has('ratios')) {
            assert.equal(q.get('ratios'), '16x10,portrait');
            assert.equal(q.get('atleast'), '1440x1440');
          }
          return json({ data: [post] });
        }
        assert.match(q.get('tags'), /width:>=1440 height:>=1440/);
        const safe = u.host === 'safebooru.org';
        return json([{ id: 1, width: 1440, height: 2560, rating: safe ? 'general' : 's',
          tags: tag, file_url: 'https://' + u.host + '/p.jpg' }]);
      } });
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.items.map(i => i.source).sort(), ['konachan', 'safebooru', 'wallhaven']);
    assert.ok(result.items.every(i => matchesCharacter(i, result.identity) && !i.genres.includes('people')));
  }
});

test('changing a size selector in active AI results resubmits the new selections', async () => {
  const receipts = [];
  const h = harness({ setSettings() {}, aiSearch: async (id, prompt, context) => {
    receipts.push(context);
    return { ok: true, items: [] };
  } });
  Object.assign(h.state, { query: '晨雾', aiMode: true, aiResults: [], animeOnly: true, ratio: '16:9' });
  h.$('#search').value = '晨雾';
  h.run('buildFilters()');
  const ratio = h.$('#ratio-block').children.findLast(b => b.textContent === 'PORT');
  ratio.fire('click', { ctrlKey: true });
  await new Promise(setImmediate);
  assert.deepEqual(Array.from(receipts[0].ratio), ['16:9', 'portrait']);
  assert.equal(h.$('#empty-state span').children.length, 0);
});

test('stored mixed size selections survive reopening and invalid selections are rejected', t => {
  const fs = require('node:fs'), path = require('node:path');
  const { Store } = require('../core/store');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wsp-size-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = { ratio: ['portrait', '16:9'], resolution: ['qhd', 'uhd'] };
  new Store(root).setSettings(settings);
  const stored = new Store(root);
  assert.deepEqual(stored.state.settings.ratio, settings.ratio);
  assert.deepEqual(stored.state.settings.resolution, settings.resolution);
  stored.setSettings({ ratio: ['any', 'invalid'] });
  assert.equal(new Store(root).state.settings.ratio, 'any');
});

test('explicit works require character ownership before any post request, including with natural modifiers', async () => {
  for (const [work, title, accepted] of [['原神', 'asuka', false], ['原神', 'asuka_(eva)', false], ['福音战士', 'asuka_(eva)', true]]) {
    const prompt = '《' + work + '》中的角色明日香的高清壁纸';
    const queries = [], posts = [];
    const result = await search({ prompt, context, identityCache: new Map(), fetchFn: async url => {
      const u = new URL(url), q = u.searchParams.get('search[other_names_match]');
      if (q) {
        queries.push(q);
        return json(q === '明日香' ? [wiki(title, q, 4)] : q === work ? [wiki(work === '原神' ? 'genshin' : 'eva', q, 3)] : []);
      }
      if (u.hostname === 'safebooru.org') {
        posts.push(url);
        return json([{ id: 5, rating: 'general', tags: title + ' eva genshin', width: 3840, height: 2160,
          file_url: 'https://safebooru.org/crossover.jpg' }]);
      }
      return json(u.hostname === 'wallhaven.cc' ? { data: [] } : []);
    }, fallbackSearch: assert.fail });
    assert.deepEqual(queries.sort(), ['明日香', work].sort());
    assert.equal(result.identity.name, prompt);
    assert.equal(Boolean(posts.length), accepted);
    assert.deepEqual(result.items.map(i => i.id), accepted ? ['safebooru:5'] : []);
    if (!accepted) assert.equal(result.characterStatus, 'characterPending');
  }
  for (const prompt of ['明日香的壁纸', '明日香高清壁纸']) {
    const identity = await resolveTag(prompt, null, async url => {
      const q = new URL(url).searchParams.get('search[other_names_match]');
      return json(q ? [wiki('asuka', '明日香', 4)] : []);
    }, signal, new Map());
    assert.equal(identity.tag, 'asuka');
    assert.equal(identity.name, prompt);
  }
});

test('Wallhaven rejects color homonyms and conflicting character IDs in either discovery order', async () => {
  for (const ids of [[11, 22], [22, 11], [11], [22]]) {
    const receipts = [];
    const result = await search({ prompt: '琥珀', context, identityCache: new Map(), fetchFn: async url => {
      const u = new URL(url);
      if (u.pathname === '/wiki_pages.json') return json([wiki('amber', '琥珀', 4)]);
      if (u.hostname === 'safebooru.org') return json([{ id: 1, rating: 'general', tags: 'amber',
        width: 3840, height: 2160, file_url: 'https://safebooru.org/test.jpg' }]);
      if (u.hostname !== 'wallhaven.cc') return json([]);
      const q = u.searchParams.get('q');
      receipts.push(q || u.pathname);
      const data = ids.map(id => ({ ...wall('w' + id, id, 3840, 2160), tags: [{
        id, name: 'Amber', category: ids.length === 1 && id === 11 ? 'Colors' : 'Characters'
      }] }));
      if (u.pathname === '/tag/search') {
        if (ids[0] === 11 && ids.length === 2) {
          const html = await directoryResponse(u, ids).text();
          return new Response(html.replace('<div class="taglist-stats">', '<div class="taglist-stats"><section>stats</section>'));
        }
        return directoryResponse(u, [ids[Number(u.searchParams.get('page')) - 1]], ids.length);
      }
      if (u.pathname.startsWith('/api/v1/tag/')) return tagResponse(data.find(post =>
        u.pathname.endsWith('/' + post.tags[0].id)).tags[0]);
      return json({ data });
    } });
    assert.deepEqual(result.issues, []);
    assert.deepEqual(receipts.filter(q => q.startsWith('/api/v1/tag/')).sort(), ids.map(id => '/api/v1/tag/' + id).sort());
    const accept = ids.length === 1 && ids[0] === 22;
    assert.equal(receipts.some(q => q.startsWith('id:')), accept);
    assert.deepEqual(result.items.map(i => i.source).sort(), accept ? ['safebooru', 'wallhaven'] : ['safebooru']);
  }
});

test('generic AI preserves mixed ratios and refills when raw Wallhaven rows fail the selected size', async () => {
  const pages = [], ratio = ['16:9', 'portrait'];
  const h = harness({ setSettings() {}, aiSearch: (_, prompt, ctx) => search({ prompt, context: ctx,
    fetchFn: async () => json({}), providers: { wallhavenPage: async opts => {
      pages.push([opts.ratio, opts.page]);
      const make = (id, height) => ({ id, source: 'wallhaven', title: 'anime illustration', medium: 'illustration',
        width: 3840, height, fullUrl: 'https://w.wallhaven.cc/' + id });
      if (opts.page === 2) return { items: [make('visible', 2160)] };
      return { items: Array.from({ length: 20 }, (_, i) => make('wrong' + i, 1080)), nextPage: 2 };
    } } }) });
  Object.assign(h.state, { ...context, ratio, aiMode: true });
  h.$('#search').value = 'night';
  await h.run('submitAiSearch()');
  assert.deepEqual(Array.from(pages[0][0]), ratio);
  assert.equal(pages[1][1], 2);
  assert.deepEqual(Array.from(h.state.filtered, i => i.id), ['visible']);
});

test('AI refills cold UHD pages and combines unique warm results across the fallback query', async () => {
  const pages = [];
  const make = (id, tone, portrait = false) => ({ id, source: 'wallhaven', title: 'night illustration',
    medium: 'illustration', width: portrait ? 2160 : 3840, height: portrait ? 3840 : 2160, tone,
    fullUrl: 'https://w.wallhaven.cc/' + id });
  const h = harness({ setSettings() {}, aiSearch: (_, prompt, ctx) => search({ prompt, context: ctx,
    fetchFn: async () => json({}), providers: { wallhavenPage: async opts => {
      const fallback = opts.ratio === 'any';
      pages.push([fallback, opts.page]);
      if (fallback) return { items: Array.from({ length: 12 }, (_, i) => make('warm' + i, 'warm')), nextPage: 2 };
      if (opts.page === 1) return { items: Array.from({ length: 12 }, (_, i) => make('cold' + i, 'cool')), nextPage: 2 };
      return { items: Array.from({ length: 12 }, () => make('warm0', 'warm', true)) };
    } } }) });
  Object.assign(h.state, { ...context, tone: 'warm', ratio: ['16:9', 'portrait'], aiMode: true });
  h.$('#search').value = 'night';
  await h.run('submitAiSearch()');
  assert.deepEqual(pages, [[false, 1], [false, 2], [true, 1]]);
  assert.equal(h.state.filtered.length, 12);
  assert.equal(new Set(h.state.filtered.map(i => i.fullUrl)).size, 12);
  assert.ok(h.state.filtered.every(i => i.tone === 'warm'));
  assert.equal(h.state.filtered.find(i => i.id === 'warm0').width, 2160);
});

test('relaxing a submitted ordinary query invalidates its key and cursor and Enter searches relaxed sizes', async () => {
  const requests = [];
  const i = { id: 'narrow', title: 'anime night illustration', width: 2560, height: 1440, medium: 'illustration' };
  const h = harness({ setSettings() {}, searchSources: async (_, genre, filters) => {
    requests.push(filters);
    return { items: [i], failed: [], wallhavenNextPage: 5 };
  } });
  Object.assign(h.state, context, { sources: [{ searchable: true, configured: true }] });
  const input = h.$('#search');
  h.document.activeElement = input;
  input.value = 'night'; input.fire('input');
  h.document.fire('keydown', { key: 'Enter' });
  await new Promise(setImmediate);
  assert.equal(h.state.filtered.length, 0);
  h.$('#empty-state span').children.at(-1).fire('click');
  assert.equal(h.state.filtered[0].id, 'narrow');
  assert.equal(h.run('onlineSearchKey'), '');
  assert.equal(h.run('wallhavenMorePage()'), undefined);
  h.document.fire('keydown', { key: 'Enter' });
  await new Promise(setImmediate);
  assert.deepEqual(requests.map(f => [f.ratio, f.resolution]), [['16:9', 'uhd'], ['any', 'any']]);
});

test('empty keyword size hints count and reveal only the active all, saved or history scope', () => {
  for (const [scope, count] of [['all', 3], ['saved', 2], ['history', 1]]) {
    const h = harness({ setSettings() {} });
    const images = ['one', 'two', 'three'].map(id => ({ id, width: 1920, height: 1080, title: 'studio photography' }));
    Object.assign(h.state, { scope, items: images, history: images.slice(0, 1), resolution: 'uhd' });
    h.run('setFavorites')(images.slice(0, 2));
    h.run('renderSearch()');
    assert.equal(h.state.filtered.length, 0);
    const link = h.$('#empty-state span').children.at(-1);
    assert.match(link.textContent, new RegExp(count + ' 张'));
    link.fire('click');
    assert.deepEqual(Array.from(h.state.filtered, i => i.id), images.slice(0, count).map(i => i.id));
  }
});

test('popular Wallhaven results use one verified tag across aliases and pages of wallpapers', async () => {
  const calls = [], posts = [];
  const tag = { id: 51, name: 'Nova Archer (Sky City)', alias: 'Blue Archer', category: 'Characters' };
  const nearby = { id: 61, name: 'Nova Archer costume', alias: 'Blue Archer cosplay', category: 'Characters' };
  const result = await search({ prompt: '蓝弓手', context, identityCache: new Map(), fetchFn: async url => {
    const u = new URL(url), q = u.searchParams;
    if (u.pathname === '/wiki_pages.json') return json([wiki('blue_archer_(sky_city)', '蓝弓手', 4)]);
    if (u.host !== 'wallhaven.cc') return json([]);
    if (u.pathname === '/tag/search') return directoryResponse(u, [61, 51, 51]);
    if (u.pathname.startsWith('/api/v1/tag/')) {
      calls.push(u.pathname);
      return tagResponse(u.pathname.endsWith('/51') ? tag : nearby);
    }
    assert.equal(q.get('q'), 'id:51');
    posts.push(q.get('q'));
    return json({ data: Array.from({ length: 5 }, (_, i) => ({
      ...wall('p' + q.get('page') + i, 51, 3840, 2160),
      tags: [tag, { id: 80, name: 'Sky City Adventures', alias: i ? 'Sky City' : '', category: 'Series' }]
    })), meta: { last_page: 700 } });
  } });
  assert.deepEqual(calls.sort(), ['/api/v1/tag/51', '/api/v1/tag/61']);
  assert.equal(result.identity.wallhavenTag.id, 51);
  assert.equal(posts.length, 3);
  assert.equal(result.items.length, 12);
  assert.ok(result.items.every(i => !i.id.endsWith('0') && matchesCharacter(i, result.identity)));
});

test('incomplete Wallhaven directory or missing tag metadata never claims the remaining ID', async () => {
  for (const problem of ['too many pages', 'unexpected HTML', 'truncated row', 'missing pager', 'wrong page', 'missing metadata', 'tag HTTP 503', 'foreign qualifier', 'foreign alias', 'unclosed section']) {
    const posts = [];
    const result = await search({ prompt: '蓝弓手', context, identityCache: new Map(), fetchFn: async url => {
      const u = new URL(url);
      if (u.pathname === '/wiki_pages.json') return json([wiki('blue_archer_(sky_city)', '蓝弓手', 4)]);
      if (u.host === 'safebooru.org') return json([{ id: 23, width: 3840, height: 2160, rating: 'general',
        tags: 'blue_archer_(sky_city)', file_url: 'https://safebooru.org/post.jpg' }]);
      if (u.host !== 'wallhaven.cc') return json([]);
      if (u.pathname === '/tag/search') {
        if (problem === 'too many pages') return directoryResponse(u, [51], 4);
        if (problem === 'unexpected HTML') return new Response('<html>Connection check</html>');
        if (problem === 'wrong page' && u.searchParams.get('page') === '2') u.searchParams.set('page', '1');
        const page = directoryResponse(u, [51, 61], problem === 'wrong page' ? 2 : 1);
        if (problem === 'unclosed section') return new Response((await page.text()).replace('</section>', ''));
        if (problem === 'truncated row') return new Response((await page.text()).replace('class="taglist-name"', 'class="broken"'));
        if (problem === 'missing pager') return new Response((await page.text()).replace('</section>', '<ul class="pagination"></ul></section>'));
        return page;
      }
      if (u.pathname.startsWith('/api/v1/tag/')) {
        const id = Number(u.pathname.split('/').at(-1));
        if (id === 61 && problem === 'tag HTTP 503') return new Response('', { status: 503 });
        if (id === 61 && problem === 'missing metadata') return json({ data: { id } });
        return tagResponse({ id, name: problem === 'foreign qualifier' ? 'Blue Archer (Winter)' : 'Blue Archer',
          alias: problem === 'foreign alias' ? 'Blue Archer (Winter)' : 'Blue Archer', category: id === 51 ? 'Characters' : 'Colors' });
      }
      posts.push(url); return json({ data: [] });
    } });
    assert.equal(result.identity.wallhavenTag, undefined, problem);
    assert.equal(posts.length, 0, problem);
    assert.deepEqual(result.items.map(i => i.source), ['safebooru'], problem);
  }
});

test('a foreign character alias excludes Sky City crossover art at discovery and detail verification', async () => {
  for (const conflict of ['metadata', 'detail']) {
    let postQueries = 0;
    const tag = { id: 11, name: 'Blue Archer', category: 'Characters', alias: 'Blue Archer (Winter)' };
    const result = await search({ prompt: '蓝弓手', context, identityCache: new Map(), fetchFn: async url => {
      const u = new URL(url);
      if (u.pathname === '/wiki_pages.json') return json([wiki('blue_archer_(sky_city)', '蓝弓手', 4)]);
      if (u.host !== 'wallhaven.cc') return json([]);
      if (u.pathname === '/tag/search') return directoryResponse(u, [11]);
      if (u.pathname === '/api/v1/tag/11') return tagResponse({ ...tag, alias: conflict === 'metadata' ? tag.alias : '' });
      assert.equal(u.searchParams.get('q'), 'id:11');
      postQueries++;
      return json({ data: [{ ...wall('crossover', 11, 3840, 2160),
        tags: [tag, { name: 'Sky City', category: 'Series' }, { name: 'Winter', category: 'Series' }] }] });
    } });
    assert.equal(postQueries > 0, conflict === 'detail');
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.items, []);
  }
});

for (const first of ['neutral', 'conflict']) {
  test('Wallhaven detail revokes the shared tag ID with ' + first + ' first', async () => {
    const tag = { id: 11, name: 'Blue Archer', category: 'Characters', alias: '' };
    const token = 'blue_archer_(sky_city)';
    const frames = [];
    const withdrawals = [];
    let conflictFrame;
    const result = await search({ prompt: '蓝弓手', context, identityCache: new Map(),
      onProgress: frame => {
        frames.push(frame.items.map(i => i.id));
        if (frame.revokedWallhavenTagId) withdrawals.push(frame.revokedWallhavenTagId);
      }, fetchFn: async url => {
        const u = new URL(url);
        if (u.pathname === '/wiki_pages.json') return json([wiki(token, '蓝弓手', 4)]);
        if (u.pathname === '/tag_aliases.json') return json([]);
        if (u.pathname === '/tag.json') return json([{ name: token, type: 4 }]);
        if (u.host !== 'wallhaven.cc') {
          const safe = u.host === 'safebooru.org';
          return json([{ id: 1, tags: token, width: 3840, height: 2160,
            rating: safe ? 'general' : 's', file_url: 'https://' + u.host + '/post.jpg' }]);
        }
        if (u.pathname === '/tag/search') return directoryResponse(u, [11]);
        if (u.pathname === '/api/v1/tag/11') return tagResponse(tag);
        if (u.pathname === '/api/v1/search') {
          assert.equal(u.searchParams.get('q'), 'id:11');
          return json({ data: [first, first === 'neutral' ? 'conflict' : 'neutral'].map(id =>
            ({ id, category: 'anime', purity: 'sfw' })) });
        }
        const id = u.pathname.split('/').at(-1);
        if (id === 'conflict') conflictFrame = frames.length;
        return json({ data: { ...wall(id, 11, 3840, 2160), tags: [
          { ...tag, alias: id === 'conflict' ? 'Blue Archer (Winter)' : '' }, { name: 'Sky City', category: 'Series' }
        ] } });
      } });
    const otherSites = ['konachan:1', 'safebooru:1'];
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.items.map(i => i.id).sort(), otherSites);
    assert.equal(result.identity.wallhavenTag, undefined);
    assert.ok(Number.isInteger(conflictFrame));
    assert.equal(frames.slice(0, conflictFrame).some(ids => ids.includes('wallhaven:neutral')), first === 'neutral');
    assert.ok(frames.slice(conflictFrame).every(ids => ids.every(id => !id.startsWith('wallhaven:'))));
    assert.deepEqual(frames.at(-1).sort(), otherSites);
    assert.deepEqual([...new Set(withdrawals)], [11]);
    assert.equal(result.revokedWallhavenTagId, 11);
  });
}

test('Wallhaven checks inline tag evidence past the twelfth result before publishing the batch', async () => {
  const tag = { id: 11, name: 'Blue Archer', category: 'Characters', alias: '' };
  const shown = [];
  const result = await search({ prompt: '蓝弓手', context, identityCache: new Map(),
    onProgress: frame => shown.push(...frame.items), fetchFn: async url => {
      const u = new URL(url);
      if (u.pathname === '/wiki_pages.json') return json([wiki('blue_archer_(sky_city)', '蓝弓手', 4)]);
      if (u.host !== 'wallhaven.cc') return json([]);
      if (u.pathname === '/tag/search') return directoryResponse(u, [11]);
      if (u.pathname === '/api/v1/tag/11') return tagResponse(tag);
      return json({ data: Array.from({ length: 13 }, (_, i) => ({ ...wall('pic' + i, 11, 3840, 2160),
        tags: [{ ...tag, alias: i === 12 ? 'Blue Archer (Winter)' : '' }, { name: 'Sky City', category: 'Series' }] })) });
    } });
  assert.deepEqual(result.issues, []);
  assert.deepEqual(shown.map(i => i.id), []);
  assert.deepEqual(result.items, []);
  assert.equal(result.revokedWallhavenTagId, 11);
});

for (const mode of ['ordinary', 'AI']) {
  test(mode + ' shows warm second-page cards from all three character sources', async () => {
    const token = 'asagiri_yuki', prompt = '朝雾雪';
    const tag = { id: 71, name: 'Asagiri Yuki', category: 'Characters' };
    const pages = new Map(), filters = [];
    const fetchFn = async url => {
      const u = new URL(url), q = u.searchParams;
      if (u.pathname === '/wiki_pages.json') return json([wiki(token, prompt, 4)]);
      if (u.host === 'danbooru.donmai.us') return json([]);
      if (u.pathname === '/tag.json') return json([{ name: token, type: 4 }]);
      if (u.pathname === '/tag/search') return directoryResponse(u, [71]);
      if (u.pathname === '/api/v1/tag/71') return tagResponse({ ...tag, alias: '' });
      const safe = u.host === 'safebooru.org', wh = u.host === 'wallhaven.cc';
      const page = safe ? Number(q.get('pid')) + 1 : Number(q.get('page'));
      if (!pages.has(u.host)) pages.set(u.host, []);
      pages.get(u.host).push(page);
      const rows = Array.from({ length: page === 1 ? (wh ? 24 : 80) : 12 }, (_, i) => {
        const id = page * 100 + i;
        const word = page === 1 && i % 2 === 0 ? 'night' : 'sunset';
        const width = page === 1 && i % 2 === 1 ? 1920 : 3840, height = width * 9 / 16;
        return wh ? { ...wall(String(id), 71, width, height), tags: [tag, { name: word }] } :
          { id, width, height, tags: token + ' ' + word, rating: safe ? 'general' : 's',
            file_url: 'https://' + u.host + '/' + id + '.jpg' };
      });
      return json(wh ? { data: rows, meta: { last_page: 3 } } : rows);
    };
    const run = (prompt, context) => {
      filters.push(context.tone);
      return search({ prompt, context, fetchFn, identityCache: new Map() });
    };
    const h = harness({ aiSearch: (_id, prompt, ctx) => run(prompt, ctx),
      searchSources: (prompt, _genre, ctx) => run(prompt, ctx) });
    Object.assign(h.state, { ...context, query: prompt, tone: 'warm', aiMode: mode === 'AI' });
    h.$('#search').value = prompt;
    await h.run(mode === 'AI' ? 'submitAiSearch()' : 'submitSearch()');
    assert.deepEqual(filters, ['warm']);
    for (const host of ['safebooru.org', 'konachan.net', 'wallhaven.cc']) assert.deepEqual(pages.get(host), [1, 2], host);
    const expected = ['safebooru', 'konachan', 'wallhaven'].flatMap(site =>
      Array.from({ length: 12 }, (_, i) => site + ':' + (200 + i)));
    assert.deepEqual(Array.from(h.state.filtered, i => i.id).sort(), expected.sort());
    for (const site of ['safebooru', 'konachan', 'wallhaven']) {
      h.$('#grid').scrollTop = h.run('galleryLayout.boxes').get(site + ':200').y;
      h.run('paintVisibleCards()');
      assert.ok(h.run('cardsById').has(site + ':200'));
    }
  });
}

test('explicit request and tag withdrawal closes streamed detail and invalidates both registered actions', async () => {
  const calls = { export: 0, apply: 0 };
  const h = harness({ readStatus: async () => ({ ok: true, monitors }),
    saveImageAs: async () => { calls.export++; return { ok: true }; },
    apply: async () => { calls.apply++; return { ok: false }; } }, false);
  const item = { source: 'wallhaven', id: 'wallhaven:x', tags: ['wallhaven:id:11'], title: 'Archer',
    medium: 'illustration', fullUrl: 'https://w.wallhaven.cc/x.jpg', width: 3840, height: 2160 };
  const identity = { name: 'archer', wallhavenTag: { id: 11 } };
  Object.assign(h.state, { aiBusy: true, animeOnly: true });
  const emit = (id, result) => h.events.get('ai:progress')({ id, result });
  const previous = h.run('aiRequestId');
  const other = { ...item, source: 'konachan', id: 'konachan:1' };
  emit(previous, { items: [other], identity });
  h.run('cardsById').get(other.id).fire('click');
  emit(previous, { items: [other], revokedWallhavenTagId: 11 });
  assert.equal(h.state.current, other);
  const request = h.run('++aiRequestId');
  emit(request, { items: [item], identity });
  const card = h.run('cardsById').get(item.id);
  card.fire('click');
  await h.images.at(-1).onload();
  await new Promise(setImmediate);
  assert.equal(h.run('previewReady()'), true);
  const save = h.$('#btn-save'), apply = h.$('#apply-bar');
  emit(previous, { items: [], revokedWallhavenTagId: 11 });
  emit(request, { items: [], revokedWallhavenTagId: 12 });
  emit(request, { items: [] });
  assert.equal(h.state.current, item);
  emit(request, { items: [], revokedWallhavenTagId: 11 });
  save.fire('click');
  apply.fire('click');
  assert.deepEqual(calls, { export: 0, apply: 0 });
  assert.ok(h.$('#detail').classList.contains('is-closing') || !h.$('#detail').classList.contains('is-open'));
  card.fire('click');
  save.fire('click');
  assert.deepEqual(calls, { export: 0, apply: 0 });
});

for (const delivery of ['progress', 'final']) {
  test('stopped search withdraws retained cards on late ' + delivery, async () => {
    const requests = [], canceled = [], exported = [], applied = [];
    const h = harness({
      aiSearch: id => new Promise(resolve => requests.push({ id, resolve })),
      aiCancel: id => canceled.push(id),
      readStatus: async () => ({ ok: true, monitors }),
      saveImageAs: async item => { exported.push(item); return { ok: true }; },
      apply: async ({ item }) => { applied.push(item); return { ok: true, style: 'fill', targetCount: 1 }; }
    }, false);
    const old = { source: 'wallhaven', id: 'wallhaven:x', tags: ['wallhaven:id:11'], title: 'Archer',
      medium: 'illustration', fullUrl: 'https://w.wallhaven.cc/x.jpg', width: 3840, height: 2160 };
    const other = { ...old, source: 'konachan', id: 'konachan:1' };
    const next = { ...old, fullUrl: 'https://w.wallhaven.cc/next.jpg' };
    const frame = { ok: true, items: [old, other], identity: { name: 'archer', wallhavenTag: { id: 11 } } };
    const withdrawal = { ...frame, revokedWallhavenTagId: 11 };
    const progress = (request, result) => h.events.get('ai:progress')({ id: request.id, result });
    const cards = h.run('cardsById');
    const open = async card => {
      card.fire('click');
      await h.images.at(-1).onload();
      await new Promise(setImmediate);
      assert.equal(h.run('previewReady()'), true);
    };
    const act = async () => {
      h.$('#btn-save').fire('click');
      h.$('#apply-bar').fire('click');
      await new Promise(setImmediate);
    };

    h.state.animeOnly = true;
    h.$('#search').value = 'Archer';
    const firstSearch = h.run('submitAiSearch()');
    const first = requests[0];
    progress(first, frame);
    h.$('#btn-ai-cancel').fire('click');
    assert.deepEqual(canceled, [first.id]);
    assert.ok(h.run('aiRequestId') > first.id);
    const oldCard = cards.get(old.id);
    await open(oldCard);
    assert.equal(h.state.current, old);
    if (delivery === 'progress') progress(first, withdrawal);
    else {
      first.resolve(withdrawal);
      await firstSearch;
    }
    assert.deepEqual(Array.from(cards.keys()), [other.id]);
    assert.deepEqual(Array.from(h.state.filtered), [other]);
    assert.equal(oldCard.isConnected, false);
    assert.equal(h.state.current, null);
    oldCard.fire('click');
    assert.equal(h.state.current, null);
    await act();
    assert.deepEqual(exported, []);
    assert.deepEqual(applied, []);

    await open(cards.get(other.id));
    progress(first, withdrawal);
    await act();
    assert.deepEqual(exported, [other]);
    assert.deepEqual(applied, [other]);
    h.$('#btn-close').fire('click');
    const nextSearch = h.run('submitAiSearch()');
    const second = requests[1];
    const nextFrame = { ...frame, items: [next] };
    progress(second, nextFrame);
    await open(cards.get(next.id));
    progress(first, withdrawal);
    if (delivery === 'progress') {
      first.resolve(withdrawal);
      await firstSearch;
    }
    assert.equal(h.state.current, next);
    assert.deepEqual(Array.from(h.state.filtered), [next]);
    await act();
    assert.deepEqual(exported, [other, next]);
    assert.deepEqual(applied, [other, next]);

    const final = { ...nextFrame, excludedBySize: [next] };
    if (delivery === 'progress') progress(second, { items: [], revokedWallhavenTagId: 11 });
    else final.revokedWallhavenTagId = 11;
    second.resolve(final);
    await nextSearch;
    assert.equal(cards.has(next.id), false);
    assert.equal(h.state.aiResults.length, 0);
  });
}
