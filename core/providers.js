'use strict';
// Pluggable wallpaper sources. Every provider returns the same WallpaperItem shape.
// Sources reachable without credentials here (verified):
//   bing   -> cn.bing.com/HPImageArchive.aspx
//   github -> api.github.com + raw.githubusercontent.com + images.weserv.nl
//   anime  -> dharmx/walls :: anime/ (curated, ~299 files)
//   nekos  -> nekos.best SFW API (artist / source / dimensions included)
//   commons -> Wikimedia Commons featured widescreen desktop backgrounds
//   wallhaven -> public SFW wallpaper search
// Unsplash / Pexels stay "unconfigured" until a credential exists;
// they never silently pretend to work. An empty free source is reported as an error.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { json, deadline, within, searchStatus } = require('./fetch');
const { characterQuery, matchesAnimeStyle, matchesGenre, genreIds, isNonPeopleGenre, normalizeGenre, resolutionTier, resolutionFloors, selectedBuckets, matchesBucket } = require('../renderer/search');

const GH_API = 'https://api.github.com';
const GH_OWNER = 'DenverCoder1';
const GH_REPO = 'minimalistic-wallpaper-collection';
const GH_BRANCH = 'main';
const GH_RAW = `https://raw.githubusercontent.com/${GH_OWNER}/${GH_REPO}/${GH_BRANCH}/images/`;
const GH_WEB = `https://github.com/${GH_OWNER}/${GH_REPO}/blob/${GH_BRANCH}/images/`;
const BING = 'https://cn.bing.com';
const COMMONS = 'https://commons.wikimedia.org';
const COMMONS_CACHE = 'commons-tree.json';
const WALLHAVEN_TTL = 15 * 60 * 1000;
const WALLHAVEN_CACHE_LIMIT = 720;
const WALLHAVEN_CACHE_VERSION = 7;
const ANIME_PERSON_EXCLUSIONS = '-girls -boys -women -men -girl -boy -1girl -2girls -animal_ears -catgirl -kemonomimi -nekomimi -waifu -original_characters -hair';
const WALLHAVEN_PAGE_SIZE = 24;
const DETAIL_PAGE_SIZE = 8;
const animeListPages = new Map();
const PHOTO_EXCLUSIONS = '-illustration -digital_art -painting -wlop -cgi -3d -render -artwork -game_art';
const WALLHAVEN_RATIOS = {
  '16:9': '16x9',
  '16:10': '16x10',
  '1:1': '1x1',
  '4:3': '4x3,5x4,3x2',
  ultrawide: '21x9,32x9,48x9',
  portrait: 'portrait'
};

const WALLS_OWNER = 'dharmx';
const WALLS_REPO = 'walls';
const WALLS_BRANCH = 'main';
const WALLS_ANIME_DIR = 'anime';
// Snapshot of the anime/ tree sha, used only when the live root lookup fails.
const WALLS_ANIME_SHA = '46b86b93dd7e4086eac275b0a27257a92c1fa68a';
const WALLS_RAW = `https://raw.githubusercontent.com/${WALLS_OWNER}/${WALLS_REPO}/${WALLS_BRANCH}/${WALLS_ANIME_DIR}/`;
const WALLS_WEB = `https://github.com/${WALLS_OWNER}/${WALLS_REPO}/tree/${WALLS_BRANCH}/${WALLS_ANIME_DIR}`;

// GitHub's unauthenticated API and nekos.best both flap under concurrency.
async function retry(fn, times = 2, gap = 300) {
  let last;
  for (let i = 0; i <= times; i++) {
    try { return await fn(); }
    catch (e) {
      if (e.code === 'COOLDOWN') throw e;
      last = e;
      if (i < times) await new Promise(r => setTimeout(r, gap * (i + 1)));
    }
  }
  throw last;
}

// raw.githubusercontent.com has no resize endpoint; 1-3 MB originals would
// keep the first screen empty. This proxy is reachable here (200 / ~9 KB).
function wsThumb(target) {
  return `https://images.weserv.nl/?url=${target}&w=480&q=72&output=jpg`;
}
function ghThumb(name) {
  return wsThumb(`raw.githubusercontent.com/${GH_OWNER}/${GH_REPO}/${GH_BRANCH}/images/${encodeURIComponent(name)}`);
}
function wallsThumb(name) {
  return wsThumb(`raw.githubusercontent.com/${WALLS_OWNER}/${WALLS_REPO}/${WALLS_BRANCH}/${WALLS_ANIME_DIR}/${encodeURIComponent(name)}`);
}

const TAG_CN = {
  mountain: '山', mountains: '山脉', sunset: '日落', sunrise: '日出', night: '夜',
  sky: '天空', cloud: '云', clouds: '云', ocean: '海', sea: '海', water: '水',
  forest: '森林', tree: '树', trees: '树林', nature: '自然', snow: '雪', winter: '冬',
  autumn: '秋', summer: '夏', spring: '春', cherry: '樱', blossom: '花', flower: '花',
  minimal: '极简', minimalist: '极简', minimalism: '极简', abstract: '抽象', flat: '平涂',
  space: '太空', planet: '行星', galaxy: '星系', moon: '月', stars: '星', cyber: '赛博',
  neon: '霓虹', city: '城市', cityscape: '城市', architecture: '建筑', geometric: '几何',
  gradient: '渐变', blue: '蓝', red: '红', green: '绿', orange: '橙', purple: '紫',
  dark: '暗色', light: '亮色', monochrome: '单色', grayscale: '灰度', retro: '复古',
  vintage: '复古', calm: '静谧', quiet: '静谧', landscape: '风景', sci: '科幻',
  eagle: '鹰', bird: '鸟', lake: '湖', river: '河', desert: '沙漠',
  rain: '雨', fog: '雾', mist: '雾', wave: '浪', waves: '浪', island: '岛',
  horizon: '地平线', silhouette: '剪影', anime: '动漫', art: '艺术', girl: '少女',
  boy: '少年', school: '校园', sakura: '樱花', cat: '猫', fox: '狐'
};

