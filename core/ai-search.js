'use strict';
// Zero-dependency AI smart global wallpaper search.
// Stage 1: Understand natural-language intent via OpenAI-compatible or Gemini API.
// Stage 2: Query global web image engines (Serper / Brave / Bing Web / Openverse /
//          Wikimedia Commons) + built-in providers concurrently.
// Stage 3: Filter watermarks/tiny images, deduplicate, and rank for desktop framing.

const crypto = require('node:crypto');
const { get, json, sourceCooldown, deadline, within, searchStatus } = require('./fetch');
const { characterQuery, matchesCharacter, matchesAnimeStyle, matchesGenre, genreIds, isNonPeopleGenre, normalizeGenre, normalize } = require('../renderer/search');
const { wallhavenAccess, wallhavenRequest } = require('./providers');

const BLOCKED_HOSTS = [
  'shutterstock.com', 'gettyimages.com', 'istockphoto.com', 'alamy.com',
  'depositphotos.com', 'dreamstime.com', '123rf.com', 'vecteezy.com',
  'stock.adobe.com', 'vcg.com', 'nipic.com', '58pic.com', 'ibaotu.com',
  'veer.com', 'quanjing.com', 'hellorf.com', 'tukuppt.com', 'pinterest.com',
  'pinimg.com', 'freepik.com', 'pikbest.com', 'lovepik.com', 'pngtree.com', 'cdn.donmai.us'
];

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function ratioOf(w, h) {
  if (!w || !h) return null;
  const r = w / h;
  return r >= 2 ? 'ultrawide' : r >= 1.68 ? '16:9' : r >= 1.54 ? '16:10' : r >= 1.2 ? '4:3' : r >= .9 ? '1:1' : 'portrait';
}

function isSafeHttpsUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    if (BLOCKED_HOSTS.some(b => host === b || host.endsWith('.' + b))) return false;
    return true;
  } catch {
    return false;
  }
}

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[\uE000-\uF8FF]/g, '');
}

function extractJsonObject(text) {
  const cleaned = String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try { return JSON.parse(cleaned); } catch { /* scan braces */ }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(cleaned.slice(start, end + 1));
  }
  throw new Error('AI response did not contain valid JSON');
}

async function httpJson(url, options = {}, fetchFn = null) {
  if (typeof fetchFn === 'function') {
    const signal = AbortSignal.timeout(options.timeout || 15000);
    const res = await fetchFn(url, {
      method: options.method || 'GET',
      headers: Object.assign({ Accept: 'application/json' }, options.headers || {}),
      body: options.body,
      ...(options.followRedirects === 0 ? { redirect: 'error' } : {}),
      signal,
      bypassCustomProtocolHandlers: true
    });
    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 200);
      try {
        const parsed = JSON.parse(text);
        detail = parsed?.error?.message || parsed?.message || detail;
      } catch { /* raw text */ }
      throw new Error(`HTTP ${res.status}: ${detail}`);
    }
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  }
  return json(url, options);
}

async function httpText(url, options = {}, fetchFn = null) {
  if (typeof fetchFn === 'function') {
    const signal = AbortSignal.timeout(options.timeout || 9000);
    const res = await fetchFn(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
      signal,
      bypassCustomProtocolHandlers: true
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  }
  const r = await get(url, options);
  if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
  return r.body.toString('utf8');
}

function buildOpenAiEndpoint(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return 'https://api.openai.com/v1/chat/completions';
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/v\d+$/i.test(clean)) return clean + '/chat/completions';
  return clean + '/v1/chat/completions';
}

function buildGeminiEndpoint(baseUrl, model) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '') || 'https://generativelanguage.googleapis.com';
  const m = String(model || '').trim() || 'gemini-2.5-flash';
  if (/:generateContent$/i.test(clean)) return clean;
  const prefix = /\/v1beta$/i.test(clean) ? clean : clean + '/v1beta';
  return `${prefix}/models/${encodeURIComponent(m)}:generateContent`;
}

async function callLLM({ credentials, systemPrompt, userPrompt, maxTokens = 450, jsonMode = true, fetchFn = null }) {
  const provider = credentials?.aiProvider === 'gemini' ? 'gemini' : 'openai';
  const apiKey = String(credentials?.aiApiKey || '').trim();
  if (!apiKey) throw new Error('AI API Key is not configured');

  if (provider === 'gemini') {
    const model = String(credentials?.aiModel || '').trim() || 'gemini-2.5-flash';
    const url = buildGeminiEndpoint(credentials?.aiBaseUrl, model);
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: maxTokens,
        ...(jsonMode ? { responseMimeType: 'application/json' } : {})
      }
    };
    const data = await httpJson(url, {
      method: 'POST',
      timeout: 18000,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(body)
    }, fetchFn);
    const text = (data?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
    if (!text) throw new Error('Empty response from Gemini');
    return { text, provider, model };
  }

  const model = String(credentials?.aiModel || '').trim() || 'gpt-4o-mini';
  const url = buildOpenAiEndpoint(credentials?.aiBaseUrl);
  const body = {
    model,
    temperature: 0.3,
    max_tokens: maxTokens,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };
  const data = await httpJson(url, {
    method: 'POST',
    timeout: 18000,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  }, fetchFn);
  const text = String(data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('Empty response from OpenAI-compatible API');
  return { text, provider, model };
}

async function testConnection(credentials, fetchFn = null) {
  const started = Date.now();
  try {
    const res = await callLLM({
      credentials,
      systemPrompt: 'Reply with OK only.',
      userPrompt: 'ping',
      maxTokens: 16,
      jsonMode: false,
      fetchFn
    });
    return {
      ok: true,
      provider: res.provider,
      model: res.model,
      latencyMs: Date.now() - started,
      reply: res.text.slice(0, 40)
    };
  } catch (error) {
    return {
      ok: false,
      provider: credentials?.aiProvider === 'gemini' ? 'gemini' : 'openai',
      model: String(credentials?.aiModel || '').trim(),
      latencyMs: Date.now() - started,
      error: String(error.message || error)
    };
  }
}

