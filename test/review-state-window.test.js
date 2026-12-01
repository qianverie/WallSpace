'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../core/store');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a malformed extension alone triggers an immediate original-byte backup', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'state.json');
  const bytes = Buffer.from('{"favorites":[{"id":"only","title":"keep","ext":{"toString":null}}]}\n');
  fs.writeFileSync(file, bytes);
  assert.deepEqual(new Store(dir).favorites(), [{ id: 'only', title: 'keep' }]);
  const backups = fs.readdirSync(dir).filter(name => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(dir, backups[0])), bytes);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('Store backs up parseable state byte-for-byte before replacing malformed fields', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'state.json');
  const invalid = { toString: null };
  const original = {
    favorites: [{ id: 'f', title: '晚霞', ext: invalid, width: 1920, tags: [invalid] },
      { id: 'good', ext: '.JPG', tags: ['landscape'] }],
    history: [{ id: 'h', ext: ['.png'], at: 471, localPath: 'saved.bmp' }],
    settings: { language: 'ja', style: invalid, query: '夕方' }
  };
  const bytes = Buffer.from('\uFEFF' + JSON.stringify(original, null, '\t') + '\r\n');
  fs.writeFileSync(file, bytes);

  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest.endsWith('.bak')) throw new Error('backup unavailable');
    return rename(src, dest);
  });
  const store = new Store(dir);
  const recovered = store.snapshot();
  assert.deepEqual(recovered.favorites, [{ id: 'f', title: '晚霞', width: 1920 }, original.favorites[1]]);
  assert.deepEqual(recovered.history, [{ id: 'h', at: 471, localPath: 'saved.bmp' }]);
  assert.equal(recovered.settings.language, 'ja');
  assert.equal(recovered.settings.style, 'fill');
  assert.equal(recovered.settings.query, '夕方');
  assert.throws(() => store.setSettings({ sort: 'newest' }), /backup unavailable/);
  assert.deepEqual(store.snapshot(), recovered);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);

  fault.mock.restore();
  store.setSettings({ sort: 'newest' });
  const backups = fs.readdirSync(dir).filter(name => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(dir, backups[0])), bytes);
  recovered.settings.sort = 'newest';
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), recovered);
  assert.deepEqual(new Store(dir).snapshot(), recovered);
  assert.equal(fs.readdirSync(dir).length, 2);
});
