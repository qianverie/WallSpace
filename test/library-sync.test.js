'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store } = require('../core/store');
const { createBackup } = require('../core/backup');
const digest = bytes => require('node:crypto').createHash('sha256').update(bytes).digest('hex');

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

function movedManagedLibrary(t) {
  const { root, old, store, backup, imageDirectory } = fixture(t);
  const source = new Store(path.join(old, 'data'));
  const images = path.join(source.dir, 'desktop', 'images');
  fs.mkdirSync(images, { recursive: true });
  const photos = [png, Buffer.concat([png, Buffer.from('history')])];
  const rows = photos.map((bytes, i) => {
    const localPath = path.join(images, 'import-' + digest(bytes) + '.png');
    fs.writeFileSync(localPath, bytes);
    return { id: 'local:' + localPath, source: 'local', title: ['favorite', 'history'][i], localPath };
  });
  const framings = rows.map((row, i) => [row.id, { ...frame, x: i + 1, owner: { asset: digest(photos[i]) } }]);
  const standalone = Buffer.concat([png, Buffer.from('standalone')]);
  const standalonePath = path.join(images, 'import-' + digest(standalone) + '.png');
  fs.writeFileSync(standalonePath, standalone);
  const at = 1700000000123;
  source.update({ favorites: [rows[0]], history: [{ ...rows[1], at }],
    libraryFramings: [...framings, ['local:' + standalonePath, frame]] });
  assert.deepEqual(source.state.desktop.profiles, {});
  const moved = path.join(root, 'moved');
  fs.renameSync(old, moved);
  assert.ok(rows.every(row => !fs.existsSync(row.localPath)));
  const data = path.join(moved, 'data');
  return { moved, data, images: path.join(data, 'desktop', 'images'), store, backup, imageDirectory,
    rows, photos, framings, at };
}

for (const selection of ['installation', 'data']) {
  test('moved managed favorite and history-only asset survive reopening from ' + selection, async t => {
    const { moved, data, store, backup, imageDirectory, rows, photos, framings, at } = movedManagedLibrary(t);
    const preview = await backup.preview(selection === 'data' ? data : moved, 'legacy');
    assert.equal(preview.summary.missing, 0);
    assert.equal(preview.summary.unidentified, 1);
    assert.equal(preview.summary.added, 2);
    assert.equal(fs.existsSync(imageDirectory), false);
    const result = await backup.confirm(preview.token);
    assert.deepEqual(result.framings, framings);
    const reopened = new Store(store.dir).state;
    assert.deepEqual(reopened.favorites, JSON.parse(JSON.stringify(result.favorites)));
    assert.deepEqual(reopened.history, JSON.parse(JSON.stringify(result.history)));
    assert.deepEqual(reopened.libraryFramings, framings);
    assert.deepEqual(reopened.favorites.map(item => item.id), [rows[0].id]);
    assert.deepEqual(reopened.history.map(item => [item.id, item.at]), [[rows[1].id, at]]);
    [reopened.favorites[0], reopened.history[0]].forEach((item, i) => {
      assert.equal(item.localPath, path.join(imageDirectory, path.basename(rows[i].localPath)));
      assert.deepEqual(fs.readFileSync(item.localPath), photos[i]);
    });
  });
}

for (const reason of ['digest mismatch', 'junction outside the installation']) {
  test('moved managed rows and their framings are skipped for ' + reason, async t => {
    const { moved, images, store, backup, imageDirectory, rows, photos } = movedManagedLibrary(t);
    if (reason === 'digest mismatch') {
      rows.forEach((row, i) => fs.writeFileSync(path.join(images, path.basename(row.localPath)), photos[1 - i]));
    } else {
      const outside = moved + '-sibling';
      fs.renameSync(images, outside);
      fs.symlinkSync(outside, images, 'junction');
    }
    const reads = t.mock.method(require('node:fs/promises'), 'readFile');
    const preview = await backup.preview(moved, 'legacy');
    assert.equal(preview.summary.missing, 2);
    assert.equal(preview.summary.added, 0);
    if (reason.startsWith('junction')) {
      assert.ok(!reads.mock.calls.some(call => path.basename(String(call.arguments[0])).startsWith('import-')));
    }
    const result = await backup.confirm(preview.token);
    assert.deepEqual([result.favorites, result.history, result.framings], [[], [], []]);
    const reopened = new Store(store.dir).state;
    assert.deepEqual([reopened.favorites, reopened.history, reopened.libraryFramings], [[], [], []]);
    assert.equal(fs.existsSync(imageDirectory), false);
  });
}