const CN_EN_LEXICON = [
  ['赛博朋克', 'cyberpunk'], ['二次元', 'anime'], ['吉卜力', 'ghibli'], ['新海诚', 'makoto shinkai'],
  ['水墨画', 'chinese ink painting'], ['水彩', 'watercolor'], ['油画', 'oil painting'], ['插画', 'illustration'],
  ['极简', 'minimalist'], ['抽象', 'abstract'], ['古风', 'ancient chinese'], ['国风', 'chinese style'],
  ['科幻', 'sci-fi'], ['机甲', 'mecha'], ['蒸汽波', 'vaporwave'], ['复古', 'retro vintage'],
  ['暗黑', 'dark'], ['霓虹', 'neon'], ['像素', 'pixel art'], ['治愈', 'cozy peaceful'],
  ['小猫', 'kitten cat'], ['猫咪', 'cat'], ['布偶猫', 'ragdoll cat'], ['橘猫', 'orange cat'], ['黑猫', 'black cat'], ['猫', 'cat'],
  ['柴犬', 'shiba inu dog'], ['柯基', 'corgi dog'], ['金毛', 'golden retriever'], ['小狗', 'puppy dog'], ['狗', 'dog'],
  ['狐狸', 'fox'], ['雪狐', 'arctic fox'], ['白狼', 'white wolf'], ['狼', 'wolf'], ['老虎', 'tiger'], ['狮子', 'lion'],
  ['熊猫', 'panda'], ['鲸鱼', 'whale'], ['海豚', 'dolphin'], ['水母', 'jellyfish'], ['猫头鹰', 'owl'],
  ['老鹰', 'eagle'], ['蝴蝶', 'butterfly'], ['兔子', 'rabbit'], ['鹿', 'deer'], ['鸟', 'bird'], ['动物', 'animal wildlife'],
  ['樱花', 'sakura cherry blossom'], ['桃花', 'peach blossom'], ['向日葵', 'sunflower'], ['玫瑰', 'rose'], ['花海', 'flower field'], ['花', 'flower'],
  ['雪山', 'snow mountain'], ['富士山', 'mount fuji'], ['山脉', 'mountain'], ['森林', 'forest'], ['竹林', 'bamboo forest'],
  ['大海', 'ocean sea'], ['海边', 'coast beach'], ['海浪', 'ocean wave'], ['海', 'ocean'],
  ['日落', 'sunset'], ['夕阳', 'sunset'], ['晚霞', 'sunset sky'], ['日出', 'sunrise'], ['云海', 'sea of clouds'], ['云', 'clouds'],
  ['星空', 'starry night sky'], ['银河', 'milky way galaxy'], ['星云', 'nebula'], ['极光', 'aurora'], ['月亮', 'moon'], ['宇宙', 'space galaxy'], ['太空', 'outer space'],
  ['雨夜', 'rainy night'], ['下雨', 'rain'], ['下雪', 'snow'], ['雪景', 'winter snow'], ['冬天', 'winter'], ['秋天', 'autumn'], ['枫叶', 'autumn maple'], ['夏天', 'summer'], ['春天', 'spring'],
  ['东京', 'tokyo'], ['京都', 'kyoto'], ['上海', 'shanghai'], ['香港', 'hong kong'], ['纽约', 'new york'], ['巴黎', 'paris'],
  ['城市', 'cityscape'], ['夜景', 'night city'], ['街道', 'street'], ['建筑', 'architecture'], ['城堡', 'castle'], ['桥梁', 'bridge'],
  ['风景', 'landscape scenery'], ['自然', 'nature'], ['沙漠', 'desert'], ['瀑布', 'waterfall'], ['湖泊', 'lake'],
  ['跑车', 'sports car'], ['汽车', 'car'], ['摩托', 'motorcycle'], ['飞机', 'aircraft'], ['火车', 'train'], ['电车', 'train'],
  ['动漫', 'anime'], ['少女', 'girl'], ['美女', 'portrait woman'], ['明星', 'celebrity portrait'], ['人物', 'portrait']
];

const GENRE_HINTS = {
  anime: { en: 'anime', zh: '动漫' },
  people: { en: 'portrait', zh: '人像' },
  landscape: { en: 'landscape scenery', zh: '风景' },
  animals: { en: 'animal', zh: '动物' },
  architecture: { en: 'architecture cityscape', zh: '建筑' },
  space: { en: 'space astronomy', zh: '太空' },
  abstract: { en: 'abstract minimal', zh: '抽象极简' }
};

function hasCjk(text) {
  return /[\u4e00-\u9fff\u3040-\u30ff]/.test(String(text || ''));
}

function translateZhToEn(raw) {
  let text = String(raw || '').trim();
  const translated = [];
  for (const [cn, en] of CN_EN_LEXICON) {
    if (text.includes(cn)) {
      translated.push(en);
      text = text.split(cn).join(' ');
    }
  }
  // Keep untranslated names in the outbound query, including names next to a known style.
  if (text.trim()) translated.push(text.trim());
  return [...new Set(translated.join(' ').split(/\s+/).filter(Boolean))].join(' ');
}

// Apply punctuation tolerance only inside known media phrases. Names such as
// Jean-Luc and subjects such as Art Deco retain their original spelling.
const querySeparator = String.raw`[\s\p{P}\p{S}]+`;
const mediaPhrases = [
  `digital${querySeparator}(?:art(?:works?)?|paintings?|illustrations?)`,
  `(?:game|concept|fan)(?:${querySeparator})?art`,
  `3d${querySeparator}(?:render(?:ing|ed)?s?|models?|art)`,
  `computer${querySeparator}generated${querySeparator}imagery`,
  `(?:anime|manga)(?:${querySeparator}art)?`,
  'illustrations?|paintings?|artworks?|drawings?|cartoons?|wlop|cgi|3d(?:cg)?|cg|render(?:ing|ed)?s?|waifu|chibi'
].join('|');
const stylePrefix = `(?:in${querySeparator}(?:(?:an?|the)${querySeparator})?)?(?:style${querySeparator}of${querySeparator})?`;
const mediaExpression = new RegExp(
  `(?<![a-z0-9])${stylePrefix}(?:character${querySeparator})?(?:${mediaPhrases})` +
  `(?:${querySeparator}(?:styles?|styled))?(?![a-z0-9])`, 'giu');

// These modifiers can refine a subject but cannot supply one on their own.
const resolutionModifiers = /\b(?:\d{2,5}\s*[x×]\s*\d{2,5}(?:\s*(?:px|pixels?))?|\d+(?:\.\d+)?\s*k|\d{3,5}\s*[pi]|(?:full|quad|ultra|super)\s*hd|uwqhd|wqhd|[ufq]?hd|sd|hq|hdr(?:10)?)\b/gi;
const qualityModifiers = /\b(?:(?:(?:ultra|full)\s+)?(?:high|hi)\s+(?:quality|def(?:inition)?|res(?:olution)?)|resolution)\b|(?:超高|高|超)清|高(?:分辨率|解析度|[画畫][质質]|[质質]量)/gi;
const wallpaperModifiers = /\b(?:(?:(?:desktop|mobile|phone|vertical|horizontal|ultrawide|widescreen)\s+)*(?:wallpapers?|backgrounds?)(?:\s+for\s+(?:desktop|mobile|phones?))?|characters?|styles?|styled)\b|(?:桌面|手[机機]|[电電][脑腦])?(?:壁[纸紙]|背景[图圖]?)|角色/gi;

