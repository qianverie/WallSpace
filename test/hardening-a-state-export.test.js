'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { Store } = require('../core/store');
const { exportImage } = require('../core/image-export');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-a-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

test('truncated JSON preserves original bytes and recovers independent fields and complete array entries', t => {
  const dir = temp(t);
  const file = path.join(dir, 'state.json');
  const bytes = Buffer.concat([Buffer.from('{"settings":{"style":"tile","language":"ja","lockScreenSync":true},' +
    '"credentials":{"aiModel":"offline"},"favorites":[null,{"id":"a","title":"escaped \\" } ]","width":null},' +
    '{"id":33}],"history":[{"id":"b","at":123},INVALID,{"id":"c"}, {"title":"'), Buffer.from([255])]);
  fs.writeFileSync(file, bytes);
  const store = new Store(dir);
  assert.deepEqual(store.state.favorites.map(i => i.id), ['a']);
  assert.deepEqual(store.state.history.map(i => i.id), ['b', 'c']);
  assert.deepEqual([store.state.settings.style, store.state.settings.language, store.state.credentials.aiModel],
    ['tile', 'ja', 'offline']);
  assert.equal(store.state.settings.lockScreenSync, true);
  const backup = fs.readdirSync(dir).find(f => f.endsWith('.bak'));
  assert.deepEqual(fs.readFileSync(path.join(dir, backup)), bytes);
  store.setSettings({ sort: 'newest' });
  assert.deepEqual(new Store(dir).snapshot(), store.snapshot());
});

test('valid JSON with damaged fields recovers usable legacy content without invalid container types', t => {
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ history: {},
    settings: { autoStart: 'on', style: 'wrong', language: 'en', windowBounds: [] },
    credentials: { aiApiKey: {}, proxy: 'local' }, motionLibrary: ['one.webm', null], customFolders: {},
    favorites: [false, { id: 'old', localPath: 'old.bmp', tags: 23, width: null, ext: '.bmp' }],
    desktop: { profiles: { bad: null }, undo: { ids: 'all' } } }));
  const store = new Store(dir);
  assert.deepEqual(store.state.history, []);
  assert.deepEqual(store.state.favorites, [{ id: 'old', localPath: 'old.bmp', width: null, ext: '.bmp' }]);
  assert.deepEqual(store.state.desktop, { profiles: {}, undo: null });
  assert.deepEqual(store.state.motionLibrary, ['one.webm']);
  assert.deepEqual(store.state.customFolders, []);
  assert.equal(store.state.settings.autoStart, false);
  assert.equal(store.state.settings.language, 'en');
  assert.equal(store.state.settings.style, 'fill');
  assert.equal(store.state.credentials.aiApiKey, '');
  assert.equal(store.state.credentials.proxy, 'local');
});

test('backup failure blocks subsequent writes and leaves both state and original file intact', t => {
  const dir = temp(t);
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{"history":[');
  const write = fs.writeFileSync;
  const fault = t.mock.method(fs, 'writeFileSync', function (dest, ...rest) {
    if (String(dest).includes('.corrupt-')) throw new Error('backup read-only');
    return write.call(this, dest, ...rest);
  });
  const store = new Store(dir);
  assert.throws(() => store.pushHistory({ id: 'a' }), /backup read-only/);
  assert.deepEqual(store.state.history, []);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"history":[');
  fault.mock.restore();
  store.pushHistory({ id: 'a' });
  assert.equal(new Store(dir).state.history[0].id, 'a');
});

function mainIPC(dir, overrides) {
  const main = path.resolve(__dirname, '../main.js');
  const realRequire = createRequire(main);
  const handlers = {};
  const app = Object.assign(new EventEmitter(), { requestSingleInstanceLock: () => false, quit() {},
    setAppUserModelId() {}, getPath: () => dir });
  const electron = { app, dialog: {}, session: { defaultSession: {} }, protocol: { registerSchemesAsPrivileged() {} },
    ipcMain: { on() {}, handle(name, handler) { handlers[name] = handler; } } };
  const imports = { electron, './core/wallpaper': { run() { throw Error('Unexpected native engine request'); } },
    './core/motion': { createMotion: () => ({ stop() {} }) }, ...overrides };
  vm.runInNewContext(fs.readFileSync(main, 'utf8'), { __dirname: path.dirname(main), console, URL,
    process: { platform: process.platform, env: { WSP_BASE: dir } },
    require: id => Object.hasOwn(imports, id) ? imports[id] : realRequire(id) }, { filename: main });
  return { handlers, electron };
}

test('item:apply acknowledges the applied desktop separately from a failed history write', async t => {
  class BrokenHistory extends Store { pushHistory() { throw new Error('disk full'); } }
  const { handlers } = mainIPC(temp(t), { './core/store': { Store: BrokenHistory },
    './core/desktop': { createDesktop: () => ({ apply: async () => ({ ok: true, targetCount: 1,
      desktop: { monitors: [{ id: 'D', x: 0, y: 0, wallpaper: 'fixture.png' }] } }) }) } });
  const receipt = await handlers['item:apply']({}, { item: { id: 'fixture' }, style: 'fill', monitorId: 'D' });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.history.ok, false);
  assert.equal(receipt.history.error, 'disk full');
  assert.equal(receipt.targetCount, 1);
});

test('original IPC preserves local and cached remote bytes, detects type, rejects path aliases', async t => {
  const dir = temp(t);
  const { handlers, electron } = mainIPC(dir, {});
  const bytes = Buffer.concat([Buffer.from('RIFF0000WEBP'), crypto.randomBytes(1300)]);
  const local = path.join(dir, 'local.jpg');
  fs.writeFileSync(local, bytes);
  let chosen;
  electron.dialog.showSaveDialog = async (_w, opts) => {
    assert.equal(path.extname(opts.defaultPath), '.webp');
    return { filePath: chosen };
  };
  const choose = async () => chosen;
  for (const alias of [local, path.join(dir, 'alias.webp')]) {
    if (alias !== local) fs.linkSync(local, alias);
    chosen = alias;
    await assert.rejects(exportImage({ item: {}, source: local, choose }), { code: 'SAME_FILE' });
    assert.equal(sha(fs.readFileSync(local)), sha(bytes));
  }
  if (process.platform === 'win32') {
    chosen = local.toUpperCase();
    await assert.rejects(exportImage({ item: {}, source: local, choose }), { code: 'SAME_FILE' });
  }
  const url = 'https://fake.invalid/photo?id=2';
  const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 18);
  fs.writeFileSync(path.join(dir, 'cache', hash + '.jpg'), bytes);
  let downloads = 0;
  const fresh = 'https://fake.invalid/fresh?id=3';
  electron.session.defaultSession.fetch = async input => {
    assert.equal(input, fresh);
    downloads++;
    return new Response(bytes, { headers: { 'content-type': 'image/webp' } });
  };
  const items = [{ id: 'local', localPath: local }, { id: 'remote', fullUrl: url }, { id: 'fresh', fullUrl: url, originalUrl: fresh }];
  for (const [i, item] of items.entries()) {
    chosen = path.join(dir, 'saved-' + i + '.webp');
    const receipt = await handlers['item:saveAs']({}, item);
    assert.equal(receipt.ok, true, receipt.error);
    assert.equal(sha(fs.readFileSync(chosen)), sha(bytes));
  }
  assert.equal(downloads, 1);
});