test('v2 library merges keep existing legacy fields local and discard unknown fields from backups', async t => {
  const { root, store, backup } = fixture(t);
  const evidence = { scope: 'current', tags: [{ id: 3, name: 'Hatsune Miku' }] };
  const item = { ...remote('existing'), evidence };
  store.update({ favorites: [item], history: [{ ...item, at: Date.now() }] });
  const file = path.join(root, 'library.json');
  await backup.exportTo(file, []);
  const data = JSON.parse(fs.readFileSync(file));
  for (const rows of [data.favorites, data.history]) {
    assert.equal(rows[0].evidence, undefined);
    rows[0].evidence = { scope: 'foreign' };
    rows.push({ ...rows[0], ...remote('incoming') });
  }
  fs.writeFileSync(file, JSON.stringify(data));
  await backup.confirm((await backup.preview(file)).token);
  const saved = new Store(store.dir).state;
  for (const rows of [saved.favorites, saved.history]) {
    assert.deepEqual(rows.find(row => row.id === item.id).evidence, evidence);
    assert.equal(rows.find(row => row.id === 'wallhaven:incoming').evidence, undefined);
  }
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


function chromiumFixture(t, root) {
  const edge = path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe');
  if (!fs.existsSync(edge)) return t.skip('Headless Edge required');
  const profile = path.join(root, 'fixture-profile');
  const page = path.join(root, 'old-renderer.html');
  const { execFileSync } = require('node:child_process');
  function writeStorage(script) {
    fs.writeFileSync(page, '<meta charset="utf-8"><body><script>' + script + '</script>');
    execFileSync(edge, ['--headless=new', '--disable-gpu', '--disable-extensions', '--disable-background-networking',
      '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + profile,
      '--dump-dom', require('node:url').pathToFileURL(page).href], { windowsHide: true, timeout: 30000, stdio: 'ignore' });
  }
  const put = (key, value) => 'localStorage.setItem(' + JSON.stringify('wallscape.framing:' + key) +
    ',' + JSON.stringify(JSON.stringify(value)) + ');';
  return { writeStorage, put, profile };
}

async function saveLegacyDisplayProfile(installation) {
  const store = new Store(path.join(installation, 'data'));
  const wallpaper = path.join(installation, 'display.png');
  fs.writeFileSync(wallpaper, Buffer.concat([png, Buffer.from('display')]));
  const monitor = { id: 'display', x: 0, y: 0, width: 32, height: 32, wallpaper };
  const desktop = require('../core/desktop').createDesktop({
    store, directory: path.join(store.dir, 'desktop'),
    engine: { run: async () => ({ ok: true, desktop: { position: 0, color: 0, flags: 0, monitors: [monitor] } }) }
  });
  assert.equal((await desktop.saveProfile()).ok, true);
}

async function movedChromiumFrame(t, sibling) {
  const { root, old: moved, backup, store } = fixture(t);
  const browser = chromiumFixture(t, root);
  if (!browser) return;
  const installation = path.join(root, ...(sibling ? [] : ['data']), 'installation');
  const relative = path.join('data', 'images', 'Photo.png');
  const photo = path.join(installation, relative);
  fs.mkdirSync(path.dirname(photo), { recursive: true });
  fs.writeFileSync(photo, png);
  const original = sibling ? path.join(installation + '-sibling', relative) : photo;
  if (sibling) {
    fs.mkdirSync(path.dirname(original), { recursive: true });
    fs.writeFileSync(original, Buffer.concat([png, Buffer.from('external')]));
  }
  await saveLegacyDisplayProfile(installation);
  browser.writeStorage(browser.put('local:' + original.toLowerCase(), frame));
  fs.cpSync(path.join(browser.profile, 'Default', 'Local Storage'),
    path.join(installation, 'userData', 'Default', 'Local Storage'), { recursive: true });
  const selected = path.join(moved, 'relocated');
  fs.renameSync(installation, selected);
  assert.equal(fs.existsSync(photo), false);
  const target = path.join(store.dir, 'existing.png');
  fs.writeFileSync(target, png);
  store.toggleFavorite({ id: 'existing', title: 'existing', source: 'local', localPath: target });
  const reads = t.mock.method(require('node:fs/promises'), 'readFile');
  const preview = await backup.preview(selected, 'legacy');
  const result = await backup.confirm(preview.token);
  const expected = sibling ? [] : [['existing', { ...frame, owner: { asset: digest(png) } }]];
  assert.deepEqual({ unknown: preview.summary.unidentified, frames: result.framings },
    { unknown: Number(sibling), frames: expected });
  assert.deepEqual(new Store(store.dir).state.libraryFramings, expected);
  assert.ok(!reads.mock.calls.some(call => path.relative(original, String(call.arguments[0])) === ''));
}

test('Chromium sibling installation with identical image suffix stays unidentified', async t => {
  await movedChromiumFrame(t, true);
});

test('Chromium moved installation below data resolves from the historical installation root', async t => {
  await movedChromiumFrame(t, false);
});

test('moved Chromium standalone local previews bind data and cache images by content inside the installation', async t => {
  const { root, store, old, backup } = fixture(t);
  const browser = chromiumFixture(t, root);
  if (!browser) return;
  const previous = path.join(root, 'previous');
  await saveLegacyDisplayProfile(previous);
  const folders = ['data', 'cache'].map(name => path.join(previous, name, 'images'));
  const photos = [png, Buffer.concat([png, Buffer.from('cache')])];
  folders.forEach((folder, i) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'Photo.png'), photos[i]);
  });
  const items = require('../core/providers').loadCached(previous, {}, folders).items;
  assert.equal(items.length, 2);
  const moved = path.join(old, 'installation');
  const outside = moved + '-sibling';
  fs.mkdirSync(outside);
  const external = path.join(outside, 'external.png');
  fs.writeFileSync(external, png);
  const rejected = [external, path.join(previous, 'cache', 'link', 'external.png')];
  const ids = [...items.map(item => item.id), ...rejected.map(p => 'local:' + p.toLowerCase())];
  browser.writeStorage(ids.map(id => browser.put(id, frame)).join(''));
  fs.cpSync(path.join(browser.profile, 'Default', 'Local Storage'), path.join(previous, 'userData', 'Default', 'Local Storage'), { recursive: true });
  fs.renameSync(previous, moved);
  fs.symlinkSync(outside, path.join(moved, 'cache', 'link'), 'junction');
  for (const [i, bytes] of photos.entries()) {
    const localPath = path.join(store.dir, 'target-' + i + '.png');
    fs.writeFileSync(localPath, bytes);
    store.toggleFavorite({ id: 'target-' + i, title: 'target', source: 'local', localPath });
  }
  const reads = t.mock.method(require('node:fs/promises'), 'readFile');
  const preview = await backup.preview(moved, 'legacy');
  assert.equal(preview.summary.unidentified, 2);
  const result = await backup.confirm(preview.token);
  assert.deepEqual(new Map(result.framings), new Map(photos.map((bytes, i) =>
    ['target-' + i, { ...frame, owner: { asset: digest(bytes) } }])));
  assert.ok(!reads.mock.calls.some(call => path.basename(String(call.arguments[0])) === 'external.png'));

  const stateFile = path.join(moved, 'data', 'state.json');
  const state = JSON.parse(fs.readFileSync(stateFile));
  const profile = Object.values(state.desktop.profiles)[0];
  const another = structuredClone(profile);
  another.monitors[0].backup = path.join(outside, path.relative(previous, profile.monitors[0].backup));
  for (const profiles of [{}, { first: profile, second: another }]) {
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, desktop: { profiles } }));
    const unproven = await backup.preview(moved, 'legacy');
    assert.equal(unproven.summary.unidentified, ids.length);
    backup.cancel(unproven.token);
  }
  fs.writeFileSync(stateFile, JSON.stringify(state));
  fs.writeFileSync(path.join(moved, path.relative(previous, profile.monitors[0].backup)), png);
  const damaged = await backup.preview(moved, 'legacy');
  assert.equal(damaged.summary.unidentified, ids.length);
  backup.cancel(damaged.token);
});

