'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const edge = path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe');

function headlessRendererTest(name, run) {
  test(name, { skip: !fs.existsSync(edge), timeout: 45000 }, async t => {
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsp-edge-'));
    const child = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-background-networking', '--remote-debugging-port=0', '--user-data-dir=' + profile,
      'about:blank'], { windowsHide: true, stdio: 'ignore' });
    const closed = once(child, 'exit');
    let ws, browser;
    t.after(async () => {
      if (browser?.readyState === WebSocket.OPEN) browser.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      else child.kill();
      await Promise.race([closed, delay(3000, null, { ref: false })]);
      ws?.close();
      await fsp.rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    });
    async function waitFor(run, description) {
      const start = Date.now();
      while (Date.now() - start < 8000) {
        const result = await run();
        if (result) return result;
        await delay(60);
      }
      throw new Error('Timed out waiting for ' + description);
    }
    const debug = await waitFor(() => fsp.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => ''),
      'headless debugging port');
    const [port, endpoint] = debug.trim().split(/\r?\n/);
    browser = new WebSocket('ws://127.0.0.1:' + port + endpoint);
    await once(browser, 'open');
    const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
    await once(ws, 'open');
    const pending = new Map();
    let serial = 0;
    ws.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data), handler = pending.get(message.id);
      if (handler) { pending.delete(message.id); handler(message); }
    });
    function send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++serial;
        pending.set(id, m => m.error ? reject(new Error(m.error.message)) : resolve(m.result));
        ws.send(JSON.stringify({ id, method, params }));
      });
    }
    async function evaluate(expression) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    }
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
    await run({ t, send, evaluate, waitFor });
  });
}

