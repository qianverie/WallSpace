'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const { pathToFileURL } = require('node:url');
const { headlessRendererTest } = require('../test-support/headless-renderer');
const { directoryResponse, tagResponse } = require('../test-support/wallhaven-directory');
const { cleanState, salvage } = require('../core/state-recovery');
const { harness } = require('../test-support/renderer');

const root = path.join(__dirname, '..');
const fromMain = createRequire(path.join(root, 'main.js'));
const png = fs.readFileSync(path.join(root, 'assets', 'brand-mark.png'));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsp-seam-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function launchBundleApp(base, monitors, savePath, fetchFn) {
  const handlers = new Map();
  const ipc = new EventEmitter();
  const events = new EventEmitter();
  const sender = Object.assign(new EventEmitter(), {
    id: 1, session: { fetch: fetchFn }, isDestroyed: () => false,
    send(channel, data) {
      events.emit('push', channel, structuredClone(data));
      ipc.emit(channel, {}, structuredClone(data));
    }
  });
  ipc.send = (channel, ...args) => handlers.get(channel)({ sender }, ...structuredClone(args));
  ipc.invoke = async (channel, ...args) => structuredClone(await handlers.get(channel)({ sender }, ...structuredClone(args)));

  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => ({
      bounds: { x: 0, y: 0, width: 1280, height: 800 },
      workArea: { x: 0, y: 0, width: 1280, height: 760 }, scaleFactor: 1
    })
  });
  let bridge;
  const electron = {
    app: { requestSingleInstanceLock: () => false, quit() {}, on() {}, setAppUserModelId() {}, getPath: () => base },
    protocol: { registerSchemesAsPrivileged() {} },
    session: { defaultSession: { fetch: fetchFn } },
    contextBridge: { exposeInMainWorld(_name, value) { bridge = value; } },
    ipcMain: { on: (channel, fn) => handlers.set(channel, fn), handle: (channel, fn) => handlers.set(channel, fn) },
    ipcRenderer: ipc,
    screen,
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: savePath }) }
  };
  const providers = fromMain('./core/providers');
  const doubles = {
    electron,
    './renderer/search': fromMain('./renderer/search'),
    './core/wallpaper': {
      run: async action => action === 'status' ? { ok: true, monitors: structuredClone(monitors) } : { ok: true }
    },
    './core/providers': {
      ...providers,
      loadAll: async ({ onWallhaven } = {}) => {
        const wh = { id: 'wallhaven', configured: true, searchable: true, ok: true, count: 0, nextPage: null };
        onWallhaven?.({ items: [], status: wh });
        return { items: [], sources: [wh] };
      },
      loadCached: () => ({ items: [], sources: [] }),
      wallhavenPage: async () => ({ items: [], total: 0, nextPage: null }),
      searchOnline: async () => ({ ok: true, items: [], failed: [], issues: [] })
    },
    './core/ai-search': fromMain('./core/ai-search'),
    './core/fetch': fromMain('./core/fetch'),
    './core/motion': { createMotion: () => ({ stop() {}, displaysChanged() {} }) }
  };
  const load = id => {
    if (Object.hasOwn(doubles, id)) return doubles[id];
    if (id.startsWith('node:') || ['./core/store', './core/desktop', './core/backup', './core/window-mode', './core/image-export'].includes(id)) {
      return fromMain(id);
    }
    throw new Error('Unexpected main-process dependency: ' + id);
  };
  const fakeProcess = { env: { WSP_BASE: base }, platform: 'win32', versions: process.versions };
  for (const name of ['main.js', 'preload.js']) {
    const filename = path.join(root, name);
    const attach = name === 'main.js' ? '\nwin = windowDouble; bindDisplayEvents();' : '';
    compileFunction(fs.readFileSync(filename, 'utf8') + attach, ['require', '__dirname', 'process', 'windowDouble'], { filename })(
      load, root, fakeProcess, { isDestroyed: () => false, webContents: sender }
    );
  }
  return { bridge, handlers, events, screen };
}