test('selected Chromium profile migrates standalone previews and isolates current same-ID bytes when the old database is absent', async t => {
  const { root, old, file, store, backup } = fixture(t);
  const browser = chromiumFixture(t, root);
  if (!browser) return;
  const { writeStorage, put, profile } = browser;
  const id = 'local:same';
  const updated = { x: 0, y: 0.5, zoom: 2 };
  const retained = remote('updated'), deleted = remote('deleted');
  retained.id += String.fromCodePoint(0x96ea);
  const standalone = remote('preview-only'), unknown = 'opaque-preview';
  writeStorage(put(id, frame) + put(retained.id, frame) + put(deleted.id, frame) + put(standalone.id, frame) + put(unknown, frame) +
    'localStorage.setItem("padding","a".repeat(2500000));');
  // Recover the first log to a compressed SST, then place an update and a
  // tombstone in the active log just as the older renderer would.
  writeStorage('localStorage.removeItem("padding");' + put(retained.id, updated) +
    'localStorage.removeItem("wallscape.framing:wallhaven:deleted");');
  const db = path.join(old, 'userData', 'Default', 'Local Storage', 'leveldb');
  fs.cpSync(path.join(profile, 'Default', 'Local Storage', 'leveldb'), db, { recursive: true });
  const snapshot = () => Object.fromEntries(fs.readdirSync(db).map(f => [f, fs.readFileSync(path.join(db, f))]));
  const before = snapshot();
  assert.ok(Object.keys(before).some(name => name.endsWith('.ldb')));
  const localPath = path.join(store.dir, 'same.png');
  fs.writeFileSync(localPath, png);
  store.toggleFavorite({ id, title: 'local', source: 'local', localPath });
  fs.writeFileSync(path.join(old, 'old.png'), Buffer.concat([png, png]));
  const favorites = [{ id, title: 'old', source: 'local', localPath: 'old.png' }, retained, deleted];
  fs.writeFileSync(file, JSON.stringify({ favorites }));
  const preview = await backup.preview(path.dirname(file), 'legacy');
  assert.equal(preview.summary.unidentified, 1);
  const result = await backup.confirm(preview.token);
  const imported = result.favorites.find(f => f.title === 'old');
  assert.notEqual(imported.id, id);
  const oldOwner = { asset: digest(fs.readFileSync(path.join(old, 'old.png'))) };
  assert.deepEqual(new Map(new Store(store.dir).state.libraryFramings), new Map([
    [imported.id, { ...frame, owner: oldOwner }], [retained.id, { ...updated, owner: { source: retained.source, sourceId: retained.id } }],
    [standalone.id, { ...frame, owner: { source: standalone.source, sourceId: standalone.id } }]]));
  assert.deepEqual(snapshot(), before);
  const selftest = path.join(old, 'data', 'selftest-state');
  fs.mkdirSync(selftest);
  fs.writeFileSync(path.join(selftest, 'state.json'), JSON.stringify({ favorites: [] }));
  fs.cpSync(db, path.join(old, 'data', 'selftest-profile', 'Local Storage', 'leveldb'), { recursive: true });
  const paired = await backup.preview(selftest, 'legacy');
  assert.equal(paired.summary.duplicate, 2); // Both standalone provider keys were already imported.
  backup.cancel(paired.token);
  const currentProfile = path.join(root, 'current-user-data');
  fs.renameSync(path.join(old, 'userData'), currentProfile);
  const viaProfile = createBackup({ store, imageDirectory: path.join(store.dir, 'desktop', 'images'),
    desktop: { read: async () => null }, currentProfile });
  const readdir = t.mock.method(require('node:fs/promises'), 'readdir');
  for (const [index, own] of [true, false, true].entries()) {
    // A junction under the old root also cannot establish ownership.
    if (index === 2) fs.symlinkSync(currentProfile, path.join(old, 'userData'), 'junction');
    store.update({ libraryFramings: [[id, { ...frame, owner: { asset: digest(png) } }]] });
    fs.writeFileSync(file, JSON.stringify({ favorites, libraryFramings: own ? [[id, updated]] : [] }));
    const again = await viaProfile.confirm((await viaProfile.preview(old, 'legacy')).token);
    assert.equal(again.count.framings, Number(own));
    assert.deepEqual(new Map(again.framings).get(id), { ...frame, owner: { asset: digest(png) } });
    assert.deepEqual(new Map(again.framings).get(imported.id), own ? { ...updated, owner: oldOwner } : undefined);
  }
  assert.ok(!readdir.mock.calls.some(c => String(c.arguments[0]).includes('current-user-data')));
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
  assert.deepEqual(result.framings, [[history[1].id, { ...frame, owner: { source: 'wallhaven', sourceId: history[1].id } }]]);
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
    assert.deepEqual(p.summary, { added: 0, duplicate: 0, conflict: 0, overLimit: 0, missing: 0, unidentified: 0, [classification]: 1 });
    assert.deepEqual(r.summary, p.summary);
    assert.equal(r.count.profiles, index === 0 ? 1 : 0);
    const saved = Object.values(new Store(store.dir).state.desktop.profiles);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].color, 0);
    assert.equal(saved[0].monitors[0].id, 'connected');
  }
});

