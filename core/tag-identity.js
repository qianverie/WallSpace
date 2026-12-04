'use strict';

const { deadline, within } = require('./fetch');
const { cleanSearchSubject, characterQuery, standaloneWork, workHints } = require('../renderer/search');
const { bangumi, wikidata, key } = require('./multilingual-names');

const cache = new Map();
const token = s => typeof s === 'string' && /^[^\s*~\-][^\s*~]{0,149}$/u.test(s);
const slug = s => key(s).replace(/ /gu, '_');
const suffix = s => s.match(/_\((.+)\)$/u)?.[1];
const titlePart = s => s.replace(/_\(.+\)$/u, '').replace(/_/gu, ' ');
const distinct = rows => [...new Map(rows.map(row => [row.title, row])).values()];
const unique = values => [...new Set(values.filter(Boolean))];

function reader(fetchFn, signal) {
  const requests = new Map();
  let remaining = 72, retried = false;
  async function fetchJson(url, options) {
    for (;;) {
      signal.throwIfAborted();
      if (--remaining < 0) throw Object.assign(Error('Identity request limit'), { code: 'BUDGET' });
      const timer = deadline(2400, signal);
      try {
        return await within((async () => {
          const response = await fetchFn(url, { ...options, headers: { 'User-Agent': 'WallSpace/2.1 (https://github.com/qianverie/WallSpace)', ...options.headers },
            redirect: 'error', signal: timer.signal });
          if (!response.ok) throw Object.assign(Error('HTTP ' + response.status), { code: 'HTTP_' + response.status });
          if (response.status === 206 || /;\s*rel\s*=\s*(?:"next"|next)(?=\s*[,;]|\s*$)/iu.test(response.headers?.get?.('link') || '')) throw Object.assign(Error('Partial page'), { code: 'INCOMPLETE' });
          return JSON.parse(await response.text());
        })(), timer.signal);
      } catch (error) {
        if (retried || signal.aborted || error.name !== 'TimeoutError' || new URL(url).hostname !== 'danbooru.donmai.us') throw error;
        retried = true;
      } finally { timer.close(); }
    }
  }
  return (url, options = {}) => {
    const id = url + (options.body || '');
    if (!requests.has(id)) requests.set(id, fetchJson(url, options));
    return requests.get(id);
  };
}

function booruIndex(read) {
  const api = (path, params) => read('https://danbooru.donmai.us/' + path + '.json?' + new URLSearchParams(params));
  async function typed(title) {
    if (!token(title)) return null;
    const rows = await api('tags', { 'search[name]': title, only: 'name,category' });
    const r = rows.find(t => t.name === title && [0, 3, 4].includes(t.category));
    return r && { title, category: r.category };
  }
  async function canonical(row, body) {
    const aliases = await api('tag_aliases', { 'search[antecedent_name]': row.title });
    if (!Array.isArray(aliases) || aliases.length >= 20) throw Error('Incomplete tag alias list');
    const active = aliases.filter(a => a.status === 'active' && a.antecedent_name === row.title);
    const target = !active.length ? row : active.length === 1 && await typed(active[0].consequent_name);
    if (!target) throw Error('Unverified alias target');
    if (body && target.category === 4 && !suffix(target.title) && typeof target.body !== 'string') {
      try {
        const page = await api('wiki_pages/' + encodeURIComponent(target.title), { only: 'title,body' });
        if (page?.title === target.title) return { ...target, body: page.body };
      } catch (error) { if (error.code !== 'HTTP_404') throw error; }
    }
    return target;
  }
  async function lookup(word, category, work) {
    const body = category === 4;
    const list = await api('wiki_pages', { 'search[other_names_match]': word, limit: 20,
      only: body ? 'title,body,other_names,tag[category]' : 'title,other_names,tag[category]' });
    if (!Array.isArray(list)) throw Error('Invalid Danbooru Wiki page');
    if (list.length >= 20 || list.some(r => !r || !token(r.title) || !Array.isArray(r.other_names) ||
        !Object.hasOwn(r, 'tag') || r.tag && !Number.isInteger(r.tag.category))) return { rows: [], complete: false };
    const relevant = r => (category === undefined || r.category === category) &&
      (!work || !suffix(r.title) || suffix(r.title) === work);
    let rows = list.filter(r => r.other_names.some(n => key(n) === key(word)) && [0, 3, 4].includes(r.tag?.category))
      .map(r => ({ title: r.title, category: r.tag.category, body: r.body })).filter(relevant);
    if (/^[\x21-\x7e ]+$/u.test(word) && !rows.some(row => row.title === slug(word))) {
      const direct = await typed(slug(word));
      if (direct && relevant(direct)) rows.push(direct);
    }
    if (rows.length > 8) return { rows: [], complete: false };
    rows = distinct(await Promise.all(rows.map(row => canonical(row, category !== 3)))).filter(relevant);
    return { rows, complete: true };
  }
  function origin(body) {
    const intro = body?.trimStart() || '';
    return intro.match(/^(?:an? |the )?(?:(?:main|playable|supporting) )?character (?:from|in|of) \[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]/iu)?.[1] ||
      intro.match(/^\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]\s+(?:playable\s+)?character\s*\./iu)?.[1];
  }
  async function owns(row, work) {
    if (suffix(row.title)) return suffix(row.title) === work;
    if (slug(origin(row.body) || '') === work) return true;
    const links = await api('tag_implications', { 'search[antecedent_name]': row.title, 'search[consequent_name]': work });
    return links.some(link => link.status === 'active' && link.antecedent_name === row.title && link.consequent_name === work);
  }
  async function inferredWork(row) {
    const inferred = suffix(row.title) || slug(origin(row.body) || '');
    let targets = [inferred];
    if (!inferred) {
      const links = await api('tag_implications', { 'search[antecedent_name]': row.title, limit: 20 });
      if (!Array.isArray(links) || links.length >= 20) return;
      targets = unique(links.filter(link => link.status === 'active' && link.antecedent_name === row.title)
        .map(link => link.consequent_name));
      if (targets.length > 8) return;
    }
    const copyrights = (await Promise.all(targets.map(typed))).filter(t => t?.category === 3);
    const works = distinct(await Promise.all(copyrights.map(t => canonical(t)))).filter(t => t.category === 3);
    if (works.length === 1) return works[0].title;
  }
  async function candidate(row, work, label) {
    if (work && !await owns(row, work)) return null;
    const workTag = work || await inferredWork(row);
    return workTag ? { tag: row.title, workTag, name: label || titlePart(row.title), workName: titlePart(workTag) } : null;
  }
  return { api, typed, canonical, lookup, candidate };
}

