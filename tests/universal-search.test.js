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
const { identityIndex } = require('../test-support/identity-index');
const json = Response.json.bind(Response);

// The character and the work are independently typed, including for unsuffixed names.
function workEvidence(u, character, work) {
  if (u.hostname !== 'danbooru.donmai.us') return;
  if (u.pathname === '/wiki_pages/' + character + '.json') return json({ title: character, body: 'Character from [[' + work + ']].' });
  if (u.pathname === '/tags.json' && u.searchParams.get('search[name]') === work) return json([{ name: work, category: 3 }]);
}
const seriesTag = name => ({ name, category: 'Series', id: 870 });

test('literal wiki evidence resolves arbitrary characters, series and subjects, merging active aliases', async () => {
  for (const [word, title, category] of [['烟雨', 'misty_rain', 0], ['镜中城', 'mirror_city', 3], ['朝雾雪', 'yuki', 4]]) {
    const calls = [], cache = new Map();
    async function read(url) {
      const u = new URL(url); calls.push(u.pathname);
      assert.equal(u.host, 'danbooru.donmai.us');
      const evidence = workEvidence(u, title, 'mirror_city');
      if (evidence) return evidence;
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
    if (category === 4) assert.deepEqual(result.safebooru, [title, 'mirror_city']);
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
  dimension_x: width, dimension_y: height, tags: [{ id: tag, name: 'Asuka Langley Soryu', category: 'Characters' }, seriesTag('evangelion')],
  path: 'https://w.wallhaven.cc/full/' + id + '.jpg' });

test('three sites verify their own tags, refill by passing count and deduplicate across ratio relaxation', async () => {
  const calls = [], prompt = '明日香', tag = 'souryuu_asuka_langley', kona = 'soryu_asuka_langley';
  const fetchFn = async url => {
    const u = new URL(url), q = u.searchParams; calls.push(u);
    const evidence = workEvidence(u, tag, 'evangelion');
    if (evidence) return evidence;
    if (u.pathname === '/wiki_pages.json') return json([wiki(tag, prompt, 4)]);
    if (u.pathname === '/tag_aliases.json') return json([]);
    if (u.pathname === '/tag.json' && q.get('name') === 'evangelion') return json([{ name: 'evangelion', type: 3 }]);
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
    return json([expected, 'wrong', expected].map((tag, i) => ({ id: i === 2 ? 0 : i, tags: tag + ' evangelion', width: 5333, height: 3000,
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

test('explicit works use only the verified copyright after a foreign character is excluded', async () => {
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
    assert.ok(queries.includes('明日香') && queries.includes(work));
    assert.equal(result.identity.name, prompt);
    assert.ok(posts.length);
    assert.deepEqual(result.items.map(i => i.id), ['safebooru:5']);
    if (!accepted) {
      assert.ok(queries.includes('明日香(' + work + ')'));
      assert.equal(result.identity.status, 'work_fallback');
      assert.ok(posts.every(url => new URL(url).searchParams.get('tags').startsWith('genshin ')));
    }
  }
  for (const prompt of ['明日香的壁纸', '明日香高清壁纸']) {
    const identity = await resolveTag(prompt, null, async url => {
      const u = new URL(url), q = u.searchParams.get('search[other_names_match]');
      return workEvidence(u, 'asuka', 'eva') || json(q ? [wiki('asuka', '明日香', 4)] : []);
    }, signal, new Map());
    assert.equal(identity.tag, 'asuka');
    assert.equal(identity.workTag, 'eva');
    assert.equal(identity.name, prompt);
  }
});

test('Wallhaven rejects color homonyms and conflicting character IDs in either discovery order', async () => {
  for (const ids of [[11, 22], [22, 11], [11], [22]]) {
    const receipts = [];
    const result = await search({ prompt: '琥珀', context, identityCache: new Map(), fetchFn: async url => {
      const u = new URL(url);
      const evidence = workEvidence(u, 'amber', 'mirror_city');
      if (evidence) return evidence;
      if (u.pathname === '/wiki_pages.json') return json([wiki('amber', '琥珀', 4)]);
      if (u.hostname === 'safebooru.org') return json([{ id: 1, rating: 'general', tags: 'amber mirror_city',
        width: 3840, height: 2160, file_url: 'https://safebooru.org/test.jpg' }]);
      if (u.hostname !== 'wallhaven.cc') return json([]);
      const q = u.searchParams.get('q');
      receipts.push(q || u.pathname);
      const data = ids.map(id => ({ ...wall('w' + id, id, 3840, 2160), tags: [{
        id, name: 'Amber', category: ids.length === 1 && id === 11 ? 'Colors' : 'Characters'
      }, seriesTag('mirror_city')] }));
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
    const evidence = workEvidence(u, 'blue_archer_(sky_city)', 'sky_city');
    if (evidence) return evidence;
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
      const evidence = workEvidence(u, 'blue_archer_(sky_city)', 'sky_city');
      if (evidence) return evidence;
      if (u.pathname === '/wiki_pages.json') return json([wiki('blue_archer_(sky_city)', '蓝弓手', 4)]);
      if (u.host === 'safebooru.org') return json([{ id: 23, width: 3840, height: 2160, rating: 'general',
        tags: 'blue_archer_(sky_city) sky_city', file_url: 'https://safebooru.org/post.jpg' }]);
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
      const evidence = workEvidence(u, 'blue_archer_(sky_city)', 'sky_city');
      if (evidence) return evidence;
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
        const evidence = workEvidence(u, 'blue_archer_(sky_city)', 'sky_city');
        if (evidence) return evidence;
        if (u.pathname === '/wiki_pages.json') return json([wiki(token, '蓝弓手', 4)]);
        if (u.pathname === '/tag_aliases.json') return json([]);
        if (u.pathname === '/tag.json') return json([{ name: token, type: 4 }, { name: 'sky_city', type: 3 }]);
        if (u.host !== 'wallhaven.cc') {
          const safe = u.host === 'safebooru.org';
          return json([{ id: 1, tags: token + ' sky_city', width: 3840, height: 2160,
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
      const evidence = workEvidence(u, 'blue_archer_(sky_city)', 'sky_city');
      if (evidence) return evidence;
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
      const evidence = workEvidence(u, token, 'mirror_city');
      if (evidence) return evidence;
      if (u.pathname === '/wiki_pages.json') return json([wiki(token, prompt, 4)]);
      if (u.host === 'danbooru.donmai.us') return json([]);
      if (u.pathname === '/tag.json') return json(q.get('name') === 'mirror_city' ? [{ name: 'mirror_city', type: 3 }] : [{ name: token, type: 4 }]);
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
        return wh ? { ...wall(String(id), 71, width, height), tags: [tag, seriesTag('mirror_city'), { name: word }] } :
          { id, width, height, tags: token + ' mirror_city ' + word, rating: safe ? 'general' : 's',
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

test('qualified Wiki search narrows eleven exact aliases by verified copyright before the detail budget', async () => {
  const name = '汐', work = 'The Moon Archive', lookup = name + '(M.A.)', tag = 'tide_(moon_archive)';
  const page = Array.from({ length: 10 }, (_, i) => wiki('tide_(foreign_' + i + ')', lookup, 4));
  const old = 'old_(moon_archive)';
  const { fetchFn, calls } = identityIndex({ pages: { [name]: [wiki('tide_(foreign)', name, 4)],
    [work]: [wiki('moon_archive', work, 3)], [lookup]: [...page, wiki(old, lookup, 4)] },
    types: { [tag]: 4 }, aliases: { [old]: [{ status: 'active', antecedent_name: old, consequent_name: tag }] } });
  const result = await resolveTag('《The Moon Archive》（M.A.）中的角色汐', null, fetchFn, signal, new Map());
  assert.equal(result.status, 'exact_character');
  assert.deepEqual(result.safebooru, [tag, 'moon_archive']);
  const words = calls.map(c => c.u.searchParams.get('search[other_names_match]')).filter(Boolean);
  assert.ok(words.indexOf('M.A.') < words.indexOf(work));
  assert.ok(words.includes(lookup));
  assert.ok(calls.filter(c => c.u.pathname === '/tag_aliases.json').length <= 3);
});

test('both orders retain multiword names and original single-character names after compatibility normalization', async () => {
  const work = 'The Moon Archive', name = 'Silver Tide';
  const { fetchFn } = identityIndex({ pages: { [work]: [wiki('moon_archive', work, 3)],
    [name]: [wiki('silver_tide_(moon_archive)', name, 4)], 汐: [wiki('tide_(moon_archive)', '汐', 4)] } });
  for (const prompt of ['Silver Tide（The Moon Archive）', 'The Moon Archive（Silver Tide）',
    'Silver Tide from The Moon Archive', 'The Moon Archive Silver Tide', 'Silver Tide The Moon Archive', '汐《The Moon Archive》']) {
    const result = await resolveTag(prompt, null, fetchFn, signal, new Map());
    assert.equal(result.status, 'exact_character', prompt);
    assert.equal(result.characterName, prompt.startsWith('汐') ? '汐' : name);
    assert.equal(result.workTag, 'moon_archive');
  }
});

test('incomplete, full and same-work ambiguous alias pages preserve work scope without claiming a character', async () => {
  const word = '小星', work = '镜之都', tag = 'mirror_city';
  const good = wiki('star_(mirror_city)', word, 4), other = wiki('nova_(mirror_city)', word, 4);
  for (const [page, count] of [[[good, { title: 'truncated' }], 0], [Array(20).fill(good), 0], [[good, other], 2]]) {
    const { fetchFn } = identityIndex({ pages: { [word]: page, [work]: [wiki(tag, work, 3)] } });
    const id = await resolveTag(word + '《' + work + '》', null, fetchFn, signal, new Map());
    assert.equal(id.status, 'work_fallback');
    assert.equal(id.characterName, word);
    assert.deepEqual(id.safebooru, [tag]);
    assert.equal(id.candidates.length, count);
    assert.ok(id.candidates.every(c => c.workTag === tag));
  }
  const { fetchFn, calls } = identityIndex({ pages: { [word]: [good, wiki('star_(other)', word, 4)] },
    types: { mirror_city: 3, other: 3 } });
  const result = await search({ prompt: word, context, fetchFn, identityCache: new Map() });
  assert.equal(result.identity.status, 'ambiguous_character');
  assert.deepEqual(result.identity.candidates.map(c => c.workTag), [tag, 'other']);
  assert.deepEqual(result.items, []);
  assert.ok(calls.every(c => c.u.host === 'danbooru.donmai.us'));
});

for (const source of ['Bangumi', 'Wikidata']) {
  test(source + ' maps multilingual work and character labels, with independent copyright, type and ownership checks', async () => {
    const prompt = '《雾灯列车》绛月', work = 'Fog Train', name = 'Red Luna', title = 'red_luna_(fog_train)';
    const words = ['雾灯列车', '绛月'], alt = [work, name];
    const bangumi = {}, entities = {};
    words.forEach((word, i) => {
      if (source === 'Bangumi') bangumi['/v0/search/' + (i ? 'characters' : 'subjects') + '/' + word] =
        [{ id: 20 + i, name: alt[i], infobox: [{ key: i ? '简体中文名' : '别名', value: i ? word : [{ v: word }] }] }];
      else entities['Q' + (20 + i)] = { id: 'Q' + (20 + i), labels: { zh: { value: word } }, aliases: { en: [{ value: alt[i] }] } };
    });
    if (source === 'Wikidata') entities.Q21.claims = {
      P31: [{ mainsnak: { datavalue: { value: { id: 'Q95074' } } } }],
      P1441: [{ mainsnak: { datavalue: { value: { id: 'Q20' } } } }]
    };
    for (const [workType, charType, charTag, expected] of [[3, 4, title, 'exact_character'], [4, 4, title, 'unconfirmed'],
      [3, 0, title, 'work_fallback'], [3, 4, 'red_luna_(foreign)', 'work_fallback']]) {
      const { fetchFn } = identityIndex({ bangumi, entities, relations: { 21: [{ name_cn: '雾灯列车' }] }, pages: { [work]: [wiki('fog_train', work, workType)],
        [name]: [wiki(charTag, name, charType)] } });
      const identity = await resolveTag(prompt, null, fetchFn, signal, new Map());
      assert.equal(identity.status, expected);
      if (expected === 'exact_character') {
        assert.deepEqual(identity.safebooru, [title, 'fog_train']);
        assert.ok(identity.sources.some(s => s.startsWith(source + ':')));
      }
    }
  });
}

test('a near spelling stays a suggestion only in its verified work and cancellation cannot cache a late identity', async () => {
  const word = '月之海', typo = '月子海', work = '镜中城';
  const { fetchFn } = identityIndex({ relations: { 42: [{ name: work }] }, bangumi: { ['/v0/search/characters/' + typo]: [{ id: 42, name: word }] },
    pages: { [work]: [wiki('mirror_city', work, 3)], [word]: [wiki('luna_(mirror_city)', word, 4)] } });
  const result = await resolveTag('《镜中城》月子海', null, fetchFn, signal, new Map());
  assert.equal(result.status, 'work_fallback');
  assert.deepEqual(result.candidates.map(c => [c.name, c.workTag]), [[word, 'mirror_city']]);
  assert.equal(await resolveTag(typo, null, fetchFn, signal, new Map()), null);
  const cache = new Map(), controller = new AbortController(), late = Promise.withResolvers();
  const job = resolveTag(word, null, () => late.promise, controller.signal, cache);
  controller.abort();
  late.resolve(json([wiki('luna_(mirror_city)', word, 4)]));
  await assert.rejects(job, { name: 'AbortError' });
  assert.equal(cache.size, 0);
});

const { headlessRendererTest } = require('../test-support/headless-renderer');

headlessRendererTest('production status bar, keyboard switch and loaded grid preserve the selected image filters',
  async ({ send, evaluate, renderer, waitFor }) => {
    const fs = require('node:fs/promises'), path = require('node:path');
    const review = process.env.WALLSPACE_IDENTITY_REVIEW;
    const name = '月之海', work = '镜中城', tag = 'luna_(mirror_city)';
    const { fetchFn } = identityIndex({ pages: {
      [work]: [wiki('mirror_city', work, 3)], [name]: [wiki(tag, name, 4)],
      凛: [wiki('rin_(mirror_city)', '凛', 4), wiki('rin_(other_city)', '凛', 4)] },
      types: { mirror_city: 3, other_city: 3 },
      relations: { 22: [{ name: work }] }, bangumi: { '/v0/search/characters/月子海': [{ id: 22, name }] },
      serve: u => u.host === 'safebooru.org' && json(Array.from({ length: 8 }, (_, i) => ({
        id: i + 1, width: 3840, height: 2160, rating: 'general', tags: tag + ' mirror_city sunset',
        file_url: 'https://safebooru.org/' + i + '.jpg' }))) || undefined });
    const filters = { genre: 'all', animeOnly: true, resolution: 'uhd', ratio: '16:9', tone: 'warm' };
    const states = review ? JSON.parse(await fs.readFile(path.join(review, 'review-data.json'), 'utf8')) : {};
    if (review) {
      for (const state of Object.values(states)) for (const [i, item] of state.result.items.entries()) {
        const file = state.provenance[i].local;
        const bytes = await fs.readFile(path.join(review, 'art', file));
        item.thumbUrl = 'data:image/' + (file.endsWith('.png') ? 'png' : 'jpeg') + ';base64,' + bytes.toString('base64');
      }
    } else {
      for (const [state, prompt] of Object.entries({ fallback: '《镜中城》月子海', ambiguous: '凛', exact: '《镜中城》月之海' })) {
        const result = await search({ prompt, context: filters, fetchFn, identityCache: new Map() });
        for (const item of result.items) item.thumbUrl = '../assets/motion/cedar-lantern.jpg';
        states[state] = { prompt, result };
      }
    }
    const answers = Object.fromEntries(Object.values(states).map(s => [s.prompt, s.result]));
    const selected = states.fallback.result.identity.candidates[0];
    answers['《' + selected.workTag + '》' + selected.tag] = states.exact.result;
    const crossWork = states.ambiguous.result.identity.candidates[1];
    const crossQuery = '《' + crossWork.workTag + '》' + crossWork.tag;
    answers[crossQuery] = { ok: true, items: [], failed: [], characterStatus: 'characterEmpty', identity: {
      id: 'danbooru:' + crossWork.tag, status: 'exact_character', tag: crossWork.tag, workTag: crossWork.workTag,
      safebooru: [crossWork.tag, crossWork.workTag] } };
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await send('Page.addScriptToEvaluateOnNewDocument', { source:
      'const answers = ' + JSON.stringify(answers) + '; window.receipts=[]; window.wsp={' +
      'on(){},startSources(){},setSettings(){}, readStatus:async()=>({}),readStartupPaper:async()=>"", ' +
      'bootstrap:async()=>({settings:' + JSON.stringify({ ...filters, language: 'zh' }) + ',items:[],sources:[]}), ' +
      'searchSources:async(q,genre,f)=>{receipts.push({q,f});return answers[q]}};' });
    await send('Page.navigate', { url: renderer });
    await waitFor(() => evaluate("document.querySelector('#boot-curtain')?.classList.contains('is-done')"), 'gallery startup');
    async function submit(prompt) {
      await evaluate('(()=>{const input=document.querySelector("#search");input.focus();input.value=' + JSON.stringify(prompt) +
        ';input.dispatchEvent(new Event("input",{bubbles:true}));})()');
      await enter();
    }
    async function enter() {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter',
        text: type === 'keyDown' ? '\r' : '', windowsVirtualKeyCode: 13 });
    }
    async function inspect(state) {
      const data = states[state].result;
      const empty = state === 'ambiguous';
      await waitFor(() => evaluate('onlineMeta?.identity?.status === ' + JSON.stringify(data.identity.status)), state + ' response');
      if (!empty) await waitFor(() => evaluate('Array.from(document.querySelectorAll("#grid .card img"),i=>i.complete && i.naturalWidth>0 && i.classList.contains("is-loaded")).filter(Boolean).length >= ' + Math.min(6, data.items.length)), 'loaded images');
      await waitFor(() => evaluate("!document.querySelector('#toast').classList.contains('is-on') && Number(getComputedStyle(document.querySelector('#toast')).opacity) === 0"), 'toast to clear');
      const layout = await evaluate("(()=>{const box=e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.right,r.bottom]};" +
        "const text=document.querySelector('#ai-banner-text'), first=text.firstChild, range=new Range();if(first)range.selectNodeContents(first);" +
        "return {buttons:[...text.querySelectorAll('button')].map(b=>({box:box(b),tab:b.tabIndex,label:b.textContent})), " +
        "line:first?range.getClientRects()[0]?.top:null, lineBottom:first?range.getClientRects()[0]?.bottom:null, " +
        "status:text.textContent, count:document.querySelector('#search-result').textContent, " +
        "font:parseFloat(getComputedStyle(document.querySelector('#empty-state')).fontSize), " +
        "cards:[...document.querySelectorAll('#grid .card img')].filter(i=>{const r=i.getBoundingClientRect();return r.bottom>0 && r.top<innerHeight}).map(i=>[i.complete,i.naturalWidth]), " +
        "width:document.documentElement.scrollWidth, fatal:document.querySelector('#fatal').classList.contains('is-on')};})()");
      assert.equal(layout.fatal, false);
      assert.ok(layout.width <= 1440 && layout.font <= 24);
      assert.doesNotMatch(layout.count, /000\s*\/\s*000/);
      assert.equal(layout.buttons.length, data.identity.candidates?.length || 0);
      if (state === 'fallback') {
        assert.ok(layout.status.includes(data.identity.characterName) && layout.status.includes(data.identity.workName));
        const b = layout.buttons[0].box;
        assert.ok(b[1] <= layout.lineBottom && b[3] > layout.line, 'suggestion shares the message line');
      }
      if (empty) assert.ok(layout.buttons.every((b, i) => b.label.includes(data.identity.candidates[i].workName)));
      for (const [i, b] of layout.buttons.entries()) {
        assert.equal(b.tab, 0);
        assert.ok(b.box[0] >= 0 && b.box[2] <= 1440 && b.box[1] >= 0 && b.box[3] < 900);
        if (i) { const prev = layout.buttons[i - 1].box; assert.ok(b.box[0] >= prev[2] || b.box[1] >= prev[3]); }
      }
      if (empty) assert.deepEqual(layout.cards, []);
      else assert.ok(layout.cards.length >= Math.min(4, data.items.length) && layout.cards.every(([done, w]) => done && w > 0));
      if (review) {
        const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
        const bytes = Buffer.from(data, 'base64');
        assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [1440, 900]);
        await fs.writeFile(path.join(review, state + '.png'), bytes);
      }
    }
    await submit(states.fallback.prompt);
    await inspect('fallback');
    await evaluate("document.querySelector('.identity-choice').focus()");
    assert.ok(await evaluate("document.activeElement.matches('.identity-choice')"));
    await enter();
    assert.equal(await evaluate('receipts.at(-1).q'), '《' + selected.workTag + '》' + selected.tag);
    await inspect('exact');
    const receipts = await evaluate('receipts');
    assert.equal(receipts.length, 2);
    assert.equal(receipts[1].q, '《' + selected.workTag + '》' + selected.tag);
    assert.deepEqual(receipts[0].f, receipts[1].f);
    for (const key of Object.keys(filters)) assert.equal(receipts[1].f[key], filters[key]);
    await submit(states.ambiguous.prompt);
    await inspect('ambiguous');
    await evaluate("document.querySelectorAll('.identity-choice')[1].focus()");
    await enter();
    await waitFor(() => evaluate('onlineMeta?.identity?.tag === ' + JSON.stringify(crossWork.tag)), 'selected homonym');
    assert.equal(await evaluate('receipts.at(-1).q'), crossQuery);
    assert.deepEqual(await evaluate('receipts.at(-1).f'), receipts[1].f);
    assert.match(await evaluate("document.querySelector('#empty-state span').textContent"), /已识别角色/);
  });

test('Wallhaven spends at most three image pages across all size phases when it is the only matching site', async () => {
  const id = 32, pages = [], title = 'silver_tide', tag = { id, name: 'Silver Tide', category: 'Characters' };
  const { fetchFn } = identityIndex({ pages: { 银汐: [wiki(title, '银汐', 4)] }, serve: u => {
    const evidence = workEvidence(u, title, 'mirror_city');
    if (evidence) return evidence;
    if (u.host !== 'wallhaven.cc') return;
    if (u.pathname === '/tag/search') return directoryResponse(u, [id]);
    if (u.pathname.startsWith('/api/v1/tag/')) return tagResponse(tag);
    pages.push([u.searchParams.get('page'), u.searchParams.get('ratios')]);
    const post = { ...wall('p' + pages.length, id, 3840, 2159), tags: [tag, seriesTag('mirror_city')] };
    return json({ data: [post], meta: { last_page: 2 } });
  } });
  const result = await search({ prompt: '银汐', context, fetchFn, identityCache: new Map() });
  assert.deepEqual(pages, [['1', '16x9'], ['2', '16x9'], ['1', null]]);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.excludedBySize.map(i => i.id), ['wallhaven:p1', 'wallhaven:p2', 'wallhaven:p3']);
});

test('an unsuffixed canonical selection rechecks the typed title and its introductory work link', async () => {
  const { fetchFn } = identityIndex({ types: { moon_archive: 3, red_luna: 4 }, serve: u => {
    if (u.pathname === '/wiki_pages/red_luna.json') return json({ title: 'red_luna', body: '[[Moon Archive]] character. Later seen in [[Blue Sea]].' });
  } });
  const id = await resolveTag('《moon_archive》red_luna', null, fetchFn, signal, new Map());
  assert.equal(id.status, 'exact_character');
  assert.deepEqual(id.safebooru, ['red_luna', 'moon_archive']);
});

test('foreign directory relationships do not link an input name to an identically translated character', async () => {
  const { fetchFn } = identityIndex({ pages: { 霜原: [wiki('frost', '霜原', 3)], Ria: [wiki('ria_(frost)', 'Ria', 4)] },
    bangumi: { '/v0/search/characters/里亚': [{ id: 1, name: 'Ria', name_cn: '里亚' }] }, relations: { 1: [{ name: 'Other title' }] },
    entities: { Q1: { id: 'Q1', labels: { zh: { value: '里亚' }, en: { value: 'Ria' } },
      claims: { P1441: [{ mainsnak: { datavalue: { value: { id: 'Q2' } } } }] } },
      Q2: { id: 'Q2', labels: { en: { value: 'Other title' } } } } });
  const id = await resolveTag('《霜原》里亚', null, fetchFn, signal, new Map());
  assert.equal(id.status, 'work_fallback');
  assert.deepEqual(id.candidates, []);
});

test('one timed-out Bangumi cast leaves a verified same-work choice without auto-selecting it', async () => {
  const input = '银月华', work = '霜原';
  const { fetchFn } = identityIndex({ pages: { [work]: [wiki('frost', work, 3)], Luna: [wiki('luna_(frost)', 'Luna', 4)] },
    serve: (u, opts) => {
      if (u.host !== 'api.bgm.tv') return;
      if (u.pathname === '/v0/search/characters') return json({ total: 12, data: [{ id: 27, name: 'Luna', name_cn: JSON.parse(opts.body).keyword }] });
      if (u.pathname === '/v0/search/subjects') return json({ total: 2, data: [1, 2].map(id => ({ id, name: work })) });
      if (u.pathname === '/v0/subjects/1/characters') return json([{ id: 27, name: 'Luna' }]);
      throw new DOMException('Timed out', 'TimeoutError');
    } });
  const id = await resolveTag(input + '《' + work + '》', null, fetchFn, signal, new Map());
  assert.equal(id.status, 'work_fallback');
  assert.deepEqual(id.candidates.map(c => c.tag), ['luna_(frost)']);
});

function imageRequests(calls) {
  return calls.filter(({ u }) => u.searchParams.get('s') === 'post' || u.pathname === '/post.json' ||
    u.pathname === '/api/v1/search' || u.pathname.startsWith('/api/v1/w/'));
}

for (const variant of ['different', 'full', 'canonical duplicate']) {
  test('review 1 bare and qualified union: ' + variant, async t => {
    const name = '星汐', work = '镜城', label = name + '(' + work + ')', tag = 'a_(mirror)';
    const other = variant === 'canonical duplicate' ? 'old_(mirror)' : 'b_(mirror)';
    const rows = [wiki(other, label, 4)];
    const { calls, fetchFn } = identityIndex({ pages: { [work]: [wiki('mirror', work, 3)], [name]: [wiki(tag, name, 4)],
      [label]: variant === 'full' ? Array(20).fill(rows[0]) : rows }, types: { [tag]: 4 },
      aliases: { 'old_(mirror)': [{ status: 'active', antecedent_name: 'old_(mirror)', consequent_name: tag }] } });
    const id = await resolveTag('《镜城》星汐', null, fetchFn, signal, new Map());
    const words = calls.map(c => c.u.searchParams.get('search[other_names_match]')).filter(Boolean);
    t.diagnostic(JSON.stringify({ words, status: id.status, candidates: id.candidates }));
    assert.ok(words.includes(name) && words.includes(label));
    if (variant === 'canonical duplicate') assert.deepEqual(id.safebooru, [tag, 'mirror']);
    else {
      assert.equal(id.status, 'work_fallback');
      assert.deepEqual(id.candidates.map(c => c.tag).sort(), variant === 'full' ? [tag] : [tag, other]);
      assert.equal(id.incomplete, variant === 'full');
    }
  });
}

for (const variant of ['ambiguous', 'full', 'complete miss']) {
  test('review 2 reversible pair with forward ' + variant, async t => {
    const name = '镜城', work = '星汐', rows = [wiki('w1', work, 3), wiki('w2', work, 3)];
    const { calls, fetchFn } = identityIndex({ pages: { [name]: [wiki('mirror', name, 3)], [work]:
      [...(variant === 'full' ? Array(19).fill(rows[0]) : variant === 'ambiguous' ? rows : []), wiki('b_(mirror)', work, 4)] } });
    const result = await search({ prompt: '镜城（星汐）', context, fetchFn, identityCache: new Map() });
    const count = imageRequests(calls).length;
    t.diagnostic(JSON.stringify({ status: result.identity.status, images: count }));
    if (variant === 'complete miss') assert.deepEqual(result.identity.safebooru, ['b_(mirror)', 'mirror']);
    else { assert.equal(count, 0); assert.equal(result.identity.pending, true); assert.equal(result.identity.workTag, undefined); }
  });
}

for (const variant of ['same', 'conflict']) {
  test('review 3 verify full title even after abbreviation hit: ' + variant, async t => {
    const name = '月汐', full = 'The Moon Archive', short = 'MA', tag = 'tide_(moon)';
    const { calls, fetchFn } = identityIndex({ pages: { [short]: [wiki('moon', short, 3)],
      [full]: [wiki(variant === 'same' ? 'moon' : 'other', full, 3)], [name]: [wiki(tag, name, 4)] } });
    const result = await search({ prompt: '《The Moon Archive》（MA）月汐', context, fetchFn, identityCache: new Map() });
    const words = calls.map(c => c.u.searchParams.get('search[other_names_match]')).filter(Boolean);
    const count = imageRequests(calls).length;
    t.diagnostic(JSON.stringify({ words, status: result.identity.status, images: count }));
    assert.ok(words.includes(full) && words.indexOf(short) >= 0 && words.indexOf(short) < words.indexOf(full));
    if (variant === 'same') assert.deepEqual(result.identity.safebooru, [tag, 'moon']);
    else { assert.equal(result.identity.pending, true); assert.equal(count, 0); }
  });
}

for (const total of [5, 12]) {
  test('review 5 successful cast lookup cannot complete a partial alias search, total ' + total, async t => {
    const name = '雾汐', work = '云城';
    const cast = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, name: 'Name ' + i }));
    const { calls, fetchFn } = identityIndex({ pages: { [work]: [wiki('cloud', work, 3)],
      'Name 0': [wiki('first_(cloud)', 'Name 0', 4)] }, bangumi: { ['/v0/search/subjects/' + work]: [{ id: 70, name: work }] },
      serve: u => {
        if (u.pathname === '/v0/search/characters') return json({ total, data: cast.slice(0, 4).map(c => ({ ...c, name_cn: name })) });
        if (u.pathname === '/v0/subjects/70/characters') return json(cast);
      } });
    const id = await resolveTag('《云城》雾汐', null, fetchFn, signal, new Map());
    t.diagnostic(JSON.stringify({ total, status: id.status, candidates: id.candidates }));
    assert.ok(calls.some(c => c.u.pathname === '/v0/subjects/70/characters'));
    assert.equal(id.status, 'work_fallback');
    assert.equal(id.incomplete, true);
    assert.deepEqual(id.safebooru, ['cloud']);
    assert.deepEqual(id.candidates.map(c => c.tag), ['first_(cloud)']);
  });
}

for (const [kind, independent, expected] of [['Q5', false, false], ['Q95074', false, false], ['Q95074', true, true]]) {
  test('review 6 Wikidata without P1441, type ' + kind + ', independent alias ' + independent, async t => {
    const name = '云汐', alias = 'Ria', work = '雾城', tag = 'ria_(fog)';
    const { fetchFn, calls } = identityIndex({ pages: { [work]: [wiki('fog', work, 3)], [alias]: [wiki(tag, alias, 4)] },
      articles: { [tag]: [independent ? name : '莉亚'] }, entities: { Q10: { id: 'Q10', labels: { zh: { value: name }, en: { value: alias } },
        claims: { P31: [{ mainsnak: { datavalue: { value: { id: kind } } } }] } } } });
    const id = await resolveTag('《雾城》云汐', null, fetchFn, signal, new Map());
    t.diagnostic(JSON.stringify({ status: id.status, detail: calls.some(c => decodeURIComponent(c.u.pathname).includes(tag)) }));
    assert.equal(id.status, expected ? 'exact_character' : 'work_fallback');
    if (expected) { assert.deepEqual(id.safebooru, [tag, 'fog']); assert.ok(calls.some(c => decodeURIComponent(c.u.pathname).includes(tag))); }
    if (kind === 'Q5') assert.deepEqual(id.candidates, []);
  });
}

for (const variant of ['empty', 'incidental', 'wrong category', 'two works']) {
  test('review 7 unsuffixed bare character detail: ' + variant, async t => {
    const name = '汐铃', pair = variant === 'two works';
    const { calls, fetchFn } = identityIndex({ pages: { [name]: (pair ? ['one', 'two'] : ['one']).map(tag => wiki(tag, name, 4)) },
      types: { north: variant === 'wrong category' ? 0 : 3, south: 3 }, serve: u => {
        if (u.pathname === '/wiki_pages/one.json') return json({ title: 'one', body:
          variant === 'empty' ? '' : variant === 'incidental' ? 'Visited [[North]].' : 'Character from [[North]].' });
        if (u.pathname === '/wiki_pages/two.json') return json({ title: 'two', body: '[[South]] character.' });
      } });
    const result = await search({ prompt: name, context, fetchFn, identityCache: new Map() });
    const count = imageRequests(calls).length;
    t.diagnostic(JSON.stringify({ status: result.identity.status, candidates: result.identity.candidates, images: count }));
    assert.equal(count, 0);
    assert.ok(calls.some(c => c.u.pathname === '/wiki_pages/one.json'));
    assert.equal(result.identity.pending, true);
    if (pair) {
      assert.equal(result.identity.status, 'ambiguous_character');
      assert.deepEqual(result.identity.candidates.map(c => [c.tag, c.workTag]), [['one', 'north'], ['two', 'south']]);
    }
  });
}

headlessRendererTest('review 9 clicking a same-text candidate sends one fresh canonical IPC and replaces the grid',
  async ({ t, send, evaluate, renderer, waitFor }) => {
    const prompt = '《霜城》雾汐', canonical = '《frost》tide_(frost)';
    const filters = { animeOnly: true, genre: 'all', tone: 'warm', ratio: '16:9', resolution: 'uhd' };
    const base = { ok: true, issues: [], failed: [], items: [] };
    const work = { dynamic: true, status: 'work_fallback', scope: 'work', id: 'danbooru:frost', tag: 'frost',
      category: 3, characterName: '雾汐', workName: '霜城', workTag: 'frost', safebooru: ['frost'],
      candidates: [{ name: '雾汐', tag: 'tide_(frost)', workTag: 'frost', workName: '霜城' }] };
    const item = { source: 'safebooru', title: '雾汐', id: 'safebooru:1', purity: 'sfw', medium: 'illustration',
      width: 3840, height: 2160, ratio: '16:9', tone: 'warm', tags: ['frost'], thumbUrl: '../assets/motion/cedar-lantern.jpg' };
    function bridge(settings) {
      window.receipts = [];
      window.replies = [];
      window.wsp = { on() {}, startSources() {}, setSettings() {}, readStatus: async () => ({}), readStartupPaper: async () => '',
        bootstrap: async () => ({ settings, items: [], sources: [] }), searchSources(q, genre, f) {
          receipts.push({ q, genre, f });
          return new Promise(resolve => replies.push(resolve));
        } };
    }
    await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + bridge + ')(' + JSON.stringify(filters) + ')' });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await send('Page.navigate', { url: renderer });
    await waitFor(() => evaluate("document.querySelector('#boot-curtain')?.classList.contains('is-done')"), 'bootstrap');
    async function enter(query) {
      await evaluate("(()=>{const el=document.querySelector('#search');el.focus();el.value=" + JSON.stringify(query) +
        ";el.dispatchEvent(new Event('input',{bubbles:true}));})()");
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter',
        windowsVirtualKeyCode: 13, text: type === 'keyDown' ? '\r' : '' });
    }
    const reply = (i, response) => evaluate('replies[' + i + '](' + JSON.stringify(response) + ')');
    async function capture(label) {
      const dir = process.env.WALLSPACE_SWITCH_EVIDENCE;
      if (dir) {
        await waitFor(() => evaluate("Number(getComputedStyle(document.querySelector('#toast')).opacity) === 0 && !document.querySelector('#toast').classList.contains('is-on')"), 'unobstructed gallery');
        const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
        await require('node:fs/promises').writeFile(require('node:path').join(dir, label + '.png'), Buffer.from(shot.data, 'base64'));
      }
    }
    await enter('《旧城》旧名');
    await enter(prompt);
    await reply(1, { ...base, identity: work, items: [item] });
    const loaded = () => evaluate("!!document.querySelector('#grid .card img.is-loaded')?.naturalWidth");
    await waitFor(loaded, 'work card');
    const rect = await evaluate("document.querySelector('.identity-choice').getBoundingClientRect().toJSON()");
    assert.ok(rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.top >= 0 && rect.right <= 1600 && rect.bottom <= 900);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
    await capture('before-selection');
    const previousKey = await evaluate('onlineSearchKey');
    const click = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, button: 'left', clickCount: 1 };
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { ...click, type });
    const receipts = await evaluate('receipts');
    t.diagnostic(JSON.stringify({ rect, requests: receipts.map(r => r.q), cardsAfterClick: await evaluate('S.filtered.map(i=>i.id)') }));
    assert.deepEqual(receipts.map(r => r.q), ['《旧城》旧名', prompt, canonical]);
    assert.deepEqual(receipts[1].f, receipts[2].f);
    for (const key of Object.keys(filters)) assert.deepEqual(receipts[2].f[key], filters[key]);
    assert.notEqual(previousKey, await evaluate('onlineSearchKey'));
    const selectedKey = await evaluate('onlineSearchKey');
    assert.ok(selectedKey.includes(work.candidates[0].tag) && selectedKey.includes('《' + work.workTag + '》'));
    assert.deepEqual(await evaluate('[S.query,onlineItems.size,S.filtered.length,document.querySelectorAll("#grid .card").length]'), [prompt, 0, 0, 0]);
    const selected = { ...item, id: 'safebooru:2', tags: ['tide_(frost)', 'frost'], thumbUrl: '../assets/motion/coastal-rain.jpg' };
    await reply(2, { ...base, identity: { ...work, id: 'danbooru:tide_(frost)', status: 'exact_character', scope: 'character',
      tag: selected.tags[0], category: 4, safebooru: selected.tags, candidates: [] }, items: [selected] });
    await waitFor(loaded, 'selected character card');
    await reply(0, { ...base, identity: work, items: [item] });
    assert.deepEqual(await evaluate('S.filtered.map(i=>i.id)'), [selected.id]);
    assert.equal(await evaluate('onlineMeta.identity.tag'), selected.tags[0]);
    assert.equal(await evaluate("document.querySelector('#fatal').classList.contains('is-on')"), false);
    await capture('after-selection');
  });
