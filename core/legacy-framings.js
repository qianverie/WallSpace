'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
// On-disk references: https://github.com/google/leveldb/blob/main/doc/table_format.md
// and https://github.com/google/snappy/blob/main/format_description.txt
const LIMIT = 128 * 1024 * 1024;
const origin = Buffer.from('_file://\0');
const prefix = 'wallscape.framing:';

function valid(condition) {
  if (!condition) throw Object.assign(new Error('Invalid legacy local storage'), { code: 'BACKUP_INVALID' });
}

// Cursor over LevelDB's length-prefixed fields. A short read must never become
// an empty key/value or an offset into a different block.
class Reader {
  constructor(bytes) { this.bytes = bytes; this.at = 0; }
  take(size) {
    valid(Number.isSafeInteger(size) && size >= 0 && size <= this.bytes.length - this.at);
    const start = this.at;
    this.at += size;
    return this.bytes.subarray(start, this.at);
  }
  number(size) { return this.take(size).readUIntLE(0, size); }
  varint() {
    let value = 0;
    for (let shift = 0; shift < 56; shift += 7) {
      const byte = this.number(1);
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) { valid(Number.isSafeInteger(value)); return value; }
    }
    valid(false);
  }
  field() { return this.take(this.varint()); }
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0);
  return crc >>> 0;
});
function verify(parts, expected) {
  let crc = 0xffffffff;
  for (const part of parts) for (const byte of part) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  crc = ~crc;
  valid(((((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0) === expected);
}

// Both manifests and write-ahead logs use 32 KiB blocks with fragmented records.
function* records(file) {
  let fragments = [];
  for (let block = 0; block < file.length; block += 32768) {
    const end = Math.min(block + 32768, file.length);
    for (let at = block; at + 7 <= end;) {
      const size = file.readUInt16LE(at + 4), type = file[at + 6];
      if (!type && !size) break;
      valid(at + 7 + size <= end);
      const data = file.subarray(at + 7, at + 7 + size);
      verify([file.subarray(at + 6, at + 7), data], file.readUInt32LE(at));
      at += size + 7;
      if (type === 1) { valid(!fragments.length); yield data; }
      else {
        valid(type >= 2 && type <= 4 && (type === 2) === !fragments.length);
        fragments.push(data);
        if (type === 4) { yield Buffer.concat(fragments); fragments = []; }
      }
    }
  }
  valid(!fragments.length);
}

function liveFiles(manifest) {
  const tables = new Set();
  let log = 0, previous = 0;
  for (const record of records(manifest)) {
    const r = new Reader(record);
    while (r.at < record.length) {
      switch (r.varint()) {
        case 1: valid(r.field().toString() === 'leveldb.BytewiseComparator'); break;
        case 2: log = r.varint(); break;
        case 3: case 4: r.varint(); break;
        case 5: r.varint(); r.field(); break;
        case 6: r.varint(); tables.delete(r.varint()); break;
        case 7:
          r.varint();
          tables.add(r.varint());
          r.varint(); r.field(); r.field();
          break;
        case 9: previous = r.varint(); break;
        default: valid(false);
      }
    }
  }
  return { tables, log, previous };
}

function uncompress(bytes, budget) {
  const r = new Reader(bytes), size = r.varint();
  valid(size <= budget);
  const out = Buffer.allocUnsafe(size);
  let at = 0;
  while (r.at < bytes.length) {
    const tag = r.number(1), kind = tag & 3, high = tag >>> 2;
    if (!kind) {
      const count = 1 + (high < 60 ? high : r.number(high - 59));
      valid(count <= size - at);
      r.take(count).copy(out, at);
      at += count;
    } else {
      const count = kind === 1 ? 4 + (high & 7) : high + 1;
      const offset = kind === 1 ? ((tag & 224) << 3) + r.number(1) : r.number(kind === 2 ? 2 : 4);
      valid(offset > 0 && offset <= at && count <= size - at);
      for (let i = 0; i < count; i++, at++) out[at] = out[at - offset];
    }
  }
  valid(at === size);
  return out;
}

function tableBlock(file, reader, budget) {
  const offset = reader.varint(), size = reader.varint(), end = offset + size;
  valid(end + 5 <= file.length - 48);
  const type = file[end], bytes = file.subarray(offset, end);
  verify([file.subarray(offset, end + 1)], file.readUInt32LE(end + 1));
  valid(type === 0 || type === 1);
  valid(type || size <= budget);
  return type ? uncompress(bytes, budget) : bytes;
}

function* blockEntries(block) {
  valid(block.length >= 8);
  const restarts = block.readUInt32LE(block.length - 4);
  valid(restarts > 0 && (restarts + 1) * 4 <= block.length);
  const r = new Reader(block.subarray(0, block.length - (restarts + 1) * 4));
  let key = Buffer.alloc(0);
  while (r.at < r.bytes.length) {
    const shared = r.varint(), extra = r.varint(), size = r.varint();
    valid(shared <= key.length);
    key = Buffer.concat([key.subarray(0, shared), r.take(extra)]);
    yield [key, r.take(size)];
  }
}

function readTable(file, save) {
  valid(file.length >= 48 && file.readBigUInt64LE(file.length - 8) === 0xdb4775248b80fb57n);
  const footer = new Reader(file.subarray(-48, -8));
  footer.varint(); footer.varint(); // Skip metaindex handle.
  const index = tableBlock(file, footer, LIMIT);
  let remaining = LIMIT - index.length;
  for (const [, handle] of blockEntries(index)) {
    const block = tableBlock(file, new Reader(handle), remaining);
    remaining -= block.length;
    for (const [key, value] of blockEntries(block)) {
      valid(key.length >= 8);
      const tag = key.readBigUInt64LE(key.length - 8);
      save(key.subarray(0, -8), value, tag >> 8n, Number(tag & 255n));
    }
  }
}

function readBatches(file, save) {
  for (const batch of records(file)) {
    const r = new Reader(batch);
    let sequence = r.take(8).readBigUInt64LE();
    const count = r.number(4);
    for (let i = 0; i < count; i++, sequence++) {
      const type = r.number(1), key = r.field();
      valid(type <= 1);
      save(key, type ? r.field() : null, sequence, type);
    }
    valid(r.at === batch.length);
  }
}

function chromiumString(bytes) {
  valid(bytes.length && (bytes[0] === 1 || (bytes[0] === 0 && bytes.length % 2 === 1)));
  return bytes.toString(bytes[0] ? 'latin1' : 'utf16le', 1);
}

async function readDatabase(directory, files) {
  let remaining = LIMIT;
  const observed = new Map();
  const read = async name => {
    const file = path.join(directory, name);
    const stat = await fs.lstat(file);
    valid(stat.isFile() && stat.size <= remaining);
    remaining -= stat.size;
    observed.set(file, stat);
    const bytes = await fs.readFile(file);
    valid(bytes.length === stat.size);
    return bytes;
  };
  const manifest = (await read('CURRENT')).toString().trim();
  valid(/^MANIFEST-\d+$/.test(manifest));
  const version = liveFiles(await read(manifest));
  const newest = new Map();
  function save(key, bytes, sequence, type) {
    if (!key.subarray(0, origin.length).equals(origin)) return;
    const name = chromiumString(key.subarray(origin.length));
    if (!name.startsWith(prefix)) return;
    const id = name.slice(prefix.length);
    if (newest.get(id)?.sequence >= sequence) return;
    valid(type === 0 || type === 1);
    newest.set(id, { sequence, value: type ? chromiumString(bytes) : null });
  }
  for (const number of version.tables) {
    const stem = String(number).padStart(6, '0');
    const file = await read(files.includes(stem + '.ldb') ? stem + '.ldb' : stem + '.sst');
    readTable(file, save);
  }
  for (const name of files) {
    if (!/^\d+\.log$/.test(name)) continue;
    const number = Number(path.parse(name).name);
    if (number >= version.log || number === version.previous) readBatches(await read(name), save);
  }
  // Opening a live database without its writer lock requires detecting rotations
  // and appends. Never merge a mixture of two generations into the destination.
  for (const [file, before] of observed) {
    const after = await fs.lstat(file);
    valid(after.size === before.size && after.mtimeMs === before.mtimeMs && after.ino === before.ino);
  }
  const currentLogs = (await fs.readdir(directory)).filter(name => /^\d+\.log$/.test(name));
  valid(currentLogs.every(name => files.includes(name)));
  return [...newest].filter(([, row]) => row.value !== null).map(([id, row]) => [id, JSON.parse(row.value)]);
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function legacyFramings(root, dataDir, currentProfile) {
  const active = currentProfile && await fs.realpath(currentProfile).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const profiles = path.basename(dataDir) === 'selftest-state'
    ? [path.join(root, 'selftest-profile')]
    : [dataDir, root, path.join(root, 'userData'), path.join(dataDir, 'userData')];
  for (const profile of new Set(profiles)) {
    for (const layout of ['', 'Default']) {
      const candidate = path.join(profile, layout, 'Local Storage', 'leveldb');
      let directory;
      try { directory = await fs.realpath(candidate); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!isWithin(root, directory) || (active && isWithin(active, directory))) continue;
      const files = await fs.readdir(directory);
      if (files.includes('CURRENT')) return readDatabase(directory, files);
    }
  }
  return [];
}
module.exports = { legacyFramings, isWithin };
