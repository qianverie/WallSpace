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
      id, category: id === 'cgi' ? 'people' : id, tags: id === 'cgi' ? [{ name: '3d render' }] : [],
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
        const result = await wallhavenPage({ genre, animeOnly, page, query: 'night' });
        const q = requested.get('q').split(' ');
        assert.equal(requested.get('categories'), animeOnly ? '010' : people ? '001' : genre === 'all' ? '101' : '100');
        assert.equal(requested.get('page'), String(page));
        assert.ok(q.includes('night'));
        if (genre !== 'all') assert.ok(q.includes('+' + (people ? animeOnly ? 'character' : 'photography' : genre)));
        for (const word of ['-anime', '-illustration', '-digital_art', '-cgi', '-3d', '-render', '-artwork']) {
          assert.equal(q.includes(word), !animeOnly, word);
        }
        assert.deepEqual(result.items.map(item => item.id.split(':')[1]), animeOnly ? ['anime']
          : people ? ['people'] : genre === 'all' ? ['general', 'people'] : ['general']);
        for (const item of result.items) {
          assert.ok(matchesGenre(item, genre) && matchesAnimeStyle(item, animeOnly, genre));
          assert.ok(!item.genres.includes('characters'));
        }
        assert.equal(result.nextPage, page + 1);
      }
    }
  }
  const miku = await wallhavenPage({ genre: 'people', animeOnly: true, query: '初音' });
  assert.equal(requested.get('categories'), '010');
  assert.equal(requested.get('q'), 'id:3');
  assert.ok(matchesGenre(miku.items[0], 'people'));
});
