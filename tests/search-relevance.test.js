'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { characterQuery, matchesCharacter } = require('../renderer/search');
const { search, planIntent } = require('../core/ai-search');

const context = { genre: 'anime', ratio: '16:9' };

test('localized names identify Miku without requiring a series', () => {
  for (const query of ['初音', '初音未來', '初音ミク', 'Hatsune Miku wallpaper']) {
    const intent = characterQuery(query, 'anime');
    assert.equal(intent.wallhavenTag.id, 3);
    assert.ok(!matchesCharacter({ title: 'Vocaloid', tags: ['Miku Hatsune'] }, intent));
    assert.ok(matchesCharacter({ source: 'safebooru', purity: 'sfw', tags: ['hatsune_miku', 'vocaloid'] }, intent));
    assert.ok(!matchesCharacter({ title: '初音岛', tags: ['anime'] }, intent));
    assert.ok(!matchesCharacter({ title: '炭治郎', tags: ['鬼灭之刃'] }, intent));
  }
  const intent = characterQuery('莉莉 鸣潮', 'anime');
  assert.ok(!matchesCharacter({ title: '莉莉' }, intent));
  assert.ok(matchesCharacter({ source: 'safebooru', purity: 'sfw', tags: ['莉莉', '鸣潮'] }, intent));
});

test('untranslated subjects survive genre and style expansion', async () => {
  for (const prompt of ['幻璃', '幻璃 雨夜']) {
    const { plan } = await planIntent(prompt, {}, context);
    for (const query of [...plan.webQueries, ...plan.zhQueries]) assert.ok(query.includes('幻璃'));
  }
});

test('unrelated image-engine hits never enter incremental or final results', async () => {
  const fetchFn = async url => {
    if (new URL(url).hostname === 'danbooru.donmai.us') return Response.json([]);
    if (!url.startsWith('https://image.baidu.com/')) return Response.json({});
    const titles = ['炭治郎', '晚霞风景', '初音岛', '初音未来', '幻璃'];
    return Response.json({ data: titles.map((title, i) => ({
      fromPageTitleEnc: title, hoverURL: 'https://example.org/' + i + '.jpg',
      width: 1920, height: 1080
    })) });
  };
  for (const [prompt, expected] of [['初音', null], ['幻璃', '幻璃']]) {
    const snapshots = [];
    const result = await search({ prompt, context, fetchFn, onProgress: r => snapshots.push(r.items) });
    assert.deepEqual(result.items.map(item => item.title), expected ? [expected] : []);
    assert.ok(snapshots.length);
    assert.ok(snapshots.every(items => items.every(item => item.title === expected)));
  }
});

test('AI queries follow the selected style for every genre including the old people alias', async () => {
  for (const genre of ['characters', 'people', 'landscape', 'animals', 'architecture', 'space', 'abstract']) {
    for (const animeOnly of [false, true]) {
      const { plan } = await planIntent('night', {}, { genre, animeOnly });
      assert.equal(plan.genre, genre === 'characters' ? 'people' : genre);
      for (const query of plan.webQueries) {
        assert.match(query, animeOnly ? /anime illustration/ : /photography/);
        assert.doesNotMatch(query, animeOnly ? /photography/ : /illustration|character/);
      }
      for (const query of plan.zhQueries) assert.match(query, animeOnly ? /动漫插画/ : /实拍摄影/);
    }
  }
});

test('incremental and final web results require the selected people subject and style', async () => {
  const titles = ['WLOP digital art portrait of a woman', 'CGI portrait of a woman',
    'Studio portrait photograph of a woman', 'Forest landscape photograph'];
  const fetchFn = async url => Response.json(new URL(url).hostname === 'image.baidu.com'
    ? { data: titles.map((title, i) => ({ fromPageTitleEnc: title, hoverURL: 'https://example.org/img' + i + '.jpg' })) }
    : {});
  for (const animeOnly of [false, true]) {
    const snapshots = [];
    const result = await search({ prompt: 'night', context: { genre: 'characters', animeOnly }, fetchFn,
      onProgress: r => snapshots.push(r.items) });
    const expected = titles[animeOnly ? 0 : 2];
    assert.deepEqual(result.items.map(item => item.title), [expected]);
    assert.ok(snapshots.length && snapshots.every(items => items.every(item => item.title === expected)));
  }
});

test('photo mode replaces off-style model expansions before dispatch', async () => {
  const proposed = { genre: 'animals', webQueries: ['Alice character illustration'],
    zhQueries: ['爱丽丝 游戏插画'], wallhavenQueries: ['digital_art'] };
  const fetchFn = async () => Response.json({ choices: [{ message: { content: JSON.stringify(proposed) } }] });
  const result = await planIntent('Alice', { aiApiKey: 'fixture' }, { genre: 'characters', animeOnly: false }, fetchFn);
  assert.equal(result.aiUsed, true);
  assert.equal(result.plan.genre, 'people');
  assert.match(result.plan.webQueries[0], /Alice portrait photography/);
  assert.match(result.plan.zhQueries[0], /Alice 人像 实拍摄影/);
  assert.deepEqual(result.plan.wallhavenQueries, []);
});

test('anime non-people searches keep character expansions and character hits out of every result batch', async () => {
  for (const [genre, subject] of [['animals', 'whale'], ['landscape', 'forest'], ['architecture', 'city'],
    ['space', 'planet'], ['abstract', 'geometric texture']]) {
    const good = 'Anime illustration of a ' + subject, seenQueries = [], updates = [];
    const fetchFn = async url => {
      const { hostname, searchParams } = new URL(url);
      if (hostname === 'api.openai.com') {
        const terms = ['anime girl with a ' + subject];
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          genre: 'people', webQueries: terms, zhQueries: terms, wallhavenQueries: terms
        }) } }] });
      }
      seenQueries.push(searchParams.get('q') || searchParams.get('word') || '');
      return Response.json(hostname === 'image.baidu.com' ? { data: [good, 'anime girl with a ' + subject,
        'foxgirl with a ' + subject, '2girls ' + subject].map((title, i) => ({
          fromPageTitleEnc: title, hoverURL: 'https://example.org/' + i + '.jpg'
        })) } : {});
    };
    const result = await search({ prompt: subject, context: { genre, animeOnly: true },
      credentials: { aiApiKey: 'fixture' }, fetchFn, onProgress: value => updates.push(value.items) });
    assert.ok(result.aiUsed && seenQueries.some(query => query.includes(subject)), genre);
    assert.ok(seenQueries.every(query => !/girl/i.test(query)), genre);
    assert.deepEqual(result.items.map(i => i.title), [good], genre);
    assert.ok(updates.length && updates.every(items => items.every(i => i.title === good)), genre);
  }
});

test('named character lookups stay in their selected subject', async () => {
  const context = { genre: 'animals', animeOnly: true };
  const calls = [];
  const fetchFn = async url => { calls.push(new URL(url)); return Response.json({}); };
  const result = await search({ prompt: '初音', context, fetchFn });
  assert.equal(result.total, 0);
  assert.equal(calls.length, 0);
  const fallback = await search({ prompt: '莉莉 鸣潮', context, fetchFn });
  assert.ok(calls.some(u => u.pathname === '/wiki_pages.json'));
  assert.ok(calls.every(u => !['safebooru.org', 'konachan.net'].includes(u.hostname)));
  assert.deepEqual(fallback.items, []);
});