function characterFixtureFetch() {
  const token = 'asagiri_yuki', tag = { id: 701, name: 'Asagiri Yuki', category: 'Characters', alias: '' };
  return async url => {
    const u = new URL(url), q = u.searchParams;
    if (u.hostname === 'danbooru.donmai.us') {
      if (u.pathname === '/wiki_pages.json') return Response.json([{ title: token, other_names: ['朝雾雪'], tag: { category: 4 } }]);
      if (u.pathname === '/wiki_pages/' + token + '.json') return Response.json({ title: token, body: 'Character from [[Mirror City]].' });
      if (u.pathname === '/tags.json' && q.get('search[name]') === 'mirror_city') return Response.json([{ name: 'mirror_city', category: 3 }]);
      return Response.json([]);
    }
    if (u.hostname === 'konachan.net') {
      if (u.pathname === '/tag.json') return Response.json(q.get('name') === 'mirror_city' ? [{ name: 'mirror_city', type: 3 }] : [{ name: token, type: 4 }]);
      if (u.pathname === '/post.json') return Response.json([{ id: 301, tags: token + ' mirror_city', width: 1920, height: 1080, rating: 's',
        file_url: 'https://konachan.net/image/301.png', preview_url: 'https://konachan.net/preview/301.png' }]);
      return new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    if (u.hostname === 'safebooru.org') {
      if (u.pathname === '/index.php' && q.get('s') === 'post') return Response.json([{ id: 201, tags: token + ' mirror_city', width: 1920, height: 1080,
        rating: 'general', file_url: 'https://safebooru.org/images/201.png', preview_url: 'https://safebooru.org/thumbs/201.png' }]);
      return new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    if (u.hostname === 'wallhaven.cc') {
      if (u.pathname === '/tag/search') return directoryResponse(u, [701]);
      if (u.pathname === '/api/v1/tag/701') return tagResponse(tag);
      if (u.pathname === '/api/v1/search') return Response.json({
        data: [{ id: 'dyn1', category: 'anime', purity: 'sfw', dimension_x: 1920, dimension_y: 1080,
          path: 'https://w.wallhaven.cc/full/dyn1.png', thumbs: { small: 'https://th.wallhaven.cc/small/dyn1.png' },
          tags: [tag, { name: 'Mirror City', category: 'Series' }] }],
        meta: { last_page: 1 }
      });
    }
    if (u.hostname.endsWith('.wallhaven.cc')) return new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } });
    throw new Error('Unexpected outbound fixture URL: ' + url);
  };
}

