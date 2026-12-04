'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { search } = require('../core/ai-search');
const { identityIndex } = require('../test-support/identity-index');
const { openApp } = require('../test-support/main-ipc');
const { harness } = require('../test-support/renderer');

const context = { animeOnly: true, genre: 'all' };
const page = (name, title, category) => ({ title, other_names: [name], tag: { category } });
const work = (name, title) => page(name, title, 3);
const character = (name, title) => page(name, title, 4);
const imageCount = calls => calls.filter(({ u }) => u.searchParams.get('s') === 'post' ||
  ['/post.json', '/api/v1/search'].includes(u.pathname) || u.pathname.startsWith('/api/v1/w/')).length;
async function run(t, prompt, fixture) {
  const { fetchFn, calls } = identityIndex(fixture);
  const { identity } = await search({ prompt, fetchFn, context, identityCache: new Map() });
  const images = imageCount(calls);
  t.diagnostic(JSON.stringify({ prompt, status: identity.status, work: identity.workTag, incomplete: identity.incomplete,
    tag: identity.tag, candidates: identity.candidates?.map(c => c.tag), requests: calls.length, images }));
  return { identity, calls, images };
}

for (const overflow of [false, true]) {
  test('translated bare and qualified characters, work alias overflow ' + overflow, async t => {
    const pages = { Tide: [character('Tide', 'a_(mirror)')], 'Tide(镜城)': [character('Tide(镜城)', 'b_(mirror)')] };
    const bangumi = { '/v0/search/characters/星汐': [{ id: 1, name_cn: '星汐', name: 'Tide' }] };
    if (overflow) {
      bangumi['/v0/search/subjects/镜城'] = [{ id: 2, name_cn: '镜城', name: 'Mirror City',
        infobox: [{ key: '别名', value: 'A、B、C' }] }];
      pages['Mirror City'] = [work('Mirror City', 'mirror')];
    } else pages['镜城'] = [work('镜城', 'mirror')];
    const { identity, calls, images } = await run(t, '《镜城》星汐', { pages, bangumi, relations: { 1: [{ name: '镜城' }] } });
    assert.equal(images, 0);
    assert.equal(identity.workTag, 'mirror');
    assert.equal(identity.incomplete, overflow);
    assert.deepEqual(identity.candidates.map(c => c.tag).sort(), ['a_(mirror)', 'b_(mirror)']);
    const queries = calls.map(({ u }) => u.searchParams.get('search[other_names_match]'));
    const qualifiers = overflow ? ['镜城', 'mirror', 'Mirror City', 'A', 'B'] : ['镜城', 'mirror'];
    for (const alias of ['星汐', 'Tide']) {
      assert.ok(queries.includes(alias));
      for (const label of qualifiers) assert.ok(queries.includes(alias + '(' + label + ')'));
      assert.ok(!queries.includes(alias + '(C)'));
    }
  });
}

function translatedWork(label, variant) {
  return {
    bangumi: { ['/v0/search/subjects/' + label]: [{ id: 2, name_cn: label, name: 'Frost' }] },
    serve(u, options) {
      if (u.pathname === '/v0/search/subjects' && JSON.parse(options.body).keyword === label) {
        if (variant === 'timeout') throw new DOMException('fixture', 'TimeoutError');
        if (variant === 'failure') throw Error('fixture');
      }
    }
  };
}
for (const prompt of ['镜城（霜汐）', '霜汐（镜城）']) {
  for (const variant of ['dual', 'timeout', 'failure']) {
    test(prompt + ' ' + variant, async t => {
      const { identity, images } = await run(t, prompt, { ...translatedWork('霜汐', variant),
        pages: { 镜城: [work('镜城', 'mirror')], Frost: [work('Frost', 'frost')], 霜汐: [character('霜汐', 'a_(mirror)')] } });
      assert.equal(images, 0);
      assert.equal(identity.status, variant === 'dual' ? 'ambiguous_work' : 'unconfirmed');
      if (variant !== 'dual') assert.equal(identity.incomplete, true);
    });
  }
}

