'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { commonsCollection } = require('../core/providers');

const reset = () => Object.assign(new Error('interrupted'), { code: 'ECONNRESET' });
const payload = { query: { pages: [{ pageid: 1, title: 'File:Test.jpg', imageinfo: [{
  mime: 'image/jpeg', width: 1920, height: 1080, url: 'https://upload.wikimedia.org/a.jpg',
  thumburl: 'https://upload.wikimedia.org/b.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:Test.jpg'
}] }] } };

test('Commons retries one connection reset, preserves other and final errors', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-commons-'));
  t.after(() => {
    for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file));
    fs.rmdirSync(dir);
  });
  let calls = 0;
  const timeout = new Error('timeout');
  await assert.rejects(commonsCollection(dir, async () => { calls++; throw timeout; }), e => e === timeout);
  assert.equal(calls, 1);
  calls = 0;
  const last = reset();
  await assert.rejects(commonsCollection(dir, async () => { throw ++calls === 1 ? reset() : last; }), e => e === last);
  assert.equal(calls, 2);
  calls = 0;
  const items = await commonsCollection(dir, async () => { if (++calls === 1) throw reset(); return payload; });
  assert.equal(calls, 2);
  assert.equal(items[0].id, 'commons:1');
});