headlessRendererTest('real headless Edge renders the settings library and routes all three actions through their normal buttons',
  async ({ t, send, evaluate, waitFor }) => {
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    // Only the Electron bridge is substituted. HTML, CSS, scripts and all user actions are the real renderer.
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.calls = [];
      window.wsp = {
        on() {}, bootstrap: async () => ({ settings: { language: 'zh' }, sources: [],
          items: [{ id: 'fixture-mountain', source: 'bing', title: 'Sakiko Togawa mountain photograph',
            thumbUrl: '../docs/screenshots/gallery-space.jpg', fullUrl: '../docs/screenshots/gallery-space.jpg', width: 1920, height: 1080 }] }),
        aiCancel() {}, aiSearch: async (_id, query, options) => {
          calls.push(options.animeOnly ? 'art-search' : 'photo-search');
          return options.animeOnly ? { ok: true, items: [{ id: 'safebooru:1', source: 'safebooru', title: '丰川祥子',
            purity: 'sfw', tags: ['togawa_sakiko','bang_dream!'], genres: ['anime','people'], width: 3840, height: 2160,
            fullUrl: '../assets/brand-mark.png', thumbUrl: '../assets/brand-mark.png' }] } : { ok: true, items: [] };
        },
        startSources() {}, readStatus: async () => ({}), readStartupPaper: async () => '',
        motionLibrary: async () => ({}), cacheInfo: async () => ({ ok: true, bytes: 0, count: 0 }),
        lockProbe: async () => ({ ok: true }),
        exportBackup: async () => { calls.push('export'); return { canceled: true }; },
        importBackup: async kind => { calls.push(kind); return { ok: true, token: kind,
          summary: { added: 2, duplicate: 1, conflict: 0, missing: 0, overLimit: 0, unidentified: 1 } }; },
        cancelBackup: token => calls.push('cancel-' + token),
        confirmBackup: async token => { calls.push('confirm-' + token); return { ok: true, favorites: [], history: [],
          framings: [], count: { favorites: 0, history: 0, framings: 0, profiles: 0 } }; }
      };` });
    await send('Page.navigate', { url: pathToFileURL(path.resolve(__dirname, '../renderer/index.html')).href });
    await waitFor(() => evaluate("document.querySelector('#boot-curtain')?.classList.contains('is-done')"), 'gallery startup');
    await evaluate("document.querySelector('#btn-settings').click()");
    await waitFor(() => evaluate("document.querySelector('#settings').getAttribute('aria-hidden') === 'false'"), 'settings');
    await evaluate("Promise.all(document.getAnimations().filter(a => a.effect?.target?.id === 'settings').map(a => a.finished))");
    const layout = await evaluate(`(() => {
      const box = e => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; };
      return { title: document.querySelector('#library-heading').textContent,
        buttons: [...document.querySelectorAll('.library-actions button')].map(b => [b.textContent, ...box(b)]),
        panel: box(document.querySelector('#library-sync')), viewport: [innerWidth, innerHeight],
        scrollWidth: document.querySelector('.settings-scroll').scrollWidth, fatal: document.querySelector('#fatal').classList.contains('is-on') };
    })()`);
    assert.equal(layout.fatal, false);
    assert.equal(layout.title, '收藏与历史');
    assert.deepEqual(layout.buttons.map(b => b[0]), ['导出备份', '从备份合并', '导入旧版目录']);
    let end = -1;
    for (const [, x, y, w, h] of layout.buttons) {
      assert.ok(x >= end && y === layout.buttons[0][2] && w > 0 && h > 0 && y + h < 900 && x + w <= 1600);
      end = x + w;
    }
    assert.ok(layout.scrollWidth <= 1600);
    t.diagnostic(JSON.stringify(layout));
    if (process.env.WALLSPACE_SETTINGS_PNG) {
      await waitFor(() => evaluate("!document.querySelector('#toast').classList.contains('is-on') && Number(getComputedStyle(document.querySelector('#toast')).opacity) === 0"), 'settings opening notice to clear');
      const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const png = Buffer.from(data, 'base64');
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1600, 900]);
      await fsp.writeFile(process.env.WALLSPACE_SETTINGS_PNG, png);
    }
    for (const id of ['btn-export-backup', 'btn-import-backup', 'btn-cancel-merge', 'btn-import-legacy', 'btn-confirm-merge']) {
      const hit = await evaluate(`(() => { const b = document.getElementById('${id}');
        const r = b.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
        return { x, y, reachable: document.elementFromPoint(x,y) === b && !b.disabled }; })()`);
      assert.ok(hit.reachable, id);
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', {
        type, x: hit.x, y: hit.y, button: 'left', clickCount: 1 });
      if (id.startsWith('btn-import')) assert.match(await evaluate("document.querySelector('#backup-status').textContent"), /新增 2.*重复 1.*超限 0.*构图归属不明 1/);
    }
    assert.deepEqual(await evaluate('calls'), ['export', 'backup', 'cancel-backup', 'legacy', 'confirm-legacy']);
    await evaluate("document.querySelector('#btn-settings-close').click()");
    await waitFor(() => evaluate("document.querySelector('#settings').getAttribute('aria-hidden') === 'true'"), 'gallery');
    assert.ok(await evaluate("!!document.querySelector('#grid .card[data-id=\"fixture-mountain\"]')"));
    const firstFrame = await evaluate(`(async () => {
      document.querySelector('#btn-ai-mode').click();
      const input = document.querySelector('#search');
      input.value = 'Sakiko Togawa';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const count = () => document.querySelectorAll('#grid .card').length;
      const sync = count();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise(requestAnimationFrame);
      return [sync, count(), getComputedStyle(document.querySelector('#paper-image')).display,
        document.querySelector('#btn-character-style').hidden];
    })()`);
    assert.deepEqual(firstFrame, [0, 0, 'none', false]);
    await evaluate("document.querySelector('#btn-character-style').click()");
    await waitFor(() => evaluate("!!document.querySelector('#grid .card[data-id=\"safebooru:1\"]')"), 'verified character card');
    assert.equal(await evaluate("document.querySelectorAll('#grid .card').length"), 1);
    assert.deepEqual(await evaluate('calls.slice(-2)'), ['photo-search', 'art-search']);
  });

headlessRendererTest('tile navigation preserves every painted canvas while the next image is pending',
  async ({ t, send, evaluate, waitFor }) => {
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      function item(id, color) {
        const image = document.createElement('canvas');
        image.width = image.height = 16;
        const ctx = image.getContext('2d');
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 16, 16);
        const url = image.toDataURL();
        return { id, source: 'bing', title: id, fullUrl: url, thumbUrl: url, width: 16, height: 16 };
      }
      window.wsp = {
        on() {}, startSources() {}, readStartupPaper: async () => '', motionLibrary: async () => ({}),
        bootstrap: async () => ({ settings: { style: 'tile' }, items: [item('first', '#2a6096'), item('second', '#ff9900')] }),
        readStatus: async () => ({ ok: true, monitors: [{ id: 'screen', index: 0, active: true, x: 0, y: 0, width: 1600, height: 900 }] }),
        measureWallpaperSource: async () => ({ ok: true, width: 16, height: 16 })
      };` });
    await send('Page.navigate', { url: pathToFileURL(path.resolve(__dirname, '../renderer/index.html')).href });
    await waitFor(() => evaluate("!!document.querySelector('.card[data-id=first]')"), 'first gallery card');
    await evaluate("document.querySelector('.card[data-id=first]').click()");
    await waitFor(() => evaluate("!!document.querySelector('#detail-preview .preview-tile')"), 'painted tile');
    const sample = await evaluate(`(() => {
      const tile = document.querySelector('#detail-preview .preview-tile');
      function extraCanvas(width, height) {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        tile.parentNode.append(canvas);
        return canvas;
      }
      extraCanvas(0, 8);
      extraCanvas(8, 0);
      const overlay = extraCanvas(7, 9).getContext('2d');
      overlay.fillStyle = '#d13458';
      overlay.fillRect(3, 4, 1, 1);
      const read = frame => Array.from(frame.querySelectorAll('canvas'), canvas => ({
        size: [canvas.width, canvas.height],
        rgba: canvas.width && canvas.height ? [...canvas.getContext('2d').getImageData(3, 4, 1, 1).data] : null
      }));
      const current = document.querySelector('#detail-preview');
      const source = read(current);
      let emptyDraws = 0;
      const drawImage = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function(image, ...args) {
        if (image instanceof HTMLCanvasElement && (!image.width || !image.height)) emptyDraws++;
        return drawImage.call(this, image, ...args);
      };
      try {
        // Sample in the same task as the user's turn, before the next image's load/decode callback.
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        return { source, outgoing: read(document.querySelector('.is-outgoing')), emptyDraws,
          next: S.current.id, pending: S.previewImage.pending, children: current.childElementCount };
      } finally {
        CanvasRenderingContext2D.prototype.drawImage = drawImage;
      }
    })()`);
    t.diagnostic(JSON.stringify(sample));
    assert.equal(sample.next, 'second');
    assert.equal(sample.pending, 1);
    assert.equal(sample.children, 0);
    assert.deepEqual(sample.source.map(canvas => canvas.rgba), [[42, 96, 150, 255], null, null, [209, 52, 88, 255]]);
    assert.deepEqual(sample.source.slice(1).map(canvas => canvas.size), [[0, 8], [8, 0], [7, 9]]);
    assert.equal(sample.emptyDraws, 0);
    assert.deepEqual(sample.outgoing, sample.source);
  });

