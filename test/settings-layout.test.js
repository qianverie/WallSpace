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

test('real headless Edge renders the settings library and routes all three actions through their normal buttons',
  { skip: !fs.existsSync(edge), timeout: 45000 }, async t => {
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
