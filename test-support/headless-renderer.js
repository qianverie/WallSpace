'use strict';

// Drives the real renderer in a hidden headless Edge. Each test receives a
// fresh browser profile under the temp directory, a CDP session and helpers;
// only the Electron bridge (window.wsp) is substituted, so HTML, CSS, scripts
// and every user action are the shipping renderer.
const test = require('node:test');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const edge = path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe');
const renderer = pathToFileURL(path.resolve(__dirname, '../renderer/index.html')).href;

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
    const listeners = new Map();
    let serial = 0;
    ws.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data), handler = pending.get(message.id);
      if (handler) { pending.delete(message.id); handler(message); }
      else if (message.method) {
        for (const fn of listeners.get(message.method) || []) fn(message.params);
      }
    });
    function on(method, fn) {
      let set = listeners.get(method);
      if (!set) listeners.set(method, set = new Set());
      set.add(fn);
      return () => set.delete(fn);
    }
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
    await run({ t, send, evaluate, waitFor, renderer, on });
  });
}

module.exports = { headlessRendererTest, edge };
