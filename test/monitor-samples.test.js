'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

for (const scenario of ['history', 'failure']) {
  test('native monitor enumeration and write guard / ' + scenario, { skip: process.platform !== 'win32' }, () => {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '../test-support/monitor-samples.ps1'), scenario],
    { windowsHide: true, timeout: 15000 });
  });
}