// Strip conflicting media before adding genre and resolution hints. The same
// check at dispatch covers planner expansions and timeout fallbacks.
function searchQuery(value, animeOnly, genre) {
  const text = String(value ?? '').trim();
  if (animeOnly && isNonPeopleGenre(genre) &&
      (matchesGenre({ title: text, medium: 'anime' }, 'people') || characterQuery(text)?.wallhavenTag)) return '';
  if (!text || animeOnly !== false) return text;
  const cleaned = text.normalize('NFKC')
    .replace(mediaExpression, ' ')
    .replace(/(?:(?:游戏|遊戲|角色)?(?:插[画畫]|原[画畫])|(?:数字|數字|数码|數碼)(?:艺术|藝術|[绘繪][画畫])|[动動]漫|[动動][画畫]|漫[画畫]|二次元|厚[涂塗]|手[绘繪]|板[绘繪]|(?:三[维維]|虚拟|虛擬)?渲染|アニメ|イラスト|レンダリング)(?:画风|畫風|风格|風格|風)?/gu, ' ')
    .replace(/[_-]*\s+[_-]*/g, ' ').trim();
  const subject = cleaned.replace(/[_-]/g, ' ').replace(resolutionModifiers, ' ')
    .replace(qualityModifiers, ' ').replace(wallpaperModifiers, ' ');
  return /[\p{L}\p{N}]/u.test(subject) ? cleaned : '';
}

function fallbackPlan(prompt, context = {}) {
  const clean = searchQuery(prompt, context.animeOnly, context.genre);
  const ratio = context.ratio && context.ratio !== 'any' ? context.ratio : 'any';
  const genre = normalizeGenre(context.genre || 'all');
  const anime = context.animeOnly === true || (context.animeOnly == null && genre === 'anime');
  const hint = genre === 'people' && anime ? { en: 'character', zh: '角色' } : GENRE_HINTS[genre];
  const style = anime ? { en: 'anime illustration', zh: '动漫插画' }
    : context.animeOnly === false ? { en: 'photography', zh: '实拍摄影' } : null;
  const ratioHint = ratio === '16:10' ? '16:10' : ratio === 'ultrawide' ? 'ultrawide' : ratio === 'portrait' ? 'vertical' : '4k';
  const subject = anime && !isNonPeopleGenre(genre) && characterQuery(clean, 'anime');
  const enBase = subject?.wallhavenTag ? subject.name : hasCjk(clean) ? translateZhToEn(clean) : clean;
  const expand = (base, ...words) => [base, ...words.filter(w => w && !base.toLowerCase().includes(w))].join(' ').trim();
  const sceneHint = anime && isNonPeopleGenre(genre) ? hint : null;
  const webQueries = [expand(enBase, hint?.en, style?.en) + ' ' + ratioHint + ' wallpaper',
    expand(enBase, sceneHint?.en, style?.en) + ' wallpaper 4k'];
  const zhQueries = [expand(clean, hint?.zh, style?.zh) + ' 4K 高清壁纸', expand(clean, sceneHint?.zh, style?.zh) + ' 4K 壁纸'];
  const wallhavenQueries = enBase ? [enBase] : [];

  return {
    summary: clean,
    webQueries: clean ? [...new Set(webQueries)].slice(0, 2) : [],
    zhQueries: clean ? zhQueries.slice(0, 2) : [],
    wallhavenQueries,
    tags: [...new Set([...(enBase ? enBase.toLowerCase().split(/\s+/) : []), ...clean.split(/[\s,，、/]+/)])].filter(Boolean).slice(0, 6),
    genre,
    tone: context.tone || 'any',
    ratio
  };
}

function modelSearchQueries(parsed, fallback, animeOnly) {
  const fields = ['webQueries', 'zhQueries', 'wallhavenQueries'];
  const selected = {};
  for (const field of fields) {
    if (!Array.isArray(parsed[field])) continue;
    const proposed = parsed[field].map(q => String(q || '').trim()).filter(Boolean);
    if (!proposed.length) continue;
    const cleaned = proposed.map(q => searchQuery(q, animeOnly, fallback.genre));
    const compatible = proposed.filter((q, i) => q === cleaned[i]);
    selected[field] = compatible.slice(0, 2);
    // An off-style expansion with a subject can use the original subject's
    // photo plan. A medium-only expansion leaves this channel empty.
    if (!compatible.length && (cleaned.some(Boolean) || (animeOnly && isNonPeopleGenre(fallback.genre)))) {
      selected[field] = fallback[field];
    }
  }
  const supplied = Object.values(selected);
  const mediaOnly = supplied.length > 0 && supplied.every(list => !list.length);
  for (const field of fields) selected[field] ??= mediaOnly ? [] : fallback[field];
  return selected;
}