for (const variant of ['dual', 'timeout', 'empty']) {
  test('explicit full title with confirmed abbreviation ' + variant, async t => {
    const { identity, images } = await run(t, '《寒域》（MA）星汐', { ...translatedWork('寒域', variant),
      pages: { MA: [work('MA', 'other')], Frost: variant === 'empty' ? [] : [work('Frost', 'frost')],
        星汐: [character('星汐', 'a_(other)')] } });
    if (variant === 'empty') { assert.equal(identity.workTag, 'other'); assert.ok(images > 0); }
    else {
      assert.equal(images, 0);
      assert.equal(identity.status, variant === 'dual' ? 'ambiguous_work' : 'unconfirmed');
      if (variant === 'timeout') assert.equal(identity.incomplete, true);
    }
  });
}

for (const failure of ['TimeoutError', 'Error']) {
  test('partial Bangumi search and unreachable cast with independent Wikidata candidate ' + failure, async t => {
    const { identity, images } = await run(t, '《镜城》星汐', {
      pages: { 镜城: [work('镜城', 'mirror')], Tide: [character('Tide', 'tide_(mirror)')] },
      articles: { 'tide_(mirror)': ['星汐'] },
      bangumi: { '/v0/search/subjects/镜城': [{ id: 1, name: '镜城' }] },
      serve(u) {
        if (u.pathname === '/v0/search/characters') return Response.json({ total: 5, data:
          [1, 2, 3, 4].map(id => ({ id, name: 'Cast ' + id, name_cn: '星汐' })) });
        if (u.pathname === '/v0/subjects/1/characters') throw new DOMException('fixture', failure);
      },
      entities: { Q1: { id: 'Q1', labels: { zh: { value: '星汐' }, en: { value: 'Tide' } } } }
    });
    assert.equal(images, 0);
    assert.equal(identity.incomplete, true);
    assert.deepEqual(identity.candidates.map(c => c.tag), ['tide_(mirror)']);
  });
}

for (const category of [undefined, 0, 3]) {
  test('bare character suffix with copyright category ' + category, async t => {
    const { identity, images } = await run(t, '汐铃', { pages: { 汐铃: [character('汐铃', 'bell_(winter)')] },
      types: { winter: category } });
    if (category === 3) { assert.equal(identity.workTag, 'winter'); assert.ok(images > 0); }
    else { assert.equal(identity.status, 'unconfirmed'); assert.equal(images, 0); }
  });
}

const tideEntity = { Q1: { id: 'Q1', labels: { zh: { value: '星汐' }, en: { value: 'Tide' } } } };
for (const variant of ['206', 'next']) {
  test('partial Bangumi character HTTP page ' + variant, async t => {
    const { identity, images } = await run(t, '《镜城》星汐', {
      pages: { 镜城: [work('镜城', 'mirror')], Tide: [character('Tide', 'tide_(mirror)')] },
      articles: { 'tide_(mirror)': ['星汐'] }, entities: tideEntity,
      serve(u) {
        if (u.pathname === '/v0/search/characters') return Response.json({ total: 0, data: [] },
          variant === '206' ? { status: 206 } : { headers: { Link: '<https://api.bgm.tv/next>; rel="next"' } });
      }
    });
    assert.equal(images, 0);
    assert.equal(identity.incomplete, true);
    assert.notEqual(identity.status, 'exact_character');
    assert.deepEqual(identity.candidates.map(c => c.tag), ['tide_(mirror)']);
  });
}

test('translated work examines bounded prefix of overflowing aliases', async t => {
  const { identity, calls, images } = await run(t, '《镜城》星汐', {
    pages: { Mirror: [work('Mirror', 'mirror_city')], 星汐: [character('星汐', 'tide_(mirror_city)')] },
    bangumi: { '/v0/search/subjects/镜城': [{ id: 1, name_cn: '镜城', name: 'Mirror',
      infobox: [{ key: '别名', value: 'A、B、C、Overflow' }] }] }
  });
  const words = calls.map(({ u }) => u.searchParams.get('search[other_names_match]')).filter(Boolean);
  t.diagnostic(JSON.stringify({ words }));
  for (const word of ['Mirror', 'A', 'B', 'C']) assert.ok(words.includes(word));
  assert.ok(!calls.some(({ u }) => decodeURIComponent(u.search).toLowerCase().includes('overflow')));
  assert.equal(identity.workTag, 'mirror_city');
  assert.deepEqual(identity.candidates.map(c => c.tag), ['tide_(mirror_city)']);
  assert.equal(identity.incomplete, true);
  assert.equal(images, 0);
});

