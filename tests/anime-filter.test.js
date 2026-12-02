'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { matchesGenre, matchesAnimeStyle } = require('../renderer/search');

test('anime style and subjects match independently', () => {
  const scene = { title:'Anime landscape', tags:['landscape','anime'] };
  const role = { title:'Hatsune Miku', tags:['anime girls'] };
  const photo = { title:'Landscape photograph', tags:['landscape'], medium:'photo' };
  assert.ok(matchesGenre(scene,'anime') && matchesGenre(scene,'landscape'));
  assert.ok(!matchesGenre(scene,'characters'));
  for (const item of [scene, role, {source:'nekos'}, {source:'anime'}, {genres:['anime']}]) {
    assert.ok(matchesAnimeStyle(item,true));
    assert.ok(!matchesAnimeStyle(item,false));
  }
  assert.ok(matchesAnimeStyle(photo,false));
  assert.ok(matchesGenre(role,'anime') && matchesGenre(role,'characters'));
  assert.ok(!matchesGenre(role,'landscape'));
  assert.ok(matchesGenre(photo,'landscape') && !matchesGenre(photo,'anime'));
  assert.ok(!matchesGenre({title:'Anime wallpaper',tags:['anime']},'characters'));
});

const subjects = [
  ['people', 'portrait of a woman'], ['landscape', 'mountain landscape'],
  ['animals', 'wildlife fox'], ['architecture', 'city architecture'],
  ['space', 'space nebula'], ['abstract', 'geometric gradients']
];

for (const [genre, title] of subjects) {
  test(genre + ' requires independent subject and style evidence', () => {
    const photo = { title, medium: 'photo' };
    const drawing = { title, tags: ['digital_art'] };
    const other = { title: genre === 'animals' ? 'city architecture' : 'wildlife fox' };
    for (const animeOnly of [false, true]) {
      const allowed = item => matchesGenre(item, genre) && matchesAnimeStyle(item, animeOnly, genre);
      assert.ok(allowed(animeOnly ? drawing : photo));
      assert.ok(!allowed(animeOnly ? photo : drawing));
      assert.ok(!allowed({ ...other, medium: animeOnly ? 'illustration' : 'photo' }));
    }
  });
}

test('ambiguous people and synthetic portraits never pass the photography filter', () => {
  for (const evidence of ['WLOP 厚涂', 'digital art', 'painting', 'illustration', 'game art',
    'artwork', 'anime', 'manga', 'CGI', '3D render', '游戏角色 3D 渲染']) {
    const item = { title: 'female portrait', tags: [evidence], medium: 'photo' };
    assert.ok(matchesGenre(item, 'people'));
    assert.ok(!matchesAnimeStyle(item, false, 'people'), evidence);
  }
  const wlop = { title: '女性', author: 'WLOP', tags: ['厚涂'] };
  assert.ok(matchesAnimeStyle(wlop, true) && matchesGenre(wlop, 'people'));
  const oldGeneral = { title: 'Wallhaven · abc', tags: ['general'], genres: ['characters'] };
  assert.ok(!matchesAnimeStyle(oldGeneral, false, 'people'));
  assert.ok(!matchesAnimeStyle(oldGeneral, true, 'people'));
  for (const item of [{ title: 'Hatsune Miku cosplay photograph', genres: ['anime'] },
    { source: 'unsplash', title: 'Woman with a camera' }, { title: '人像实拍' }]) {
    assert.ok(matchesGenre(item, 'people') && matchesAnimeStyle(item, false, 'people'));
    assert.ok(!matchesAnimeStyle(item, true));
  }
  assert.ok(matchesAnimeStyle({ title: 'Light painting photograph of a mountain' }, false, 'landscape'));
  assert.ok(matchesAnimeStyle({ title: 'Geometric gradient' }, false, 'abstract'));
  assert.ok(!matchesAnimeStyle({ title: 'Minimal anime girl illustration' }, false, 'abstract'));
});