function resolved(prompt, row, fields = {}) {
  return { name: prompt, id: 'danbooru:' + row.title, dynamic: true, tag: row.title, category: row.category,
    status: row.category === 4 ? 'exact_character' : row.category === 3 ? 'exact_work' : 'exact_tag',
    scope: row.category === 4 ? 'character' : row.category === 3 ? 'work' : 'tag',
    ...fields, safebooru: [row.title, fields.workTag].filter((v, i) => v && (!i || v !== row.title)) };
}

async function resolveTag(prompt, hint, fetchFn, parent, store = cache) {
  parent?.throwIfAborted();
  const cached = store.get(prompt);
  if (cached?.until > Date.now()) return cached.value;
  const budget = deadline(9500, parent);
  const read = reader(fetchFn, budget.signal);
  const { api, lookup, candidate } = booruIndex(read);
  const subject = cleanSearchSubject(prompt), title = standaloneWork(subject);
  let pair = hint?.series ? hint : characterQuery(subject, 'anime');
  let name = pair?.series ? pair.name : subject;
  let work, workName, incomplete = false, qualifiers = [];
  let candidates = [], sources = [], directoryIssues = [];
  const waiting = status => ({ status, name: prompt, characterName: name, pending: true, candidates, sources, incomplete });
  function fallback() {
    return resolved(prompt, work, { status: 'work_fallback', scope: 'work', characterName: name,
      workTag: work.title, workName, candidates, sources, incomplete, pending: incomplete || candidates.length > 1 });
  }
  function exact(c) {
    return resolved(prompt, { title: c.tag, category: 4 }, { characterName: name, scope: 'character',
      workTag: c.workTag, workName: workName || c.workName, sources });
  }
  function workResult(pages) {
    if (pages.some(page => !page.complete)) return { status: 'incomplete' };
    return uniqueWork(pages.flatMap(page => page.rows));
  }
  function uniqueWork(matches) {
    const rows = distinct(matches);
    if (rows.length > 1) return { status: 'ambiguous_work' };
    return rows.length ? { status: 'unique', row: rows[0] } : { status: 'empty' };
  }
  const workFor = async words => workResult(await Promise.all(unique(words).map(word => lookup(word, 3))));
  function unresolvedWork(result) {
    if (result.overflow && result.row) {
      incomplete = true;
      return { ...waiting('unconfirmed'), workTag: result.row.title };
    }
    if (result.status === 'incomplete') { incomplete = true; return waiting('unconfirmed'); }
    if (result.status === 'ambiguous_work') return waiting(result.status);
  }
  async function choices(rows, label) {
    const results = await Promise.allSettled(rows.filter(r => r.category === 4).map(r => candidate(r, work?.title, label)));
    parent?.throwIfAborted();
    if (results.some(r => r.status === 'rejected')) incomplete = true;
    return results.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
  }
  const records = async (word, type) => {
    const results = await Promise.allSettled([bangumi(word, type, read, workName), wikidata(word, type, read, workName)]);
    results.forEach((r, i) => {
      const error = r.status === 'rejected' ? r.reason : r.value.error;
      if (error) directoryIssues.push({ channel: ['Bangumi', 'Wikidata'][i],
        code: error.name === 'TimeoutError' ? 'TIMEOUT' : error.code || 'FAILED', retryAt: error.retryAt });
    });
    const pages = results.filter(r => r.status === 'fulfilled').map(r => r.value);
    return { records: pages.flatMap(p => p.records), complete: pages.every(p => p.complete) &&
      !results.some(r => r.status === 'rejected' && r.reason?.code === 'INCOMPLETE'),
      unavailable: pages.length !== results.length };
  };
  async function mappedWork(words, requireAll) {
    const pages = [];
    const spellings = [];
    let overflow = false;
    for (const word of unique(words).slice(0, 2)) {
      const directory = await records(word, 'subjects');
      if (!directory.complete || requireAll && directory.unavailable) return { status: 'incomplete' };
      for (const r of directory.records.filter(r => r.exact)) {
        const aliases = r.names.filter(n => key(n) !== key(word));
        if (aliases.length > 4) overflow = true;
        for (const alias of aliases.slice(0, 4)) {
          spellings.push(alias);
          const page = await lookup(alias, 3);
          pages.push(page);
          if (page.rows.length) sources.push(r.source + ':' + r.id);
        }
      }
    }
    const result = workResult(pages);
    if (overflow && !result.row) return { status: 'incomplete' };
    return { ...result, spellings, overflow };
  }
  async function findWork(labels, aliases, requireAll = false) {
    // Check every spelling supplied by the user. Generated translations are
    // only needed when the explicit labels have no verified copyright.
    const checks = await Promise.allSettled(labels.map(async label => {
      let result = await workFor([label]);
      if (labels.length > 1 && result.status === 'empty') result = await mappedWork([label], true);
      return result;
    }));
    parent?.throwIfAborted();
    const checked = checks.map(check => check.status === 'fulfilled' ? check.value : { status: 'incomplete' });
    const blocked = checked.find(r => r.status === 'incomplete') || checked.find(r => r.status === 'ambiguous_work');
    if (blocked) return blocked;
    const hits = checked.filter(r => r.row);
    if (hits.length) return { ...uniqueWork(hits.map(r => r.row)), spellings: hits.flatMap(r => r.spellings || []),
      overflow: hits.some(r => r.overflow) };
    const other = await workFor(aliases.filter(w => !labels.includes(w)).slice(0, 6));
    return other.status === 'empty' ? mappedWork(aliases, requireAll || labels.length > 1) : other;
  }
  async function characterMatches(alias, label) {
    const queries = [alias, ...qualifiers.map(title => alias + '(' + title + ')')];
    const results = await Promise.allSettled(queries.map(word => lookup(word, 4, work?.title)));
    parent?.throwIfAborted();
    const pages = results.filter(r => r.status === 'fulfilled').map(r => r.value);
    if (pages.length !== results.length || pages.some(p => !p.complete)) incomplete = true;
    return choices(distinct(pages.flatMap(p => p.rows)), label);
  }
  async function mappedCharacters() {
    const hits = [...candidates], suggested = [];
    const directory = await records(name, 'characters');
    if (!directory.complete) incomplete = true;
    for (const r of directory.records) {
      if (!r.exact && !work) continue;
      const names = unique([r.label, ...r.names]);
      const aliases = names.slice(0, 6);
      if (names.length > aliases.length) incomplete = true;
      const batch = r.exact ? 3 : 1;
      for (let i = 0; i < aliases.length; i += batch) {
        const matches = await Promise.all(aliases.slice(i, i + batch).map(alias => characterMatches(alias, r.label)));
        const verified = matches.flat();
        for (const c of verified) {
          sources.push(r.source + ':' + r.id);
          let originalAlias = true;
          if (r.needsOriginalAlias) {
            try {
              const page = await api('wiki_pages/' + encodeURIComponent(c.tag), { only: 'title,other_names' });
              originalAlias = page?.title === c.tag && Array.isArray(page.other_names) && page.other_names.some(n => key(n) === key(name));
            } catch {
              parent?.throwIfAborted();
              incomplete = true;
              continue;
            }
          }
          if (r.exact && r.complete && originalAlias) hits.push(c);
          else if (work) suggested.push(c);
        }
        if (!r.exact && verified.length === 1) break;
      }
    }
    const dedup = rows => [...new Map(rows.map(c => [c.tag, c])).values()];
    candidates = dedup([...hits, ...suggested]);
    const matches = dedup(hits);
    if (!incomplete && matches.length === 1 && candidates.length === 1) return exact(matches[0]);
    if (!work && candidates.length) {
      return waiting(new Set(matches.map(c => c.workTag)).size > 1 ? 'ambiguous_character' : 'unconfirmed');
    }
  }
  async function run() {
    if (title) {
      const { labels, aliases } = workHints(title);
      const result = await findWork(labels, aliases);
      const blocked = unresolvedWork(result);
      if (blocked) return blocked;
      work = result.row;
      return work ? resolved(prompt, work, { sources }) : waiting('unconfirmed');
    }
    if (!pair?.series) {
      const page = await lookup(subject);
      if (!page.complete) { incomplete = true; return waiting('unconfirmed'); }
      if (page.rows.length === 1) {
        const row = page.rows[0];
        const c = row.category === 4 && await candidate(row);
        if (row.category === 4 && !c) return waiting('unconfirmed');
        return resolved(prompt, row, c ? { characterName: subject, workTag: c.workTag, workName: c.workName } : {});
      }
      if (page.rows.length > 1) {
        if (page.rows.filter(r => r.category === 3).length > 1) return waiting('ambiguous_work');
        candidates = await choices(page.rows);
        return waiting(new Set(candidates.map(c => c.workTag)).size > 1 ? 'ambiguous_character' : 'unconfirmed');
      }
      // An unmarked title can contain spaces. Try whole prefixes and suffixes
      // only after a miss on the entire subject, keeping the other side intact.
      const words = subject.split(/\s+/u);
      if (words.length >= 2 && words.length <= 6) {
        const splits = [];
        for (let i = 1; i < words.length; i++) {
          const a = words.slice(0, i).join(' '), b = words.slice(i).join(' ');
          splits.push([a, b], [b, a]);
        }
        const results = await Promise.all(splits.map(async ([name, series]) => ({ name, series, result: await workFor([series]) })));
        for (const { result } of results) {
          const blocked = unresolvedWork(result);
          if (blocked) return blocked;
        }
        const hits = results.filter(h => h.result.row);
        if (hits.length > 1) return waiting('ambiguous_work');
        if (hits.length) { pair = hits[0]; name = pair.name; work = pair.result.row; }
      }
      if (!pair?.series) {
        const character = await mappedCharacters();
        if (character) return character;
        const mapped = await mappedWork([subject]);
        const blocked = unresolvedWork(mapped);
        if (blocked) return blocked;
        return mapped.row ? resolved(prompt, mapped.row, { sources }) : hint?.pending || incomplete ? waiting('unconfirmed') : null;
      }
    }
    workName = pair.series;
    let works = unique([...(pair.aliases || []), workName]);
    if (!work) {
      const directions = [{ name, series: workName, aliases: works, labels: pair.labels || [workName] }];
      if (pair.reversible) directions.push({ name: workName, ...workHints(name) });
      const results = await Promise.all(directions.map(async direction => ({
        ...direction, ...await findWork(direction.labels, direction.aliases, pair.reversible)
      })));
      const partial = results.find(r => r.status === 'incomplete');
      if (partial) return unresolvedWork(partial);
      const matches = results.filter(r => r.row);
      if (matches.length > 1 || results.some(r => r.status === 'ambiguous_work')) return waiting('ambiguous_work');
      if (matches.length) {
        const direction = matches[0];
        incomplete ||= Boolean(direction.overflow);
        work = direction.row;
        name = direction.name;
        workName = direction.series;
        works = [...direction.aliases, ...(direction.spellings || [])];
      }
    }
    if (!work) return waiting('unconfirmed');
    const labels = unique([workName, work.title, ...works]);
    qualifiers = labels.slice(0, 5);
    incomplete ||= labels.length > qualifiers.length;
    candidates = await characterMatches(name);
    return await mappedCharacters() || fallback();
  }
  let value;
  try { value = await run(); }
  catch (error) {
    if (parent?.aborted && parent.reason?.name !== 'TimeoutError') parent.throwIfAborted();
    incomplete = true;
    value = work ? fallback() : { ...waiting('source_unavailable'), unavailable: true };
    value.code = error.name === 'TimeoutError' ? 'TIMEOUT' : error.code || 'FAILED';
    value.retryAt = error.retryAt;
  } finally { budget.close(); }
  if (value) {
    value.sources = unique(['Danbooru', ...sources]);
    if (directoryIssues.length) value.directoryIssues = directoryIssues;
  }
  const ttl = value?.id && value.status !== 'work_fallback' ? 600000 : 15000;
  if (store.size >= 256) store.delete(store.keys().next().value);
  store.set(prompt, { value, until: Math.max(Date.now() + ttl, value?.retryAt || 0) });
  return value;
}

