'use strict';

const { deadline, within, probe } = require('./fetch');
const { cleanSearchSubject, characterQuery, standaloneWork, workHints } = require('../renderer/search');
const { bangumi, wikidata, key } = require('./multilingual-names');

const cache = new Map();
const token = s => typeof s === 'string' && /^[^\s*~\-][^\s*~]{0,149}$/u.test(s);
const slug = s => key(s).replace(/ /gu, '_');
const suffix = s => s.match(/_\((.+)\)$/u)?.[1];
const titlePart = s => s.replace(/_\(.+\)$/u, '').replace(/_/gu, ' ');
const distinct = rows => [...new Map(rows.map(row => [row.title, row])).values()];
const unique = values => [...new Set(values.filter(Boolean))];

function hasNextLink(header, url) {
  if (!header) return false;
  // Consume whole URI references and quoted parameter values before reading
  // delimiters. A later anchor in the same link can change the rel's context.
  const parts = /<[^>]*>|,|;\s*([^=;,\s]+)(?:\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^,;\s]+)))?/gu;
  const current = new URL(url);
  let inLink = false, rel, anchor;
  const nextForCurrent = () => rel?.toLowerCase().split(/ +/u).includes('next') &&
    (anchor === undefined || URL.parse(anchor, current)?.href === current.href);
  for (const [part, name, quoted, bare] of header.matchAll(parts)) {
    if (part === ',' || part.startsWith('<')) {
      if (nextForCurrent()) return true;
      inLink = part !== ',';
      rel = anchor = undefined;
    } else if (inLink) {
      const value = quoted?.replace(/\\(.)/gu, '$1') ?? bare ?? '';
      if (name.toLowerCase() === 'rel') rel ??= value;
      if (name.toLowerCase() === 'anchor') anchor ??= value;
    }
  }
  return Boolean(nextForCurrent());
}

function throwIfCancelled(signal, error) {
  if (signal?.aborted && signal.reason?.name !== 'TimeoutError') signal.throwIfAborted();
  if (error?.name === 'AbortError') throw error;
}

async function collect(promises) {
  const results = await Promise.all(promises.map(probe));
  const error = results.find(r => r.error)?.error;
  return { values: results.map(r => r.value).filter(Boolean), complete: !error, error };
}