const TONE_HINTS = {
  warm: ['sunset', 'sunrise', 'orange', 'red', 'autumn', 'desert', 'golden', 'cherry', 'fire', 'warm', 'horizon'],
  cool: ['night', 'blue', 'ocean', 'sea', 'snow', 'ice', 'space', 'cyber', 'rain', 'calm', 'winter', 'planet', 'galaxy', 'moon'],
  green: ['forest', 'green', 'tree', 'nature', 'jungle', 'leaf', 'island', 'mountain'],
  mono: ['monochrome', 'grayscale', 'noir', 'minimal', 'minimalist', 'white', 'black', 'abstract', 'flat', 'silhouette']
};

function toneFrom(words, fallback = 'neutral') {
  const w = words.map(s => s.toLowerCase());
  let best = fallback, score = 0;
  for (const [tone, keys] of Object.entries(TONE_HINTS)) {
    const n = keys.filter(k => w.some(x => x.includes(k))).length;
    if (n > score) { score = n; best = tone; }
  }
  return best;
}
function normalize(raw) {
  return raw.replace(/\.[^.]+$/, '').replace(/[_\s]+/g, '-').split('-')
    .map(s => s.trim().toLowerCase())
    .filter(s => s && !/^\d+$/.test(s) && s.length > 1);
}
function titleCase(s) { return s.replace(/\b[a-z]/g, c => c.toUpperCase()); }
function ratioOf(w, h) {
  if (!w || !h) return null;
  const r = w / h;
  return r >= 2 ? 'ultrawide' : r >= 1.68 ? '16:9' : r >= 1.54 ? '16:10' : r >= 1.2 ? '4:3' : r >= .9 ? '1:1' : 'portrait';
}

// ---------- Bing China daily wallpaper ----------
async function bingCn() {
  const out = [];
  for (const idx of [0, 8]) {
    try {
      const d = await json(`${BING}/HPImageArchive.aspx?format=js&idx=${idx}&n=8&mkt=zh-cn`);
      for (const im of (d.images || [])) {
        const base = im.urlbase || '';
        const words = normalize(im.title || '');
        const copy = String(im.copyright || '');
        const author = (copy.match(/©\s*([^/)]+)/) || [])[1] || 'Microsoft Bing';
        out.push({
          id: 'bing:' + (im.startdate || '') + ':' + (im.hsh || base.slice(-12)),
          source: 'bing', sourceLabel: 'BING / 每日',
          title: im.title || '每日一图', authorRole: 'creator', author: author.trim(), description: copy,
          tags: [...new Set([...words, '每日', '风景', 'bing'])], tagsCn: ['每日', '风景'],
          width: 1920, height: 1080, ratio: '16:9', tone: toneFrom(words),
          thumbUrl: BING + base + '_640x360.jpg',
          fullUrl: BING + (im.url || base + '_1920x1080.jpg'),
          pageUrl: BING + (im.copyrightlink || '/'),
          license: 'Bing 每日壁纸 / 版权归原作者', date: im.startdate || ''
        });
      }
    } catch (e) { /* one batch failing must not break the other */ }
  }
  const seen = new Set();
  return out.filter(i => !seen.has(i.id) && seen.add(i.id));
}

// ---------- GitHub minimalistic collection ----------
const TREE_VERSION = 2;
let treeCache = { at: 0, version: TREE_VERSION, data: null };

async function githubCollection(cacheDir) {
  const cacheFile = path.join(cacheDir, 'github-tree.json');
  const MAX_AGE = 6 * 60 * 60 * 1000;
  if (treeCache.data && treeCache.version === TREE_VERSION && Date.now() - treeCache.at < MAX_AGE) return treeCache.data;
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (cached.version === TREE_VERSION && Date.now() - cached.at < MAX_AGE && cached.data.length) {
      treeCache = cached; return cached.data;
    }
  } catch (e) { /* no usable cache */ }
  const d = await retry(() => json(`${GH_API}/repos/${GH_OWNER}/${GH_REPO}/git/trees/${GH_BRANCH}?recursive=1`,
    { headers: { Accept: 'application/vnd.github+json' } }));
  if (d.truncated) throw new Error('GitHub tree truncated; refusing partial index');
  const files = (d.tree || []).filter(t =>
    t.type === 'blob' && t.path.startsWith('images/') && /\.(jpe?g|png|webp)$/i.test(t.path));
  const data = files.map(f => {
    const name = path.basename(f.path);
    const words = normalize(name);
    const subject = words.slice(1);
    return {
      id: 'github:' + name, source: 'github', sourceLabel: 'OPEN COLLECTION',
      title: subject.length ? titleCase(subject.join(' ')) : titleCase(name.replace(/\.[^.]+$/, '')),
      author: words[0] ? titleCase(words[0]) : 'Unknown',
      description: `来自开源合集 · ${(f.size / 1024 / 1024).toFixed(2)} MB`,
      tags: [...new Set([...subject, 'minimal', 'collection'])],
      tagsCn: [...new Set(subject.map(w => TAG_CN[w]).filter(Boolean))],
      width: null, height: null, ratio: null, tone: toneFrom(subject),
      thumbUrl: ghThumb(name), fullUrl: GH_RAW + encodeURIComponent(name),
      pageUrl: GH_WEB + encodeURIComponent(name),
      license: '开源合集 / 版权归原作者', date: '', bytes: f.size || 0
    };
  });
  treeCache = { at: Date.now(), version: TREE_VERSION, data };
  if (data.length) { try { fs.writeFileSync(cacheFile, JSON.stringify(treeCache)); } catch (e) { /* ignore */ } }
  return data;
}

