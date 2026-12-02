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


test('real Chromium file-origin framings migrate read-only through a colliding favorite ID', async t => {
  const { root, old, file, store, backup } = fixture(t);
  const edge = path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe');
  if (!fs.existsSync(edge)) return t.skip('Headless Edge required');
  const profile = path.join(root, 'fixture-profile');
  const page = path.join(root, 'old-renderer.html');
  const id = 'local:same';
  const { execFileSync } = require('node:child_process');
  function writeStorage(script) {
    fs.writeFileSync(page, '<meta charset="utf-8"><body><script>' + script + '</script>');
    execFileSync(edge, ['--headless=new', '--disable-gpu', '--disable-extensions', '--disable-background-networking',
      '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + profile,
      '--dump-dom', require('node:url').pathToFileURL(page).href], { windowsHide: true, timeout: 30000, stdio: 'ignore' });
  }
  const updated = { x: 0, y: 0.5, zoom: 2 };
  const retained = remote('updated'), deleted = remote('deleted');
  retained.id += String.fromCodePoint(0x96ea);
  const put = (key, value) => 'localStorage.setItem(' + JSON.stringify('wallscape.framing:' + key) +
    ',' + JSON.stringify(JSON.stringify(value)) + ');';
  writeStorage(put(id, frame) + put(retained.id, frame) + put(deleted.id, frame) +
    'localStorage.setItem("padding","a".repeat(2500000));');
  // Recover the first log to a compressed SST, then place an update and a
  // tombstone in the active log just as the older renderer would.
  writeStorage('localStorage.removeItem("padding");' + put(retained.id, updated) +
    'localStorage.removeItem("wallscape.framing:wallhaven:deleted");');
  const db = path.join(old, 'userData', 'Local Storage', 'leveldb');
  fs.cpSync(path.join(profile, 'Default', 'Local Storage', 'leveldb'), db, { recursive: true });
  const snapshot = () => Object.fromEntries(fs.readdirSync(db).map(f => [f, fs.readFileSync(path.join(db, f))]));
  const before = snapshot();
  assert.ok(Object.keys(before).some(name => name.endsWith('.ldb')));
  const localPath = path.join(store.dir, 'same.png');
  fs.writeFileSync(localPath, png);
  store.toggleFavorite({ id, title: 'local', source: 'local', localPath });
  fs.writeFileSync(path.join(old, 'old.png'), Buffer.concat([png, png]));
  fs.writeFileSync(file, JSON.stringify({ favorites: [{ id, title: 'old', source: 'local', localPath: 'old.png' }, retained, deleted] }));
  const result = await backup.confirm((await backup.preview(old, 'legacy')).token);
  const imported = result.favorites.find(f => f.title === 'old');
  assert.notEqual(imported.id, id);
  assert.deepEqual(new Map(new Store(store.dir).state.libraryFramings), new Map([[imported.id, frame], [retained.id, updated]]));
  assert.deepEqual(snapshot(), before);
  const appProfile = path.join(root, 'wallscape-user-data');
  fs.renameSync(path.join(old, 'userData'), appProfile);
  store.update({ libraryFramings: [] });
  const viaProfile = createBackup({ store, imageDirectory: path.join(store.dir, 'desktop', 'images'),
    desktop: { read: async () => null }, appProfile });
  const again = await viaProfile.confirm((await viaProfile.preview(old, 'legacy')).token);
  assert.deepEqual(again.framings, result.framings);
  assert.equal(again.count.framings, 2);
});

test('missing assets and over-limit history cannot attach frames to a local collision', async t => {
  const { backup, store, old, file } = fixture(t);
  store.toggleFavorite(remote('mine'));
  const history = Array.from({ length: 61 }, (_, i) => ({ ...remote(String(i)), at: i }));
  const oversized = remote('oversized');
  store.toggleFavorite(oversized);
  const tooBig = path.join(old, 'large.png');
  fs.writeFileSync(tooBig, png);
  fs.truncateSync(tooBig, 90 * 1024 * 1024 + 1);
  fs.writeFileSync(file, JSON.stringify({ favorites: [{ ...remote('mine'), localPath: 'absent.png' },
    { ...oversized, localPath: 'large.png' }], history, framings: [
      [remote('mine').id, frame], [oversized.id, frame], [history[0].id, frame], [history[1].id, frame]] }));
  const preview = await backup.preview(old, 'legacy');
  assert.equal(preview.summary.missing, 1);
  assert.equal(preview.summary.overLimit, 2);
  const result = await backup.confirm(preview.token);
  assert.deepEqual(result.framings, [[history[1].id, frame]]);
  fs.writeFileSync(file, JSON.stringify({ format: 'wallspace-library', version: 2, assets: {}, profiles: [], history: [],
    favorites: [{ ...remote('mine'), asset: 'a'.repeat(64) }], framings: [[remote('mine').id, frame]] }));
  const missing = await backup.confirm((await backup.preview(file)).token);
  assert.equal(missing.summary.missing, 1);
  assert.deepEqual(missing.framings, result.framings);
});