test('v1 standalone provider IDs survive collisions and opaque or path-only frames are counted', async t => {
  const { store, file, backup } = fixture(t);
  const previewOnly = remote('preview');
  store.toggleFavorite({ ...previewOnly, source: 'other' });
  fs.writeFileSync(file, JSON.stringify({ format: 'wallspace-library', version: 1, assets: {}, profiles: [], favorites: [],
    framings: [[previewOnly.id, frame], ['web:00112233445566', frame], ['opaque', frame], ['local:X:/photo.jpg', frame]] }));
  const p = await backup.preview(file);
  assert.deepEqual(p.summary, { added: 2, duplicate: 0, conflict: 1, missing: 0, overLimit: 0, unidentified: 2 });
  const r = await backup.confirm(p.token);
  assert.deepEqual(r.summary, p.summary);
  assert.equal(r.count.framings, 2);
  assert.equal(r.favorites.length, 1);
  assert.equal(r.history.length, 0);
  assert.ok(!new Map(r.framings).has(previewOnly.id));
  assert.deepEqual(r.framings.map(([, f]) => f.owner), [
    { source: 'wallhaven', sourceId: previewOnly.id }, { source: 'aiweb', sourceId: 'web:00112233445566' }]);
  assert.equal((await backup.preview(file)).summary.added, 0);
});