// ---------- GitHub curated ANIME directory ----------
// The repo is 3.8 GB, so a recursive tree is refused by the API. We only walk
// the top-level tree, resolve the anime/ sha, then read that single directory.
async function animeGithub(cacheDir) {
  const cacheFile = path.join(cacheDir, 'anime-tree.json');
  const MAX_AGE = 24 * 60 * 60 * 1000;
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (Date.now() - c.at < MAX_AGE && Array.isArray(c.data) && c.data.length) return c.data;
  } catch (e) { /* no usable cache */ }

  const H = { Accept: 'application/vnd.github+json' };
  const errs = [];
  let sha = WALLS_ANIME_SHA;
  try {
    const top = await retry(() => json(`${GH_API}/repos/${WALLS_OWNER}/${WALLS_REPO}/git/trees/${WALLS_BRANCH}`,
      { headers: H, timeout: 15000 }));
    const hit = (top.tree || []).find(x => x.path === WALLS_ANIME_DIR);
    if (hit && hit.sha) sha = hit.sha;
  } catch (e) { errs.push('root:' + e.message); }

  let entries = null;
  try {
    const t = await retry(() => json(`${GH_API}/repos/${WALLS_OWNER}/${WALLS_REPO}/git/trees/${sha}`,
      { headers: H, timeout: 20000 }));
    if (Array.isArray(t.tree)) entries = t.tree;
  } catch (e) { errs.push('tree:' + e.message); }
  if (!entries) {
    try {
      const list = await retry(() => json(`${GH_API}/repos/${WALLS_OWNER}/${WALLS_REPO}/contents/${WALLS_ANIME_DIR}?ref=${WALLS_BRANCH}`,
        { headers: H, timeout: 15000 }), 1);
      // contents API reports type "file", git trees report "blob".
      if (Array.isArray(list)) entries = list.map(x => ({ type: x.type, path: x.name, size: x.size }));
    } catch (e) { errs.push('contents:' + e.message); }
  }
  if (!entries) throw new Error('GitHub anime index unavailable: ' + errs.join(' | '));

  const files = entries.filter(e =>
    (!e.type || e.type === 'blob' || e.type === 'file') && /\.(jpe?g|png|webp)$/i.test(e.path));
  const data = files.map(f => {
    const name = f.path;
    const words = normalize(name);
    const subject = words.slice(1);
    return {
      id: 'anime:' + name, source: 'anime', sourceLabel: 'ANIME / CURATED',
      title: subject.length ? titleCase(subject.join(' ')) : titleCase(name.replace(/\.[^.]+$/, '')),
      author: words[0] ? titleCase(words[0]) : 'dharmx/walls',
      description: `动漫壁纸合集 · ${f.size ? (f.size / 1024 / 1024).toFixed(2) + ' MB' : 'curated'}`,
      tags: [...new Set([...subject, 'anime', '动漫', '二次元', 'wallpaper'])],
      tagsCn: [...new Set(['动漫', '二次元', ...subject.map(w => TAG_CN[w]).filter(Boolean)])],
      width: null, height: null, ratio: null, tone: toneFrom(subject),
      thumbUrl: wallsThumb(name), fullUrl: WALLS_RAW + encodeURIComponent(name),
      pageUrl: WALLS_WEB, license: 'dharmx/walls / 版权归原作者', date: '', bytes: f.size || 0
    };
  });
  if (!data.length) throw new Error('GitHub anime index returned no images');
  try { fs.writeFileSync(cacheFile, JSON.stringify({ at: Date.now(), data })); } catch (e) { /* ignore */ }
  return data;
}

// ---------- nekos.best SFW anime art ----------
async function nekos() {
  const out = [], seen = new Set(), errs = [];
  for (const cat of ['waifu', 'kitsune', 'neko']) {
    try {
      const d = await retry(() => json(`https://nekos.best/api/v2/${cat}?amount=10`, { timeout: 12000 }), 1);
      for (const r of (d.results || [])) {
        const u = String(r.url || '');
        if (!/^https:\/\//.test(u)) continue;
        const id = 'nekos:' + u.split('/').pop();
        if (seen.has(id)) continue;
        seen.add(id);
        const dim = r.dimensions || {};
        out.push({
          id, source: 'nekos', sourceLabel: 'NEKOS / SFW',
          title: `${cat.toUpperCase()} — ${r.artist_name || 'Unknown'}`,
          authorRole: 'creator', author: r.artist_name || 'Unknown', description: 'SFW 动漫插画 · nekos.best',
          tags: [cat, 'anime', '动漫', '二次元', 'sfw'], tagsCn: ['动漫', '二次元'],
          width: dim.width || null, height: dim.height || null,
          ratio: ratioOf(dim.width, dim.height), tone: 'neutral',
          thumbUrl: wsThumb(u.replace(/^https:\/\//, '')),
          fullUrl: u, ext: '.png',
          pageUrl: r.source_url || 'https://nekos.best',
          license: '见原站 / 版权归画师', date: ''
        });
      }
    } catch (e) { errs.push(cat + ':' + e.message); }
  }
  if (!out.length) throw new Error('nekos.best returned no images: ' + errs.join(' | '));
  return out;
}

function commonsText(html) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(html || '').replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/gi, (match, entity) => {
      if (entity[0] !== '#') return entities[entity.toLowerCase()] || match;
      const hex = entity[1].toLowerCase() === 'x';
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : match;
    }).replace(/\s+/g, ' ').trim();
}

function commonsUrl(value, ...hosts) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && hosts.includes(url.host) && !url.username && !url.password;
  } catch { return false; }
}

