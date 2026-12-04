'use strict';

// Records model the public API response shapes. No network or API keys.
function identityIndex({ pages = {}, types = {}, aliases = {}, articles = {}, bangumi = {}, relations = {}, entities = {}, serve } = {}) {
  const calls = [];
  const fetchFn = async (url, options) => {
    const u = new URL(url), q = u.searchParams;
    calls.push({ u, options });
    const response = await serve?.(u, options);
    if (response) return response;
    const json = Response.json.bind(Response);
    if (u.host === 'api.bgm.tv') {
      if (u.pathname.startsWith('/v0/characters/')) return json(relations[u.pathname.split('/')[3]] || []);
      if (u.pathname.endsWith('/characters') && u.pathname.startsWith('/v0/subjects/')) return json([]);
      if (options.method !== 'POST' || q.get('limit') !== '4') throw Error('Invalid Bangumi search request');
      const rows = bangumi[u.pathname + '/' + JSON.parse(options.body).keyword] || [];
      return json({ data: rows, total: rows.length, offset: 0, limit: 4 });
    }
    if (u.host === 'www.wikidata.org') {
      if (q.get('action') === 'wbsearchentities') return json({ search: Object.values(entities)
        .filter(e => Object.values(e.labels).some(n => n.value === q.get('search'))).map(({ id }) => ({ id })) });
      if (q.get('action') === 'wbgetentities') return json({ entities: Object.fromEntries(q.get('ids').split('|').map(id => [id, entities[id]])) });
      throw Error('Invalid Wikidata request');
    }
    if (u.host === 'danbooru.donmai.us') {
      if (u.pathname === '/wiki_pages.json') return json(pages[q.get('search[other_names_match]')] || []);
      if (u.pathname === '/tags.json') {
        const name = q.get('search[name]');
        return json(types[name] === undefined ? [] : [{ name, category: types[name] }]);
      }
      if (u.pathname === '/tag_aliases.json') return json(aliases[q.get('search[antecedent_name]')] || []);
      if (u.pathname.startsWith('/wiki_pages/')) {
        const title = decodeURIComponent(u.pathname.slice('/wiki_pages/'.length, -5));
        return json({ title, other_names: articles[title] || [] });
      }
      if (u.pathname === '/tag_implications.json') return json([]);
      throw Error('Unexpected Booru endpoint');
    }
    if (u.host === 'wallhaven.cc') return require('./wallhaven-directory').directoryResponse(u, []);
    return json([]);
  };
  return { fetchFn, calls };
}
module.exports = { identityIndex };
