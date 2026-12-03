'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { search } = require('../core/ai-search');
const { resolveTag } = require('../core/tag-identity');
const { createCooldown } = require('../core/fetch');
const { matchesCharacter } = require('../renderer/search');
const { harness } = require('../test-support/renderer');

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
  assert.equal(await resolveTag(name, null, read, signal, cache), null);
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
  assert.equal(await resolveTag('未收录', null, timeout, signal, cache), null);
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
    assert.equal(result.genericQuery, true);
    assert.ok(cache.get(prompt).until >= Date.now() + 88000);
  }
  assert.equal(calls, 1);
});

const wall = (id, tag, width, height) => ({ id, category: 'anime', purity: 'sfw',
  dimension_x: width, dimension_y: height, tags: [{ id: tag, name: 'Asuka Langley Soryu' }],
  path: 'https://w.wallhaven.cc/full/' + id + '.jpg' });

test('three sites verify their own tags, refill by passing count and deduplicate across ratio relaxation', async () => {
  const calls = [], prompt = '明日香', tag = 'souryuu_asuka_langley', kona = 'soryu_asuka_langley';
  const fetchFn = async url => {
    const u = new URL(url), q = u.searchParams; calls.push(u);
    if (u.pathname === '/wiki_pages.json') return json([wiki(tag, prompt, 4)]);
    if (u.pathname === '/tag_aliases.json') return json([]);
    if (u.pathname === '/tag.json') return json(q.get('name') === kona ? [{ name: kona, type: 4 }] : []);
    if (u.host === 'wallhaven.cc') {
      if (q.get('q') !== 'id:917') return json({ data: [wall('discovery', 917, 800, 600)] });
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
    assert.doesNotMatch(q.get('tags'), /ratio:/);
    return json([expected, 'wrong', expected].map((tags, i) => ({ id: i === 2 ? 0 : i, tags, width: 5333, height: 3000,
      rating: safe ? 'general' : 's', file_url: 'https://' + u.host + '/test.jpg' })));
  };
  const result = await search({ prompt, context, fetchFn, identityCache: new Map() });
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.items.map(i => i.id).sort(), ['konachan:0', 'safebooru:0', 'wallhaven:native']);
  assert.deepEqual(result.excludedBySize.map(i => i.id), ['wallhaven:short']);
  assert.ok(result.items.every(i => matchesCharacter(i, result.identity)));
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
          const post = { ...wall('land', 66, 2560, 1600), tags: [{ name: title, id: 66 }] };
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
