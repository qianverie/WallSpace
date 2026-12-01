'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { imageExtension } = require('./backup');

async function originalExtension(source) {
  const file = await fs.open(source, 'r');
  try {
    const head = Buffer.alloc(32);
    const { bytesRead } = await file.read(head);
    const signature = imageExtension(head.subarray(0, bytesRead));
    if (signature) return signature;
    if (/^GIF8[79]a/.test(head.toString('ascii', 0, 6))) return '.gif';
    if (head.toString('ascii', 4, 8) === 'ftyp' && /^avi[fs]$/.test(head.toString('ascii', 8, 12))) return '.avif';
    const ext = path.extname(source).toLowerCase();
    if (/^\.(?:jpe?g|png|bmp|webp|gif|avif|tiff?)$/.test(ext)) return ext;
    throw new Error('无法识别原图格式。');
  } finally { await file.close(); }
}

async function checkDestination(source, target) {
  const sameName = (a, b) => process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase() : a === b;
  const same = () => Object.assign(new Error('请选择与原图不同的文件。'), { code: 'SAME_FILE' });
  if (sameName(path.resolve(source), path.resolve(target))) throw same();
  const info = await fs.stat(source, { bigint: true });
  let other;
  try { other = await fs.stat(target, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if ((info.ino && info.dev === other.dev && info.ino === other.ino) ||
      sameName(await fs.realpath(source), await fs.realpath(target))) throw same();
}

async function exportImage({ item, source, choose, compose }) {
  const extension = compose ? '.png' : await originalExtension(source);
  const name = String(item.title || 'wallpaper').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
  const target = await choose(name + (compose ? '-framed' : '') + extension, extension.slice(1));
  if (!target) return { ok: false, canceled: true };
  await checkDestination(source, target);
  const normalize = ext => ext.toLowerCase().replace(/^\.jpeg$/, '.jpg');
  if (normalize(path.extname(target)) !== normalize(extension)) {
    throw new Error('请使用与导出图片格式一致的扩展名 ' + extension);
  }
  const temp = path.join(path.dirname(target), '.' + randomUUID() + '.tmp');
  try {
    if (compose) {
      const result = await compose(temp);
      if (!result.ok) return result;
    } else {
      await fs.copyFile(source, temp, fs.constants.COPYFILE_EXCL);
    }
    const { size } = await fs.stat(temp);
    await checkDestination(source, target);
    await fs.rename(temp, target);
    return { ok: true, path: target, bytes: size };
  } finally { await fs.rm(temp, { force: true }); }
}

module.exports = { exportImage };
