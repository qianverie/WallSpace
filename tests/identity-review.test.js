'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { search } = require('../core/ai-search');
const { resolveTag } = require('../core/tag-identity');
const { bangumi, wikidata } = require('../core/multilingual-names');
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
const mirrorEntity = { Q2: { id: 'Q2', labels: { zh: { value: '镜城' }, en: { value: 'Mirror' } } } };
const partialPage = variant => variant === '206' ? { status: 206 } : { headers: { Link: '</more>; rel=next' } };
const wikiQueries = calls => calls.map(({ u }) => u.searchParams.get('search[other_names_match]')).filter(Boolean);

for (const [link, partial] of [
  ['</more>; rel="next alternate"', true],
  ['</prev>; rel=prev, </more>; REL = "alternate  NeXt last"', true],
  ['</more>; rel="next-page alternate"; title="next"', false],
  ['</more>; title="details, ; rel=next;"; rel=alternate', false],
  ['</more;rel=next;>; rel=prev; rel=next', false],
  ['</other/p2>; rel="alternate next"; anchor="/other"', false],
  ['</other/p2>; anchor="/other"; rel=next, </last>; rel=last', false],
  ['</other/p2>; anchor="/other"; rel=next, </more>; rel=next', true],
  ['</more>; title="info, ; anchor=/other"; ANCHOR="?limit=4&offset=0"; rel="alternate next"', true],
  ['</more>; rel=next; anchor="/v0/search/characters"', false],
  ['</more>; rel=next; anchor=""; title="last"', true]
]) {
  test('Link relation words ' + link, async t => {
    const { identity, images } = await run(t, '《镜城》星汐', {
      pages: { 镜城: [work('镜城', 'mirror')], 星汐: [character('星汐', 'a_(mirror)')] },
      serve(u) {
        if (u.pathname === '/v0/search/characters') return Response.json({ data: [], total: 0 }, { headers: { Link: link } });
      }
    });
    assert.equal(identity.status, partial ? 'work_fallback' : 'exact_character');
    assert.equal(Boolean(identity.incomplete), partial);
    assert.equal(images > 0, !partial);
  });
}

test('the built-in HTTP transport forwards the directory Link to the identity reader', async t => {
  const { Readable } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const { calls, fetchFn } = identityIndex({
    pages: { 镜城: [work('镜城', 'mirror')], 星汐: [character('星汐', 'a_(mirror)')] },
    serve(u) {
      if (u.pathname === '/v0/search/characters') return Response.json({ total: 0, data: [] },
        { headers: { Link: '</p2>; rel=next; anchor="?limit=4&offset=0"' } });
    }
  });
  t.mock.method(require('node:https'), 'request', (url, options, respond) => {
    const request = new EventEmitter();
    request.write = body => { options.body = body; };
    request.end = () => fetchFn(url, options).then(async response => {
      const stream = Readable.from([Buffer.from(await response.arrayBuffer())]);
      respond(Object.assign(stream, { statusCode: response.status, headers: Object.fromEntries(response.headers) }));
    }).catch(error => request.emit('error', error));
    return request;
  });
  const { identity } = await search({ prompt: '《镜城》星汐', context, identityCache: new Map() });
  assert.equal(identity.status, 'work_fallback');
  assert.ok(identity.pending && identity.incomplete);
  assert.equal(imageCount(calls), 0);
});

function partialWikidata(word, timeout) {
  return {
    serve(u) {
      const q = u.searchParams;
      if (q.get('action') === 'wbsearchentities' && q.get('search') === word) {
        return Response.json({ search: [{ id: 'Q7' }], 'search-continue': 1 });
      }
      if (q.get('action') === 'wbgetentities' && q.get('ids') === 'Q7') throw timeout;
    }
  };
}

test('Wikidata directory retains the continuation and the original detail exception', async () => {
  const timeout = new DOMException('Q7 detail timed out', 'TimeoutError');
  const { fetchFn } = identityIndex(partialWikidata('镜城', timeout));
  const result = await wikidata('镜城', 'subjects', async url => (await fetchFn(url)).json());
  assert.equal(result.complete, false);
  assert.equal(result.error, timeout);
});