// The planner can point to a specific page missing from the reverse index.
// Verify both tokens, the original labels on those pages and copyright ownership.
async function verifyProposal(prompt, hint, prior, proposal, fetchFn, parent) {
  if (!proposal?.every(token) || proposal.length !== 2 ||
      ['ambiguous_work', 'ambiguous_character'].includes(prior?.status) || prior?.candidates?.length || prior?.incomplete) return null;
  const name = prior?.characterName || hint?.name || cleanSearchSubject(prompt);
  const series = prior?.workName || hint?.series;
  const timer = deadline(3200, parent);
  const index = booruIndex(reader(fetchFn, timer.signal));
  async function verify(title, category, labels) {
    const row = await index.typed(title);
    if (row?.category !== category) return;
    const target = await index.canonical(row);
    if (target.category !== category) return;
    const page = await index.api('wiki_pages/' + encodeURIComponent(target.title), { only: 'title,body,other_names' });
    const names = [target.title, ...(category === 4 ? [titlePart(target.title)] : []),
      ...(page?.title === target.title && Array.isArray(page.other_names) ? page.other_names : [])];
    if (labels.length && !labels.some(s => names.some(n => key(n) === key(s)))) return;
    return { ...target, body: page?.title === target.title && page.body };
  }
  try {
    const [char, work] = await Promise.all([verify(proposal[0], 4, unique([name, series && name + '(' + series + ')'])),
      verify(proposal[1], 3, unique([series, ...(hint?.aliases || [])]))]);
    if (!work || !char || prior?.workTag && work.title !== prior.workTag || !await index.candidate(char, work.title)) return null;
    return resolved(prompt, char, { scope: 'character', characterName: name, workTag: work.title,
      workName: series || titlePart(work.title), sources: ['Model', 'Danbooru'] });
  } catch { if (parent?.reason?.name !== 'TimeoutError') parent?.throwIfAborted(); return null; }
  finally { timer.close(); }
}