test('local preview reset wins a late save in storage and subsequent saves remain independent', async () => {
  const requests = [];
  const h = require('../test-support/renderer').harness({
    localFramingAsset: () => new Promise(resolve => requests.push(resolve))
  });
  h.run(`localStorage = Object.create({ getItem(key) { return this[key] ?? null; },
    setItem(key, value) { this[key] = value; }, removeItem(key) { delete this[key]; } });`);
  const read = h.run('storedFraming');
  const select = id => {
    h.state.current = { id, source: 'local', localPath: id + '.png' };
    h.state.previewImage = { url: id };
  };
  const save = zoom => {
    h.run('targetFraming = { x: 0, y: 0, zoom: ' + zoom + ' };');
    h.$('#btn-save-framing').fire('click');
  };
  const finish = async (index, asset) => {
    requests[index](asset);
    await new Promise(resolve => setImmediate(resolve));
  };
  const a = digest(png), b = digest(Buffer.concat([png, png]));
  select('B');
  save(3);
  await finish(0, b);
  select('A');
  save(2);
  await finish(1, a);
  assert.equal(read('A').zoom, 2);
  save(4);
  h.$('#btn-reset-framing').fire('click');
  await finish(3, a);
  await finish(2, a);
  assert.equal(read('A'), null);
  assert.equal(read('B').zoom, 3);
  save(1.5);
  await finish(4, a);
  assert.equal(read('A').zoom, 1.5);
  assert.equal(read('A').owner.asset, a);
});