for (const [prompt, word, status] of [
  ['镜城', '镜城', 'unconfirmed'],
  ['《镜城》星汐', '星汐', 'work_fallback']
]) {
  test('Wikidata continuation survives a detail timeout for ' + prompt, async t => {
    const timeout = new DOMException('Q7 detail timed out', 'TimeoutError');
    const { identity, images, calls } = await run(t, prompt, {
      ...partialWikidata(word, timeout),
      bangumi: { '/v0/search/subjects/镜城': [{ id: 1, name_cn: '镜城', name: 'Mirror' }] },
      pages: { Mirror: [work('Mirror', 'mirror')], 星汐: [character('星汐', 'a_(mirror)')] }
    });
    const issue = identity.directoryIssues?.find(i => i.channel === 'Wikidata');
    t.diagnostic(JSON.stringify({ code: issue?.code, originalError: issue?.cause === timeout }));
    assert.equal(calls.filter(({ u }) => u.searchParams.get('ids') === 'Q7').length, 1);
    assert.equal(identity.status, status);
    assert.equal(identity.workTag, 'mirror');
    assert.ok(identity.incomplete && identity.pending);
    assert.equal(images, 0);
    assert.equal(issue?.code, 'TIMEOUT');
    assert.equal(issue.cause, timeout);
  });
}

function castFixture(first, second) {
  return {
    pages: { 镜城: [work('镜城', 'mirror')] },
    bangumi: { '/v0/search/subjects/镜城': [1, 2].map(id => ({ id, name: '镜城' })) },
    serve(u) {
      if (u.pathname === '/v0/search/characters') return Response.json({ total: 5,
        data: [1, 2, 3, 4].map(id => ({ id, name_cn: '星汐', name: 'Cast ' + id })) });
      if (u.pathname === '/v0/subjects/1/characters') return first();
      if (u.pathname === '/v0/subjects/2/characters') return second();
    }
  };
}

test('Bangumi cast aggregation rejects while its sibling is still pending', async t => {
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  const abort = new DOMException('second cast canceled', 'AbortError');
  const { fetchFn } = identityIndex(castFixture(() => held.promise, () => { started.resolve(); throw abort; }));
  const result = bangumi('星汐', 'characters', async (url, options) => (await fetchFn(url, options)).json(), '镜城');
  let reason;
  result.catch(error => { reason = error; });
  try {
    await started.promise;
    await new Promise(setImmediate);
    t.diagnostic(JSON.stringify({ rejectedBeforeSibling: reason === abort }));
    assert.equal(reason, abort);
  } finally {
    held.resolve(Response.json([]));
    await result.catch(() => {});
  }
});

for (const holdSibling of [false, true]) {
  test('Bangumi child abort leaves the identity cache unwritten, held sibling ' + holdSibling, async t => {
    const first = Promise.withResolvers(), second = Promise.withResolvers(), started = Promise.withResolvers();
    const abort = new DOMException('second cast canceled', 'AbortError');
    const fixture = castFixture(() => first.promise, () => { started.resolve(); return second.promise; });
    const { fetchFn, calls } = identityIndex(fixture);
    const parent = new AbortController(), cache = new Map(), write = t.mock.method(cache, 'set');
    let reason, status;
    const job = search({ prompt: '《镜城》星汐', context, fetchFn, signal: parent.signal, identityCache: cache })
      .then(value => { status = value.identity.status; }, error => { reason = error; });
    try {
      await started.promise;
      if (!holdSibling) first.resolve(Response.json([]));
      await new Promise(setImmediate);
      second.reject(abort);
      await new Promise(setImmediate);
      t.diagnostic(JSON.stringify({ originalAbort: reason === abort, status, writes: write.mock.callCount() }));
      assert.equal(parent.signal.aborted, false);
      assert.equal(reason, abort);
    } finally {
      first.resolve(Response.json([]));
      await job;
    }
    assert.equal(write.mock.callCount(), 0);
    assert.equal(cache.size, 0);
    assert.equal(imageCount(calls), 0);
  });
}

test('cancellation while recording a lookup failure prevents cache eviction and insertion', async t => {
  const parent = new AbortController(), abort = new DOMException('search canceled', 'AbortError');
  const cache = new Map(Array.from({ length: 256 }, (_, i) => [i, null]));
  const write = t.mock.method(cache, 'set'), evict = t.mock.method(cache, 'delete');
  const failure = Object.defineProperty(new Error('fixture cooldown'), 'retryAt', {
    get() { parent.abort(abort); return 20000; }
  });
  await assert.rejects(resolveTag('镜城', null, async () => { throw failure; }, parent.signal, cache), e => e === abort);
  assert.equal(evict.mock.callCount(), 0);
  assert.equal(write.mock.callCount(), 0);
});

