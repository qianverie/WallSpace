'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store } = require('../core/store');
const { createBackup } = require('../core/backup');

const frame = { x: 0.2, y: 0, zoom: 1.2 };
const remote = id => ({ id: 'wallhaven:' + id, title: id, source: 'wallhaven',
  fullUrl: 'https://w.wallhaven.cc/full/' + id + '.jpg', purity: 'sfw' });
const png = Buffer.from('89504e470d0a1a0a000000000d49484452', 'hex');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsp-library-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new Store(path.join(root, 'target'));
  const imageDirectory = path.join(store.dir, 'desktop', 'images');
  const backup = createBackup({ store, imageDirectory, desktop: { read: async () => null } });
  const old = path.join(root, 'old');
  fs.mkdirSync(path.join(old, 'data'), { recursive: true });
  const file = path.join(old, 'data', 'state.json');
  return { root, store, backup, old, file, imageDirectory };
}

test('read-only old installation preview, concurrent favorite, content identity and idempotent history', async t => {
  const { store, backup, old, file, imageDirectory } = fixture(t);
  const local = path.join(store.dir, 'wall.png'), moved = path.join(old, 'wall.png');
  fs.writeFileSync(local, png); fs.writeFileSync(moved, png);
  const mine = { id: 'local:mine', source: 'local', title: 'mine', localPath: local };
  store.toggleFavorite(mine);
  store.renameFavorite(mine.id, '保留本机名');
  store.pushHistory(remote('previous'));
  const at = store.state.history[0].at + 100;
  const imported = { id: 'local:moved', source: 'local', title: 'old', localPath: 'wall.png', customName: '旧名' };
  fs.writeFileSync(file, JSON.stringify({ favorites: [imported, remote('new'), { ...mine, localPath: 'missing.png' }],
    history: [{ ...remote('previous'), at }, { ...remote('previous'), at: at - 50 }, { ...imported, at: at - 20 }],
    libraryFramings: [[imported.id, frame]], settings: { lastWallpaper: imported.id, proxy: 'private' } }));
  const bytes = fs.readFileSync(file), original = fs.readFileSync(store.file);
  const myFrame = { x: 0, y: 0, zoom: 2 };
  const p = await backup.preview(old, 'legacy', [[mine.id, myFrame]]);
  assert.ok(p.summary.duplicate && p.summary.conflict && p.summary.added);
  assert.equal(p.summary.missing, 1);
  assert.deepEqual(fs.readFileSync(store.file), original);
  assert.equal(fs.existsSync(imageDirectory), false);
  store.toggleFavorite(remote('concurrent'));
  let saves = 0;
  const save = store.save.bind(store);
  store.save = () => { saves++; save(); };
  const first = await backup.confirm(p.token);
  assert.equal(saves, 1);
  assert.equal(first.favorites.length, 3);
  assert.ok(first.favorites.some(i => i.customName === '保留本机名'));
  assert.equal(first.history.length, 2);
  assert.equal(first.history[0].at, at);
  assert.deepEqual(first.framings, []);
  const again = await backup.preview(path.dirname(file), 'legacy', [[mine.id, myFrame]]);
  assert.equal(again.summary.added, 0);
  const second = await backup.confirm(again.token);
  assert.deepEqual(first.history, second.history);
  assert.deepEqual(first.favorites, second.favorites);
  assert.equal(store.state.settings.lastWallpaper, 'wallhaven:previous');
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
});

test('v2 preserves history-only assets, timestamps, framings and same ID with different bytes', async t => {
  const { root, store, backup, old, file } = fixture(t);
  const current = path.join(store.dir, 'same.png'), other = path.join(old, 'same.png');
  fs.writeFileSync(current, png);
  fs.writeFileSync(other, Buffer.concat([png, Buffer.from('different')]));
  const a = { id: 'local:same', title: 'same', source: 'local', localPath: current };
  const b = { ...a, localPath: other };
  store.toggleFavorite(a);
  fs.writeFileSync(file, JSON.stringify({ favorites: [b], history: [{ ...b, at: 123 }], framings: [[b.id, frame]] }));
  const first = await backup.confirm((await backup.preview(old, 'legacy')).token);
  assert.equal(first.favorites.length, 2);
  assert.notEqual(first.history[0].id, a.id);
  assert.equal(first.framings[0][0], first.history[0].id);
  assert.deepEqual(fs.readFileSync(first.history[0].localPath), fs.readFileSync(other));
  store.toggleFavorite(first.history[0]);
  const { createDesktop } = require('../core/desktop');
  const desktop = createDesktop({ store, directory: path.join(store.dir, 'desktop'), engine: {} });
  assert.ok(desktop.pinnedFiles(null).has(path.resolve(first.history[0].localPath).toLowerCase()));
  desktop.pruneImages({ activeDesktop: { monitors: [] }, maxAgeMs: 0 });
  assert.deepEqual(fs.readFileSync(first.history[0].localPath), fs.readFileSync(other));
  const output = path.join(root, 'v2.json');
  await backup.exportTo(output, []);
  const data = JSON.parse(fs.readFileSync(output));
  assert.equal(data.version, 2);
  assert.equal(data.history[0].at, 123);
  assert.ok(data.assets[data.history[0].asset]);
  const again = await backup.confirm((await backup.preview(output)).token);
  assert.equal(again.history.length, 1);
  assert.equal(again.history[0].at, 123);
  assert.deepEqual(new Store(store.dir).state.libraryFramings, first.framings);
});

test('v1 merge, canceled preview, bad JSON and failed atomic replacement retain the previous state', async t => {
  const { store, backup, file, old } = fixture(t);
  store.toggleFavorite(remote('local'));
  store.pushHistory(remote('last'));
  const before = store.snapshot(), bytes = fs.readFileSync(store.file);
  fs.writeFileSync(file, '{invalid');
  await assert.rejects(backup.preview(old, 'legacy'), { code: 'BACKUP_INVALID' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{invalid');
  fs.writeFileSync(file, JSON.stringify({ format: 'wallspace-library', version: 1, assets: {}, profiles: [],
    framings: [], favorites: [remote('v1')] }));
  const a = await backup.preview(file);
  backup.cancel(a.token);
  await assert.rejects(backup.confirm(a.token));
  const b = await backup.preview(file);
  const originalRename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', (temp, dest) => {
    if (dest === store.file) throw new Error('disk full');
    return originalRename(temp, dest);
  });
  await assert.rejects(backup.confirm(b.token), /disk full/);
  fail.mock.restore();
  assert.deepEqual(fs.readFileSync(store.file), bytes);
  assert.deepEqual(store.snapshot(), before);
  const merged = await backup.confirm((await backup.preview(file)).token);
  assert.equal(merged.favorites.length, 2);
  assert.deepEqual(merged.history, before.history);
});

test('preview counts history outside the limit before saving the newest 60 valid timestamps', async t => {
  const { backup, file, old } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ history: Array.from({ length: 66 }, (_, i) => ({ ...remote(String(i)), at: i - 1 })) }));
  const p = await backup.preview(old, 'legacy');
  assert.equal(p.summary.overLimit, 5);
  const r = await backup.confirm(p.token);
  assert.deepEqual(r.history.map(i => i.at), Array.from({ length: 60 }, (_, i) => 64 - i));
});