test('Wallhaven enforces both axes on the wire, on received rows and on later pages', async t => {
  const client = require('../core/fetch');
  let requested;
  t.mock.method(client, 'json', async url => {
    requested = new URL(url).searchParams;
    const rows = ['anime', 'general', 'people', 'cgi'].map(id => ({
      id, category: id === 'cgi' ? 'people' : id,
      tags: { anime: ['landscape', 'animals', 'architecture', 'space', 'abstract'], cgi: ['3d render'], people: ['anime', 'portrait photography'], general: ['geometric texture'] }[id] || [],
      purity: 'sfw', dimension_x: 1920, dimension_y: 1080,
      path: 'https://w.wallhaven.cc/full/demo.jpg', thumbs: { small: 'https://th.wallhaven.cc/demo.jpg' }
    }));
    return { data: rows, meta: { total: 100, last_page: 3 } };
  });
  const { wallhavenPage } = require('../core/providers');
  for (const genre of [...subjects.map(([genre]) => genre), 'characters', 'all']) {
    const people = genre === 'people' || genre === 'characters';
    for (const animeOnly of [true, false]) {
      for (const page of [1, 2]) {
        const scene = animeOnly && !people && genre !== 'all';
        const cursor = scene ? (page - 1) * 3 + 1 : page;
        const result = await wallhavenPage({ genre, animeOnly, page: cursor, query: 'night' });
        const q = requested.get('q').split(' ');
        assert.equal(requested.get('categories'), animeOnly ? '010' : people ? '001' : genre === 'all' ? '101' : '100');
        assert.equal(requested.get('page'), String(page));
        assert.ok(q.includes('night'));
        if (genre !== 'all') assert.ok(q.includes('+' + (people ? animeOnly ? 'character' : 'photography' : genre)));
        assert.equal(q.includes('-anime'), !animeOnly && !people);
        assert.equal(q.includes('-manga'), !animeOnly && !people);
        for (const exclusion of ['-girls', '-boys', '-women', '-1girl', '-animal_ears', '-catgirl', '-waifu']) {
          assert.equal(q.includes(exclusion), scene, genre + ' ' + exclusion);
        }
        for (const word of ['-illustration', '-digital_art', '-cgi', '-3d', '-render', '-artwork']) {
          assert.equal(q.includes(word), !animeOnly, word);
        }
        assert.deepEqual(result.items.map(item => item.id.split(':')[1]), animeOnly ? ['anime']
          : people ? ['people'] : genre === 'all' ? ['general', 'people'] : ['general']);
        for (const item of result.items) {
          assert.ok(matchesGenre(item, genre) && matchesAnimeStyle(item, animeOnly, genre));
          assert.ok(!item.genres.includes('characters'));
        }
        assert.equal(result.nextPage, scene ? cursor + 3 : page + 1);
      }
    }
  }
  const miku = await wallhavenPage({ genre: 'people', animeOnly: true, query: '初音' });
  assert.equal(requested.get('categories'), '010');
  assert.equal(requested.get('q'), 'id:3');
  assert.ok(matchesGenre(miku.items[0], 'people'));
});

test('anime subjects on photographs stay in people photography while explicit media still win', () => {
  for (const item of [
    ...['unsplash', 'pexels', 'bing'].map(source => ({ source, title: 'Woman wearing an anime T-shirt' })),
    { title: 'Anime convention portrait photograph' }, { title: 'Anime convention portrait', tags: ['anime'] }
  ]) {
    assert.ok(matchesGenre(item, 'people'));
    assert.ok(matchesAnimeStyle(item, false, 'people'));
    assert.ok(!matchesAnimeStyle(item, true, 'people'));
    for (const medium of ['digital art', 'illustration', 'CGI', '3D render']) {
      assert.ok(!matchesAnimeStyle({ ...item, medium }, false, 'people'));
    }
  }
});

test('portrait identifies the subject; anime and photography require independent medium evidence', () => {
  for (const title of ['Anime portrait of a girl', '动漫人像', 'アニメ ポートレート']) {
    const item = { title };
    assert.ok(matchesGenre(item, 'people'), title);
    assert.ok(matchesAnimeStyle(item, true, 'people'), title);
    assert.ok(!matchesAnimeStyle(item, false, 'people'), title);
  }
  for (const title of ['Portrait of a girl', '人像']) {
    assert.ok(matchesGenre({ title }, 'people'));
    assert.ok(!matchesAnimeStyle({ title }, false, 'people'));
    assert.ok(!matchesAnimeStyle({ title }, true, 'people'));
  }
  for (const title of ['Anime convention portrait photograph', 'Portrait of an anime fan shot with a camera', '漫展人像实拍']) {
    const item = { title };
    assert.ok(matchesGenre(item, 'people') && matchesAnimeStyle(item, false, 'people'), title);
    assert.ok(!matchesAnimeStyle(item, true, 'people'), title);
  }
});

test('a camera prop does not turn an anime character into a photograph', () => {
  for (const title of ['Anime girl holding a camera', '拿着相机的动漫少女', '拿著相機的動漫少女']) {
    const item = { title };
    assert.ok(matchesGenre(item, 'people'), title);
    assert.ok(matchesAnimeStyle(item, true, 'people'), title);
    assert.ok(!matchesAnimeStyle(item, false, 'people'), title);
  }
  for (const title of ['Anime fan portrait shot on film', 'DSLR portrait at an anime convention',
    '使用相机拍摄的漫展人像', '使用相機拍攝的漫展人像']) {
    const item = { title };
    assert.ok(matchesGenre(item, 'people') && matchesAnimeStyle(item, false, 'people'), title);
    assert.ok(!matchesAnimeStyle(item, true, 'people'), title);
  }
});