for (const variant of ['206', 'next']) {
  test('partial subject directory keeps Wikidata translations ' + variant, async t => {
    const { identity, calls, images } = await run(t, '《镜城》星汐', {
      pages: { Mirror: [work('Mirror', 'mirror')], Tide: [character('Tide', 'a_(mirror)')] },
      articles: { 'a_(mirror)': ['星汐'] }, entities: { ...mirrorEntity, ...tideEntity },
      serve(u) {
        if (u.pathname === '/v0/search/subjects') return Response.json({ data: [], total: 0 }, partialPage(variant));
      }
    });
    assert.deepEqual(wikiQueries(calls).filter(word => ['Mirror', 'Tide'].includes(word)), ['Mirror', 'Tide']);
    assert.ok(identity.sources.includes('Wikidata:Q2') && identity.sources.includes('Wikidata:Q1'));
    assert.equal(identity.workTag, 'mirror');
    assert.deepEqual(identity.candidates.map(c => c.tag), ['a_(mirror)']);
    assert.ok(identity.pending && identity.incomplete);
    assert.equal(images, 0);
  });

  test('bare translated work waits for partial character directory ' + variant, async t => {
    const { identity, images } = await run(t, '镜城', {
      pages: { Mirror: [work('Mirror', 'mirror')] }, entities: mirrorEntity,
      serve(u) {
        if (u.pathname === '/v0/search/characters') return Response.json({ data: [], total: 0 }, partialPage(variant));
      }
    });
    assert.equal(identity.status, 'unconfirmed');
    assert.equal(identity.workTag, 'mirror');
    assert.ok(identity.pending && identity.incomplete);
    assert.equal(images, 0);
  });
}

const overflowingWork = {
  bangumi: { '/v0/search/subjects/镜城': [{ id: 1, name_cn: '镜城', name: 'Mirror',
    infobox: [{ key: '别名', value: 'A、B、C、Overflow' }] }] },
  pages: { Mirror: [work('Mirror', 'mirror')], 星汐: [character('星汐', 'a_(mirror)')] }
};
test('translated work continues after the third alias exhausts its retry', async t => {
  const { identity, calls, images } = await run(t, '《镜城》星汐', { ...overflowingWork,
    serve(u) {
      if (u.searchParams.get('search[other_names_match]') === 'B') throw new DOMException('fixture', 'TimeoutError');
    }
  });
  const checked = wikiQueries(calls).filter(word => ['Mirror', 'A', 'B', 'C', 'Overflow'].includes(word));
  t.diagnostic(JSON.stringify({ checked }));
  assert.deepEqual(checked, ['Mirror', 'A', 'B', 'B', 'C']);
  assert.ok(calls.length <= 72);
  assert.equal(identity.workTag, 'mirror');
  assert.deepEqual(identity.candidates.map(c => c.tag), ['a_(mirror)']);
  assert.ok(identity.pending && identity.incomplete);
  assert.equal(images, 0);
});

test('same Danbooru page retains an independent verified character when a detail times out', async t => {
  const { identity, calls, images } = await run(t, '《镜城》星汐', {
    pages: { 镜城: [work('镜城', 'mirror')], 星汐: [character('星汐', 'a_(mirror)'), character('星汐', 'b')] },
    serve(u) {
      if (u.pathname === '/wiki_pages/b.json') throw new DOMException('fixture', 'TimeoutError');
    }
  });
  assert.equal(calls.filter(({ u }) => u.pathname === '/wiki_pages/b.json').length, 2);
  assert.deepEqual(identity.candidates.map(c => c.tag), ['a_(mirror)']);
  assert.equal(identity.workTag, 'mirror');
  assert.ok(identity.pending && identity.incomplete);
  assert.equal(images, 0);
});

test('canceling a translated alias stops retries, remaining aliases and image requests', async t => {
  const controller = new AbortController(), identityCache = new Map();
  let atAbort;
  const { calls, fetchFn } = identityIndex({ ...overflowingWork, serve(u) {
    if (u.searchParams.get('search[other_names_match]') === 'B') {
      atAbort = calls.length;
      controller.abort();
    }
  } });
  await assert.rejects(search({ prompt: '《镜城》星汐', context, signal: controller.signal, identityCache, fetchFn }),
    error => error === controller.signal.reason && error.name === 'AbortError');
  await new Promise(setImmediate);
  assert.ok(atAbort > 0);
  t.diagnostic(JSON.stringify({ afterAbort: calls.length - atAbort, images: imageCount(calls) }));
  assert.equal(calls.length, atAbort);
  assert.equal(identityCache.size, 0);
  assert.equal(imageCount(calls), 0);
});

