'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Publish pending intent, progress and the previous successful undo together.
// A failed rename leaves both the on-disk and in-memory state unchanged.
function openTransactions(directory, legacyUndo) {
  const file = path.join(directory, 'transactions.json');
  let state;
  function read() {
    if (state) return state;
    try {
      state = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const receipt = legacyUndo();
      state = receipt?.pendingRecovery === true
        ? { undo: null, pending: { kind: 'apply', receipt, remaining: receipt.ids } }
        : { undo: receipt || null, pending: null };
    }
    return state;
  }
  function write(next) {
    fs.mkdirSync(directory, { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temp, file);
      state = next;
    } finally { fs.rmSync(temp, { force: true }); }
  }
  return { read, write };
}

module.exports = { openTransactions };