headlessRendererTest(
  'seam: state recovery, 3-site dynamic search, detail declutter, framing save/reset, monitor switch & original export',
  async ({ t, send, evaluate, waitFor, on }) => {
    const dir = tempDir(t);
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    // Truncated state.json forces state-recovery salvage() + cleanState() while retaining combined size filters.
    fs.writeFileSync(path.join(dataDir, 'state.json'),
      '{"settings":{"language":"zh","animeOnly":true,"ratio":["portrait","16:9"],"resolution":["qhd","uhd"]},"favorites":[{"id":"keep","title":"保留"},{"id":"cut"');

    const monitors = [
      { id: 'main', index: 0, active: true, x: 0, y: 0, width: 1280, height: 800 },
      { id: 'side', index: 1, active: true, x: 1280, y: 0, width: 900, height: 1600 }
    ];
    const exportFile = path.join(dir, 'exported-original.png');
    const { bridge, handlers, events } = launchBundleApp(dir, monitors, exportFile, characterFixtureFetch());

    // Static + IPC + preload verification that A's similar / decluttered paths have zero residue.
    assert.equal(fs.existsSync(path.join(root, 'core', 'similar.js')), false);
    for (const removed of ['findSimilar', 'clearSimilar', 'saveFramedImage', 'openExternal']) {
      assert.equal(bridge[removed], undefined, 'preload must not expose ' + removed);
    }
    for (const removed of ['similar:find', 'similar:cleared', 'wallpaper:export-framed', 'shell:open']) {
      assert.equal(handlers.has(removed), false, 'main must not register ' + removed);
    }

    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await send('Runtime.enable');
    await send('Runtime.addBinding', { name: '__wspCall' });
    await send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });

    const offFetch = on('Fetch.requestPaused', async ({ requestId }) => {
      await send('Fetch.fulfillRequest', {
        requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
        body: png.toString('base64')
      }).catch(() => {});
    });
    const offBinding = on('Runtime.bindingCalled', async ({ name, payload }) => {
      if (name !== '__wspCall') return;
      const { id, method, args } = JSON.parse(payload);
      try {
        const result = await bridge[method](...args);
        await evaluate(`window.__wspResolve(${id}, ${JSON.stringify(result)}, null)`);
      } catch (err) {
        await evaluate(`window.__wspResolve(${id}, null, ${JSON.stringify(err.message)})`);
      }
    });
    const pushEvent = (channel, data) => evaluate(`window.__wspEmit(${JSON.stringify(channel)}, ${JSON.stringify(data)})`).catch(() => {});
    events.on('push', pushEvent);
    t.after(() => { offFetch(); offBinding(); events.off('push', pushEvent); });

    const methods = Object.keys(bridge).filter(k => k !== 'on');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      const listeners = new Map(), pending = new Map();
      let serial = 0;
      window.__wspResolve = (id, result, error) => {
        const h = pending.get(id);
        if (!h) return;
        pending.delete(id);
        if (error) h.reject(new Error(error)); else h.resolve(result);
      };
      window.__wspEmit = (channel, data) => {
        for (const fn of listeners.get(channel) || []) fn(data);
      };
      window.wsp = {
        on(channel, fn) {
          let set = listeners.get(channel);
          if (!set) listeners.set(channel, set = new Set());
          set.add(fn);
          return () => set.delete(fn);
        },
        ${methods.map(m => `${m}: (...args) => new Promise((resolve, reject) => {
          const id = ++serial;
          pending.set(id, { resolve, reject });
          window.__wspCall(JSON.stringify({ id, method: ${JSON.stringify(m)}, args }));
        })`).join(',\n')}
      };
    ` });

    await send('Page.navigate', { url: pathToFileURL(path.join(root, 'renderer/index.html')).href });
    await waitFor(() => evaluate("document.querySelector('#boot-curtain')?.classList.contains('is-done')"), 'startup');

    // 1. Combined size state recovery from damaged state.json -> active filter buttons.
    const recoveredUi = await evaluate(`({
      ratio: S.ratio, resolution: S.resolution, animeOnly: S.animeOnly,
      activeRatios: [...document.querySelectorAll('#ratio-block .filter-word.is-active')].map(b => b.textContent),
      activeRes: [...document.querySelectorAll('#resolution-block .filter-word.is-active')].map(b => b.textContent)
    })`);
    assert.deepEqual(recoveredUi.ratio, ['portrait', '16:9']);
    assert.deepEqual(recoveredUi.resolution, ['qhd', 'uhd']);
    assert.equal(recoveredUi.animeOnly, true);
    assert.deepEqual(recoveredUi.activeRatios, ['16:9', 'PORT']);
    assert.deepEqual(recoveredUi.activeRes, ['1440–2159', '2160+']);

    // 2. Dynamic Chinese character search across 3 sites -> empty size hint -> one-click relax -> 3 cards rendered.
    await evaluate(`(() => {
      const input = document.querySelector('#search');
      input.focus();
      input.value = '朝雾雪';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    try {
      await waitFor(() => evaluate("document.querySelector('#empty-state a')?.textContent || ''"), 'size-relax link');
    } catch (err) {
      const diag = await evaluate("({ active: document.activeElement?.id, query: S.query, status: onlineStatus, meta: onlineMeta, empty: document.querySelector('#empty-state')?.innerHTML, filtered: S.filtered.length, sources: S.sources })");
      throw new Error(err.message + ' | diag=' + JSON.stringify(diag));
    }
    assert.match(await evaluate("document.querySelector('#empty-state a').textContent"), /3 张/);

    await evaluate("document.querySelector('#empty-state a').click()");
    await waitFor(() => evaluate("document.querySelectorAll('#grid .card').length === 3"), 'all three site cards');
    const cardIds = await evaluate("[...document.querySelectorAll('#grid .card')].map(c => c.dataset.id).sort()");
    assert.deepEqual(cardIds, ['konachan:301', 'safebooru:201', 'wallhaven:dyn1']);

    // 3. Real card click into detail + verify zero similar/decluttered residue.
    await evaluate("document.querySelector('#grid .card[data-id=\"wallhaven:dyn1\"]').click()");
    await waitFor(() => evaluate(`(() => {
      const img = document.querySelector('#detail-preview img.preview-img');
      return document.querySelector('#detail').classList.contains('is-open') && img?.complete &&
        img.naturalWidth > 0 && !document.querySelector('#apply-bar').disabled;
    })()`), 'detail open and preview ready');

    assert.deepEqual(await evaluate(`[...document.querySelectorAll(
      '#btn-similar, #similar-dialog, #similar-grid, #btn-export-framed, #btn-source, #preview-monitor, .preview-monitor-tag'
    )].map(el => el.id || el.className)`), []);
    assert.deepEqual(await evaluate("[...document.querySelector('.detail-top').children].map(el => el.id)"),
      ['detail-index', 'detail-hint', 'btn-close']);
    const sideGroups = await evaluate(`[...document.querySelectorAll('.detail-side > .detail-action-group')].map(g =>
      [...g.querySelectorAll('button')].filter(b => b.checkVisibility({ opacityProperty: true, visibilityProperty: true })).map(b => b.textContent.trim()))`);
    assert.deepEqual(sideGroups, [['收藏', '导出原图'], ['显示器 / 全部', '预览 01', '保存构图', '重置构图']]);

    // 4. Save framing via real wheel zoom + #btn-save-framing, verify persistence across card switch, then #btn-reset-framing.
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 400, deltaX: 0, deltaY: -240, modifiers: 2 });
    await waitFor(() => evaluate("S.framing.zoom > 1.05"), 'wheel zoom');
    await evaluate("document.querySelector('#btn-save-framing').click()");
    await waitFor(() => evaluate("!!localStorage.getItem('wallscape.framing:wallhaven:dyn1')"), 'saved framing');
    const savedFrame = JSON.parse(await evaluate("localStorage.getItem('wallscape.framing:wallhaven:dyn1')"));
    assert.ok(savedFrame.zoom > 1.05);
    assert.deepEqual(savedFrame.owner, { source: 'wallhaven', sourceId: 'wallhaven:dyn1' });

    await evaluate("document.querySelector('#btn-close').click()");
    await waitFor(() => evaluate("!document.querySelector('#detail').classList.contains('is-open')"), 'close detail');
    await evaluate("document.querySelector('#grid .card[data-id=\"safebooru:201\"]').click()");
    await waitFor(() => evaluate("document.querySelector('#detail').classList.contains('is-open') && S.current?.id === 'safebooru:201'"), 'safebooru detail');
    assert.equal(await evaluate("S.framing.zoom"), 1);

    await evaluate("document.querySelector('#btn-close').click()");
    await waitFor(() => evaluate("!document.querySelector('#detail').classList.contains('is-open')"), 'close safebooru');
    await evaluate("document.querySelector('#grid .card[data-id=\"wallhaven:dyn1\"]').click()");
    await waitFor(() => evaluate("document.querySelector('#detail').classList.contains('is-open') && S.current?.id === 'wallhaven:dyn1' && S.framing.zoom > 1.05"), 'restored saved framing');

    await evaluate("document.querySelector('#btn-reset-framing').click()");
    await waitFor(() => evaluate("S.framing.zoom === 1 && !localStorage.getItem('wallscape.framing:wallhaven:dyn1')"), 'reset framing');

    // 5. Dual <-> Single display switch.
    await evaluate("document.querySelector('#btn-preview-display').click()");
    assert.equal(await evaluate("document.querySelector('#btn-preview-display').textContent"), '预览 02');
    assert.equal(Math.round(await evaluate("document.querySelector('#detail-preview .preview-monitor').getBoundingClientRect().width")), 450);

    monitors[1].active = false;
    await evaluate(`window.__wspEmit('displays:changed', { ok: true, monitors: ${JSON.stringify(monitors)} })`);
    assert.equal(await evaluate("document.querySelector('#btn-monitor').textContent"), '显示器 / 1 台显示器');
    assert.equal(await evaluate("document.querySelector('#btn-preview-display').getClientRects().length"), 0);

    monitors[1].active = true;
    await evaluate(`window.__wspEmit('displays:changed', { ok: true, monitors: ${JSON.stringify(monitors)} })`);
    assert.equal(await evaluate("document.querySelector('#btn-preview-display').textContent"), '预览 01');
    await evaluate("document.querySelector('#btn-preview-display').click()");
    assert.equal(await evaluate("document.querySelector('#btn-preview-display').textContent"), '预览 02');

    // 6. Export original image through real main.js item:saveAs + core/image-export.js.
    await evaluate("document.querySelector('#btn-save').click()");
    await waitFor(() => fs.existsSync(exportFile), 'exported original file');
    assert.deepEqual(fs.readFileSync(exportFile), png);
  }
);