async function planIntent(prompt, credentials, context = {}, fetchFn = null) {
  context = { ...context, genre: normalizeGenre(context.genre || 'all') };
  const fb = fallbackPlan(prompt, context);
  const hasKey = Boolean(String(credentials?.aiApiKey || '').trim());
  if (!hasKey || !fb.summary) {
    return { plan: fb, aiUsed: false, aiError: null };
  }
  const screenRatio = context.displayRatio || '16:9';
  const systemPrompt = [
    'You are a wallpaper search query planner for a Windows desktop wallpaper app.',
    'Convert the user request (any language) into high-recall bilingual search queries for clean, watermark-free HD/4K desktop wallpapers.',
    'Return ONLY a compact JSON object with these fields:',
    '- summary: short summary in the user language (max 24 chars)',
    '- webQueries: array of 2 concise English image-search queries ending with "wallpaper 4k" (or "vertical wallpaper" if portrait)',
    '- zhQueries: array of 1-2 concise Chinese wallpaper queries ending with "4K壁纸" (great for anime, games, movies, and Chinese scenes)',
    '- wallhavenQueries: array of 2 short English tag queries (1-3 words each, broad + specific, no punctuation) suitable for Wallhaven',
    ...(context.animeOnly && isNonPeopleGenre(context.genre) ? [
      'Keep the selected subject central in every query. Exclude human characters, animal-eared people and their companion animals.'
    ] : []),
    '- tags: array of 3-6 concise lowercase English keywords',
    '- character and series: only for a named character from a specific work, copy both names verbatim from the user query; otherwise return empty strings',
    '- genre: one of ' + JSON.stringify(genreIds),
    '- tone: one of ["any","warm","cool","green","mono","neutral"]',
    '- ratio: one of ["any","16:9","16:10","4:3","1:1","ultrawide","portrait"] (use "any" unless the user explicitly specifies an orientation/ratio)'
  ].join('\n');

  const userPrompt = `User query: ${fb.summary}\nSelected subject: ${context.genre}\nMedium: ${context.animeOnly ? 'anime / game illustration' : 'real photography; use photographic queries and exclude illustration and CGI'}\nCurrent screen ratio: ${screenRatio}\nActive ratio filter: ${context.ratio || 'any'}`;
  try {
    const res = await callLLM({ credentials, systemPrompt, userPrompt, maxTokens: 380, jsonMode: true, fetchFn });
    const parsed = extractJsonObject(res.text);
    const validTones = ['any', 'warm', 'cool', 'green', 'mono', 'neutral'];
    const validRatios = ['any', '16:9', '16:10', '4:3', '1:1', 'ultrawide', 'portrait'];
    const character = normalize(parsed.character), series = normalize(parsed.series);
    const original = normalize(prompt);
    const plan = {
      ...(!isNonPeopleGenre(context.genre) && character && series && character !== series && original.includes(character) && original.includes(series)
        ? { characterIntent: { name: character, series, aliases: [series] } } : {}),
      summary: String(parsed.summary || prompt).trim().slice(0, 40),
      ...modelSearchQueries(parsed, fb, context.animeOnly),
      tags: (Array.isArray(parsed.tags) ? parsed.tags : []).map(t => String(t || '').trim().toLowerCase()).filter(Boolean).slice(0, 8),
      genre: context.genre !== 'all' ? context.genre : genreIds.includes(parsed.genre) ? parsed.genre : 'all',
      tone: validTones.includes(parsed.tone) ? parsed.tone : (context.tone || 'any'),
      ratio: context.ratio && context.ratio !== 'any'
        ? context.ratio
        : (validRatios.includes(parsed.ratio) ? parsed.ratio : 'any')
    };
    return { plan, aiUsed: true, aiError: null, model: res.model, provider: res.provider };
  } catch (error) {
    return {
      plan: fb,
      aiUsed: false,
      aiError: String(error.message || error),
      planningIssue: { code: error.name === 'TimeoutError' ? 'TIMEOUT' : error.code || 'FAILED', retryAt: error.retryAt }
    };
  }
}

/* ---------------- global web image adapters ---------------- */
function urlId(prefix, url) {
  return prefix + ':' + crypto.createHash('sha1').update(String(url)).digest('hex').slice(0, 14);
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'web'; }
}

async function searchBingWeb(query, ratio, fetchFn) {
  let qft = '+filterui:imagesize-large';
  if (ratio === 'portrait') qft += '+filterui:aspect-tall';
  else if (ratio === '1:1') qft += '+filterui:aspect-square';
  else if (ratio !== 'any') qft += '+filterui:aspect-wide';
  const url = `https://www.bing.com/images/async?q=${encodeURIComponent(query)}&first=1&count=35&qft=${encodeURIComponent(qft)}`;
  const html = await httpText(url, {
    timeout: 9000,
    headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8' }
  }, fetchFn);

  const items = [];
  const anchorRe = /<a\b[^>]*\bclass="iusc"[^>]*>/g;
  let match;
  while ((match = anchorRe.exec(html)) !== null) {
    const tag = match[0];
    const mAttr = /\bm="([^"]+)"/.exec(tag);
    if (!mAttr) continue;
    let meta;
    try { meta = JSON.parse(decodeHtmlEntities(mAttr[1])); } catch { continue; }
    const fullUrl = meta?.murl;
    const thumbUrl = meta?.turl;
    if (!fullUrl || !isSafeHttpsUrl(fullUrl)) continue;
    const hrefAttr = /\bhref="([^"]+)"/.exec(tag);
    const href = hrefAttr ? decodeHtmlEntities(hrefAttr[1]) : '';
    const wMatch = /[?&]expw=(\d+)/.exec(href);
    const hMatch = /[?&]exph=(\d+)/.exec(href);
    const width = wMatch ? Number(wMatch[1]) : null;
    const height = hMatch ? Number(hMatch[1]) : null;
    if (width && height && Math.max(width, height) < 1280) continue;
    if (width && height && Math.min(width, height) < 720) continue;
    const domain = hostOf(meta.purl || fullUrl);
    items.push({
      id: urlId('web', fullUrl),
      source: 'aiweb',
      sourceLabel: 'WEB · BING',
      title: decodeHtmlEntities(meta.t).trim() || '—',
      author: domain,
      description: decodeHtmlEntities(meta.desc || ''),
      tags: [],
      tagsCn: [],
      genres: [],
      width,
      height,
      ratio: width && height ? ratioOf(width, height) : null,
      tone: null,
      thumbUrl: isSafeHttpsUrl(thumbUrl) ? thumbUrl : fullUrl,
      fullUrl, originalUrl: fullUrl,
      pageUrl: isSafeHttpsUrl(meta.purl) ? meta.purl : fullUrl,
      license: domain + ' / 全网来源',
      date: '',
      aiWeb: true
    });
  }
  return items;
}

