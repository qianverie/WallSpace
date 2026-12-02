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

test('Wallhaven combines style category with the selected subject tag', async () => {
  const client=require('../core/fetch');
  const original=client.json;
  let requested;
  const example=category=>({id:category,category,purity:'sfw',dimension_x:1920,dimension_y:1080,
    path:'https://w.wallhaven.cc/full/demo.jpg',thumbs:{small:'https://th.wallhaven.cc/demo.jpg'}});
  try {
    client.json=async url=>{requested=new URL(url);return {data:['anime','general'].map(example),meta:{total:2}}};
    const {wallhavenPage}=require('../core/providers');
    for(const [genre,tag] of [['landscape','landscape'],['characters','character'],['architecture','architecture']]){
      const result=await wallhavenPage({genre,animeOnly:true});
      assert.equal(requested.searchParams.get('categories'),'010');
      assert.equal(requested.searchParams.get('q'),'+'+tag);
      assert.equal(result.items.length,1);
      assert.ok(matchesGenre(result.items[0],'anime') && matchesGenre(result.items[0],genre));
    }
    const off=await wallhavenPage({genre:'landscape',animeOnly:false});
    assert.equal(requested.searchParams.get('categories'),'101');
    assert.deepEqual(off.items.map(item=>item.id),['wallhaven:general']);
    const onAgain=await wallhavenPage({genre:'landscape',animeOnly:true});
    assert.deepEqual(onAgain.items.map(item=>item.id),['wallhaven:anime']);
  } finally {client.json=original;}
});
