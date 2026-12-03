'use strict';

function directoryResponse(url, ids, pages = 1) {
  const q = url.searchParams.get('q').replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  const form = '<form action="https://wallhaven.cc/tag/search"><input name="q" value="' + q + '"></form>';
  const rows = ids.map(id => '<div class="taglist-tagmain"><span class="taglist-name"><a class="sfw" href="https://wallhaven.cc/tag/' +
    id + '">tag</a></span></div><div class="taglist-stats"></div>');
  const pager = pages === 1 ? '' : '<ul class="pagination" data-pagination="' +
    JSON.stringify({ total: pages, current: Number(url.searchParams.get('page')) }).replaceAll('"', '&quot;') + '"></ul>';
  const body = ids.length ? '<div id="taglist">' + rows.join('') + '</div>' :
    '<p class="pagination-notice"><i></i> There\'s nothing here…</p>';
  return new Response('<section id="content">' + form + body + pager + '</section>');
}

function tagResponse(tag) {
  return Response.json({ data: { alias: '', purity: 'sfw', ...tag } });
}

module.exports = { directoryResponse, tagResponse };