test('abstract browsing requires subject evidence even on old rows with a query-derived genre', () => {
  const general = { id: 'wallhaven:abstract', title: 'Wallhaven · abstract', source: 'wallhaven',
    tags: ['general'], genres: ['abstract'] };
  assert.ok(!matchesAnimeStyle(general, false, 'abstract'));
  assert.ok(!matchesAnimeStyle({ ...general, medium: 'photo' }, false, 'abstract'));
  for (const text of ['geometric pattern', 'light and shadow', 'minimalist texture', '极简纹理']) {
    assert.ok(matchesAnimeStyle({ ...general, description: text }, false, 'abstract'));
  }
  assert.ok(!matchesAnimeStyle({ ...general, description: 'geometric anime girl illustration' }, false, 'abstract'));
});

test('animal-eared people and illustrated people with companions belong only to people', () => {
  const scenes = ['animals', 'landscape', 'architecture', 'space', 'abstract'];
  for (const title of ['catgirl', 'fox girl', 'wolf_girl', 'bunny-girl', 'animal ears', 'cat ears',
    'fox ears', 'kemonomimi', 'nekomimi', '猫娘', '狐娘停云', '兔女郎', '兽耳娘', '猫耳少女',
    'anime girls with a raven', '1girl and a butterfly', '2girls and a pigeon', 'waifu with her cat',
    'Straw Hat Pirates with a tiger', 'horse riding with two ravens', 'witch with her cat', 'girl walking her dog', 'woman and a wolf', 'portrait with a crow', 'character with a kitten']) {
    const item = { title, medium: 'anime', genres: scenes, tags: ['animals', 'butterfly', 'city', 'space'] };
    assert.ok(matchesAnimeStyle(item, true, 'people') && matchesGenre(item, 'people'), title);
    for (const genre of scenes) assert.ok(!matchesGenre(item, genre), title + ' / ' + genre);
  }
  const neko = { source: 'nekos', title: 'KITSUNE · night photography', genres: scenes, tags: scenes };
  assert.ok(matchesGenre(neko, 'people') && matchesAnimeStyle(neko, true));
  for (const genre of scenes) assert.ok(!matchesGenre(neko, genre));
  // A human player wearing a bird mask is tagged "animals" and "beak" on Wallhaven.
  const avatar = { source: 'wallhaven', tags: ['anime', 'Sunraku', 'Shangri-La Frontier', 'beak', 'animals'] };
  assert.ok(matchesGenre(avatar, 'people') && !matchesGenre(avatar, 'animals'));
  const unknown = { id: 'wallhaven:hidden', title: 'Wallhaven · hidden', source: 'wallhaven', tags: ['anime'],
    genres: ['anime', 'animals'] };
  assert.ok(!matchesGenre(unknown, 'animals'), 'an old search-derived genre is not animal evidence');
});

test('illustrated animals retain their own subject, including animal portraits and mythical beasts', () => {
  for (const title of ['Anime cat portrait', 'anime portrait of a dog', 'anime forest animals',
    'Anime dragon', 'Anime fox in a witch hat', 'Anime dragon character', 'Anime whale', '插画森林里的鹿', '动漫神兽青龙', '猫咪插畫']) {
    const animal = { title, tags: ['portrait display'] };
    assert.ok(matchesGenre(animal, 'animals') && matchesAnimeStyle(animal, true, 'animals'), title);
    assert.ok(!matchesGenre(animal, 'people'), title);
  }
  assert.ok(matchesGenre({ title: 'Woman with a dog', medium: 'photo' }, 'animals'));
  assert.ok(!matchesGenre({ title: 'Liminal space illustration' }, 'space'));
  const kaguya = { source: 'wallhaven', genres: ['anime'], tags: ['planet', 'space', 'looking at viewer',
    'open mouth', 'Cosmic Princess Kaguya!', 'ahoge'] };
  assert.ok(matchesGenre(kaguya, 'people') && !matchesGenre(kaguya, 'space'));
});

test('human appearance outranks a companion cat while a gaze or open mouth alone does not', () => {
  for (const tags of [['cat', 'looking at viewer', 'hair between eyes'], ['cat', 'long hair', 'dress', 'blue eyes'],
    ['cat', 'dress', 'eyes']]) {
    const item = { tags, medium: 'anime' };
    assert.ok(matchesGenre(item, 'people') && !matchesGenre(item, 'animals'), tags.join(', '));
  }
  for (const tags of [['cat', 'looking at viewer', 'open mouth'], ['whale', 'blue eyes', 'looking at viewer'],
    ['cat', 'long hair', 'open mouth']]) {
    const item = { tags, medium: 'anime' };
    assert.ok(matchesGenre(item, 'animals') && !matchesGenre(item, 'people'), tags.join(', '));
  }
});

