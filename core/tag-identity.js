'use strict';

const { deadline, within } = require('./fetch');

const cache = new Map();
const token = name => typeof name === 'string' && /^[^\s*~\-][^\s*~]{0,149}$/u.test(name);
const key = s => s.normalize('NFKC').trim().toLowerCase();

function subjectAndWork(prompt, hint) {
  const titled = prompt.match(/《([^《》]+)》/u);
  if (titled) {
    const subject = prompt.replace(titled[0], '').replace(/^(?:中的|里的|的)?(?:角色)?\s*/u, '').trim();
    return [subject, titled[1]].filter(Boolean);
  }
  if (hint?.name && hint.series) return [hint.name, hint.series];
  return prompt.split(/(?:中的角色|中的|里的角色|的角色|[\s「」“”（）()])+/u).filter(Boolean);
}

async function resolveTag(prompt, hint, fetchFn, parent, store = cache) {
  const cached = store.get(prompt);
  if (cached?.until > Date.now()) return cached.value;
  const budget = deadline(4800, parent);
  let retried = false;
  async function read(path, params) {
    const url = 'https://danbooru.donmai.us/' + path + '.json?' + new URLSearchParams(params);
    for (;;) {
      const timer = deadline(1800, budget.signal);
      try {
        const pending = async () => {
          const r = await fetchFn(url, { redirect: 'error', signal: timer.signal });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return JSON.parse(await r.text());
        };
        return await within(pending(), timer.signal);
      } catch (error) {
        if (retried || budget.signal.aborted || !(timer.signal.aborted || error.name === 'TimeoutError')) throw error;
        retried = true;
      } finally { timer.close(); }
    }
  }
  async function lookup(word) {
    const rows = await read('wiki_pages', { 'search[other_names_match]': word, only: 'title,other_names,tag[category]' });
    if (!Array.isArray(rows) || rows.length >= 20) return [];
    const exact = rows.filter(r => token(r.title) && [0, 3, 4].includes(r.tag?.category) &&
      r.other_names?.some(n => key(n) === key(word)));
    if (exact.length > 8) return [];
    return Promise.all(exact.map(async row => {
      const aliases = await read('tag_aliases', { 'search[antecedent_name]': row.title });
      const targets = aliases.filter(a => a.status === 'active' && a.antecedent_name === row.title);
      const title = targets.length ? targets[0].consequent_name : row.title;
      if (targets.length > 1 || !token(title)) throw new Error('Invalid tag alias');
      if (title !== row.title) {
        const tags = await read('tags', { 'search[name]': title, only: 'name,category' });
        const target = tags.find(t => t.name === title && [0, 3, 4].includes(t.category));
        if (!target) throw new Error('Unverified alias target');
        return { title, category: target.category };
      }
      return { title, category: row.tag.category };
    }));
  }
  let value = null, ttl = 15000;
  try {
    let rows = await lookup(prompt);
    let work;
    if (!rows.length) {
      const parts = subjectAndWork(prompt, hint);
      if (parts.length === 2) {
        const [a, b] = await Promise.all(parts.map(lookup));
        const works = [...a, ...b].filter(r => r.category === 3);
        if (new Set(works.map(r => r.title)).size === 1) {
          work = works[0].title;
          const chars = (a.includes(works[0]) ? b : a).filter(r => r.category === 4);
          rows = chars.filter(r => r.title.endsWith('_(' + work + ')'));
          if (!rows.length && chars.length === 1 && !chars[0].title.includes('_(')) rows = chars;
        }
      }
    }
    if (new Set(rows.map(r => r.title)).size === 1) {
      const r = rows[0];
      value = { id: 'danbooru:' + r.title, dynamic: true, name: prompt, tag: r.title,
        category: r.category, safebooru: [r.title, work].filter(Boolean) };
      ttl = 600000;
    }
  } catch (error) {
    parent.throwIfAborted();
    ttl = Math.max(ttl, (error.retryAt || 0) - Date.now());
  } finally { budget.close(); }
  if (store.size >= 256) store.delete(store.keys().next().value);
  store.set(prompt, { value, until: Date.now() + ttl });
  return value;
}
module.exports = { resolveTag };
