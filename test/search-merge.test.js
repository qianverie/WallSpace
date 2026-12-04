'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../core/store');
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