test('multiword animal portraits and chinchilla aliases keep their animal subject', () => {
  for (const title of ['Anime portrait of a blue whale', 'Portrait of an Arctic fox', 'Portrait of a great horned owl',
    'Totoro', 'Chinchilla', '栗鼠', '龍貓', '龙猫']) {
    const item = { title, medium: 'anime' };
    assert.ok(matchesGenre(item, 'animals') && !matchesGenre(item, 'people'), title);
  }
  for (const title of ['Portrait of Alice with a blue whale', 'Portrait of Alice']) {
    const item = { title, tags: ['blue whale'], medium: 'anime' };
    assert.ok(matchesGenre(item, 'people') && !matchesGenre(item, 'animals'), title);
  }
});

test('independent recall keeps a bare query and structured source fields across detail scopes', async t => {
  const client = require('../core/fetch');
  const entry = { id: 'abcd', purity: 'sfw', category: 'general', dimension_x: 1920, dimension_y: 1080,
    tags: [{ id: 8, name: 'church', alias: '教堂', category: 'Buildings' }], colors: ['#887766', 'invalid'],
    path: 'https://w.wallhaven.cc/full/test.jpg', thumbs: { small: 'https://th.wallhaven.cc/test.jpg' } };
  const calls = [];
  t.mock.method(client, 'json', async (url, options) => {
    calls.push({ url: new URL(url), options });
    return { data: url.includes('/search?') ? [entry] : entry };
  });
  const path = require.resolve('../core/providers');
  const previous = require.cache[path];
  delete require.cache[path];
  t.after(() => { require.cache[path] = previous; });
  const { wallhavenPage, wallhavenTags, wallhavenAccess } = require(path);
  const access = wallhavenAccess('100', 'example');
  for (const query of ['like:abcd', 'id:8']) {
    const { items } = await wallhavenPage({ recall: true, genre: 'architecture', animeOnly: false,
      ratio: '16:9', resolution: 'fhd', query, access });
    const params = calls.at(-1).url.searchParams;
    assert.equal(params.get('q'), query);
    assert.equal(params.get('categories'), '100');
    assert.equal(params.get('purity'), '100');
    assert.ok(params.has('ratios') && params.has('atleast'));
    assert.deepEqual(items[0].evidence.colors, ['#887766']);
    assert.deepEqual(items[0].evidence.tags[0].aliases, ['教堂']);
    assert.equal(items[0].tags.includes(query), false);
  }
  const item = { id: 'wallhaven:abcd', source: 'wallhaven', purity: 'sfw' };
  const fields = await wallhavenTags(item, access, undefined, undefined, true);
  assert.equal(fields.id, 'abcd');
  assert.equal(fields.tags[0].id, 8);
  assert.equal(fields.sources.width, 'wallhaven-detail');
  await wallhavenTags(item, access, undefined, undefined, true);
  await wallhavenTags(item, wallhavenAccess('100', 'other'), undefined, undefined, true);
  await wallhavenTags(item, wallhavenAccess('110', 'other'), undefined, undefined, true);
  assert.equal(calls.length, 5);
  assert.ok(calls.every(c => c.options.followRedirects === 0));
});


test('Wallhaven detail rejects mismatched ID, rating and late data before caching', async t => {
  const client = require('../core/fetch');
  const late = Promise.withResolvers();
  const id = 'guarded';
  const responses = [{ id: 'another', purity: 'sfw' }, { id, purity: 'nsfw' }, late.promise,
    { id, purity: 'sfw', tags: [{ name: 'verified' }] }];
  let calls = 0;
  t.mock.method(client, 'json', async () => ({ data: await responses[calls++] }));
  const path = require.resolve('../core/providers'), previous = require.cache[path];
  delete require.cache[path];
  t.after(() => { require.cache[path] = previous; });
  const { wallhavenTags, wallhavenAccess } = require(path);
  const read = signal => wallhavenTags({ source: 'wallhaven', id: 'wallhaven:' + id, purity: 'sfw' },
    wallhavenAccess('100', 'guard'), signal, undefined, true);
  assert.equal(await read(), null);
  assert.equal(await read(), null);
  const cancel = new AbortController();
  const result = read(cancel.signal);
  cancel.abort();
  late.resolve({ id, purity: 'sfw', tags: [{ name: 'stale' }] });
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal((await read()).tags[0].name, 'verified');
  assert.equal(calls, 4);
});