test('v2 standalone renderer save, export, merge preview and confirm round-trip a provider and an asset', async t => {
  const { store, file, backup } = fixture(t);
  const { harness } = require('../test-support/renderer');
  const h = harness({
    localFramingAsset: async (_id, file) => digest(path.basename(file) === 'A.png' ? Buffer.concat([png, png]) : png),
    exportBackup: async frames => ({ ok: true, count: await backup.exportTo(file, frames) }),
    importBackup: async (kind, frames) => ({ ok: true, ...await backup.preview(file, kind, frames) }),
    confirmBackup: async token => ({ ok: true, ...await backup.confirm(token) }),
    cancelBackup: token => backup.cancel(token)
  });
  h.run(`localStorage = Object.create({ getItem(key) { return this[key] ?? null; },
    setItem(key, value) { this[key] = value; }, removeItem(key) { delete this[key]; } });`);
  const provider = { ...remote('preview'), id: 'opaque-preview', sourceId: 'original-photo' };
  const assetItem = { id: 'local:original', source: 'local', localPath: 'old-photo.png' };
  async function save(item) {
    h.state.current = item;
    h.state.previewImage = { url: 'preview' };
    h.run('targetFraming = { x: 0.2, y: 0, zoom: 1.2 };');
    h.$('#btn-save-framing').fire('click');
    await new Promise(resolve => setImmediate(resolve));
  }
  await save(provider);
  await save(assetItem);
  await h.run("transferBackup('export')");
  const data = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(data.framings.map(([, f]) => f.owner), [
    { source: 'wallhaven', sourceId: 'original-photo' }, { asset: digest(png) }]);
  assert.deepEqual([data.favorites, data.history], [[], []]);
  data.framings.push(['unidentified-preview', frame]);
  fs.writeFileSync(file, JSON.stringify(data));
  const wrong = path.join(store.dir, 'A.png'), right = path.join(store.dir, 'B.png');
  fs.writeFileSync(wrong, Buffer.concat([png, png]));
  fs.writeFileSync(right, png);
  store.toggleFavorite({ ...assetItem, title: 'wrong', localPath: wrong });
  store.toggleFavorite({ ...assetItem, id: 'local:relocated', title: 'same bytes', localPath: right });
  h.run('Object.keys(localStorage).forEach(key => localStorage.removeItem(key))');
  await h.run("transferBackup('backup')");
  assert.match(h.$('#backup-status').textContent, /构图归属不明 1/);
  assert.equal(h.$('#backup-preview').hidden, false);
  await h.run("transferBackup('confirm')");
  assert.match(h.$('#backup-status').textContent, /已导入备份.*2 项构图.*构图归属不明 1/);
  const frames = new Map(new Store(store.dir).state.libraryFramings);
  assert.equal(frames.size, 2);
  assert.ok(!frames.has(assetItem.id));
  assert.deepEqual(frames.get('local:relocated').owner, { asset: digest(png) });
  const read = h.run('readFraming');
  assert.equal(read(provider).zoom, frame.zoom);
  assert.equal(read({ ...provider, source: 'other' }).zoom, 1);
  assert.equal(read(assetItem, digest(png)).zoom, frame.zoom);
  assert.equal(read(assetItem, digest(Buffer.concat([png, png]))).zoom, 1);
  const openDetail = h.run('openDetail');
  openDetail(provider, null);
  assert.equal(h.state.framing.zoom, frame.zoom);
  openDetail({ ...provider, source: 'other' }, null);
  assert.equal(h.state.framing.zoom, 1);
  openDetail({ ...assetItem, ...store.state.favorites[0] }, null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.state.framing.zoom, frame.zoom);
  openDetail(store.state.favorites[1], null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.state.framing.zoom, 1);
  assert.deepEqual(store.state.history, []);
});

test('10,001 framed legacy favorites exclude the clipped source before spending the framing limit', async t => {
  const { file, old, store, backup } = fixture(t);
  const favorites = Array.from({ length: 10001 }, (_, i) => remote(String(i)));
  const clipped = favorites.at(-1);
  const framings = [clipped, ...favorites.slice(0, -1)].map(item => [item.id, frame]);
  fs.writeFileSync(file, JSON.stringify({ favorites, framings }));
  const p = await backup.preview(old, 'legacy');
  assert.deepEqual(p.summary, { added: 10000, duplicate: 0, conflict: 0, missing: 0, overLimit: 1, unidentified: 0 });
  const r = await backup.confirm(p.token);
  assert.deepEqual(r.summary, p.summary);
  assert.equal(r.count.favorites, 10000);
  assert.equal(r.count.framings, 10000);
  const saved = new Store(store.dir).state;
  assert.deepEqual(saved.libraryFramings.map(([id]) => id), favorites.slice(0, -1).map(f => f.id));
  assert.deepEqual(saved.favorites.map(f => f.id), saved.libraryFramings.map(([id]) => id));
});

