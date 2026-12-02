'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

// Image/identity integration tests need the shipping codec, PID and pipe protocol.
// Give their private worker only fixture operations, even if a caller sends a batch.
function fixtureWorker(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallspace-fixture-engine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fixture.ps1');
  const source = fs.readFileSync(path.join(__dirname, '../core/wallpaper.ps1'), 'utf8');
  const entry = 'switch ($Act) {';
  if (source.split(entry).length !== 2) throw Error('Cannot isolate fixture dispatcher');
  fs.writeFileSync(file, source.replace(entry,
    "if ($Act -notin 'writerIdentity','measure','compose') { throw 'Unexpected fixture action' }\n      " + entry));
  return (command, args, options) => {
    const index = args.indexOf('-File');
    if (index < 0) throw Error('Missing fixture script argument');
    const fixtureArgs = args.slice();
    fixtureArgs[index + 1] = file;
    return spawn(command, fixtureArgs, options);
  };
}

module.exports = { fixtureWorker };