function commonsItems(payload) {
  if (payload.error) throw new Error(`Wikimedia API: ${payload.error.code || 'unknown'}`);
  const items = [];
  for (const page of payload.query?.pages || []) {
    const image = page.imageinfo?.[0];
    if (!page.pageid || !image || !['image/jpeg', 'image/png'].includes(image.mime)) continue;
    if (!(image.width >= 1920 && image.height >= 1080)) continue;
    if (!commonsUrl(image.url, 'upload.wikimedia.org') || !commonsUrl(image.thumburl, 'upload.wikimedia.org', 'thumb.wikimedia.org') ||
        !commonsUrl(image.descriptionurl, 'commons.wikimedia.org')) continue;
    const meta = image.extmetadata || {};
    const title = page.title.replace(/^File:/i, '').replace(/\.[^.]+$/, '').replace(/_/g, ' ');
    const description = commonsText(meta.ImageDescription?.value).slice(0, 500);
    const words = (`${title} ${description}`.toLowerCase().match(/[a-z]+/g) || []).filter(word => Object.hasOwn(TAG_CN, word));
    items.push({
      id: `commons:${page.pageid}`, source: 'commons', sourceLabel: 'WIKIMEDIA COMMONS', title,
      authorRole: 'creator', author: commonsText(meta.Artist?.value).slice(0, 160) || 'Wikimedia Commons', description,
      tags: [...new Set(words)], tagsCn: [...new Set(words.map(word => TAG_CN[word]))],
      width: image.width, height: image.height, ratio: ratioOf(image.width, image.height), tone: toneFrom(words),
      thumbUrl: image.thumburl, fullUrl: image.url, pageUrl: image.descriptionurl,
      license: commonsText(meta.LicenseShortName?.value) || 'See file page', date: '', bytes: image.size || 0
    });
  }
  return items;
}

function readIndex(cacheDir, file, allowEmpty = false) {
  if (!file) return null;
  try {
    const cached = JSON.parse(fs.readFileSync(path.join(cacheDir, file), 'utf8'));
    return Array.isArray(cached.data) && (allowEmpty || cached.data.length) ? cached : null;
  } catch { return null; }
}

async function commonsCollection(cacheDir, request = json, signal) {
  const cached = readIndex(cacheDir, COMMONS_CACHE);
  if (cached && Date.now() - cached.at < 24 * 60 * 60 * 1000) return cached.data;
  const params = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2', maxlag: '5',
    generator: 'categorymembers', gcmtitle: 'Category:Commons featured widescreen desktop backgrounds',
    gcmtype: 'file', gcmlimit: '40', prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata',
    iiurlwidth: '500', iiextmetadatafilter: 'Artist|LicenseShortName|ImageDescription'
  });
  const fetchIndex = () => request(`${COMMONS}/w/api.php?${params}`, { timeout: 8000, signal });
  const response = await fetchIndex().catch(async error => {
    if (error.code !== 'ECONNRESET') throw error;
    await new Promise(resolve => setTimeout(resolve, 300));
    return fetchIndex();
  });
  const data = commonsItems(response);
  if (!data.length) throw new Error('Wikimedia Commons returned no eligible wallpapers');
  try {
    fs.writeFileSync(path.join(cacheDir, COMMONS_CACHE), JSON.stringify({ at: Date.now(), data }));
  } catch (error) {
    console.warn('[commons] could not save index:', error.code || error.message);
  }
  return data;
}

// ---------- credential-gated overseas providers ----------
async function unsplash(cred, query, _genre, { signal } = {}) {
  if (!cred.unsplash) return [];
  const q = encodeURIComponent(query || 'wallpaper');
  const d = await json(`https://api.unsplash.com/search/photos?query=${q}&per_page=30&orientation=landscape`,
    { signal, headers: { Authorization: `Client-ID ${cred.unsplash}` } });
  return (d.results || []).map(i => ({
    id: 'unsplash:' + i.id, source: 'unsplash', sourceLabel: 'UNSPLASH',
    title: i.alt_description || i.description || 'Untitled', authorRole: 'creator', author: (i.user && i.user.name) || 'Unknown',
    description: i.description || '', tags: (i.tags || []).map(t => t.title || t).slice(0, 8), tagsCn: [],
    width: i.width, height: i.height, ratio: ratioOf(i.width, i.height), tone: null,
    thumbUrl: i.urls.small, fullUrl: i.urls.regular, originalUrl: i.urls.raw || i.urls.full,
    pageUrl: i.links.html, license: 'Unsplash License', date: (i.created_at || '').slice(0, 10)
  }));
}
async function pexels(cred, query, _genre, { signal } = {}) {
  if (!cred.pexels) return [];
  const q = encodeURIComponent(query || 'wallpaper');
  const d = await json(`https://api.pexels.com/v1/search?query=${q}&per_page=30&orientation=landscape`,
    { signal, headers: { Authorization: cred.pexels } });
  return (d.photos || []).map(i => ({
    id: 'pexels:' + i.id, source: 'pexels', sourceLabel: 'PEXELS',
    title: i.alt || `Photograph ${i.id}`, authorRole: 'creator', author: i.photographer || 'Unknown', description: '',
    tags: (i.alt || '').toLowerCase().split(/\s+/).slice(0, 8), tagsCn: [],
    width: i.width, height: i.height, ratio: ratioOf(i.width, i.height), tone: null,
    thumbUrl: i.src.medium, fullUrl: i.src.large2x || i.src.original, originalUrl: i.src.original,
    pageUrl: i.url, license: 'Pexels License', date: ''
  }));
}
const ratings = ['sfw', 'sketchy', 'nsfw'];

function wallhavenAccess(mask, key) {
  const requested = typeof mask === 'string' && /^[01]{3}$/.test(mask) ? mask : '100';
  return { mask: key ? requested : requested.slice(0, 2) + '0', key: key || '' };
}

function wallhavenScope(access) {
  return access.mask + '-' + createHash('sha256').update(access.key || '').digest('hex');
}

function readWallhavenIndex(cacheDir, access) {
  const scope = wallhavenScope(access);
  // The old mask-only files cannot establish which credential supplied their rows or cursor.
  const cached = readIndex(cacheDir, 'wallhaven-index-' + scope + '.json', true);
  if (cached?.version !== WALLHAVEN_CACHE_VERSION || cached.scope !== scope ||
      !cached.data.every(item => item?.source === 'wallhaven' && access.mask[ratings.indexOf(item.purity)] === '1')) return null;
  return cached;
}

function wallhavenRequest(access) {
  return access.key ? { headers: { 'X-API-Key': access.key }, followRedirects: 0 } : {};
}

