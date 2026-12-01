'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { setImmediate: turn } = require('node:timers/promises');
const { search } = require('../core/ai-search');
const { createCooldown, json } = require('../core/fetch');
const { searchOnline } = require('../core/providers');

function fakeClock() {
  let now = Date.UTC(2026, 0, 1);
  const timers = new Map();
  return { now: () => now,
    setTimeout(fn, ms) { const id = {}; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    tick(ms) {
      now += ms;
      for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.fn(); }
    }
  };
}
const respond = (data = {}, status = 200, headers) => new Response(
  typeof data === 'string' ? data : JSON.stringify(data), { status, headers });
const urls = ['https://image.example/View?id=1', 'https://image.example/View?id=2',
  'https://image.example/view?id=1', 'https://image.example/View?id=1#anchor'];
const pictures = () => respond({ data: urls.map(ObjURL => ({ replaceUrl: [{ ObjURL }], width: 1920, height: 1080 })) });

test('Node JSON transport honors Retry-After with no second request to a cooling fake endpoint', async t => {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits++;
    res.writeHead(429, { 'Retry-After': '120' });
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  await assert.rejects(json(url), error => error.code === 'COOLDOWN' && error.retryAt > Date.now() + 118000);
  await assert.rejects(json(url + '/other'), { code: 'COOLDOWN' });
  assert.equal(hits, 1);
});

test('429 dates and seconds cool one image channel while distinct query IDs and path case survive deduplication', async () => {
  for (const format of ['seconds', 'date']) {
    const clock = fakeClock(), cooldown = createCooldown(clock.now);
    const expiry = clock.now() + 3000;
    let bing = 0, baidu = 0;
    const run = () => search({ prompt: 'cats', clock, cooldown, fetchFn: async url => {
      const host = new URL(url).hostname;
      if (host === 'www.bing.com') {
        bing++;
        return respond({}, 429, { 'Retry-After': format === 'seconds' ? '3' : new Date(expiry).toUTCString() });
      }
      if (host === 'image.baidu.com') { baidu++; return pictures(); }
      return respond({});
    } });
    const result = await run();
    assert.equal(result.status, 'partial');
    assert.equal(result.items.length, 3);
    assert.equal(result.issues.find(i => i.channel === 'Bing').retryAt, expiry);
    const before = [bing, baidu];
    clock.tick(2999);
    await run();
    assert.equal(bing, before[0]); assert.ok(baidu > before[1]);
    clock.tick(1);
    await run();
    assert.ok(bing > before[0]);
  }
});

test('one total deadline covers an uncooperative planner and source, preserves arrived items, ignores late results', async () => {
  const clock = fakeClock();
  const progress = [];
  let planningSignal, sourceSignal, finish;
  const pending = search({ prompt: 'cats', credentials: { aiApiKey: 'fake' }, clock, timeoutMs: 100,
    fetchFn: (url, opts) => {
      const host = new URL(url).hostname;
      if (host === 'api.openai.com') { planningSignal = opts.signal; return new Promise(() => {}); }
      if (host === 'www.bing.com') { sourceSignal = opts.signal; return new Promise(r => { finish = r; }); }
      return host === 'image.baidu.com' ? pictures() : respond({});
    }, onProgress: result => progress.push(result) });
  await turn();
  clock.tick(50); await turn();
  assert.equal(planningSignal.aborted, true);
  assert.equal(sourceSignal.aborted, false);
  clock.tick(50);
  const r = await pending;
  assert.equal(r.planningDegraded, true); assert.equal(r.planningIssue.code, 'TIMEOUT');
  assert.equal(sourceSignal.aborted, true); assert.equal(r.status, 'timeout'); assert.equal(r.items.length, 3);
  assert.ok(r.issues.some(i => i.channel === 'Bing' && i.code === 'TIMEOUT'));
  const count = progress.length;
  finish(respond('')); await turn();
  assert.equal(progress.length, count);
});

test('user cancellation settles uncooperative requests and suppresses late progress', async () => {
  const controller = new AbortController(), signals = [], resolvers = [], progress = [];
  const searching = search({ prompt: 'cats', signal: controller.signal,
    fetchFn: (_url, options) => { signals.push(options.signal); return new Promise(r => resolvers.push(r)); },
    onProgress: r => progress.push(r) });
  await turn();
  controller.abort();
  await assert.rejects(searching, { name: 'AbortError' });
  assert.ok(signals.length && signals.every(s => s.aborted));
  for (const resolve of resolvers) resolve(respond({}));
  await turn(); assert.deepEqual(progress, []);
});

test('provider search keeps successful results and distinguishes all-error, empty, partial and timed-out runs', async () => {
  const clock = fakeClock();
  const run = sources => searchOnline({}, 'cat', 'all', 'all', {}, { sources, timeoutMs: 50, clock });
  const empty = { id: 'empty', search: () => [] };
  const failure = { id: 'bad', search: () => { throw new Error('offline'); } };
  const cooling = { id: 'limited', search: () => { throw Object.assign(Error(), { code: 'COOLDOWN', retryAt: 90 }); } };
  assert.equal((await run([empty])).status, 'empty');
  assert.equal((await run([failure])).status, 'failed');
  assert.equal((await run([cooling])).status, 'cooldown');
  assert.equal((await run([empty, failure])).status, 'partial');
  const fast = { id: 'ready', search: () => [{ id: 'photo' }] };
  let slowSignal;
  const slow = { id: 'slow', search: (_a, _b, _c, opts) => {
    slowSignal = opts.signal;
    return new Promise(() => {});
  } };
  const pending = run([fast, slow]);
  await turn(); clock.tick(50);
  const r = await pending;
  assert.equal(slowSignal.aborted, true); assert.equal(r.status, 'timeout');
  assert.deepEqual(r.failed, ['slow']); assert.deepEqual(r.items, [{ id: 'photo' }]);
});
