'use strict';

const { normalize } = require('../renderer/search');

const isSeries = tag => /^(?:series|(?:anime|game|manga) series|franchises?)$/.test(normalize(tag.category));
const isCharacter = tag => /^(?:(?:anime|game|fictional) )?characters?$/.test(normalize(tag.category));
const tagNames = tag => [tag.name, ...(tag.alias || '').split(',')].map(s => s.trim()).filter(Boolean);

function compatibleWork(tag, work) {
  return !work || tagNames(tag).every(name => {
    const qualifier = name.match(/\s*\(([^()]+)\)$/u);
    return !qualifier || normalize(qualifier[1]) === normalize(work);
  });
}

function incomplete() {
  return Object.assign(new Error('Incomplete Wallhaven tag directory'), { code: 'TAG_DIRECTORY_INCOMPLETE' });
}

function decodeHtml(value) {
  return value.replace(/&(?:quot|amp|lt|gt|#039);/g, s =>
    ({ '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&#039;': "'" })[s]);
}

// The site exposes name/alias lookup through its public tag directory and
// individual tag metadata through the JSON API. Require the expected query,
// complete result section and page metadata before using any IDs.
// Validate the complete subtree, including nested sections and quoted attributes.
function elementBody(html, opening) {
  const start = opening.index + opening[0].length;
  const stack = [opening[1]];
  const tags = /<(\/?)([\w-]+)\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gy;
  let offset = start;
  while ((offset = html.indexOf('<', offset)) !== -1) {
    tags.lastIndex = offset;
    const tag = tags.exec(html);
    if (!tag) throw incomplete();
    if (tag[1]) {
      if (stack.pop() !== tag[2]) throw incomplete();
      if (!stack.length) return html.slice(start, offset);
    } else if (!/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(tag[2])) {
      stack.push(tag[2]);
    }
    offset = tags.lastIndex;
  }
  throw incomplete();
}

function directoryPage(html, query, page) {
  html = html.replace(/<!--[\s\S]*?-->/g, '');
  const roots = [...html.matchAll(/<(section)\b[^>]*\sid="content"[^>]*>/g)];
  if (roots.length !== 1) throw incomplete();
  const section = elementBody(html, roots[0]);
  const form = section.match(/<form action="https:\/\/wallhaven\.cc\/tag\/search"[^>]*>([\s\S]*?)<\/form>/)?.[1];
  const echoed = form?.match(/<input[^>]*\bname="q"[^>]*\bvalue="([^"]*)"/)?.[1];
  if (echoed === undefined || decodeHtml(echoed) !== query) throw incomplete();

  const lists = [...section.matchAll(/<(div)\b[^>]*\sid="taglist"[^>]*>/g)];
  if (lists.length > 1) throw incomplete();
  const list = lists.length ? elementBody(section, lists[0]) : '';
  const ids = [];
  // Each row has two sibling cells. Consume every cell so an unfamiliar
  // row layout cannot hide a second candidate behind a recognized row.
  const cells = /\s*<(div) class="taglist-(tagmain|stats)">/gy;
  let offset = 0;
  while (offset < list.trimEnd().length) {
    for (const kind of ['tagmain', 'stats']) {
      cells.lastIndex = offset;
      const cell = cells.exec(list);
      if (cell?.[2] !== kind) throw incomplete();
      const body = elementBody(list, cell);
      offset = cells.lastIndex + body.length + '</div>'.length;
      if (kind === 'stats') continue;
      const link = body.match(/^\s*<span class="taglist-name">\s*<a\b[^>]*\bhref="https:\/\/wallhaven\.cc\/tag\/(\d+)"/);
      const id = Number(link?.[1]);
      if (!Number.isSafeInteger(id) || id < 1) throw incomplete();
      ids.push(id);
    }
  }
  if (ids.length !== (section.match(/class="taglist-name"/g) || []).length ||
      ids.length !== (section.match(/class="taglist-stats"/g) || []).length) throw incomplete();
  if (!ids.length && !/<p class="pagination-notice">[^<]*<i[^>]*><\/i>\s*There's nothing here…<\/p>/.test(section)) throw incomplete();

  const pagers = [...section.matchAll(/<ul\b[^>]*\bclass="pagination"[^>]*>/g)];
  if (pagers.length > 1) throw incomplete();
  const pagination = pagers[0]?.[0].match(/data-pagination="([^"]+)"/)?.[1];
  if (!pagination) {
    if (page !== 1 || /class="pagination"|data-pagination=|rel="next"/.test(section) || ids.length >= 50) throw incomplete();
    return { ids, pages: 1 };
  }
  const { current, total } = JSON.parse(decodeHtml(pagination));
  if (current !== page || !Number.isSafeInteger(total) || total < page || total > 3 || !ids.length) throw incomplete();
  return { ids, pages: total };
}

async function discoverWallhavenTag(intent, read, options) {
  const full = intent.tag.replace(/_/g, ' ');
  const qualified = full.match(/^(.+) \((.+)\)$/);
  const subject = qualified?.[1] || full;
  const work = intent.safebooru[1] || qualified?.[2];
  const phrases = new Set([subject]);
  if (intent.category === 4) {
    const words = subject.split(' ');
    // Japanese names may put the family name first or last on either site.
    if (words.length > 1) phrases.add([...words.slice(1), words[0]].join(' '));
    for (const phrase of [...phrases]) phrases.add(phrase.replace(/ou/g, 'o').replace(/uu/g, 'u'));
  }
  if (work) {
    for (const phrase of [...phrases]) phrases.add(phrase + ' (' + work.replace(/_/g, ' ') + ')');
  }
  const expected = new Set([...phrases].map(s => s.toLowerCase()));
  const ids = new Set();
  for (const phrase of phrases) {
    const query = '"' + phrase + '"';
    let pages;
    for (let page = 1; page <= (pages || 1); page++) {
      const params = new URLSearchParams({ q: query, page });
      const html = await read('https://wallhaven.cc/tag/search?' + params, {}, true);
      const result = directoryPage(html, query, page);
      if (pages && pages !== result.pages) throw incomplete();
      pages = result.pages;
      for (const id of result.ids) ids.add(id);
      if (ids.size > 32) throw incomplete();
    }
  }

  const matches = [];
  const candidates = [...ids];
  for (let start = 0; start < candidates.length; start += 3) {
    const batch = await Promise.all(candidates.slice(start, start + 3).map(async id => {
      const { data } = await read('https://wallhaven.cc/api/v1/tag/' + id, options);
      if (data?.id !== id || !data.name || !data.category || !data.purity || !Object.hasOwn(data, 'alias')) throw incomplete();
      return data;
    }));
    for (const tag of batch) {
      const typed = intent.category === 4 ? isCharacter(tag) : intent.category === 3 ? isSeries(tag) :
        !isSeries(tag) && !isCharacter(tag) && normalize(tag.category) !== 'artists';
      if (!typed || tag.purity !== 'sfw') continue;
      const names = tagNames(tag);
      if (!compatibleWork(tag, work)) continue;
      if (names.some(s => expected.has(s.toLowerCase()))) matches.push({ id: tag.id, name: tag.name });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

module.exports = { discoverWallhavenTag, tagNames, isSeries, compatibleWork };