test('framing limit counts only eligible previews after history retention and missing asset exclusions', async t => {
  const { file, backup } = fixture(t);
  const history = Array.from({ length: 61 }, (_, i) => ({ ...remote(String(i)), at: i }));
  const independent = Array.from({ length: 10001 }, (_, i) => remote('preview-' + i).id);
  fs.writeFileSync(file, JSON.stringify({ format: 'wallspace-library', version: 2, profiles: [], assets: {}, history,
    favorites: [{ ...remote('missing'), asset: '0'.repeat(64) }], framings:
      [history[0].id, remote('missing').id, ...independent].map(id => [id, frame]) }));
  const p = await backup.preview(file);
  assert.equal(p.summary.overLimit, 2); // One clipped history entry and one standalone frame.
  assert.equal(p.summary.missing, 1);
  assert.equal(p.summary.unidentified, 0);
  const r = await backup.confirm(p.token);
  assert.deepEqual(r.summary, p.summary);
  assert.deepEqual(r.framings.map(([id]) => id), independent.slice(0, 10000));
});

test('source aliases of missing and clipped entries cannot return as standalone frames', async t => {
  const { file, backup } = fixture(t);
  const lost = remote('lost'), clipped = remote('clipped'), kept = remote('kept');
  const alias = (item, id) => ({ ...item, id, sourceId: item.id });
  const history = [alias(clipped, 'clipped-alias'), ...Array.from({ length: 60 }, (_, i) => remote(String(i)))];
  const captured = { ...frame, owner: { source: kept.source, sourceId: kept.id } };
  fs.writeFileSync(file, JSON.stringify({ format: 'wallspace-library', version: 2, profiles: [], assets: {},
    favorites: [{ ...alias(lost, 'shared'), asset: '0'.repeat(64) }, alias(kept, 'shared')],
    history: history.map((item, at) => ({ ...item, at })), framings: [
      [lost.id, frame], [clipped.id, frame], ['shared', captured]] }));
  const p = await backup.preview(file), r = await backup.confirm(p.token);
  assert.equal(p.summary.missing, 1);
  assert.equal(p.summary.overLimit, 1);
  assert.equal(p.summary.unidentified, 0);
  assert.deepEqual(r.framings, [['shared', captured]]);
  assert.deepEqual(r.summary, p.summary);
});