headlessRendererTest('detail shows two action groups on the loaded wallpaper and follows monitor and undo state',
  async ({ send, evaluate, waitFor }) => {
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      const photo = '../assets/motion/coastal-rain.jpg';
      const item = { id: 'coastal-rain', title: '海岸雨站', author: 'WALL／SCAPE', source: 'local',
        sourceLabel: '本地', license: '内置场景', tags: ['海岸', '雨夜'], thumbUrl: photo, fullUrl: photo };
      const monitors = [{ id: 'main', index: 0, active: true, x: 0, y: 0, width: 1280, height: 800 },
        { id: 'side', index: 1, active: true, x: 1280, y: 0, width: 900, height: 1600 }];
      window.events = new EventTarget();
      window.saved = [];
      window.applied = [];
      window.wsp = {
        on: (channel, fn) => events.addEventListener(channel, e => fn(e.detail)), startSources() {}, readStartupPaper: async () => '',
        motionLibrary: async () => ({}), readStatus: async () => ({ ok: true, monitors }),
        bootstrap: async () => ({ settings: { language: 'zh' }, items: [item], undoAvailable: false }),
        setSettings: async () => ({}),
        apply: async p => { applied.push(p); return { ok: true, style: p.style, targetCount: 2 }; },
        saveImageAs: async item => { saved.push(item.fullUrl); return { ok: true }; },
        undoWallpaper: async () => ({ ok: true, undoAvailable: false })
      };` });
    await send('Page.navigate', { url: pathToFileURL(path.resolve(__dirname, '../renderer/index.html')).href });
    await waitFor(() => evaluate("document.querySelector('#boot-curtain')?.classList.contains('is-done') && !!document.querySelector('.card[data-id=coastal-rain]')"), 'gallery');
    const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
    await evaluate("document.querySelector('.card[data-id=coastal-rain]').click()");
    await waitFor(() => evaluate(`(() => {
      const image = document.querySelector('#detail-preview img.preview-img');
      return image?.complete && image.naturalWidth === 540 && !document.querySelector('#apply-bar').disabled;
    })()`), 'decoded wallpaper and confirmed displays');
    assert.deepEqual(await evaluate(`[...document.querySelectorAll(
      '#btn-similar, #similar-dialog, #similar-grid, #btn-export-framed, #btn-source, #preview-monitor, .preview-monitor-tag'
    )].map(el => el.id)`), []);
    assert.deepEqual(await evaluate("[...document.querySelector('.detail-top').children].map(el => el.id)"),
      ['detail-index', 'detail-hint', 'btn-close']);
    const checkLayout = async (target, { undo = false, retry = false, preview = '01' } = {}) => {
      const layout = await evaluate(`(() => {
        const groups = [...document.querySelectorAll('.detail-side > .detail-action-group')]
          .map(group => [...group.querySelectorAll('button')].filter(b => b.checkVisibility({ opacityProperty: true, visibilityProperty: true })));
        const controls = [...document.querySelector('.detail-top').children, ...groups.flat()];
        const boxes = controls.map(el => {
          const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
          return { id: el.id, left: r.left, right: r.right, top: r.top, bottom: r.bottom,
            visible: el.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
            reachable: el.tagName !== 'BUTTON' || document.elementFromPoint(x,y) === el };
        });
        return { boxes, groups: groups.map(group => group.map(b => b.textContent.trim())) };
      })()`);
      const lower = [target];
      if (target === '显示器 / 全部') lower.push('预览 ' + preview);
      if (retry) lower.push('重试加载');
      lower.push('保存构图', '重置构图');
      if (undo) lower.push('撤销上次应用');
      assert.deepEqual(layout.groups, [['收藏', '导出原图'], lower]);
      for (const [i, b] of layout.boxes.entries()) {
        assert.ok(b.visible && b.reachable && b.left >= 0 && b.right <= 1280 && b.right > b.left &&
          b.top >= 0 && b.bottom <= 800 && b.bottom > b.top, b.id);
        for (const a of layout.boxes.slice(0, i)) {
          assert.ok(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom, a.id + ' / ' + b.id);
        }
        if (i > 3 && b.id !== 'btn-preview-display') assert.ok(layout.boxes[i - 1].bottom < b.top, b.id + ' action order');
      }
    };
    await checkLayout('显示器 / 全部');
    await evaluate("events.dispatchEvent(new CustomEvent('wallpaper:changed', { detail: { undoAvailable: true } }))");
    await checkLayout('显示器 / 全部', { undo: true });
    async function capture(file) {
      if (!file) return;
      await waitFor(() => evaluate("Number(getComputedStyle(document.querySelector('#toast')).opacity) === 0 && !document.querySelector('#toast').classList.contains('is-on')"), 'opening notice to clear');
      const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const png = Buffer.from(data, 'base64');
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1280, 800]);
      await fsp.writeFile(file, png);
    }
    await capture(process.env.WALLSPACE_DETAIL_PNG);
    const setSideActive = active => evaluate(`monitors[1].active = ${active};
      events.dispatchEvent(new CustomEvent('displays:changed', { detail: { ok: true, monitors } }))`);
    await setSideActive(false);
    await checkLayout('显示器 / 1 台显示器', { undo: true });
    assert.equal(await evaluate("document.querySelector('#btn-preview-display').getClientRects().length"), 0);
    await capture(process.env.WALLSPACE_SINGLE_DETAIL_PNG);
    await setSideActive(true);
    await click('btn-undo-wallpaper');
    await checkLayout('显示器 / 全部');
    await click('btn-save');
    assert.deepEqual(await evaluate('saved'), ['../assets/motion/coastal-rain.jpg']);
    for (const target of ['01', '02', '锁屏', '全部']) {
      await click('btn-monitor');
      await checkLayout('显示器 / ' + target);
    }
    await evaluate("events.dispatchEvent(new CustomEvent('displays:changed', { detail: { ok: false, error: 'offline' } }))");
    const error = await evaluate("document.querySelector('#btn-monitor').textContent");
    assert.match(error, /offline/);
    assert.equal(await evaluate("document.querySelector('#apply-bar').disabled"), true);
    await checkLayout(error, { retry: true });
    await click('btn-display-retry');
    await checkLayout('显示器 / 全部');
    assert.equal(await evaluate("document.querySelector('#apply-bar').disabled"), false);

    const selectStyle = style => evaluate(`document.querySelector('.mode[data-value="${style}"]').click()`);
    async function clickApply(style) {
      const count = await evaluate('applied.length');
      const point = await evaluate(`(() => {
        const r = document.querySelector('#apply-bar').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
      }
      await waitFor(() => evaluate(`applied.length === ${count + 1}`), 'apply click');
      const p = await evaluate('applied.at(-1)');
      assert.equal(p.style, style);
      assert.equal(p.lockScreen, false);
      assert.equal(p.monitorId, null);
      assert.deepEqual(p.topology, [
        { id: 'main', x: 0, y: 0, width: 1280, height: 800 },
        { id: 'side', x: 1280, y: 0, width: 900, height: 1600 }
      ]);
    }
    await selectStyle('span');
    await evaluate("document.querySelector('#btn-monitor').focus()");
    for (const [key, code] of [['Tab', 9], ['Enter', 13]]) {
      for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code,
          text: key === 'Enter' && type === 'keyDown' ? '\r' : '' });
      }
      assert.equal(await evaluate('document.activeElement.id'), 'btn-preview-display');
    }
    await checkLayout('显示器 / 全部', { preview: '02' });
    assert.equal(await evaluate('applied.length'), 0);
    const crop = await evaluate(`(() => {
      const monitor = document.querySelector('#detail-preview .preview-monitor');
      const img = monitor.querySelector('img');
      const m = monitor.getBoundingClientRect(), i = img.getBoundingClientRect();
      return { x: m.x, y: m.y, width: m.width, height: m.height, dx: i.x - m.x, dy: i.y - m.y,
        iw: i.width, ih: i.height, nw: img.naturalWidth, nh: img.naturalHeight, clip: getComputedStyle(monitor).overflow };
    })()`);
    const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.1, actual + ' vs ' + expected);
    // The 2180 × 1600 composition is clipped at x=1280 for the right-hand portrait display.
    const scale = Math.max(2180 / crop.nw, 1600 / crop.nh);
    assert.equal(crop.clip, 'hidden');
    near(crop.width, 450);
    near(crop.height, 800);
    near(crop.x, 415);
    near(crop.y, 0);
    near(crop.iw, crop.nw * scale / 2);
    near(crop.ih, crop.nh * scale / 2);
    near(crop.dx, ((2180 - crop.nw * scale) / 2 - 1280) / 2);
    near(crop.dy, (1600 - crop.nh * scale) / 4);
    await capture(process.env.WALLSPACE_SIDE_DETAIL_PNG);
    await clickApply('span');
    await selectStyle('fill');
    await click('btn-preview-display');
    await checkLayout('显示器 / 全部');
    await click('btn-preview-display');
    await checkLayout('显示器 / 全部', { preview: '02' });
    near(await evaluate("document.querySelector('.preview-monitor').getBoundingClientRect().width"), 450);
    await clickApply('fill');
    await setSideActive(false);
    await checkLayout('显示器 / 1 台显示器');
    near(await evaluate("document.querySelector('.preview-monitor').getBoundingClientRect().width"), 1280);
    assert.equal(await evaluate("document.querySelector('#apply-bar').disabled"), false);
    await setSideActive(true);
    await checkLayout('显示器 / 全部');
  });