function transientDetail(error) {
  return error.name === 'TimeoutError' || ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(error.code) ||
    error.status === 408 || (error.status >= 500 && error.status < 600);
}

function wallhavenFields(data, origin) {
  const tags = (Array.isArray(data.tags) ? data.tags : []).flatMap(tag => {
    if (typeof tag === 'string') tag = { name: tag };
    if (typeof tag?.name !== 'string' || !tag.name.trim()) return [];
    return [{ name: tag.name.trim(), id: /^[1-9]\d*$/.test(tag.id) && Number.isSafeInteger(Number(tag.id)) ? Number(tag.id) : null,
      category: String(tag.category || ''), aliases: [tag.alias, ...(Array.isArray(tag.aliases) ? tag.aliases : [])]
        .filter(value => typeof value === 'string').flatMap(value => value.split(',')).map(alias => alias.trim()).filter(Boolean), origin }];
  });
  const colors = (Array.isArray(data.colors) ? data.colors : []).filter(color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)).slice(0, 8);
  const sources = Object.fromEntries(['tags', 'category', 'id', 'purity', 'colors', 'width', 'height', 'title', 'description']
    .map(field => [field, origin]));
  return { tags, category: data.category, colors, origin, sources, id: data.id, purity: data.purity,
    title: typeof data.title === 'string' ? data.title : '', description: typeof data.description === 'string' ? data.description : '',
    width: Number.isSafeInteger(data.dimension_x) && data.dimension_x > 0 ? data.dimension_x : 0,
    height: Number.isSafeInteger(data.dimension_y) && data.dimension_y > 0 ? data.dimension_y : 0 };
}

