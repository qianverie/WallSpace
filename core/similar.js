'use strict';

const { resolutionTier } = require('../renderer/search');
const { sourceCooldown } = require('./fetch');

const fingerprints = new Map();
const commonTags = new Set(['general', 'anime', 'people', 'wallpaper', 'wallpapers', 'collection', 'local', 'art', 'artwork', 'illustration', 'digital art', 'anime girls', 'anime boys', 'women', 'men', 'sfw', '动漫', '二次元', '壁纸']);
const tagsOf = item => new Set((item.tags || []).map(t => String(t).toLowerCase().trim()).filter(t => t && !commonTags.has(t)));
const imageKey = item => item.fullUrl || item.id;

async function fingerprint(item, fetch, signal) {
  const url = item.thumbUrl || '';
  if (!url || signal.aborted) return null;
  if (fingerprints.has(url)) return fingerprints.get(url);
  try {
    let img;
    if (item.source === 'local' && item.localPath) {
      const { nativeImage } = require('electron');
      img = await nativeImage.createThumbnailFromPath(item.localPath, { width: 64, height: 64 });
    } else {
      if (!url.startsWith('https://')) return null;
      const origin = new URL(url).origin;
      sourceCooldown.check(origin);
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(2200)]);
      const response = await fetch(url, { signal: deadline, credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (response.status === 429) {
        sourceCooldown.limited(origin, response.headers.get('retry-after'));
        await response.body?.cancel();
        return null;
      }
      if (!response.body) return null;
      const limit = 1024 * 1024;
      if (!response.ok || Number(response.headers.get('content-length')) > limit) {
        await response.body.cancel();
        return null;
      }
      const reader = response.body.getReader();
      const chunks = [];
      let length = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > limit) { await reader.cancel(); return null; }
        chunks.push(value);
      }
      img = require('electron').nativeImage.createFromBuffer(Buffer.concat(chunks, length));
    }
    if (signal.aborted || img.isEmpty()) return null;
    const pixels = img.resize({ width: 8, height: 8, quality: 'best' }).toBitmap();
    if (pixels.length !== 256) return null;
    if (fingerprints.size >= 384) fingerprints.delete(fingerprints.keys().next().value);
    fingerprints.set(url, pixels);
    return pixels;
  } catch { return null; }
}

function visualMatch(left, right) {
  if (!left || !right) return 0;
  let colorError = 0, sumA = 0, sumB = 0, squaresA = 0, squaresB = 0, products = 0;
  const count = left.length / 4;
  for (let i = 0; i < left.length; i += 4) {
    for (let c = 0; c < 3; c++) colorError += (left[i+c] - right[i+c]) ** 2;
    // NativeImage on Windows returns BGRA. Compare the arrangement of light
    // and dark regions separately from the absolute colour of each cell.
    const a = left[i]*0.114 + left[i+1]*0.587 + left[i+2]*0.299;
    const b = right[i]*0.114 + right[i+1]*0.587 + right[i+2]*0.299;
    sumA += a; sumB += b; squaresA += a*a; squaresB += b*b; products += a*b;
  }
  const error = Math.sqrt(colorError / (count * 3));
  const spreadA = Math.sqrt(Math.max(0, squaresA/count - (sumA/count)**2));
  const spreadB = Math.sqrt(Math.max(0, squaresB/count - (sumB/count)**2));
  if (Math.min(spreadA, spreadB) < 8) {
    return Math.max(spreadA, spreadB) < 10 && error < 16 ? 1 - error/100 : 0;
  }
  const correlation = (products/count - sumA*sumB/(count*count)) / (spreadA*spreadB);
  return error < 48 && correlation >= 0.48 ? (1 - error/100 + correlation)/2 : 0;
}

function tagEvidence(reference, item, referenceDetails, details) {
  const tags = tagsOf(item);
  const ref = tagsOf(reference);
  const names = new Map();
  const subjects = new Set();
  for (const t of referenceDetails) {
    const key = t.name.toLowerCase();
    if (commonTags.has(key)) continue;
    ref.add(key); names.set(key,t.name);
    if (['Characters','Series','Artists'].includes(t.category)) subjects.add(key);
  }
  for (const t of details) {
    const key = t.name.toLowerCase();
    if (!commonTags.has(key)) tags.add(key);
  }
  const shared = [...tags].filter(t => ref.has(t));
  shared.sort((a,b) => Number(subjects.has(b)) - Number(subjects.has(a)));
  const hasSubject = shared.some(t => subjects.has(t));
  const strength = shared.length / Math.max(1, Math.sqrt(tags.size * ref.size));
  return { shared: shared.slice(0,3).map(t => names.get(t) || t), strength, hasSubject };
}

async function findSimilar({ reference, catalog, related, filters, allowed, fetch, readTags, signal }) {
  const targetTags = tagsOf(reference);
  const seenIds = new Set([reference.id]);
  const seenImages = new Set([imageKey(reference)]);
  const candidates = [];
  function add(item, fromSource) {
    if (!item?.id || seenIds.has(item.id) || seenImages.has(imageKey(item)) || !allowed(item)) return;
    if (filters.ratio && filters.ratio !== 'any' && item.ratio !== filters.ratio) return;
    if (filters.resolution && filters.resolution !== 'any' && resolutionTier(item) !== filters.resolution) return;
    seenIds.add(item.id);
    seenImages.add(imageKey(item));
    const tags = tagsOf(item);
    let shared = 0;
    for (const tag of tags) if (targetTags.has(tag)) shared++;
    const overlap = shared / Math.max(1, Math.sqrt(targetTags.size * tags.size));
    candidates.push({ item, fromSource, priority: (fromSource ? 0.62 : 0) + overlap });
  }
  for (const item of related) add(item, true);
  for (const item of catalog) add(item, false);
  candidates.sort((a,b) => b.priority - a.priority);
  // Sample the wider catalogue too, so unnamed pictures can match on appearance.
  const shortlist = candidates.slice(0, 16);
  const rest = candidates.slice(16);
  const sampleCount = Math.min(12, rest.length);
  for (let i = 0; i < sampleCount; i++) shortlist.push(rest[Math.floor(i * rest.length / sampleCount)]);
  if (!shortlist.length) return [];
  const verify = readTags && reference.source === 'wallhaven' ? readTags : async () => [];
  const [base, referenceDetails] = await Promise.all([
    fingerprint(reference, fetch, signal), verify(reference)
  ]);
  // Only a bounded subset needs extra source requests. Unverified provider
  // suggestions can still qualify via their thumbnails.
  const detailIds = new Set(referenceDetails.length
    ? shortlist.filter(row => row.fromSource).slice(0, 4).map(row => row.item.id) : []);
  const results = [];
  let next = 0;
  async function compare() {
    while (next < shortlist.length) {
      const {item} = shortlist[next++];
      const [image, details] = await Promise.all([
        base ? fingerprint(item, fetch, signal) : null,
        !signal.aborted && detailIds.has(item.id) ? verify(item) : []
      ]);
      const visual = visualMatch(base, image);
      const evidence = tagEvidence(reference, item, referenceDetails, details);
      if (!visual && !evidence.hasSubject && !(evidence.shared.length >= 2 && evidence.strength >= 0.35)) continue;
      const score = visual + evidence.strength + (evidence.hasSubject ? 0.45 : 0);
      results.push({ item, shared: evidence.shared, visual: Boolean(visual), score });
    }
  }
  await Promise.all(Array.from({length: 4}, compare));
  return results.sort((a,b) => b.score-a.score || a.item.id.localeCompare(b.item.id)).slice(0,18);
}

module.exports = { findSimilar, visualMatch, tagEvidence };
