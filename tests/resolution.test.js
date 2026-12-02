'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolutionTier } = require('../renderer/search');

test('short-edge tiers are exclusive and independent of orientation', () => {
  for (const [edge, tier] of [[719,'sd'], [720,'hd'], [1079,'hd'], [1080,'fhd'], [1439,'fhd'],
    [1440,'qhd'], [2159,'qhd'], [2160,'uhd'], [4320,'uhd']]) {
    for (const [width,height] of [[edge,7680],[7680,edge],[edge,edge]]) {
      assert.equal(resolutionTier({width,height}),tier);
    }
  }
  assert.equal(resolutionTier({width:3840,height:2160,sizeFromThumb:true}),'unknown');
  assert.equal(resolutionTier({width:0,height:1080}),'unknown');
  assert.equal(resolutionTier({}),'unknown');
});

test('Wallhaven applies the same tiers to original dimensions across pages', async () => {
  const fetch = require('../core/fetch');
  const urls = [];
  const images = [[1280,720],[1080,1920],[3440,1440],[3840,2160]].map(([width,height], index) => ({
    id:'wall'+index, category:'anime', purity:'sfw', dimension_x:width, dimension_y:height,
    thumbs:{small:'https://th.wallhaven.cc/test.jpg'},path:'https://w.wallhaven.cc/full/test.jpg'
  }));
  const original = fetch.json;
  try {
    fetch.json=async url=>{ urls.push(new URL(url)); return {data:images,meta:{total:8,last_page:2}}; };
    const { wallhavenPage }=require('../core/providers');
    for (const [tier,floor] of [['hd',720],['fhd',1080],['qhd',1440],['uhd',2160]]) {
      const page=await wallhavenPage({resolution:tier});
      assert.equal(page.items.length,1);
      assert.equal(resolutionTier(page.items[0]),tier);
      assert.equal(page.nextPage,2);
      assert.equal(urls.at(-1).searchParams.get('atleast'),floor+'x'+floor);
    }
    assert.equal((await wallhavenPage()).items.length,4);
    assert.equal(urls.at(-1).searchParams.has('atleast'),false);
  } finally { fetch.json=original; }
});