// Safebooru can independently verify a literal, explicitly qualified name
// even when Danbooru has no translation. Never use fuzzy autocomplete values.
async function literalSafePair(prompt, pair, fetchFn, parent) {
  if (!pair?.series || ![pair.name, pair.series].every(s => /^[A-Za-z][A-Za-z0-9 _:'!-]{0,79}$/u.test(s))) return null;
  const name = slug(pair.name), work = slug(pair.series), title = name + '_(' + work + ')';
  const timer = deadline(1800, parent);
  async function body(path) {
    return within((async () => {
      const r = await fetchFn('https://safebooru.org/' + path, { signal: timer.signal, redirect: 'error' });
      if (!r.ok) throw Error('Safebooru tag index unavailable');
      return r.text();
    })(), timer.signal);
  }
  async function typed(tag, category) {
    const xml = await body('index.php?page=dapi&s=tag&q=index&name=' + encodeURIComponent(tag));
    return [...xml.matchAll(/<tag\s+([^>]+)>/gu)].some(([, attrs]) =>
      attrs.match(/\bname="([^"]+)"/u)?.[1] === tag && attrs.match(/\btype="(\d+)"/u)?.[1] === category);
  }
  try {
    const suggestions = JSON.parse(await body('autocomplete.php?q=' + encodeURIComponent(name)));
    if (!Array.isArray(suggestions) || !suggestions.some(row => row.value === title)) return null;
    if (!(await Promise.all([typed(title, '4'), typed(work, '3')])).every(Boolean)) return null;
    return { id: 'safebooru:' + title, tag: title, category: 4, name: prompt, scope: 'character', status: 'exact_character',
      characterName: pair.name, workName: pair.series, workTag: work, sources: ['Safebooru'], safebooru: [title, work] };
  } catch { if (parent?.reason?.name !== 'TimeoutError') parent?.throwIfAborted(); return null; }
  finally { timer.close(); }
}

module.exports = { resolveTag, verifyProposal, literalSafePair };