for (const [failure, existingParent, concurrent] of [
  ['state replacement', false, false], ['partial asset write', false, false],
  ['partial asset write', true, false], ['state replacement', false, true]
]) {
  test(`first import rolls back ${failure} (existing parent ${existingParent}, concurrent content ${concurrent})`, async t => {
    const { old, file, store, imageDirectory, backup } = fixture(t);
    store.toggleFavorite(remote('original'));
    const desktop = path.dirname(imageDirectory);
    if (existingParent) fs.mkdirSync(desktop);
    function tree(directory) {
      return Object.fromEntries(fs.readdirSync(directory, { withFileTypes: true }).map(entry => {
        const name = path.join(directory, entry.name);
        return [entry.name, entry.isDirectory() ? tree(name) : fs.readFileSync(name)];
      }));
    }
    const expected = tree(store.dir), before = store.snapshot();
    const images = [png, Buffer.concat([png, png])];
    const favorites = images.map((bytes, i) => {
      const localPath = path.join(old, i + '.png');
      fs.writeFileSync(localPath, bytes);
      return { id: 'local:' + i, title: String(i), source: 'local', localPath };
    });
    fs.writeFileSync(file, JSON.stringify({ favorites }));
    const pending = await backup.preview(old, 'legacy');
    const fsp = require('node:fs/promises'), open = fsp.open;
    const first = path.join(imageDirectory, 'import-' + digest(images[0]) + '.png');
    const second = path.join(imageDirectory, 'import-' + digest(images[1]) + '.png');
    const injected = failure === 'state replacement' ? t.mock.method(fs, 'renameSync', () => {
      assert.deepEqual(fs.readFileSync(second), images[1]);
      if (concurrent) fs.writeFileSync(path.join(imageDirectory, 'keep'), 'keep');
      throw new Error(failure);
    }) : t.mock.method(fsp, 'open', async (name, ...args) => {
      const handle = await open(name, ...args);
      if (name === second) handle.writeFile = async bytes => {
        assert.deepEqual(fs.readFileSync(first), images[0]);
        await handle.write(bytes.subarray(0, 4));
        throw new Error(failure);
      };
      return handle;
    });
    await assert.rejects(backup.confirm(pending.token), { message: failure });
    injected.mock.restore();
    if (concurrent) expected.desktop = { images: { keep: Buffer.from('keep') } };
    assert.deepEqual(tree(store.dir), expected);
    assert.deepEqual(store.snapshot(), before);
    const retry = await backup.confirm((await backup.preview(old, 'legacy')).token);
    assert.equal(retry.count.favorites, 2);
    assert.deepEqual(fs.readFileSync(first), images[0]);
    assert.deepEqual(fs.readFileSync(second), images[1]);
  });
}

for (const failure of ['state replacement', 'partial asset write']) {
  test('missing referenced import path survives ' + failure + ' and retry', async t => {
    const { store, imageDirectory, old, file, backup } = fixture(t);
    const fsp = require('node:fs/promises');
    fs.mkdirSync(imageDirectory, { recursive: true });
    const basename = 'import-' + digest(png);
    const absent = path.join(imageDirectory, basename + '.png');
    const collision = path.join(imageDirectory, basename + '-1.png');
    const existingBytes = Buffer.concat([png, Buffer.from('keep')]);
    fs.writeFileSync(collision, existingBytes);
    store.toggleFavorite({ id: 'old', title: 'old', source: 'local', localPath: absent.toUpperCase() });
    const before = store.snapshot(), disk = fs.readFileSync(store.file);
    const listing = fs.readdirSync(imageDirectory);
    const other = Buffer.concat([png, Buffer.from('first')]);
    fs.writeFileSync(path.join(old, 'other.png'), other);
    fs.writeFileSync(path.join(old, 'new.png'), png);
    fs.writeFileSync(file, JSON.stringify({ favorites: ['other', 'new'].map(id =>
      ({ id, title: id, source: 'local', localPath: id + '.png' })) }));
    const p = await backup.preview(old, 'legacy');
    const target = path.join(imageDirectory, basename + '-2.png');
    const open = fsp.open;
    const injected = failure === 'state replacement' ? t.mock.method(fs, 'renameSync', () => {
      assert.deepEqual(fs.readFileSync(target), png);
      throw new Error(failure);
    }) : t.mock.method(fsp, 'open', async (name, ...args) => {
      const handle = await open(name, ...args);
      if (name === target) handle.writeFile = async bytes => {
        await handle.write(bytes.subarray(0, 5));
        assert.deepEqual(fs.readFileSync(target), png.subarray(0, 5));
        throw new Error(failure);
      };
      return handle;
    });
    await assert.rejects(backup.confirm(p.token), { message: failure });
    injected.mock.restore();
    assert.deepEqual(store.snapshot(), before);
    assert.deepEqual(fs.readFileSync(store.file), disk);
    assert.ok(!fs.existsSync(absent));
    assert.deepEqual(fs.readdirSync(imageDirectory), listing);
    assert.deepEqual(fs.readFileSync(collision), existingBytes);
    assert.deepEqual(fs.readdirSync(store.dir).sort(), ['desktop', 'state.json']);
    const retry = await backup.confirm((await backup.preview(old, 'legacy')).token);
    assert.ok(!fs.existsSync(absent));
    assert.equal(retry.favorites.find(i => i.id === 'new').localPath, target);
    assert.deepEqual(fs.readFileSync(target), png);
    assert.deepEqual(fs.readFileSync(collision), existingBytes);
  });
}