function reader(fetchFn, parent) {
  const requests = new Map();
  const canceled = new AbortController();
  const signal = AbortSignal.any([parent, canceled.signal]);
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
          if (response.status === 206 || hasNextLink(response.headers?.get?.('link'), url)) throw Object.assign(Error('Partial page'), { code: 'INCOMPLETE' });
          return JSON.parse(await response.text());
        })(), timer.signal);
      } catch (error) {
        if (error.name === 'AbortError' && !timer.signal.aborted) canceled.abort(error);
        if (retried || signal.aborted || error.name !== 'TimeoutError' || new URL(url).hostname !== 'danbooru.donmai.us') throw error;
        retried = true;
      } finally { timer.close(); }
    }
  }
  function read(url, options = {}) {
    if (signal.aborted) return Promise.reject(signal.reason);
    const id = url + (options.body || '');
    if (!requests.has(id)) requests.set(id, fetchJson(url, options));
    return requests.get(id);
  }
  return { read, signal };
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
    const directWord = /^[\x21-\x7e ]+$/u.test(word);
    const reverse = await probe(api('wiki_pages', { 'search[other_names_match]': word, limit: 20,
      only: body ? 'title,body,other_names,tag[category]' : 'title,other_names,tag[category]' }));
    const list = reverse.error ? [] : reverse.value;
    if (!Array.isArray(list)) throw Error('Invalid Danbooru Wiki page');
    if (list.length >= 20 || list.some(r => !r || !token(r.title) || !Array.isArray(r.other_names) ||
        !Object.hasOwn(r, 'tag') || r.tag && !Number.isInteger(r.tag.category))) return { rows: [], complete: false };
    const relevant = r => (category === undefined || r.category === category) &&
      (!work || !suffix(r.title) || suffix(r.title) === work);
    const rows = list.filter(r => r.other_names.some(n => key(n) === key(word)) && [0, 3, 4].includes(r.tag?.category))
      .map(r => ({ title: r.title, category: r.tag.category, body: r.body })).filter(relevant);
    let error = reverse.error;
    if (directWord && !rows.some(row => row.title === slug(word))) {
      const direct = await probe(typed(slug(word)));
      error ||= direct.error;
      if (direct.value && relevant(direct.value)) rows.push(direct.value);
    }
    if (error && error.code !== 'INCOMPLETE' && !rows.length) throw error;
    if (rows.length > 8) return { rows: [], complete: false };
    const checked = await collect(rows.map(row => canonical(row, category !== 3)));
    if (checked.error && !checked.values.length && checked.error.code !== 'INCOMPLETE') throw checked.error;
    return { rows: distinct(checked.values).filter(relevant), complete: !error && checked.complete };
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
      if (!Array.isArray(links) || links.length >= 20) return { complete: false };
      targets = unique(links.filter(link => link.status === 'active' && link.antecedent_name === row.title)
        .map(link => link.consequent_name));
      if (targets.length > 8) return { complete: false };
    }
    const types = await collect(targets.map(typed));
    const checked = await collect(types.values.filter(t => t.category === 3).map(t => canonical(t)));
    const works = distinct(checked.values).filter(t => t.category === 3);
    return { workTag: works.length === 1 ? works[0].title : undefined, complete: types.complete && checked.complete };
  }
  async function candidate(row, work, label) {
    if (work && !await owns(row, work)) return null;
    const { workTag, complete } = work ? { workTag: work, complete: true } : await inferredWork(row);
    const match = workTag && { tag: row.title, workTag, name: label || titlePart(row.title), workName: titlePart(workTag) };
    return { match, complete };
  }
  return { api, typed, canonical, lookup, candidate, owns };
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
  const { read, signal } = reader(fetchFn, budget.signal);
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
  function workResult(pages, partial = false) {
    const result = uniqueWork(pages.flatMap(page => page.rows));
    partial ||= pages.some(page => !page.complete);
    if (partial && result.status === 'empty') return { status: 'incomplete', incomplete: true };
    return { ...result, incomplete: partial };
  }
  function uniqueWork(matches) {
    const rows = distinct(matches);
    if (rows.length > 1) return { status: 'ambiguous_work' };
    return rows.length ? { status: 'unique', row: rows[0] } : { status: 'empty' };
  }
  async function workFor(words) {
    const pages = await collect(unique(words).map(word => lookup(word, 3)));
    return workResult(pages.values, !pages.complete);
  }
  function unresolvedWork(result) {
    incomplete ||= Boolean(result.incomplete);
    if (result.status === 'ambiguous_work') return waiting(result.status);
    if (incomplete) {
      return result.row ? { ...waiting('unconfirmed'), workTag: result.row.title } : waiting('unconfirmed');
    }
  }
  async function choices(rows, label) {
    const checked = await collect(rows.filter(r => r.category === 4).map(r => candidate(r, work?.title, label)));
    if (!checked.complete || checked.values.some(r => !r.complete)) incomplete = true;
    return checked.values.map(r => r.match).filter(Boolean);
  }
  async function records(word, type) {
    async function directory(channel, search) {
      let membershipError;
      // A failed membership check excludes that record. Let the directory
      // finish checking other records and carry the error alongside its page.
      async function readDirectory(url, options) {
        try { return await read(url, options); }
        catch (error) {
          throwIfCancelled(parent, error);
          const { pathname, searchParams } = new URL(url);
          const subjects = /^\/v0\/characters\/\d+\/subjects$/u.test(pathname);
          const origins = searchParams.get('action') === 'wbgetentities' && searchParams.get('props') === 'labels|aliases';
          if (!subjects && !origins) throw error;
          membershipError ||= error;
          return subjects ? [] : { entities: {} };
        }
      }
      const { value, error } = await probe(search(word, type, readDirectory, workName));
      const issue = error || value?.error || membershipError;
      throwIfCancelled(parent, issue);
      if (issue) directoryIssues.push({ channel, code: issue.name === 'TimeoutError' ? 'TIMEOUT' : issue.code || 'FAILED',
        retryAt: issue.retryAt, cause: issue });
      return { records: value?.records || [], complete: value ? value.complete && !membershipError : error.code !== 'INCOMPLETE',
        unavailable: !value };
    }
    const pages = await Promise.all([directory('Bangumi', bangumi), directory('Wikidata', wikidata)]);
    return { records: pages.flatMap(p => p.records), complete: pages.every(p => p.complete), unavailable: pages.some(p => p.unavailable) };
  }
  async function mappedWork(words, requireAll) {
    const pages = [];
    const spellings = [];
    const labels = unique(words);
    let partial = labels.length > 2;
    for (const word of labels.slice(0, 2)) {
      const directory = await records(word, 'subjects');
      partial ||= !directory.complete || Boolean(requireAll && directory.unavailable);
      for (const r of directory.records.filter(r => r.exact)) {
        const aliases = r.names.filter(n => key(n) !== key(word));
        if (aliases.length > 4) partial = true;
        for (const alias of aliases.slice(0, 4)) {
          spellings.push(alias);
          const check = await probe(lookup(alias, 3));
          if (check.error) { partial = true; continue; }
          pages.push(check.value);
          if (check.value.rows.length) sources.push(r.source + ':' + r.id);
        }
      }
    }
    return { ...workResult(pages, partial), spellings };
  }
  async function findWork(labels, aliases, requireAll = false) {
    // Check every spelling supplied by the user. Generated translations are
    // only needed when the explicit labels have no verified copyright.
    const checked = await Promise.all(labels.map(async label => {
      let result = await workFor([label]);
      if (labels.length > 1 && result.status === 'empty') result = await mappedWork([label], true);
      return result;
    }));
    const hits = checked.filter(r => r.row);
    const partial = checked.some(r => r.incomplete);
    if (checked.some(r => r.status === 'ambiguous_work')) return { status: 'ambiguous_work', incomplete: partial };
    if (hits.length) {
      const result = uniqueWork(hits.map(r => r.row));
      if (result.row && checked.some(r => r.status === 'incomplete')) result.status = 'incomplete';
      return { ...result, spellings: hits.flatMap(r => r.spellings || []), incomplete: partial };
    }
    const alternatives = aliases.filter(w => !labels.includes(w));
    const other = await workFor(alternatives.slice(0, 6));
    const result = other.row || other.status === 'ambiguous_work' ? other : await mappedWork(aliases, requireAll || labels.length > 1);
    if (partial || other.incomplete || alternatives.length > 6) {
      result.incomplete = true;
      if (result.status === 'empty') result.status = 'incomplete';
    }
    return result;
  }
  async function characterMatches(alias, label) {
    const queries = [alias, ...qualifiers.map(title => alias + '(' + title + ')')];
    const pages = await collect(queries.map(word => lookup(word, 4, work?.title)));
    if (!pages.complete || pages.values.some(p => !p.complete)) incomplete = true;
    return choices(distinct(pages.values.flatMap(p => p.rows)), label);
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
        const matches = await collect(aliases.slice(i, i + batch).map(alias => characterMatches(alias, r.label)));
        if (!matches.complete) incomplete = true;
        const verified = matches.values.flat();
        const previousSuggestions = suggested.length;
        for (const c of verified) {
          sources.push(r.source + ':' + r.id);
          let originalAlias = true;
          if (r.needsOriginalAlias) {
            try {
              const page = await api('wiki_pages/' + encodeURIComponent(c.tag), { only: 'title,other_names' });
              originalAlias = page?.title === c.tag && Array.isArray(page.other_names) && page.other_names.some(n => key(n) === key(name));
            } catch (error) {
              if (error.name === 'AbortError') throw error;
              incomplete = true;
              continue;
            }
          }
          if (r.exact && r.complete && originalAlias) hits.push(c);
          else if (work) suggested.push(c);
        }
        if (!r.exact && verified.length === 1 && suggested.length > previousSuggestions) break;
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
      incomplete ||= !page.complete;
      if (page.rows.length) {
        candidates = await choices(page.rows);
        const works = page.rows.filter(r => r.category === 3);
        if (works.length > 1) return waiting('ambiguous_work');
        const [row] = page.rows, [c] = candidates;
        if (page.rows.length === 1 && !incomplete && (row.category !== 4 || c)) {
          return resolved(prompt, row, c ? { characterName: subject, workTag: c.workTag, workName: c.workName } : {});
        }
        const pending = waiting(new Set(candidates.map(c => c.workTag)).size > 1 ? 'ambiguous_character' : 'unconfirmed');
        if (incomplete && works.length) pending.workTag = works[0].title;
        return pending;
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
        const hits = results.filter(h => h.result.row);
        incomplete ||= results.some(h => h.result.incomplete);
        if (hits.length > 1 || results.some(h => h.result.status === 'ambiguous_work')) return waiting('ambiguous_work');
        if (hits.length) { pair = hits[0]; name = pair.name; work = pair.result.row; }
      }
      if (!pair?.series) {
        const character = await mappedCharacters();
        if (character) return character;
        const mapped = await mappedWork([subject]);
        const blocked = unresolvedWork(mapped);
        if (blocked) return blocked;
        return mapped.row ? resolved(prompt, mapped.row, { sources }) : hint?.pending ? waiting('unconfirmed') : null;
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
      incomplete ||= results.some(r => r.incomplete);
      const matches = results.filter(r => r.row);
      if (matches.length > 1 || results.some(r => r.status === 'ambiguous_work')) return waiting('ambiguous_work');
      const partial = results.find(r => r.status === 'incomplete');
      if (partial) return unresolvedWork(partial);
      if (matches.length) {
        const direction = matches[0];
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
    throwIfCancelled(parent, error);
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
  throwIfCancelled(parent, signal.reason);
  if (store.size >= 256) store.delete(store.keys().next().value);
  store.set(prompt, { value, until: Math.max(Date.now() + ttl, value?.retryAt || 0) });
  return value;
}

// The planner can point to a specific page missing from the reverse index.
// Verify both tokens, the original labels on those pages and copyright ownership.
async function verifyProposal(prompt, hint, prior, proposal, fetchFn, parent) {
  throwIfCancelled(parent);
  if (!proposal?.every(token) || proposal.length !== 2 ||
      ['ambiguous_work', 'ambiguous_character'].includes(prior?.status) || prior?.candidates?.length || prior?.incomplete) return null;
  const name = prior?.characterName || hint?.name || cleanSearchSubject(prompt);
  const series = prior?.workName || hint?.series;
  const timer = deadline(3200, parent);
  const { read } = reader(fetchFn, timer.signal);
  const index = booruIndex(read);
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
    if (!work || !char || prior?.workTag && work.title !== prior.workTag || !await index.owns(char, work.title)) return null;
    throwIfCancelled(parent);
    return resolved(prompt, char, { scope: 'character', characterName: name, workTag: work.title,
      workName: series || titlePart(work.title), sources: ['Model', 'Danbooru'] });
  } catch (error) {
    throwIfCancelled(parent, error);
    return null;
  } finally { timer.close(); }
}

// Safebooru can independently verify a literal, explicitly qualified name
// even when Danbooru has no translation. Never use fuzzy autocomplete values.
async function literalSafePair(prompt, pair, fetchFn, parent) {
  throwIfCancelled(parent);
  if (!pair?.series || ![pair.name, pair.series].every(s => /^[A-Za-z][A-Za-z0-9 _:'!-]{0,79}$/u.test(s))) return null;
  const name = slug(pair.name), work = slug(pair.series), title = name + '_(' + work + ')';
  const timer = deadline(1800, parent);
  async function body(path) {
    timer.signal.throwIfAborted();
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
    throwIfCancelled(parent);
    return { id: 'safebooru:' + title, tag: title, category: 4, name: prompt, scope: 'character', status: 'exact_character',
      characterName: pair.name, workName: pair.series, workTag: work, sources: ['Safebooru'], safebooru: [title, work] };
  } catch (error) {
    throwIfCancelled(parent, error);
    return null;
  } finally { timer.close(); }
}

module.exports = { resolveTag, verifyProposal, literalSafePair };
