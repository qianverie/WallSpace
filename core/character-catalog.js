'use strict';

// Used by both the sandboxed renderer and the main process. Each site's tuple
// contains its own exact character and copyright tokens.
const characterCatalog = (() => {
  const version = 1;
  const characters = [
    {
      id: 'togawa_sakiko', workId: 'bang-dream', name: '丰川祥子',
      names: ['丰川祥子', '豐川祥子', '豊川祥子', '豊川 祥子', 'とがわ さきこ', 'とがわさきこ', 'Togawa Sakiko', 'Sakiko Togawa', '祥子大小姐', '小祥', '祥ちゃん', 'Oblivionis'],
      works: ['BanG Dream', 'MyGO', 'Ave Mujica', 'バンドリ'],
      safebooru: ['togawa_sakiko', 'bang_dream!'], konachan: ['togawa_sakiko', 'bang_dream!']
    }, {
      id: 'hatsune_miku', workId: 'vocaloid', name: '初音未来',
      names: ['初音未来', '初音未來', '初音ミクちゃん', '初音ミク', '初音', 'Hatsune Miku', 'Miku Hatsune', '葱公主', '蔥公主'],
      works: ['Vocaloid', 'ピアプロ'], wallhavenTag: { id: 3, name: 'Hatsune Miku' },
      safebooru: ['hatsune_miku', 'vocaloid'], konachan: ['hatsune_miku', 'vocaloid']
    }, {
      id: 'frieren', workId: 'sousou-no-frieren', name: '芙莉莲',
      names: ['芙莉莲', '芙莉蓮', '芙丽莲', '芙麗蓮', 'フリーレン', 'Frieren', '芙芙'],
      works: ['葬送的芙莉莲', '葬送的芙莉蓮', '葬送のフリーレン', 'Sousou no Frieren', "Frieren Beyond Journey’s End"],
      safebooru: ['frieren', 'sousou_no_frieren'], konachan: ['frieren', 'sousou_no_frieren']
    }, {
      id: 'firefly_hsr', workId: 'honkai-star-rail', name: '流萤',
      names: ['流萤', '流螢', 'ホタル', 'Firefly', '格拉默铁骑', '格拉默鐵騎'],
      works: ['崩坏星穹铁道', '崩壞星穹鐵道', '星穹铁道', '星穹鐵道', '崩铁', '崩鐵', '崩壊スターレイル', 'スターレイル', 'Honkai Star Rail', 'HSR'],
      ambiguous: true, safebooru: ['firefly_(honkai:_star_rail)', 'honkai:_star_rail'],
      konachan: ['firefly_(honkai:_star_rail)', 'honkai:_star_rail']
    }
  ];
  const normalize = value => String(value || '').normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const compact = value => normalize(value).replace(/(?<=[\p{Script=Han}\p{Script=Katakana}]) (?=[\p{Script=Han}\p{Script=Katakana}])/gu, '');
  const contains = (query, name) => /[a-z]/.test(name)
    ? (' ' + query + ' ').includes(' ' + name + ' ') : query.includes(name);
  function near(query, name) {
    if (Math.abs(query.length - name.length) > 1 || name.length < 3) return false;
    let i = 0, j = 0, edits = 0;
    while (i < query.length && j < name.length) {
      if (query[i] === name[j]) { i++; j++; continue; }
      if (++edits > 1) return false;
      if (query.length >= name.length) i++;
      if (query.length <= name.length) j++;
    }
    return edits + query.length - i + name.length - j <= 1;
  }
  function identify(value) {
    const query = compact(value).replace(/(?:的?高清)?壁[纸紙]|\b(?:wallpapers?|4k|uhd)\b/gu, ' ').trim();
    if (!query) return null;
    const works = characters.filter(c => c.works.some(w => contains(query, compact(w))));
    if (!works.length && /萤火虫|螢火蟲|昆虫|昆蟲|\b(?:insects?|beetles?)\b/u.test(query)) {
      if (characters.find(c => c.id === 'firefly_hsr').names.some(n => contains(query, compact(n)))) return null;
    }
    const hits = characters.filter(c => c.names.some(n => {
      const name = compact(n);
      // A series title containing the lead's name is not evidence for the lead
      // when a different character follows it.
      const subject = works.includes(c) ? c.works.reduce((rest, w) => rest.replace(compact(w), ' '), query).trim() : query;
      // Short aliases must stand alone or be qualified by a known title.
      if (['初音', '芙芙', '小祥'].includes(name)) return query === name || works.includes(c) && contains(subject, name);
      return contains(subject, name);
    }));
    if (hits.length === 1) {
      const c = hits[0];
      const foreignWork = /原神|鸣潮|鳴潮|genshin impact|wuthering waves/.test(query);
      const pending = foreignWork || (c.id === 'frieren' && query === '芙芙') || works.some(w => w !== c) || (c.ambiguous && !works.includes(c));
      return { ...c, pending: Boolean(pending) };
    }
    if (works.length === 1 && !hits.length) {
      const aliases = works[0].works.map(compact);
      const series = aliases.find(w => contains(query, w));
      const name = query.replace(series, '').trim();
      if (name) return { name, series, aliases };
    }
    if (works.length) return { pending: true };
    if (['祥子', 'sakiko', 'miku', 'ミク'].includes(query)) return { pending: true };
    if (/^(?:sakiko toyo?[kg]awa|toyo?[kg]awa sakiko)$/.test(query)) return { pending: true };
    if (hits.length || characters.some(c => c.names.some(n => near(query, compact(n))))) return { pending: true };
    return null;
  }
  return { version, characters, identify };
})();
if (typeof module === 'object') module.exports = characterCatalog;