test('same-byte existing favorites retain both paths, IDs and names across import and restart', async t => {
  const { store, old, file, backup } = fixture(t);
  for (const title of ['one', 'two']) {
    const localPath = path.join(store.dir, title + '.png');
    fs.writeFileSync(localPath, png);
    store.toggleFavorite({ id: title, title, localPath, source: 'local' });
    store.renameFavorite(title, title + ' name');
  }
  const original = store.snapshot().favorites;
  fs.writeFileSync(path.join(old, 'other.png'), Buffer.concat([png, png]));
  fs.writeFileSync(file, JSON.stringify({ favorites: [{ id: 'three', title: 'three', source: 'local', localPath: 'other.png' }] }));
  await backup.confirm((await backup.preview(old, 'legacy')).token);
  const rows = new Store(store.dir).state.favorites;
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.slice(0, 2), JSON.parse(JSON.stringify(original)));
});

test('colliding import filename survives state write failure with memory and disk intact', async t => {
  const { store, imageDirectory, old, file, backup } = fixture(t);
  const digest = require('node:crypto').createHash('sha256').update(png).digest('hex');
  const original = Buffer.concat([png, png]);
  fs.mkdirSync(imageDirectory, { recursive: true });
  const collision = path.join(imageDirectory, 'import-' + digest + '.png');
  fs.writeFileSync(collision, original);
  store.toggleFavorite({ id: 'existing', title: 'existing', source: 'local', localPath: collision });
  const before = store.snapshot(), disk = fs.readFileSync(store.file);
  fs.writeFileSync(path.join(old, 'incoming.png'), png);
  fs.writeFileSync(file, JSON.stringify({ favorites: [{ id: 'new', title: 'new', source: 'local', localPath: 'incoming.png' }] }));
  const p = await backup.preview(old, 'legacy');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('state disk full'); });
  await assert.rejects(backup.confirm(p.token), /state disk full/);
  rename.mock.restore();
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(fs.readFileSync(store.file), disk);
  assert.deepEqual(fs.readFileSync(collision), original);
  assert.deepEqual(fs.readdirSync(imageDirectory), [path.basename(collision)]);
  const r = await backup.confirm((await backup.preview(old, 'legacy')).token);
  assert.deepEqual(fs.readFileSync(r.favorites.find(f => f.id === 'new').localPath), png);
  assert.deepEqual(fs.readFileSync(collision), original);
});

test('legacy monitor uses verified relocated backup and rejects two mismatching files', async t => {
  const { backup, file, old, store } = fixture(t);
  const digest = require('node:crypto').createHash('sha256').update(png).digest('hex');
  const copy = path.join('data', 'backup-' + digest + '.png');
  fs.writeFileSync(path.join(old, 'replaced.png'), Buffer.concat([png, png]));
  fs.writeFileSync(path.join(old, copy), png);
  const monitor = { id: 'old', x: 0, y: 0, width: 32, height: 32, wallpaper: 'replaced.png', backup: copy };
  fs.writeFileSync(file, JSON.stringify({ favorites: [], desktop: { profiles: { layout: {
    position: 0, color: 0, monitors: [monitor] } } } }));
  const r = await backup.confirm((await backup.preview(old, 'legacy')).token);
  assert.equal(r.count.profiles, 1);
  assert.deepEqual(fs.readFileSync(Object.values(store.state.desktop.profiles)[0].monitors[0].wallpaper), png);
  fs.writeFileSync(path.join(old, copy), Buffer.concat([png, png]));
  const bad = await backup.confirm((await backup.preview(old, 'legacy')).token);
  assert.equal(bad.summary.missing, 1);
  assert.equal(bad.count.profiles, 0);
});

test('matched profile topology counts additions duplicates and conflicts in preview and commit', async t => {
  const { store, imageDirectory, file } = fixture(t);
  const m = { id: 'connected', x: 0, y: 0, width: 20, height: 10 };
  const backup = createBackup({ store, imageDirectory, desktop: { read: async () => ({ monitors: [m] }) } });
  const profile = { position: 1, color: 0, monitors: [{ ...m, id: 'former', asset: null }] };
  for (const [index, classification] of ['added', 'duplicate', 'conflict'].entries()) {
    if (index === 2) profile.color = 1234;
    fs.writeFileSync(file, JSON.stringify({ format: 'wallspace-library', version: 2,
      favorites: [], history: [], assets: {}, framings: [], profiles: [profile] }));
    const p = await backup.preview(file), r = await backup.confirm(p.token);
    assert.deepEqual(p.summary, { added: 0, duplicate: 0, conflict: 0, overLimit: 0, missing: 0, [classification]: 1 });
    assert.deepEqual(r.summary, p.summary);
    assert.equal(r.count.profiles, index === 0 ? 1 : 0);
    const saved = Object.values(new Store(store.dir).state.desktop.profiles);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].color, 0);
    assert.equal(saved[0].monitors[0].id, 'connected');
  }
});