const wallhavenTagCache = new Map();
async function wallhavenTags(item, access, signal, expectedCategory, withFields = false) {
  const id = /^wallhaven:([a-z0-9]+)$/.exec(item.id)?.[1];
  signal?.throwIfAborted();
  if (!id || item.source !== 'wallhaven') return [];
  const key = wallhavenScope(access) + '/' + id;
  let detail = wallhavenTagCache.get(key);
  if (!detail) {
    const request = () => json('https://wallhaven.cc/api/v1/w/' + id,
      { ...wallhavenRequest(access), signal, timeout: expectedCategory === 'anime' ? 4000 : 2200 });
    const { data } = await request().catch(error => {
      signal?.throwIfAborted();
      if (!expectedCategory || !transientDetail(error)) throw error;
      return request();
    });
    signal?.throwIfAborted();
    if (data?.id !== id || access.mask[ratings.indexOf(data.purity)] !== '1') return withFields ? null : [];
    detail = { ...wallhavenFields(data, 'wallhaven-detail'), scope: wallhavenScope(access),
      fullUrl: /^https:\/\/w\.wallhaven\.cc\/full\//.test(data.path) ? data.path : '',
      thumbUrl: [data.thumbs?.original, data.thumbs?.small].find(url => /^https:\/\/th\.wallhaven\.cc\//.test(url)) || '' };
    if (wallhavenTagCache.size >= 256) wallhavenTagCache.delete(wallhavenTagCache.keys().next().value);
    wallhavenTagCache.set(key, detail);
  }
  if (expectedCategory && (detail.category !== expectedCategory || detail.purity !== item.purity)) return [];
  if (withFields && (item.purity && item.purity !== detail.purity ||
      item.evidence?.category && item.evidence.category !== detail.category)) return null;
  return withFields ? detail : detail.tags;
}

async function recoverWallhavenItem(id, access, signal) {
  const evidence = await wallhavenTags({ id, source: 'wallhaven' }, access, signal, undefined, true);
  if (signal.aborted || !evidence?.fullUrl || evidence.scope !== wallhavenScope(access) ||
      id !== 'wallhaven:' + evidence.id || access.mask[ratings.indexOf(evidence.purity)] !== '1') return null;
  return { id, source: 'wallhaven', sourceLabel: 'WALLHAVEN', purity: evidence.purity, evidence,
    title: evidence.title || 'Wallhaven · ' + evidence.id, description: evidence.description,
    tags: [evidence.category, ...evidence.tags.map(tag => tag.name)].filter(Boolean),
    width: evidence.width, height: evidence.height, ratio: ratioOf(evidence.width, evidence.height),
    fullUrl: evidence.fullUrl, originalUrl: evidence.fullUrl, thumbUrl: evidence.thumbUrl,
    pageUrl: 'https://wallhaven.cc/w/' + evidence.id };
}

function upstreamSize(ratio, resolution) {
  const ratios = selectedBuckets(ratio).map(r => WALLHAVEN_RATIOS[r]);
  const floors = selectedBuckets(resolution).map(tier => resolutionFloors[tier] || 0);
  const floor = floors.length ? Math.min(...floors) : 0;
  return {
    ...(ratios.length && ratios.every(Boolean) ? { ratios: ratios.join(',') } : {}),
    ...(floor ? { atleast: floor + 'x' + floor } : {})
  };
}

async function wallhavenPage({ query = '', page = 1, genre = 'all', animeOnly, recall = false, useQueryGenre = true, ratio, resolution, sort, signal, access = wallhavenAccess() } = {}) {
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('Invalid Wallhaven page');
  genre = normalizeGenre(genre);
  if (access.mask === '000' || resolution === 'unknown' || (animeOnly === false && genre === 'anime')) return { items: [], total: 0, nextPage: null };
  const anime = animeOnly === true || genre === 'anime';
  const photo = !anime && (animeOnly === false || genre === 'people');
  const subjectGenre = genreIds.includes(genre) && genre !== 'all';
  const verifyScene = !recall && anime && isNonPeopleGenre(genre);
  const pagesPerList = verifyScene ? WALLHAVEN_PAGE_SIZE / DETAIL_PAGE_SIZE : 1;
  const listPage = Math.ceil(page / pagesPerList);
  const offset = ((page - 1) % pagesPerList) * DETAIL_PAGE_SIZE;
  const tag = genre === 'people' ? (anime ? 'character' : null) : subjectGenre && genre;
  let categories = '111';
  if (anime) categories = '010';
  else if (genre === 'people') categories = '001';
  else if (photo) categories = subjectGenre ? '100' : '101';
  const params = new URLSearchParams({ categories, purity: access.mask,
    sorting: sort === 'popular' ? 'favorites' : sort === 'newest' || !query ? 'date_added' : 'relevance',
    order: 'desc', page: String(listPage) });
  for (const [key, value] of Object.entries(upstreamSize(ratio, resolution))) params.set(key, value);
  const exactTag = !recall && !photo && !verifyScene && characterQuery(query, anime ? 'anime' : genre)?.wallhavenTag;
  const photoTag = !recall && photo && genre !== 'abstract';
  const terms = [tag && !(exactTag && genre === 'people') && '+' + tag, exactTag ? 'id:' + exactTag.id : query,
    verifyScene && ANIME_PERSON_EXCLUSIONS, verifyScene && (genre === 'animals' ? '-mask -furry -scenery -backpacks -riding -shoe -architecture -building -tram' : '-viewer'),
    verifyScene && genre === 'space' && '-liminal -negative', photoTag && '+photography',
    photo && categories !== '001' && '-anime -manga', photo && PHOTO_EXCLUSIONS].filter(Boolean).join(' ');
  if (terms || query) params.set('q', recall ? query : terms);
  const request = () => json(`https://wallhaven.cc/api/v1/search?${params}`, { timeout: 6000, signal, ...wallhavenRequest(access) });
  // A public list has 24 rows but usually no tags. Keep its order across smaller
  // verified pages so browsing does not skip unchecked rows or burst 24 detail calls.
  const listKey = verifyScene && wallhavenScope(access) + '/' + params;
  const stored = verifyScene && animeListPages.get(listKey);
  const cached = (offset || stored?.retryFirstWindow) && stored;
  signal?.throwIfAborted();
  const response = cached && Date.now() - cached.at < WALLHAVEN_TTL ? cached.response : await request().catch(async error => {
    if (recall || signal?.aborted || error.code !== 'ECONNRESET') throw error;
    await new Promise(resolve => setTimeout(resolve, 300));
    return request();
  });
  if (!Array.isArray(response.data)) throw new Error('Unexpected Wallhaven response');
  const verifyAbstract = !recall && photo && genre === 'abstract';
  if (verifyScene && response !== cached?.response) {
    if (animeListPages.size >= 24) animeListPages.delete(animeListPages.keys().next().value);
    animeListPages.set(listKey, { at: Date.now(), response });
  }
  const rows = verifyScene ? response.data.slice(offset, offset + DETAIL_PAGE_SIZE) : response.data;
  const scope = wallhavenScope(access);
  const candidates = rows.flatMap(image => {
    const thumbnail = [image.thumbs?.original, image.thumbs?.small]
      .find(url => /^https:\/\/th\.wallhaven\.cc\//.test(url || ''));
    if (access.mask[ratings.indexOf(image.purity)] !== '1' || !/^[a-z0-9]+$/.test(image.id || '') ||
        !/^https:\/\/w\.wallhaven\.cc\/full\//.test(image.path || '') ||
        !thumbnail ||
        !(image.dimension_x > 0 && image.dimension_y > 0)) return [];
    if (categories === '100' && image.category !== 'general') return [];
    if (categories === '010' && image.category !== 'anime') return [];
    if (categories === '001' && image.category !== 'people') return [];
    if (categories === '101' && !['general', 'people'].includes(image.category)) return [];
    const imageRatio = ratioOf(image.dimension_x, image.dimension_y);
    if (!matchesBucket(resolution, resolutionTier({ width: image.dimension_x, height: image.dimension_y })) ||
        !matchesBucket(ratio, imageRatio)) return [];
    const tags = [...new Set([image.category, exactTag?.name, ...(image.tags || []).map(tag => typeof tag === 'string' ? tag : tag?.name)].filter(Boolean))];
    const labels = { anime: '动漫', people: '人物' };
    const categoryGenres = Object.hasOwn(labels, image.category) ? [image.category] : [];
    const inferGenre = !recall && useQueryGenre && subjectGenre && !verifyAbstract && !verifyScene;
    const label = (typeof image.title === 'string' && image.title.trim()) ||
      tags.filter(tag => tag !== image.category).slice(0, 3).join(' / ');
    const item = {
      evidence: { ...wallhavenFields(image, 'wallhaven-list'), scope }, authorRole: 'uploader',
      id: 'wallhaven:' + image.id, purity: image.purity, source: 'wallhaven', sourceLabel: 'WALLHAVEN',
      title: exactTag ? `${exactTag.name} · ${image.id}` : label || `Wallhaven · ${image.id}`,
      author: image.uploader?.username || 'Wallhaven community', description: typeof image.description === 'string' ? image.description : '',
      tags, tagsCn: tags.map(tag => labels[tag] || TAG_CN[tag]).filter(Boolean),
      genres: [...new Set([...categoryGenres, ...(inferGenre ? [genre] : []), ...(exactTag ? ['people'] : [])])],
      ...(photoTag ? { medium: 'photo' } : {}),
      stats: Object.fromEntries(['favorites', 'views'].filter(key => Number.isFinite(image[key]) && image[key] >= 0)
        .map(key => [key, image[key]])),
      width: image.dimension_x, height: image.dimension_y, ratio: imageRatio,
      tone: toneFrom(tags, null), thumbUrl: thumbnail, fullUrl: image.path,
      pageUrl: `https://wallhaven.cc/w/${image.id}`, license: 'Wallhaven / see source', date: image.created_at || ''
    };
    return [item];
  });
  const eligible = item => matchesAnimeStyle(item, anime ? true : photo ? false : undefined, genre)
    && (!verifyScene || matchesGenre(item, genre));
  let items = recall ? candidates : candidates.filter(eligible);
  if (verifyScene || (verifyAbstract && !items.length)) {
    const missing = candidates.filter(item => {
      if (verifyScene) {
        const evidence = { tags: item.tags };
        return !matchesGenre(evidence, genre) && !matchesGenre(evidence, 'people');
      }
      return item.tags.length === 1 && !item.description && item.title === 'Wallhaven · ' + item.id.slice('wallhaven:'.length);
    });
    const sample = new Set(verifyScene ? missing : missing.slice(0, 3));
    let retryCode;
    const verified = await Promise.all(candidates.map(async item => {
      if (!sample.has(item)) return item;
      try {
        const tags = await wallhavenTags(item, access, signal, verifyScene ? 'anime' : 'general');
        if (tags.length) {
          const names = tags.map(tag => tag.name);
          if (verifyScene && !matchesGenre({ tags: ['anime', ...names] }, genre)) return null;
          const title = item.title === 'Wallhaven · ' + item.id.slice('wallhaven:'.length)
            ? names.slice(0, 3).join(' / ') : item.title;
          return { ...item, title, tags: [...item.tags, ...names], evidence: { ...item.evidence, tags: [...item.evidence.tags, ...tags] } };
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error.status === 404 || error.status === 410) return null;
        if (!transientDetail(error)) throw error;
        retryCode = error.name === 'TimeoutError' || error.code === 'ETIMEDOUT' ? 'TIMEOUT' : 'DETAIL_UNAVAILABLE';
      }
      return null; // A failed or reclassified detail cannot supply subject evidence.
    }));
    signal?.throwIfAborted();
    const entry = verifyScene && animeListPages.get(listKey);
    if (!offset && entry?.response === response) entry.retryFirstWindow = Boolean(retryCode);
    if (retryCode) {
      return { status: 'retryable', code: retryCode, items: [], nextPage: page, total: Number(response.meta?.total) || 0 };
    }
    items = verified.filter(item => item && eligible(item));
  }
  const moreOnList = verifyScene && offset + DETAIL_PAGE_SIZE < response.data.length;
  const nextList = response.data.length && listPage < Number(response.meta?.last_page);
  return { items, total: Number(response.meta?.total) || 0,
    nextPage: moreOnList ? page + 1 : nextList ? listPage * pagesPerList + 1 : null };
}

async function wallhavenLatest(cacheDir, access, isCurrent) {
  const cached = readWallhavenIndex(cacheDir, access);
  if (cached?.version === WALLHAVEN_CACHE_VERSION && Date.now() - cached.at < WALLHAVEN_TTL) {
    return { ...cached, items: cached.data, indexedAt: cached.at };
  }
  const pages = await Promise.allSettled([1, 2, 3].map(page => wallhavenPage({ page, access, animeOnly: false })));
  const first = pages[0];
  if (first.status === 'rejected') throw first.reason;
  const items = new Map();
  const result = { total: first.value.total, nextPage: 1, indexedAt: Date.now() };
  for (const page of pages) {
    if (page.status === 'rejected' || !result.nextPage) break;
    for (const item of page.value.items) items.set(item.id, item);
    result.nextPage = page.value.nextPage;
  }
  if (!items.size && first.value.total && !result.nextPage) throw new Error('Wallhaven returned no eligible wallpapers');
  for (const item of cached?.data || []) if (!items.has(item.id)) items.set(item.id, item);
  if (result.nextPage === 4 && cached?.nextPage > 4 && result.indexedAt - cached.at < 24 * 60 * 60 * 1000) {
    result.nextPage = cached.nextPage;
  }
  result.items = [...items.values()].slice(0, WALLHAVEN_CACHE_LIMIT);
  saveWallhavenIndex(cacheDir, result.items, result, access, isCurrent);
  return result;
}

function saveWallhavenIndex(cacheDir, items, status, access = wallhavenAccess(), isCurrent) {
  if ((isCurrent && !isCurrent()) || items.length > WALLHAVEN_CACHE_LIMIT) return;
  const scope = wallhavenScope(access);
  const file = path.join(cacheDir, 'wallhaven-index-' + scope + '.json');
  try {
    fs.writeFileSync(file + '.tmp', JSON.stringify({
      version: WALLHAVEN_CACHE_VERSION, scope, at: status.indexedAt, data: items, total: status.total, nextPage: status.nextPage
    }));
    fs.renameSync(file + '.tmp', file);
  } catch (error) {
    console.warn('[wallhaven] could not save index:', error.code || error.message);
  }
}

// ---------- local folders ----------
function localFolders(folders) {
  const out = [];
  for (const folder of folders || []) {
    try {
      for (const e of fs.readdirSync(folder, { withFileTypes: true })) {
        if (!e.isFile() || !/\.(jpe?g|png|bmp|webp)$/i.test(e.name)) continue;
        const abs = path.join(folder, e.name);
        const words = normalize(e.name);
        const url = 'wsp://local/' + encodeURIComponent(abs);
        out.push({
          id: 'local:' + abs.toLowerCase(), source: 'local', sourceLabel: 'LOCAL',
          title: titleCase(words.join(' ')) || e.name, author: '本机', description: abs,
          tags: words, tagsCn: words.map(w => TAG_CN[w]).filter(Boolean),
          width: null, height: null, ratio: null, tone: toneFrom(words),
          thumbUrl: url, fullUrl: url, localPath: abs,
          pageUrl: '', license: '本地文件', date: ''
        });
      }
    } catch (e) { /* folder vanished */ }
  }
  return out;
}

// ---------- orchestration ----------
const SOURCES = [
  { id: 'bing', load: () => bingCn() },
  { id: 'wallhaven', paged: true, load: ({ cacheDir, access, isCurrent }) => wallhavenLatest(cacheDir, access, isCurrent),
    search: (_credentials, query, genre, filters) => wallhavenPage({ ...filters, query, genre }) },
  { id: 'github', cache: 'github-tree.json', load: ({ cacheDir }) => githubCollection(cacheDir) },
  { id: 'anime', cache: 'anime-tree.json', load: ({ cacheDir }) => animeGithub(cacheDir) },
  { id: 'nekos', load: () => nekos() },
  { id: 'commons', cache: COMMONS_CACHE, load: ({ cacheDir }) => commonsCollection(cacheDir) },
  { id: 'unsplash', needsKey: true, search: unsplash, load: ({ credentials }) => unsplash(credentials) },
  { id: 'pexels', needsKey: true, search: pexels, load: ({ credentials }) => pexels(credentials) },
  { id: 'local', local: true, load: ({ folders }) => localFolders(folders) }
];

function catalog(rows) {
  return { items: rows.flatMap(row => row.items), sources: rows.map(row => row.status) };
}

function sourceRow(source, items, options = {}) {
  return { items, status: { id: source.id, searchable: Boolean(source.search), configured: true,
    ok: true, count: items.length, error: null, ...options } };
}

function pageStatus(source, batch) {
  return source.paged ? { nextPage: batch?.nextPage || null, total: batch?.total || 0,
    indexedAt: batch?.indexedAt || batch?.at || 0 } : {};
}

async function loadAll({ cacheDir, credentials = {}, folders, onWallhaven, access = wallhavenAccess(), onlyWallhaven = false, isCurrent }) {
  const sources = onlyWallhaven ? SOURCES.filter(source => source.id === 'wallhaven') : SOURCES;
  const rows = sources.map(async source => {
    if ((source.paged && access.mask === '000') || (source.needsKey && !credentials[source.id])) return sourceRow(source, [], { configured: false });
    try {
      const batch = await source.load({ cacheDir, credentials, folders, access, isCurrent });
      const items = source.paged ? batch.items : batch;
      if (!items.length && !source.local && !source.paged) throw new Error('no images returned');
      return sourceRow(source, items, pageStatus(source, batch));
    } catch (error) {
      const cached = source.paged ? readWallhavenIndex(cacheDir, access) : readIndex(cacheDir, source.cache);
      const items = cached?.data || [];
      return sourceRow(source, items, { ...pageStatus(source, cached), ok: false,
        stale: items.length > 0, code: error.code, retryAt: error.retryAt, error: String(error.message || error) });
    }
  });
  if (onWallhaven) {
    const index = sources.findIndex(source => source.id === 'wallhaven');
    rows[index] = rows[index].then(row => { onWallhaven(row); return row; });
  }
  return catalog(await Promise.all(rows));
}

function loadCached(cacheDir, credentials = {}, folders, access = wallhavenAccess(), onlyWallhaven = false) {
  const sources = onlyWallhaven ? SOURCES.filter(source => source.id === 'wallhaven') : SOURCES;
  return catalog(sources.map(source => {
    if (source.paged && access.mask === '000') return sourceRow(source, [], { configured: false });
    const cached = source.paged ? readWallhavenIndex(cacheDir, access) : readIndex(cacheDir, source.cache);
    return sourceRow(source, source.local ? localFolders(folders) : cached?.data || [],
      { ...pageStatus(source, cached), configured: !source.needsKey || Boolean(credentials[source.id]), loading: !source.local });
  }));
}

async function searchOnline(credentials, query, selectedSource = 'all', genre = 'all', filters = {}, { sources: catalog = SOURCES, timeoutMs = 12000, clock } = {}) {
  if (typeof query !== 'string' || !query.trim()) return { items: [], failed: [], issues: [], status: 'empty' };
  const term = query.trim().slice(0, 120);
  genre = normalizeGenre(genre);
  const sources = catalog.filter(source => source.search && (!source.needsKey || credentials[source.id]) &&
    (selectedSource === 'all' || selectedSource === source.id));
  const limit = deadline(timeoutMs, filters.budgetSignal || filters.signal, clock);
  let results;
  try {
    filters.signal?.throwIfAborted();
    results = await Promise.allSettled(sources.map(async source => {
      try {
        limit.signal.throwIfAborted();
        const pending = Promise.resolve().then(() => source.search(credentials, term, genre, { ...filters, signal: limit.signal }));
        return await within(pending, limit.signal);
      } catch (error) {
        // The overall deadline can expire before Wallhaven returns its first page receipt.
        const searchTimedOut = limit.signal.aborted && error === limit.signal.reason && error.name === 'TimeoutError';
        if (source.id === 'wallhaven' && searchTimedOut) {
          return { status: 'retryable', code: 'TIMEOUT', items: [], nextPage: 1 };
        }
        throw error;
      }
    }));
    filters?.signal?.throwIfAborted();
  } finally { limit.close(); }
  const issues = results.flatMap((result, index) => {
    if (result.status === 'fulfilled' && result.value.status !== 'retryable') return [];
    const error = result.status === 'rejected' ? result.reason : result.value;
    return [{ channel: sources[index].id, code: error?.name === 'TimeoutError' ? 'TIMEOUT' : error?.code || 'FAILED',
      retryAt: error?.retryAt, ...(result.value?.status === 'retryable' ? { retryable: true } : {}) }];
  });
  const items = results.flatMap(result => result.status === 'fulfilled' ? result.value.items || result.value : [])
    .filter(item => matchesAnimeStyle(item, filters.animeOnly, genre) && matchesGenre(item, genre));
  const paged = results[sources.findIndex(source => source.paged)]?.value;
  return {
    items, issues, total: sources.length, status: searchStatus(items, issues, sources.length),
    wallhavenNextPage: paged?.nextPage || null,
    failed: issues.map(issue => issue.channel)
  };
}

// Exported so the anime index can be warmed once, serially, into the local
// cache; concurrent cold requests are what trip the TLS reset.
module.exports = { upstreamSize, loadAll, loadCached, searchOnline, ratioOf, TAG_CN, animeGithub, commonsCollection,
  wallhavenPage, wallhavenTags, recoverWallhavenItem, wallhavenAccess, wallhavenScope, wallhavenRequest, wallhavenFields, saveWallhavenIndex, wallhavenGenres: genreIds };
