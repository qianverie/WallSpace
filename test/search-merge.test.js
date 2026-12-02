'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../core/store');
const { findSimilar } = require('../core/similar');
const { harness, item } = require('../test-support/renderer');

test('the repaired state reader migrates the old anime genre and preserves new filter choices', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-search-migration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, JSON.stringify({ settings: { genre: 'anime', resolution: 'sd' } }));
  const store = new Store(dir);
  assert.equal(store.state.settings.genre, 'all');
  assert.equal(store.state.settings.animeOnly, true);
  store.setSettings({ genre: 'characters', wallhavenPurity: '110' });
  assert.equal(store.state.settings.genre, 'people');
  fs.writeFileSync(file, JSON.stringify({ settings: { ...store.state.settings, genre: 'characters' } }));
  const saved = new Store(dir);
  assert.deepEqual(saved.state.settings, store.state.settings);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  const corrupt = JSON.stringify({ settings: { ...saved.state.settings, genre: 'characters', wallhavenPurity: 'bad' } });
  fs.writeFileSync(file, corrupt);
  const repaired = new Store(dir);
  assert.equal(repaired.state.settings.wallhavenPurity, '100');
  assert.equal(repaired.state.settings.genre, 'people');
  const backup = fs.readdirSync(dir).find(name => name.endsWith('.bak'));
  assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), corrupt);
});

test('rate-limited similar thumbnails keep tag evidence and respect the same origin cooldown on retry', async () => {
  let requests = 0;
  const tags = ['needlework', 'embroidered'];
  const options = {
    reference: { id: 'ref', tags, thumbUrl: 'https://similar-fixture.invalid/ref' },
    catalog: [{ id: 'hit', tags, thumbUrl: 'https://similar-fixture.invalid/hit' }],
    related: [], filters: {}, allowed: () => true, signal: new AbortController().signal,
    fetch: async () => { requests++; return new Response('', { status: 429, headers: { 'retry-after': '120' } }); }
  };
  for (let i = 0; i < 2; i++) {
    const [hit] = await findSimilar(options);
    assert.deepEqual(hit.shared, tags);
    assert.equal(hit.visual, false);
  }
  assert.equal(requests, 1);
});

test('similar dialog ignores stale results and held Enter while retaining reduced-motion detail navigation', async () => {
  const reads = [];
  const h = harness({ findSimilar() {
    const request = Promise.withResolvers();
    reads.push(request);
    return request.promise;
  }, cancelSimilar() {} }, true);
  const dialog = h.$('#similar-dialog');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; dialog.fire('close'); };
  h.open('seed');
  const first = h.run('openSimilar()');
  dialog.close();
  const second = h.run('openSimilar()');
  assert.equal(h.document.fire('keydown', { key: 'Enter', repeat: true }).defaultPrevented, true);
  const row = id => ({ item: item(id), shared: ['sky', 'trees'], visual: false });
  reads[1].resolve([row('new'), row('next')]);
  await second;
  reads[0].resolve([row('old')]);
  await first;
  const grid = h.$('#similar-grid');
  assert.equal(grid.children.length, 2);
  grid.children[0].fire('click');
  assert.equal(h.state.current.id, 'new');
  h.run('stepDetail(1)');
  assert.equal(h.state.current.id, 'next');
  assert.equal(h.$('#detail-preview').style.transform, 'none');
  h.run('closeDetail()');
  assert.equal(h.state.current, null);
  assert.equal(h.$('#detail').classList.contains('is-closing'), false);
});

test('virtual gallery mounts only nearby cards and applies entry animation according to reduced motion', () => {
  for (const reduced of [true, false]) {
    const h = harness({}, reduced);
    h.state.filtered = Array.from({ length: 90 }, (_, i) => item(String(i)));
    h.run('render()');
    const cards = h.$('#grid').children;
    assert.ok(cards.length > 0 && cards.length < h.state.filtered.length);
    assert.equal(cards.some(card => card.classList.contains('is-entering')), !reduced);
    h.$('#grid').scrollTop = 6000;
    h.run('paintVisibleCards()');
    assert.ok(!h.run('cardsById.has("0")'));
  }
});