test('later Wikidata detail timeout preserves both Bangumi matches', async t => {
  const { identity, images, calls } = await run(t, '《镜城》星汐', {
    pages: { 镜城: [work('镜城', 'mirror')], Wave: [character('Wave', 'a_(mirror)')],
      'Wave(镜城)': [character('Wave(镜城)', 'b_(mirror)')], Tide: [character('Tide', 'c_(mirror)')] },
    bangumi: { '/v0/search/characters/星汐': [{ id: 1, name_cn: '星汐', name: 'Wave' }] },
    relations: { 1: [{ name: '镜城' }] }, entities: tideEntity,
    serve(u) {
      if (u.pathname === '/wiki_pages/c_(mirror).json') throw new DOMException('fixture', 'TimeoutError');
    }
  });
  assert.ok(calls.some(({ u }) => u.pathname === '/wiki_pages/c_(mirror).json'));
  assert.deepEqual(identity.candidates.map(c => c.tag).sort(), ['a_(mirror)', 'b_(mirror)']);
  assert.equal(identity.incomplete, true);
  assert.equal(images, 0);
});

test('user cancellation during original alias verification propagates', async () => {
  const controller = new AbortController();
  const { fetchFn, calls } = identityIndex({
    pages: { 镜城: [work('镜城', 'mirror')], Tide: [character('Tide', 'c_(mirror)')] },
    entities: tideEntity,
    serve(u) {
      if (u.pathname === '/wiki_pages/c_(mirror).json') controller.abort();
    }
  });
  await assert.rejects(search({ prompt: '《镜城》星汐', fetchFn, signal: controller.signal,
    context, identityCache: new Map() }), { name: 'AbortError' });
  assert.equal(imageCount(calls), 0);
});

for (const query of ['星空凛', '星空', '动物', '风景', '城市建筑', '城市夜景', '晚霞风景']) {
  test('ordinary Enter routes complete anime query ' + query, async t => {
    const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wsp-route-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const generic = [], ipc = [];
    const { fetchFn, calls } = identityIndex({ pages: { 星空凛: [character('星空凛', 'rin_(winter)')] }, types: { winter: 3 } });
    const bridge = openApp(base, {}, null, { fetch: fetchFn, onInvoke: (channel, payload) => {
      if (channel === 'sources:search') ipc.push(payload.query);
    }, modules: { './core/ai-search': { search: options => search({ ...options, identityCache: new Map() }) },
      './core/providers': { wallhavenAccess: require('../core/providers').wallhavenAccess, searchOnline: async (_, q) => {
        generic.push(q);
        return { items: [{ id: 'sky', title: '星空', medium: 'illustration' }], failed: [] };
      } } } });
    const h = harness({ searchSources: bridge.searchSources, setSettings() {} });
    Object.assign(h.state, context, { sources: [{ configured: true, searchable: true }] });
    const input = h.$('#search');
    h.document.activeElement = input;
    input.value = query;
    input.fire('input');
    h.document.fire('keydown', { key: 'Enter' });
    await new Promise(setImmediate);
    const id = h.run('onlineMeta')?.identity;
    t.diagnostic(JSON.stringify({ ipc, generic, identity: id?.tag, indexRequests: calls.length - imageCount(calls),
      images: imageCount(calls) }));
    assert.deepEqual(ipc, [query]);
    if (query === '星空凛') {
      assert.deepEqual(generic, []);
      assert.equal(id?.tag, 'rin_(winter)');
      assert.ok(calls.some(({ u }) => u.searchParams.get('search[other_names_match]') === query));
    } else { assert.deepEqual(generic, [query]); assert.equal(calls.length, 0); }
  });
}
