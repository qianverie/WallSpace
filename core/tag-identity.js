'use strict';

const { deadline, within } = require('./fetch');
const { cleanSearchSubject, explicitCharacter, standaloneWork } = require('../renderer/search');

const cache = new Map();
const token = name => typeof name === 'string' && /^[^\s*~\-][^\s*~]{0,149}$/u.test(name);
const key = s => s.normalize('NFKC').trim().toLowerCase();

function subjectAndWork(prompt, hint) {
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
          if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { code: 'HTTP_' + r.status });
          return JSON.parse(await r.text());
        };
        return await within(pending(), timer.signal);
      } catch (error) {
        if (retried || budget.signal.aborted || !(timer.signal.aborted || error.name === 'TimeoutError')) throw error;
        retried = true;
      } finally { timer.close(); }
    }
  }
  async function lookup(word, withBody = false) {
    const rows = await read('wiki_pages', { 'search[other_names_match]': word, only: withBody ? 'title,body,other_names,tag[category]' : 'title,other_names,tag[category]' });
    if (!Array.isArray(rows)) throw new Error('Invalid Wiki response');
    if (rows.length >= 20) return [{ pending: true }];
    const exact = rows.filter(r => token(r.title) && [0, 3, 4].includes(r.tag?.category) &&
      r.other_names?.some(n => key(n) === key(word)));
    if (exact.length > 8) return [{ pending: true }];
    return Promise.all(exact.map(async row => {
      const aliases = await read('tag_aliases', { 'search[antecedent_name]': row.title });
      const targets = aliases.filter(a => a.status === 'active' && a.antecedent_name === row.title);
      const title = targets.length ? targets[0].consequent_name : row.title;
      if (targets.length > 1 || !token(title)) throw new Error('Invalid tag alias');
      if (title !== row.title) {
        const tags = await read('tags', { 'search[name]': title, only: 'name,category' });
        const target = tags.find(t => t.name === title && [0, 3, 4].includes(t.category));
        if (!target) throw new Error('Unverified alias target');
        const page = withBody && target.category === 4 && await read('wiki_pages/' + encodeURIComponent(title), { only: 'title,body' });
        return { title, category: target.category, body: page?.title === title ? page.body : '' };
      }
      return { title, category: row.tag.category, body: row.body };
    }));
  }
  let value = null, ttl = 15000;
  try {
    const subject = cleanSearchSubject(prompt);
    const explicit = explicitCharacter(subject);
    const title = standaloneWork(subject);
    const parts = explicit ? [explicit.name, explicit.series] : subjectAndWork(subject, hint);
    let qualified = Boolean(explicit) || /中的角色|里的角色|的角色/u.test(subject) || hint?.aliases?.length > 1;
    let rows = title ? (await lookup(title)).filter(r => r.category === 3 || r.pending) :
      subject && !qualified ? await lookup(parts.length === 1 ? parts[0] : subject) : [];
    let work;
    if (!title && !rows.length && parts.length === 2) {
      const [a, b] = await Promise.all(parts.map(word => lookup(word, true)));
      const works = (explicit ? b : [...a, ...b]).filter(r => r.category === 3);
      if (works.length && [...a, ...b].some(r => r.category === 4)) qualified = true;
      if (new Set(works.map(r => r.title)).size === 1) {
        work = works[0].title;
        const chars = (explicit || b.includes(works[0]) ? a : b).filter(r => r.category === 4);
        const verified = await Promise.all(chars.map(async r => {
          if (r.title.includes('_(')) return r.title.endsWith('_(' + work + ')');
          const relations = await read('tag_implications', {
            'search[antecedent_name]': r.title, 'search[consequent_name]': work
          });
          if (relations.some(link => link.status === 'active' && link.antecedent_name === r.title &&
            link.consequent_name === work)) return true;
          // Danbooru's introductory attribution uses a DText wiki link. Later
          // costume lists, crossover appearances and related links are incidental.
          const origin = r.body?.trimStart().match(/^(?:an? |the )?(?:(?:main|playable|supporting) )?character (?:from|in|of) \[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]/iu);
          return Boolean(origin && key(origin[1]).replace(/ /g, '_') === key(work));
        }));
        rows = chars.filter((_, i) => verified[i]);
      }
    }
    if (rows.some(r => r.pending) || new Set(rows.map(r => r.title)).size > 1 || (qualified && !rows.length)) {
      value = { name: prompt, pending: true };
    } else if (rows.length) {
      const r = rows[0];
      value = { id: 'danbooru:' + r.title, dynamic: true, name: prompt, tag: r.title,
        category: r.category, safebooru: [r.title, work].filter(Boolean) };
      ttl = 600000;
    }
  } catch (error) {
    if (parent?.aborted && parent.reason?.name !== 'TimeoutError') parent.throwIfAborted();
    value = { name: prompt, unavailable: true, code: error.name === 'TimeoutError' ? 'TIMEOUT' : error.code || 'FAILED',
      retryAt: error.retryAt };
    ttl = Math.max(ttl, (error.retryAt || 0) - Date.now());
  } finally { budget.close(); }
  if (store.size >= 256) store.delete(store.keys().next().value);
  store.set(prompt, { value, until: Date.now() + ttl });
  return value;
}
module.exports = { resolveTag };