for (const failed of ['direct spelling', 'other work type']) {
  test('bare Danbooru match survives incomplete ' + failed, async t => {
    const name = 'Tide';
    const { identity, images } = await run(t, name, {
      pages: { Tide: [character(name, 'river')] }, types: { mirror: 3 },
      serve(u) {
        const query = u.searchParams;
        if (u.pathname === '/tags.json' && query.get('search[name]') === (failed === 'direct spelling' ? 'tide' : 'other')) {
          throw new DOMException('fixture', 'TimeoutError');
        }
        if (u.pathname === '/tag_implications.json') return Response.json(['mirror', 'other'].map(consequent_name =>
          ({ status: 'active', antecedent_name: 'river', consequent_name })));
      }
    });
    assert.deepEqual(identity.candidates.map(c => [c.tag, c.workTag]), [['river', 'mirror']]);
    assert.ok(identity.pending && identity.incomplete);
    assert.equal(images, 0);
  });
}

for (const source of ['Bangumi', 'Wikidata']) {
  test(source + ' membership failure keeps an independently verified record from the same directory', async t => {
    const claim = id => [{ mainsnak: { datavalue: { value: { id } } } }];
    const entity = (id, name, origin) => ({ id, labels: { zh: { value: '星汐' }, en: { value: name } },
      claims: { P31: claim('Q95074'), P1441: claim(origin) } });
    const { identity, images } = await run(t, '《镜城》星汐', {
      pages: { 镜城: [work('镜城', 'mirror')], Tide: [character('Tide', 'a_(mirror)')], Wave: [character('Wave', 'b_(mirror)')] },
      bangumi: source === 'Bangumi' ? { '/v0/search/characters/星汐': [
        { id: 1, name_cn: '星汐', name: 'Tide' }, { id: 2, name_cn: '星汐', name: 'Wave' }] } : {},
      relations: { 1: [{ name: '镜城' }] },
      entities: source === 'Wikidata' ? { Q1: entity('Q1', 'Tide', 'Q3'), Q2: entity('Q2', 'Wave', 'Q4'),
        Q3: { id: 'Q3', labels: { zh: { value: '镜城' } } } } : {},
      serve(u) {
        if (u.pathname === '/v0/characters/2/subjects' || u.searchParams.get('ids') === 'Q4') {
          throw new DOMException('fixture', 'TimeoutError');
        }
      }
    });
    assert.deepEqual(identity.candidates.map(c => c.tag), ['a_(mirror)']);
    assert.ok(identity.directoryIssues.some(issue => issue.channel === source && issue.code === 'TIMEOUT'));
    assert.ok(identity.pending && identity.incomplete);
    assert.equal(images, 0);
  });
}

test('canceling a Danbooru detail rejects before its sibling returns and starts no further requests', async t => {
  const controller = new AbortController(), cache = new Map(), held = Promise.withResolvers();
  let atAbort, sibling;
  const { calls, fetchFn } = identityIndex({
    pages: { 镜城: [work('镜城', 'mirror')], 星汐: [character('星汐', 'a_(mirror)'), character('星汐', 'b_(mirror)')] },
    serve(u, options) {
      if (u.pathname !== '/tag_aliases.json') return;
      const title = u.searchParams.get('search[antecedent_name]');
      if (title === 'a_(mirror)') { sibling = options.signal; return held.promise; }
      if (title === 'b_(mirror)') { atAbort = calls.length; controller.abort(); }
    }
  });
  try {
    await assert.rejects(resolveTag('《镜城》星汐', null, fetchFn, controller.signal, cache),
      error => error === controller.signal.reason && error.name === 'AbortError');
    assert.equal(sibling.aborted, true);
  } finally { held.resolve(Response.json([])); }
  await new Promise(setImmediate);
  t.diagnostic(JSON.stringify({ afterAbort: calls.length - atAbort, images: imageCount(calls) }));
  assert.equal(calls.length, atAbort);
  assert.equal(cache.size, 0);
  assert.equal(imageCount(calls), 0);
});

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