const rosterCache = new Map();
// Desktop and mobile originals from the publisher's wallpaper announcement.
const publisherWallpapers = [
  ['HX92EghawAAJcCO', 3840, 2160], ['HX92FziakAAASJ4', 2160, 3840]
].map(([media, width, height]) => ({
  id: 'wuwa:' + media, source: 'official', sourceLabel: 'WUTHERING WAVES · OFFICIAL', aiWeb: true,
  title: '莉莉 · Lily · Wuthering Waves', tags: ['莉莉', 'Lily', 'リリー', '鸣潮', '鳴潮', 'Wuthering Waves'],
  author: 'Wuthering Waves', genres: ['anime'], width, height, ratio: ratioOf(width, height),
  fullUrl: `https://pbs.twimg.com/media/${media}?format=jpg&name=orig`,
  thumbUrl: `https://pbs.twimg.com/media/${media}?format=jpg&name=small`,
  pageUrl: 'https://x.com/WW_JP_Official/status/2125801722152911090', license: 'Official wallpaper / see source'
}));
async function rosterFor(language, fetchFn, pending) {
  const cached = rosterCache.get(language);
  if (cached && cached.expires > Date.now()) return cached.roster;
  if (pending.has(language)) return pending.get(language);
  const prefix = language === 'en' ? '' : '/' + language;
  const request = httpText(`https://wuthering.gg${prefix}/characters`, { timeout: 4500 }, fetchFn).then(html => {
    const roster = new Map();
    for (const card of html.matchAll(/<a\b[^>]*href="(?:\/[\w-]+)?\/characters\/([\w-]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const name = card[2].match(/<div\b[^>]*class="name"[^>]*>([^<]+)<\/div>/i)?.[1];
      if (name) roster.set(card[1], decodeHtmlEntities(name).trim());
    }
    if (!roster.size) throw new Error('Character directory unavailable');
    rosterCache.set(language, { roster, expires: Date.now() + 86400000 });
    return roster;
  });
  pending.set(language, request);
  return request;
}

async function resolveCharacter(intent, language, fetchFn, pending) {
  const inputLanguage = /[\u3040-\u30ff]/u.test(intent.name) ? 'ja' : hasCjk(intent.name) ? 'zh-Hans' : 'en';
  const [source, target] = await Promise.all([rosterFor(inputLanguage, fetchFn, pending), rosterFor(language, fetchFn, pending)]);
  const ids = [...source].filter(([, name]) => normalize(name) === intent.name);
  if (ids.length !== 1) return null;
  const id = ids[0][0], name = target.get(id);
  return name ? { name, others: [...target].filter(([key]) => key !== id).map(([, other]) => normalize(other)) } : null;
}

async function localizedCharacterSearch(intent, ratio, language, resolved, fetchFn, signal) {
  const identity = await resolved;
  if (!identity) return [];
  signal?.throwIfAborted();
  const { name, others } = identity;
  const query = language === 'ja' ? `${name} 鳴潮 壁紙` : `${name} Wuthering Waves wallpaper`;
  const results = await searchBingWeb(query, ratio, fetchFn);
  // Attach the original name only after the source independently identifies this character and game.
  const localized = { ...intent, name: normalize(name) };
  return results.filter(item => matchesCharacter(item, localized) &&
    !others.some(other => matchesCharacter(item, { ...localized, name: other })))
    .map(item => ({ ...item, tags: [...new Set([...item.tags, name, intent.name])] }));
}

const characterTagCache = new Map();
async function findCharacterTag(label, fetchFn, signal, access) {
  const key = normalize(label);
  if (characterTagCache.has(key)) return characterTagCache.get(key);
  const params = new URLSearchParams({ categories: '010', q: '"' + label + '"', purity: access.mask });
  const options = { timeout: 6500, signal, ...wallhavenRequest(access) };
  const candidates = await httpJson('https://wallhaven.cc/api/v1/search?' + params, options, fetchFn);
  // Search responses omit tags. Resolve the character's tag ID before trusting a whole page.
  for (const entry of (candidates.data || []).slice(0, 2)) {
    if (!/^[a-z0-9]+$/.test(entry.id)) continue;
    signal?.throwIfAborted();
    const { data } = await httpJson('https://wallhaven.cc/api/v1/w/' + entry.id, options, fetchFn);
    const tag = data?.tags?.find(t => normalize(t.name) === key && Number.isSafeInteger(t.id));
    if (!tag) continue;
    characterTagCache.set(key, tag);
    return tag;
  }
  return null;
}

async function searchTaggedCharacter(intent, resolved, series, ratio, resolution, fetchFn, signal, wallhavenPage, access) {
  if (access.mask === '000') return [];
  const identity = await resolved;
  if (!identity) return [];
  signal?.throwIfAborted();
  const tag = await findCharacterTag(identity.name + ' (' + series + ')', fetchFn, signal, access);
  if (!tag) return [];
  signal?.throwIfAborted();
  const page = await wallhavenPage({ query: 'id:' + tag.id, ratio, resolution, animeOnly: true, sort: 'relevance', signal, access });
  return page.items.map(item => ({ ...item, title: tag.name + ' · ' + item.id.split(':').pop(),
    tags: [...new Set([...item.tags, tag.name, intent.name, series])] }));
}

async function searchBaiduWeb(query, ratio, fetchFn) {
  const params = new URLSearchParams({
    tn: 'resultjson_com', logid: '1', ipn: 'rj', ct: '201326592', fp: 'result',
    word: query, queryWord: query, cl: '2', lm: '-1', ie: 'utf-8', oe: 'utf-8',
    z: '3', pn: '0', rn: '36'
  });
  if (ratio !== 'portrait' && ratio !== '1:1') {
    params.set('width', '1920');
    params.set('height', '1080');
  }
  const url = `https://image.baidu.com/search/acjson?${params}`;
  const raw = await httpText(url, {
    timeout: 7500,
    headers: { 'User-Agent': BROWSER_UA, Referer: 'https://image.baidu.com/', Accept: 'application/json, text/plain, */*' }
  }, fetchFn);
  const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  const items = [];
  for (const entry of data?.data || []) {
    if (!entry || typeof entry !== 'object') continue;
    const objUrl = entry.replaceUrl?.[0]?.ObjURL || '';
    const hoverUrl = entry.hoverURL || entry.middleURL || entry.thumbURL || '';
    const fullUrl = isSafeHttpsUrl(objUrl) ? objUrl : (isSafeHttpsUrl(hoverUrl) ? hoverUrl : '');
    if (!fullUrl) continue;
    const thumbUrl = isSafeHttpsUrl(hoverUrl) ? hoverUrl : fullUrl;
    const width = Number(entry.width) || null;
    const height = Number(entry.height) || null;
    if (width && height && (Math.max(width, height) < 1280 || Math.min(width, height) < 720)) continue;
    const pageUrl = entry.replaceUrl?.[0]?.FromURL || '';
    const domain = hostOf(pageUrl || fullUrl);
    const title = decodeHtmlEntities(String(entry.fromPageTitleEnc || entry.fromPageTitle || '').replace(/<[^>]+>/g, '')).trim();
    items.push({
      id: urlId('baidu', fullUrl),
      source: 'aiweb',
      sourceLabel: 'WEB · BAIDU',
      title: title || '—',
      author: domain,
      description: '',
      tags: [],
      tagsCn: [],
      genres: [],
      width,
      height,
      ratio: width && height ? ratioOf(width, height) : null,
      tone: null,
      thumbUrl,
      fullUrl,
      pageUrl: isSafeHttpsUrl(pageUrl) ? pageUrl : fullUrl,
      license: domain + ' / 全网来源',
      date: '',
      aiWeb: true
    });
  }
  return items;
}

async function searchSerper(query, apiKey, ratio, fetchFn) {
  if (!apiKey) return [];
  const data = await httpJson('https://google.serper.dev/images', {
    method: 'POST',
    timeout: 7500,
    headers: { 'Content-Type': 'application/json', 'X-API-KEY': apiKey },
    body: JSON.stringify({ q: query, num: 24 })
  }, fetchFn);
  const items = [];
  for (const img of data?.images || []) {
    const fullUrl = img.imageUrl;
    if (!isSafeHttpsUrl(fullUrl)) continue;
    const width = Number(img.imageWidth) || null;
    const height = Number(img.imageHeight) || null;
    if (width && height && (Math.max(width, height) < 1280 || Math.min(width, height) < 720)) continue;
    const domain = img.domain || hostOf(img.link || fullUrl);
    items.push({
      id: urlId('serper', fullUrl),
      source: 'aiweb',
      sourceLabel: 'WEB · GOOGLE',
      title: String(img.title || '').trim() || '—',
      author: img.source || domain,
      description: '',
      tags: [],
      tagsCn: [],
      genres: [],
      width,
      height,
      ratio: width && height ? ratioOf(width, height) : null,
      tone: null,
      thumbUrl: isSafeHttpsUrl(img.thumbnailUrl) ? img.thumbnailUrl : fullUrl,
      fullUrl,
      pageUrl: isSafeHttpsUrl(img.link) ? img.link : fullUrl,
      license: domain + ' / Google 全网',
      date: '',
      aiWeb: true
    });
  }
  return items;
}

async function searchBrave(query, apiKey, ratio, fetchFn) {
  if (!apiKey) return [];
  const url = `https://api.search.brave.com/res/v1/images/search?q=${encodeURIComponent(query)}&count=24&safesearch=strict`;
  const data = await httpJson(url, {
    timeout: 7500,
    headers: { 'X-Subscription-Token': apiKey, Accept: 'application/json' }
  }, fetchFn);
  const items = [];
  for (const img of data?.results || []) {
    const fullUrl = img?.properties?.url;
    if (!isSafeHttpsUrl(fullUrl)) continue;
    const width = Number(img?.properties?.width) || null;
    const height = Number(img?.properties?.height) || null;
    if (width && height && (Math.max(width, height) < 1280 || Math.min(width, height) < 720)) continue;
    const domain = hostOf(img.url || fullUrl);
    items.push({
      id: urlId('brave', fullUrl),
      source: 'aiweb',
      sourceLabel: 'WEB · BRAVE',
      title: String(img.title || '').trim() || '—',
      author: img.source || domain,
      description: '',
      tags: [],
      tagsCn: [],
      genres: [],
      width,
      height,
      ratio: width && height ? ratioOf(width, height) : null,
      tone: null,
      thumbUrl: isSafeHttpsUrl(img?.thumbnail?.src) ? img.thumbnail.src : fullUrl,
      fullUrl,
      pageUrl: isSafeHttpsUrl(img.url) ? img.url : fullUrl,
      license: domain + ' / Brave 全网',
      date: '',
      aiWeb: true
    });
  }
  return items;
}

async function searchOpenverse(query, ratio, fetchFn) {
  const aspect = ratio === 'portrait' ? 'tall' : ratio === '1:1' ? 'square' : 'wide';
  const url = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(query)}&page_size=16&aspect_ratio=${aspect}`;
  const data = await httpJson(url, { timeout: 7000 }, fetchFn);
  const items = [];
  for (const img of data?.results || []) {
    const fullUrl = img.url;
    if (!isSafeHttpsUrl(fullUrl)) continue;
    const width = Number(img.width) || null;
    const height = Number(img.height) || null;
    if (!width || !height || Math.max(width, height) < 1280 || Math.min(width, height) < 720) continue;
    items.push({
      id: urlId('openverse', fullUrl),
      source: 'aiweb',
      sourceLabel: 'WEB · OPENVERSE',
      title: String(img.title || '').trim() || '—',
      author: img.creator || img.source || 'Openverse',
      description: '',
      tags: (img.tags || []).map(t => t.name).filter(Boolean).slice(0, 8),
      tagsCn: [],
      genres: [],
      width,
      height,
      ratio: ratioOf(width, height),
      tone: null,
      thumbUrl: isSafeHttpsUrl(img.thumbnail) ? img.thumbnail : fullUrl,
      fullUrl,
      pageUrl: isSafeHttpsUrl(img.foreign_landing_url) ? img.foreign_landing_url : fullUrl,
      license: (img.license || 'CC').toUpperCase(),
      date: '',
      aiWeb: true
    });
  }
  return items;
}

async function searchCommonsWeb(query, ratio, fetchFn) {
  const url = 'https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6' +
    `&gsrsearch=${encodeURIComponent(query)}&gsrlimit=12&prop=imageinfo&iiprop=url|size|mime|extmetadata&iiurlwidth=640&format=json`;
  const data = await httpJson(url, { timeout: 7000 }, fetchFn);
  const items = [];
  for (const page of Object.values(data?.query?.pages || {})) {
    const info = page?.imageinfo?.[0];
    if (!info || !/^image\/(jpeg|png|webp)$/i.test(info.mime || '')) continue;
    const fullUrl = info.url;
    if (!isSafeHttpsUrl(fullUrl)) continue;
    const width = Number(info.width) || 0;
    const height = Number(info.height) || 0;
    if (Math.max(width, height) < 1600 || Math.min(width, height) < 900) continue;
    const title = String(page.title || '').replace(/^File:/i, '').replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
    const artist = String(info.extmetadata?.Artist?.value || '').replace(/<[^>]+>/g, '').trim().slice(0, 60);
    const license = String(info.extmetadata?.LicenseShortName?.value || 'Wikimedia Commons').trim();
    items.push({
      id: urlId('wmc', fullUrl),
      source: 'aiweb',
      sourceLabel: 'WEB · COMMONS',
      title: title || '—',
      author: artist || 'Wikimedia Commons',
      description: '',
      tags: [],
      tagsCn: [],
      genres: [],
      width,
      height,
      ratio: ratioOf(width, height),
      tone: null,
      thumbUrl: isSafeHttpsUrl(info.thumburl) ? info.thumburl : fullUrl,
      fullUrl,
      pageUrl: isSafeHttpsUrl(info.descriptionurl) ? info.descriptionurl : fullUrl,
      license,
      date: '',
      aiWeb: true
    });
  }
  return items;
}

function scoreItem(item, plan, preferredRatio) {
  let score = 0;
  if (item.width && item.height) {
    const shortEdge = Math.min(item.width, item.height);
    if (shortEdge >= 2160) score += 35;
    else if (shortEdge >= 1440) score += 28;
    else if (shortEdge >= 1080) score += 20;
    else if (shortEdge >= 720) score += 8;
    else score -= 30;
  } else {
    score += 4;
  }
  const targetRatio = plan.ratio !== 'any' ? plan.ratio : preferredRatio;
  if (targetRatio && targetRatio !== 'any' && item.ratio) {
    if (item.ratio === targetRatio) score += 30;
    else if (['16:9', '16:10'].includes(targetRatio) && ['16:9', '16:10'].includes(item.ratio)) score += 16;
    else if (targetRatio === 'portrait' && item.ratio !== 'portrait') score -= 24;
    else if (targetRatio !== 'portrait' && item.ratio === 'portrait') score -= 20;
  }
  const hay = [item.title, ...(item.tags || []), item.description].join(' ').toLowerCase();
  for (const tag of plan.tags || []) {
    if (tag && hay.includes(tag)) score += 7;
  }
  if (item.source === 'official') score += 25;
  else if (item.sourceLabel === 'WEB · GOOGLE') score += 12;
  else if (item.sourceLabel === 'WEB · BRAVE') score += 10;
  else if (item.source === 'wallhaven') score += 8;
  return score;
}

function resourceKey(item) {
  if (!item.fullUrl) return item.id;
  try {
    const url = new URL(item.fullUrl);
    url.hash = '';
    // On these image CDNs the path identifies the photo and these parameters
    // only select its encoded rendition. Other origins may use any query as ID.
    if (['images.unsplash.com', 'images.pexels.com'].includes(url.hostname)) {
      for (const key of ['w', 'h', 'q', 'auto', 'fit', 'dpr', 'fm', 'cs']) url.searchParams.delete(key);
    }
    return url.href;
  } catch { return item.fullUrl; }
}

function scopedFetch(fetchFn, signal, cooldown) {
  return async (url, options) => {
    const channel = new URL(url).origin;
    const combined = options.signal ? AbortSignal.any([signal, options.signal]) : signal;
    combined.throwIfAborted();
    cooldown.check(channel);
    const req = { ...options, signal: combined };
    if (!fetchFn) {
      const r = await get(url, options.redirect === 'error' ? { ...req, followRedirects: 0 } : req);
      return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => r.body.toString('utf8') };
    }
    const response = await fetchFn(url, req);
    combined.throwIfAborted();
    if (response.status === 429) {
      response.body?.cancel().catch(() => {});
      throw cooldown.limited(channel, response.headers?.get?.('retry-after'));
    }
    return response;
  };
}

async function search({ prompt, credentials = {}, context = {}, providers = null, access = wallhavenAccess(), fetchFn = null,
  signal: parent, onProgress, timeoutMs = 20000, clock, cooldown = sourceCooldown }) {
  context = { ...context, genre: normalizeGenre(context.genre || 'all') };
  const cleanPrompt = String(prompt || '').trim().slice(0, 200);
  if (!cleanPrompt) return { ok: false, error: 'Empty search prompt', items: [] };
  parent?.throwIfAborted();
  const limit = deadline(timeoutMs, parent, clock);
  try {
    // Reserve time for channels when a configured planner hangs.
    const planning = deadline(Math.min(8000, Math.max(1, Math.floor(timeoutMs / 2))), limit.signal, clock);
    let planned;
    try {
      planned = await within(planIntent(cleanPrompt, credentials, context,
        scopedFetch(fetchFn, planning.signal, cooldown)), planning.signal);
    } catch (error) {
      parent?.throwIfAborted();
      planned = { plan: fallbackPlan(cleanPrompt, context), aiUsed: false, aiError: error.message,
        planningIssue: { code: 'TIMEOUT' } };
    } finally { planning.close(); }
    return await searchChannels({ planned, cleanPrompt, credentials, context, providers, access, parent,
      fetchFn: scopedFetch(fetchFn, limit.signal, cooldown), signal: limit.signal, onProgress });
  } finally { limit.close(); }
}

async function searchChannels({ planned, cleanPrompt, credentials, context, providers, access, fetchFn, signal, parent, onProgress }) {
  const { plan } = planned;
  const allowCharacter = context.animeOnly !== false && !isNonPeopleGenre(context.genre);
  const intent = allowCharacter
    ? characterQuery(cleanPrompt, context.animeOnly ? 'anime' : context.genre) || plan.characterIntent : null;
  const preciseQuery = intent && [intent.name, intent.series].filter(Boolean).map(word => '"' + word + '"').join(' ') + ' 壁纸';
  const literal = normalize(searchQuery(cleanPrompt, context.animeOnly, context.genre).replace(/(?:高清)?壁[纸紙]$/u, ''));
  const requireLiteral = !intent && !planned.aiUsed && hasCjk(literal) &&
    /^[\p{L}\p{M}]{2,16}$/u.test(literal) && translateZhToEn(literal) === literal;
  // Every outbound channel draws from these validated lists, including
  // fallback plans produced when the planner misses its deadline.
  const outbound = values => [...new Set(values.map(q => searchQuery(q, context.animeOnly, context.genre)).filter(Boolean))];
  const [primaryWebQuery, secondaryWebQuery] = outbound(preciseQuery ? [preciseQuery] : plan.webQueries);
  const [zhQuery, zhQuery2] = outbound(intent?.chineseName ? [intent.chineseName + ' 壁纸']
    : preciseQuery ? [preciseQuery] : plan.zhQueries);
  const [whQuery, whQuery2] = outbound(intent?.wallhavenTag ? [intent.name] : plan.wallhavenQueries);
  const enReady = Boolean(whQuery && !hasCjk(whQuery));
  const activeGenre = plan.genre;
  const targetRatio = plan.ratio !== 'any' ? plan.ratio : 'any';
  const preferredRatio = context.displayRatioBucket || 'any';

  const tasks = [];
  const addTask = (label, run) => tasks.push({ label, run });
  const taggedSearch = (resolved, series) => searchTaggedCharacter(intent, resolved, series, targetRatio, context.resolution,
    fetchFn, signal, providers?.wallhavenPage || require('./providers').wallhavenPage, access);

  if (intent?.aliases.includes('wuthering waves')) {
    const official = publisherWallpapers.filter(item => matchesCharacter(item, intent) &&
      (targetRatio === 'any' || item.ratio === targetRatio));
    if (official.length) addTask('Wuthering Waves', () => official);
    const pending = new Map();
    for (const language of ['en', 'ja']) {
      let resolution;
      const resolved = () => resolution ||= resolveCharacter(intent, language, fetchFn, pending);
      if (language === 'en') {
        addTask('Wallhaven', () => taggedSearch(resolved(), 'Wuthering Waves'));
      }
      addTask('Bing', () => localizedCharacterSearch(intent, targetRatio, language, resolved(), fetchFn, signal));
    }
  } else if (intent && !hasCjk(intent.name)) {
    const series = intent.aliases.find(alias => /^[a-z\d ]+$/i.test(alias));
    if (series) addTask('Wallhaven', () => taggedSearch({ name: intent.name }, series));
  }

  if (primaryWebQuery && credentials.serperKey) {
    addTask('Google', () => searchSerper(primaryWebQuery, credentials.serperKey, targetRatio, fetchFn));
  }
  if (primaryWebQuery && credentials.braveKey) {
    addTask('Brave', () => searchBrave(primaryWebQuery, credentials.braveKey, targetRatio, fetchFn));
  }
  if (zhQuery) addTask('百度', () => searchBaiduWeb(zhQuery, targetRatio, fetchFn));
  if (zhQuery2) {
    addTask('百度', () => searchBaiduWeb(zhQuery2, targetRatio, fetchFn));
  }
  if (primaryWebQuery) addTask('Bing', () => searchBingWeb(primaryWebQuery, targetRatio, fetchFn));
  if (secondaryWebQuery && secondaryWebQuery.toLowerCase() !== primaryWebQuery.toLowerCase()) {
    addTask('Bing', () => searchBingWeb(secondaryWebQuery, targetRatio, fetchFn));
  }
  if (enReady) {
    addTask('Openverse', () => searchOpenverse(whQuery, targetRatio, fetchFn));
    addTask('Commons', () => searchCommonsWeb(whQuery, targetRatio, fetchFn));
  }

  if (enReady && providers && typeof providers.wallhavenPage === 'function') {
    const options = { access, genre: activeGenre, animeOnly: context.animeOnly, useQueryGenre: Boolean(context.genre && context.genre !== 'all'),
      resolution: context.resolution, sort: 'relevance', signal };
    const secondQuery = whQuery2 && !hasCjk(whQuery2) ? whQuery2 : whQuery;
    const distinctFallback = secondQuery !== whQuery || targetRatio !== 'any';
    async function readQuery(query, ratio, followEmpty) {
      let page = 1;
      for (;;) {
        signal.throwIfAborted();
        const result = await providers.wallhavenPage({ ...options, query, ratio, page });
        signal.throwIfAborted();
        if (result.status === 'retryable') throw Object.assign(new Error('Wallhaven detail unavailable'), { code: result.code });
        if (!followEmpty || result.items?.some(eligibleItem) || !Number.isSafeInteger(result.nextPage) || result.nextPage <= page) {
          return result.items || [];
        }
        page = result.nextPage;
        await new Promise(resolve => setImmediate(resolve)); // Let the shared deadline fire between cached pages.
      }
    }
    const followEmpty = context.animeOnly && isNonPeopleGenre(activeGenre);
    let pendingFirst;
    const first = () => pendingFirst ||= readQuery(whQuery, targetRatio, followEmpty && !distinctFallback);
    addTask('Wallhaven', first);
    if (distinctFallback && !intent?.wallhavenTag) {
      addTask('Wallhaven', async () => (await first()).length >= 12 ? [] : readQuery(secondQuery, 'any', followEmpty));
    }
  }
  if (enReady && providers && typeof providers.searchOnline === 'function') {
    for (const [source, label] of [['unsplash', 'Unsplash'], ['pexels', 'Pexels']]) {
      if (!credentials[source]) continue;
      addTask(label, async () => {
        const result = await providers.searchOnline(credentials, whQuery, source, activeGenre, { signal });
        if (result.failed?.length) throw Object.assign(new Error(label + ' search failed'), result.issues?.[0]);
        return result.items || [];
      });
    }
  }

  function eligibleItem(entry) {
    if (intent && !matchesCharacter(entry, intent)) return null;
    const item = intent && (intent.series || intent.wallhavenTag) ? { ...entry, genres: [...new Set([...(entry.genres || []), 'people'])] } : entry;
    if (!matchesAnimeStyle(item, context.animeOnly, context.genre)) return null;
    if (context.genre !== 'anime' && !matchesGenre(item, context.genre)) return null;
    if (requireLiteral && !matchesCharacter(item, { name: literal })) return null;
    return item;
  }

  const buckets = new Array(tasks.length);
  function snapshot() {
    const settled = buckets.filter(Boolean);
    const seen = new Set();
    const merged = [];
    const countByLabel = new Map();
    for (const bucket of settled) {
      for (const entry of bucket.items) {
        const item = eligibleItem(entry);
        if (!item) continue;
        const key = resourceKey(item);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
        countByLabel.set(bucket.label, (countByLabel.get(bucket.label) || 0) + 1);
      }
    }
    merged.sort((a, b) => scoreItem(b, plan, preferredRatio) - scoreItem(a, plan, preferredRatio));
    const succeeded = new Set(settled.filter(bucket => bucket.ok).map(bucket => bucket.label));
    const issues = settled.filter(b => !b.ok).map(b => ({ channel: b.label, code: b.code, retryAt: b.retryAt }));
    return {
      status: searchStatus(merged, issues, tasks.length), issues, planningDegraded: Boolean(planned.aiError),
      planningIssue: planned.planningIssue, ok: true, items: merged.slice(0, 120), plan,
      aiUsed: planned.aiUsed, aiError: planned.aiError,
      model: planned.model || null, provider: planned.provider || null,
      channels: [...countByLabel].map(([name, count]) => ({ name, count })),
      completed: settled.length, total: tasks.length,
      failed: [...new Set(settled.filter(bucket => !bucket.ok && !succeeded.has(bucket.label)).map(bucket => bucket.label))]
    };
  }

  await Promise.all(tasks.map(async ({ label, run }, index) => {
    try {
      signal.throwIfAborted();
      const list = await within(Promise.resolve().then(run), signal);
      buckets[index] = { label, ok: true, items: Array.isArray(list) ? list : [] };
    } catch (error) {
      buckets[index] = { label, ok: false, items: [],
        code: error.name === 'TimeoutError' ? 'TIMEOUT' : error.code || 'FAILED', retryAt: error.retryAt };
    }
    if (!signal?.aborted) onProgress?.(snapshot());
  }));
  parent?.throwIfAborted();
  return snapshot();
}

module.exports = { search, testConnection, planIntent };
