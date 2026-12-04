'use strict';

const { probe } = require('./fetch');

// These directories propose alternate spellings. Only values attached to the
// same record as the input name can be passed on to tag verification.
const key = s => String(s || '').normalize('NFKC').trim().replace(/[_\s]+/gu, ' ').toLowerCase();
const uniqueNames = values => [...new Set(values.filter(s => typeof s === 'string' && s.trim() && s.length <= 150))];

function nearName(left, right) {
  const a = [...key(left)], b = [...key(right)];
  if (Math.min(a.length, b.length) < 3 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length >= b.length) i++;
    if (a.length <= b.length) j++;
  }
  return edits + a.length - i + b.length - j === 1;
}

function matchRecord(source, id, names, word, complete) {
  names = uniqueNames(names);
  const exact = names.find(n => key(n) === key(word));
  const label = exact || names.find(n => nearName(n, word));
  return label && { source, id, names, label, exact: Boolean(exact), complete };
}

function bangumiNames(row) {
  const names = [row.name, row.name_cn];
  for (const field of row.infobox || []) {
    if (!/^(?:别名|別名|(?:简体|繁体|簡體|繁體)?中文名|英文名|日文名|罗马字|羅馬字|alias(?:es)?)$/iu.test(field.key)) continue;
    const values = Array.isArray(field.value) ? field.value.map(entry => entry.v) : [field.value];
    for (const v of values) if (typeof v === 'string') names.push(...v.split('、'));
  }
  return uniqueNames(names);
}

async function preservePartialPage(complete, details) {
  try { return await details; }
  catch (error) {
    if (complete || error?.name === 'AbortError') throw error;
    return { records: [], complete, error };
  }
}

async function bangumi(word, type, read, work) {
  const result = await read('https://api.bgm.tv/v0/search/' + type + '?limit=4&offset=0', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword: word })
  });
  if (!Array.isArray(result?.data) || !Number.isSafeInteger(result.total)) throw Error('Invalid Bangumi search page');
  const rows = result.data.slice(0, 4);
  const complete = result.total === rows.length && result.data.length === rows.length;
  return preservePartialPage(complete, bangumiRecords(rows, complete, word, type, read, work));
}

async function bangumiRecords(rows, complete, word, type, read, work) {
  let checkedCast = false;
  if (type === 'characters' && work && !complete) {
    const subjects = await bangumi(work, 'subjects', read);
    const exact = subjects.records.filter(s => s.exact);
    if (exact.length && exact.length <= 2) {
      const lists = await Promise.all(exact.map(s => probe(read('https://api.bgm.tv/v0/subjects/' + s.id + '/characters'))));
      const reachable = lists.map(r => r.value).filter(Array.isArray);
      if (!reachable.length) throw lists.find(r => r.error)?.error || Error('Invalid Bangumi cast');
      const cast = reachable.flat();
      const ids = new Set(cast.map(c => c.id));
      rows = rows.filter(row => ids.has(row.id));
      checkedCast = true;
      const direct = cast.filter(c => matchRecord('Bangumi', c.id, [c.name], word, true));
      for (const c of direct.slice(0, 4)) if (!rows.some(row => row.id === c.id)) rows.push(c);
    }
  }
  const records = rows.flatMap(row => {
    if (!Number.isSafeInteger(row.id) || row.nsfw) return [];
    return matchRecord('Bangumi', row.id, bangumiNames(row), word, complete) || [];
  });
  if (type !== 'characters' || !work || checkedCast) return { records, complete };
  const memberships = await Promise.all(records.map(r => read('https://api.bgm.tv/v0/characters/' + r.id + '/subjects')));
  const members = records.filter((_, i) => Array.isArray(memberships[i]) &&
    memberships[i].some(s => [s.name, s.name_cn].some(n => key(n) === key(work))));
  return { records: members, complete };
}

async function wikidata(word, type, read, work) {
  const language = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(word) ? 'ja' : /\p{Script=Han}/u.test(word) ? 'zh' : 'en';
  const url = params => 'https://www.wikidata.org/w/api.php?' + new URLSearchParams({ format: 'json', ...params });
  const hits = await read(url({ action: 'wbsearchentities', search: word, language, type: 'item', limit: 4 }));
  if (!Array.isArray(hits?.search)) throw Error('Invalid Wikidata search page');
  const ids = hits.search.map(row => row.id).filter(id => /^Q[1-9]\d*$/u.test(id)).slice(0, 4);
  const complete = hits['search-continue'] === undefined && ids.length === hits.search.length;
  if (!ids.length) return { records: [], complete };
  const getEntities = (ids, claims = false) => read(url({ action: 'wbgetentities', ids: ids.join('|'),
    props: claims ? 'labels|aliases|claims' : 'labels|aliases', languages: 'zh|zh-hans|zh-hant|ja|en' }));
  return preservePartialPage(complete, wikidataRecords(ids, complete, word, type, getEntities, work));
}

async function wikidataRecords(ids, complete, word, type, getEntities, work) {
  const result = await getEntities(ids, true);
  if (!result?.entities) throw Error('Invalid Wikidata entities');
  const labels = entity => [...Object.values(entity.labels || {}), ...Object.values(entity.aliases || {}).flat()].map(field => field.value);
  const claimIds = (entity, property) => (entity.claims?.[property] || []).filter(c => c.rank !== 'deprecated')
    .map(c => c.mainsnak?.datavalue?.value?.id).filter(id => /^Q[1-9]\d*$/u.test(id));
  const records = ids.flatMap(id => {
    const entity = result.entities[id];
    if (entity?.id !== id || entity.missing !== undefined) return [];
    const classes = claimIds(entity, 'P31');
    if (classes.includes('Q5') || type === 'subjects' && classes.includes('Q95074')) return [];
    const record = matchRecord('Wikidata', id, labels(entity), word, complete);
    return record ? [{ ...record, needsOriginalAlias: type === 'characters' }] : [];
  });
  if (type !== 'characters' || !work) return { records, complete };
  const checked = await Promise.all(records.map(async r => {
    const entity = result.entities[r.id];
    const origins = claimIds(entity, 'P1441');
    if (!origins.length) return r;
    const works = await getEntities(origins.slice(0, 6));
    if (origins.some(id => works.entities?.[id]?.id === id && labels(works.entities[id]).some(n => key(n) === key(work)))) {
      return { ...r, needsOriginalAlias: !claimIds(entity, 'P31').includes('Q95074') };
    }
  }));
  return { records: checked.filter(Boolean), complete };
}

module.exports = { bangumi, wikidata, key };