test('state-recovery preserves combined size arrays from truncated JSON and rejects invalid arrays', () => {
  const defaults = {
    favorites: [], history: [], libraryFramings: [],
    settings: { ratio: 'any', genre: 'all', animeOnly: false },
    credentials: {}, desktop: { undo: null, profiles: {} }, motionLibrary: [], customFolders: []
  };
  const truncated = '{"settings":{"ratio":["portrait","16:9"],"resolution":["qhd","uhd"],"tone":"warm"},"favorites":[{"id":"bad"';
  const recovered = cleanState(salvage(truncated), defaults);
  assert.deepEqual(recovered.state.settings.ratio, ['portrait', '16:9']);
  assert.deepEqual(recovered.state.settings.resolution, ['qhd', 'uhd']);
  assert.equal(recovered.state.settings.tone, 'warm');

  const invalid = cleanState({ settings: { ratio: ['any', '16:9'], resolution: ['uhd'] } }, defaults);
  assert.equal(invalid.damaged, true);
  assert.equal(invalid.state.settings.ratio, 'any');
  assert.equal(invalid.state.settings.resolution, undefined);
});

test('tone filter accumulates warm Wallhaven results across load-more pages', async () => {
  const calls = [];
  const row = (id, tone) => ({ id, source: 'wallhaven', title: 'scene', medium: 'photo', width: 1920, height: 1080, tone });
  const h = harness({
    setSettings() {},
    wallhavenMore: async (_q, page) => {
      calls.push(page);
      return page === 1
        ? { items: [row('w1', 'cool'), row('w2', 'warm')], nextPage: 2 }
        : { items: [row('w3', 'warm'), row('w4', 'cool')], nextPage: null };
    }
  });
  Object.assign(h.state, {
    sources: [{ id: 'wallhaven', configured: true }],
    tone: 'warm', ratio: '16:9'
  });
  await h.run('loadMoreWallhaven()');
  assert.deepEqual(Array.from(h.state.filtered, i => i.id), ['w2']);
  assert.equal(h.run('wallhavenMorePage()'), 2);
  await h.run('loadMoreWallhaven()');
  assert.deepEqual(calls, [1, 2]);
  assert.deepEqual(Array.from(h.state.filtered, i => i.id), ['w2', 'w3']);
  assert.equal(h.run('wallhavenMorePage()'), null);
});
