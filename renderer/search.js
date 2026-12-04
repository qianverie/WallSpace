'use strict';

const wallpaperSearch = (() => {
  const catalog = typeof module === 'object' ? require('../core/character-catalog') : characterCatalog;
  const cache = new WeakMap();
  const nameCache = new WeakMap();
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
  const stopWords = new Set(['and', 'the', 'in', 'by', 'of', 'on', 'for', 'with', 'from', 'a', 'an', 'to', 'unknown']);
  const animeSubject = /\b(anime|manga|waifu|chibi|vtuber|vocaloid|hatsune miku|miku hatsune|genshin impact)\b|动漫|動漫|动画|動畫|漫画|漫畫|二次元|アニメ|初音(?:未来|未來|ミク)/u;
  const drawnSubject = /\b(illustrations?|fan ?art|concept art|game art|artworks?|digital (?:art|paintings?)|paintings?|cartoons?|drawings?|wlop)\b|厚涂|厚塗|板绘|板繪|数字绘画|數字繪畫|数码绘画|數碼繪畫|插画|插畫|同人图|同人圖|手绘|手繪|イラスト/u;
  const renderSubject = /\b(cgi|3d(?:cg)?|cg|renders?|rendered|rendering|computer generated imagery)\b|虚拟渲染|虛擬渲染|三维渲染|三維渲染|ゲームcg/u;
  const photoSubject = /\b(photograph(?:s|y|ic)?|photos?|photoshoots?|shot on|(?:shot|taken|captured) with (?:an? |the )?camera|convention portraits?|live action|cosplayers?|cosplay|astrophotography|dslr|long exposure)\b|摄影|攝影|实拍|實拍|相[机機]拍[摄攝]|漫展现场人像|漫展現場人像|照片|写真|寫真|真人|実写/u;
  const animeMedium = /\b(?:anime|manga) (?:style|styled|art)\b|アニメ風|动漫画风|動漫畫風/u;
  const realPerson = /\b(celebrit(?:y|ies)|actors?|actress(?:es)?|singers?|cosplayers?)\b|明星|艺人|藝人|演员|演員|歌手|模特|有名人/u;
  const humanSubject = /\b(people|persons?|portraits?|females?|males?|women|woman|men|man|children|girls?|boys?|femboys?|models?)\b|女性|男性|女孩|男孩|人物|人像|肖像|少女|少年|ポートレート/u;
  const animalPerson = /\b(?:(?:cat|fox|wolf|bunny|rabbit|dog|horse) ?(?:girls?|boys?)|(?:animal|cat|fox|wolf|bunny|rabbit|dog|horse) ears?|kemonomimi|nekomimi)\b|(?:猫|貓|狐|狼|兔|犬|马|馬)娘|兔女郎|[兽獸猫貓狐狼兔]耳|獣耳|ケモミミ|猫耳/u;
  const animePeople = /\b(?:\d+\s*(?:girls?|boys?)|waifus?|vtubers?|virtual youtubers?|tingyun)\b|停[云雲]|美少女|美少年/u;
  const photoSources = new Set(['unsplash', 'pexels', 'bing', 'commons']);
  const genres = {
    landscape: /\b(landscapes?|scenery|mountains?|forests?|lakes?|oceans?|rivers?|beaches|waterfalls?|deserts?|sunsets?|sunrises?)\b|风景|風景|山脉|山脈|森林|树林|海洋|山水|瀑布|日落|日出|湖泊/u,
    animals: /\b(animals?|wildlife|cats?|kittens?|felines?|dogs?|pupp(?:y|ies)|shiba|dragons?|wyverns?|dinosaurs?|horses?|roosters?|chickens?|sharks?|snakes?|creatures?|crows?|ravens?|doves?|pigeons?|birds?|owls?|eagles?|fox(?:es)?|wolves|wolf|dolphins?|whales?|lions?|tigers?|pandas?|bears?|deer|totoros?|chinchillas?|rabbits?|bunn(?:y|ies)|butterfl(?:y|ies))\b|动物|動物|野生动物|栗鼠|毛丝鼠|毛絲鼠|トトロ|[神猛]兽|神獸|[龍龙]|海豚|鲸|鯨|蝴蝶|乌鸦|烏鴉|鸽|鴿|貓|猫|猫咪|小猫|狗|小狗|柴犬|鸟|鳥|狐狸|狼|虎|狮|熊猫|鹿|兔/u,
    architecture: /\b(architecture|cityscapes?|cities|city|buildings?|skyscrapers?|bridges?|castles?)\b|建筑|建築|城市|都市|楼宇|桥梁|天际线|街景/u,
    space: /\b(astronomy|galax(?:y|ies)|nebulae?|planets?|stars?|milky way|space)\b|太空|宇宙|星系|星云|行星|星空|銀河/u,
    abstract: /\b(abstract|minimal(?:ism|ist)?|geometr(?:ic|ical|y)|monochrome|gradients?|fractals?|textures?|light and shadow)\b|抽象|极简|極簡|几何|幾何|渐变|漸變|纹理|紋理|光影|ミニマル/u
  };

  const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
  const subjectText = value => normalize(value)
    .replace(/\b(?:portrait|landscape) (?:display|orientation|layout|mode|aspect ratio)\b|\b(?:orientation|layout) (?:portrait|landscape)\b/g, '').trim();
  const terms = value => normalize(value).split(' ').filter(Boolean);
  const matches = (entry, words) => words.every(word => entry.text.includes(word));

  const seriesNames = [
    ['鸣潮', '鳴潮', 'Wuthering Waves'], ['原神', 'Genshin Impact'],
    ['绝区零', '絕區零', 'Zenless Zone Zero'], ['明日方舟', 'Arknights'],
    ['崩坏星穹铁道', '崩坏 星穹铁道', '崩壞 星穹鐵道', '星穹铁道', '星穹鐵道', 'Honkai Star Rail'],
    ['碧蓝档案', '蔚蓝档案', '蔚藍檔案', 'Blue Archive']
  ];
  const workFamilies = [...seriesNames, ...catalog.characters.map(c => c.works)];
  // Preserve offsets in the original query while accepting separators in a title.
  const workMatchers = workFamilies.flatMap(names => names.map(series => {
    const pieces = series.match(/[\p{Script=Han}]|[\p{L}\p{N}]+/gu);
    const text = pieces.join('[\\s:・·_-]*');
    const pattern = /[a-z]/iu.test(series) ? '(?<![a-z0-9])' + text + '(?![a-z0-9])' : text;
    return { series, names, pattern: new RegExp(pattern, 'iu') };
  })).sort((a, b) => b.series.length - a.series.length);

  function hasName(text, name) {
    if (/^[\p{Script=Katakana}ー]+$/u.test(name)) {
      return new RegExp('(?<![\\p{Script=Katakana}ー])' + name + '(?![\\p{Script=Katakana}ー])', 'u').test(text);
    }
    return /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]/u.test(name)
      ? text.includes(name) : (' ' + text + ' ').includes(' ' + name + ' ');
  }

  function cleanSearchSubject(value) {
    return String(value || '').normalize('NFKC').trim().replace(/^(?:帮我找|幫我找|我想找|搜索|搜尋)(?:几张|幾張)?/u, '')
      .replace(/的?(?:高清)?壁[纸紙]|\b(?:wallpapers?|4k)\b/giu, ' ').trim();
  }

  function matchesTone(item, tone, defaultTone) {
    return !tone || tone === 'any' || (item.tone || defaultTone) === tone;
  }

  function favoriteMatches(item, words) {
    return words.length > 0 && matches(indexWithName(item, item.customName || ''), words);
  }

  function favoriteNameMatches(item, words) {
    return words.length > 0 && [item.title, item.customName].some(name => matches({ text: normalize(name) }, words));
  }

  function workHints(title) {
    const alternate = title.trim().match(/^(.+?)\s*\(([^()]+)\)$/u);
    const series = (alternate?.[1] || title).trim();
    const labels = alternate ? [alternate[2].trim(), series] : [series];
    // Reuse existing title hints, including for a new character or a quoted
    // abbreviation. Every proposed spelling still needs a typed lookup.
    const family = workFamilies.find(names => labels.some(label => names.some(w => normalize(w) === normalize(label)))) || [];
    const aliases = [...new Set([...labels, family[0], family.find(w => /[A-Za-z]/u.test(w)), ...family].filter(Boolean))];
    return { series, labels, aliases };
  }
  function workPair(name, title, reversible = false) {
    return { name: name.trim(), ...workHints(title), reversible };
  }

  function explicitCharacter(value) {
    const subject = cleanSearchSubject(value);
    const titled = subject.match(/《([^《》]+)》(?:\s*\(([^()]+)\))?/u);
    if (titled) {
      const name = subject.replace(titled[0], '').trim().replace(/^(?:中的|里的|的)?(?:角色)?\s*/u, '').trim();
      if (name) return workPair(name, titled[1] + (titled[2] ? '(' + titled[2] + ')' : ''));
    }
    const pair = subject.match(/^(.+?)(?:中的角色|里的角色|的角色|中的|里的)\s*(.+)$/u);
    if (pair) return workPair(pair[2], pair[1]);
    const from = subject.match(/^(.+?)\s+from\s+(.+)$/iu);
    if (from) return workPair(from[1], from[2]);
    const quoted = subject.match(/["“「]([^"”」]+)["”」]/u);
    if (quoted && subject !== quoted[0]) return workPair(quoted[1], subject.replace(quoted[0], ''));
    const prefix = subject.match(/^(.+?)\s*\(([^()]+)\)\s+(.+)$/u);
    if (prefix) return workPair(prefix[3], prefix[1] + '(' + prefix[2] + ')');
    const bracket = subject.match(/^(.+?)\s*\(([^()]+(?:\([^()]+\))?)\)$/u);
    return bracket ? workPair(bracket[1], bracket[2], true) : null;
  }

  function standaloneWork(subject) {
    const match = subject.match(/^《([^《》]+)》(?:\s*\(([^()]+)\))?$/u);
    return match && (match[1].trim() + (match[2] ? '(' + match[2] + ')' : ''));
  }

  const sceneTranslations = [
    ['樱花', 'sakura cherry blossom'], ['桃花', 'peach blossom'], ['向日葵', 'sunflower'], ['玫瑰', 'rose'], ['花海', 'flower field'], ['花', 'flower'],
    ['雪山', 'snow mountain'], ['富士山', 'mount fuji'], ['山脉', 'mountain'], ['森林', 'forest'], ['竹林', 'bamboo forest'],
    ['大海', 'ocean sea'], ['海边', 'coast beach'], ['海浪', 'ocean wave'], ['海', 'ocean'],
    ['日落', 'sunset'], ['夕阳', 'sunset'], ['晚霞', 'sunset sky'], ['日出', 'sunrise'], ['云海', 'sea of clouds'], ['云', 'clouds'],
    ['星空', 'starry night sky'], ['银河', 'milky way galaxy'], ['星云', 'nebula'], ['极光', 'aurora'], ['月亮', 'moon'], ['宇宙', 'space galaxy'], ['太空', 'outer space'],
    ['雨夜', 'rainy night'], ['下雨', 'rain'], ['下雪', 'snow'], ['雪景', 'winter snow'], ['冬天', 'winter'], ['秋天', 'autumn'], ['枫叶', 'autumn maple'], ['夏天', 'summer'], ['春天', 'spring'],
    ['东京', 'tokyo'], ['京都', 'kyoto'], ['上海', 'shanghai'], ['香港', 'hong kong'], ['纽约', 'new york'], ['巴黎', 'paris'],
    ['城市', 'cityscape'], ['夜景', 'night city'], ['街道', 'street'], ['建筑', 'architecture'], ['城堡', 'castle'], ['桥梁', 'bridge'],
    ['风景', 'landscape scenery'], ['自然', 'nature'], ['沙漠', 'desert'], ['瀑布', 'waterfall'], ['湖泊', 'lake']
  ];
  const sceneTerms = new Set(sceneTranslations.map(([term]) => term));
  const genreTerm = '(?:' + Object.values(genres).map(pattern => pattern.source).join('|') + ')';
  const genreToken = new RegExp('^' + genreTerm + '$', 'u');
  function entirelyThematic(text) {
    if (!text) return false;
    const starts = new Set([0]);
    const season = text.match(/^[春夏秋冬][日季天] ?/u);
    if (season && season[0].length < text.length) starts.add(season[0].length);
    // Keep every valid boundary, since a short scene word can begin a longer one.
    for (const start of starts) {
      for (let end = start + 1; end <= text.length; end++) {
        if (/\w/u.test(text[end - 1]) && end < text.length && /\w/u.test(text[end])) continue;
        const token = text.slice(start, end);
        if (!sceneTerms.has(token) && !genreToken.test(token)) continue;
        if (end === text.length) return true;
        starts.add(text[end] === ' ' ? end + 1 : end);
      }
    }
    return false;
  }
  function genericSubject(value, genre) {
    const text = normalize(value);
    if (genre !== 'anime') return Object.values(genres).some(pattern => pattern.test(text));
    return entirelyThematic(text);
  }

  function characterQuery(value, genre = 'all') {
    const subject = cleanSearchSubject(value);
    if (standaloneWork(subject)) return null;
    const pair = explicitCharacter(subject);
    if (pair) {
      const known = catalog.identify(pair.name);
      if (pair.labels.length === 1 && known?.names?.some(n => normalize(n) === normalize(pair.name)) &&
          known.works.some(w => normalize(w) === normalize(pair.series))) return { ...known, pending: false };
      return pair;
    }
    const known = catalog.identify(subject);
    for (const { series, names, pattern } of workMatchers) {
      const match = subject.match(pattern);
      if (!match) continue;
      const i = match.index;
      const name = (subject.slice(0, i) + ' ' + subject.slice(i + match[0].length)).trim()
        .replace(/^(?:的\s*角色|角色|的)\s*|(?:的|角色)$/gu, '').trim();
      if (!name) break;
      if (known?.names?.some(n => normalize(n) === normalize(name)) && known.works.includes(series) && !known.pending) return known;
      return { name, series: match[0], aliases: [...new Set([match[0], series, ...names])] };
    }
    if (known?.names?.some(n => normalize(n) === normalize(subject)) || known?.pending) return known;
    const words = subject.split(/\s+/u);
    if (genre === 'anime' && words.length === 2 && !genericSubject(subject) && !genericSubject(subject, genre) &&
        words.every(part => /^[\p{Script=Han}]{1,16}$/u.test(part))) return workPair(words[0], words[1], true);
    if (/(?:动漫|動畫|アニメ|游戏|遊戲)?角色|キャラクター|\b(?:anime|game) character\b/iu.test(subject) &&
        !/^(?:动漫|動畫|游戏|遊戲)?角色$|^(?:anime|game) character$/iu.test(subject)) return { pending: true };
    return null;
  }

  function discoverIdentity(value, genre) {
    const subject = cleanSearchSubject(value);
    return Boolean(characterQuery(subject, genre) || standaloneWork(subject) ||
      !genericSubject(subject, genre) && (/[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]/u.test(subject) ||
        genre === 'anime' && (/^(?:[A-Z][\p{L}'-]*)(?:\s+[A-Z][\p{L}'-]*){0,5}$/u.test(subject) ||
          /^[A-Za-z][\p{L}'-]*(?:\s+[\p{L}'-]+){2,5}$/u.test(subject))));
  }

  function verifiedCharacter(item, intent) {
    if (item.purity !== 'sfw' || !Array.isArray(item.tags)) return false;
    if (item.source === 'wallhaven') {
      const work = intent.dynamic && intent.safebooru?.[1];
      return Boolean(intent.wallhavenTag && item.tags.includes('wallhaven:id:' + intent.wallhavenTag.id) &&
        (!work || item.tags.some(tag => normalize(tag) === normalize(work))));
    }
    const tokens = ['safebooru', 'konachan'].includes(item.source) && intent[item.source];
    return Boolean(tokens && tokens.every(token => item.tags.includes(token)));
  }

  function matchesCharacter(item, intent, customName = '') {
    if (intent.pending && intent.status !== 'work_fallback') return false;
    if (intent.id) return verifiedCharacter(item, intent);
    if (intent.series) {
      if (item.source !== 'safebooru' || item.purity !== 'sfw' || !Array.isArray(item.tags)) return false;
      const works = intent.aliases.map(normalize);
      return item.tags.some(tag => works.includes(normalize(tag))) && item.tags.some(tag => {
        const [name, work] = tag.split('_(');
        return normalize(name) === intent.name && (!work || works.includes(normalize(work)));
      });
    }
    const labels = normalize([customName, item.title, ...(item.tags || []), ...(item.tagsCn || [])].join(' '));
    return (intent.names || [intent.name]).some(name => hasName(labels, name));
  }

  const genreIds = Object.freeze(['all', 'people', 'landscape', 'animals', 'architecture', 'space', 'abstract']);
  const normalizeGenre = genre => genre === 'characters' ? 'people' : genre;
  const isNonPeopleGenre = genre => Object.hasOwn(genres, genre);
  const characterLabel = /\b(characters?|protagonists?|waifu|hatsune miku|miku hatsune|sunraku)\b|角色|主人公|キャラクター|初音(?:未来|未來|ミク)/u;

  function classify(item, tags, fields) {
    const themeText = fields.join(' ');
    const scores = new Map();
    const declared = new Set(item.genres || []);
    // Older Wallhaven snapshots may declare the requested genre without any item evidence.
    const animeListing = item.source === 'wallhaven' && (declared.has('anime') || tags.includes('anime'));
    for (const [genre, pattern] of Object.entries(genres)) {
      if (!animeListing && declared.has(genre)) scores.set(genre, 3);
      else if (tags.some(tag => pattern.test(tag))) scores.set(genre, 2);
      else if (pattern.test(themeText)) scores.set(genre, 1);
    }
    const curatedAnime = item.source === 'anime' || item.source === 'nekos' || declared.has('anime');
    const medium = normalize(item.medium);
    const photoContext = photoSources.has(item.source) || photoSubject.test(themeText);
    const photo = photoContext || photoSubject.test(medium);
    // These describe physical subjects or photographic techniques.
    const artText = themeText.replace(/\b(?:light painting|3d glasses)\b/g, '');
    const drawn = drawnSubject.test(artText) || drawnSubject.test(medium) || normalize(item.author) === 'wlop';
    const rendered = renderSubject.test(artText) || renderSubject.test(medium);
    // A standalone style tag carries more weight than an anime mention in a title.
    // A photograph of a convention or cosplay can legitimately have both.
    const styleTag = tags.some(tag => tag === 'anime' || tag === 'manga');
    const taggedStyle = styleTag && !(photo && animeSubject.test(normalize(item.title)));
    const explicitAnime = animeMedium.test(themeText) || animeSubject.test(medium) ||
      ((curatedAnime || taggedStyle) && !photoContext);
    const series = !photo && seriesNames.some(names => names.some(alias => hasName(themeText, normalize(alias))));
    const animalCostume = animalPerson.test(themeText);
    const animeFigure = animePeople.test(themeText);
    const illustrated = item.source === 'nekos' || drawn || explicitAnime || (!photo && (animeSubject.test(themeText) || animalCostume || animeFigure)) || series;
    if (illustrated) scores.set('anime', curatedAnime ? 3 : 2);

    // Look for the portrait subject in the same field, before descriptions of companions.
    const animalSubjectPhrase = (phrase, description) => {
      const [subject] = description.split(/\b(?:and|with|beside|near|holding|carrying|riding|petting|feeding|in|on|under|by|behind|of|at)\b/, 1);
      return genres.animals.test(subject) ? description : phrase;
    };
    const figureText = fields.map(field => field
      .replace(/\bportrait of (.+)/g, animalSubjectPhrase)
      .replace(/\b(\w+) (?:portrait|character)\b/g, animalSubjectPhrase)
    ).join(' ').replace(/\b(?:no|without) (?:people|characters?|humans?)\b/g, '');
    const characterRole = illustrated && /\b(?:horse(?:back)? riding|horseback riders?|pirates?|witch(?:es)?)\b/.test(
      figureText.replace(/\b(?:witch|pirate)(?: s)? (?:hats?|costumes?)\b/g, ''));
    const characterPose = illustrated && (
      (/\blooking at viewer\b/.test(figureText) && /\b(?:hair between eyes|twintails|princess)\b/.test(figureText)) ||
      (/\b(?:dress|skirt|school uniform)\b/.test(figureText) && /\b(?:long hair|hair between eyes|eyes|twintails)\b/.test(figureText))
    );
    if (declared.has('people') || declared.has('characters') || item.source === 'nekos') scores.set('people', 3);
    else if (animalCostume || animeFigure || characterRole || characterPose || characterLabel.test(figureText) || realPerson.test(figureText) || humanSubject.test(figureText) ||
        /\bcosplay\b/u.test(themeText)) scores.set('people', 2);

    if (illustrated && /\b(?:negative|liminal) space\b/.test(themeText) && !genres.space.test(themeText.replace(/\b(?:negative|liminal) space\b/g, ''))) {
      scores.delete('space');
    }
    if (illustrated && scores.has('people')) {
      for (const genre of Object.keys(genres)) scores.delete(genre);
    } else if (animalCostume) scores.delete('animals');

    let style = 'unknown';
    if (illustrated) style = 'illustration';
    else if (rendered) style = 'render';
    else if (photo) style = 'photo';
    return { genres: scores, style, abstractEvidence: genres.abstract.test(themeText) };
  }

  function index(item) {
    if (cache.has(item)) return cache.get(item);
    const tags = [...(item.tags || []), ...(item.tagsCn || [])];
    const words = new Map();
    const add = (label, weight) => {
      const word = normalize(label);
      if (!word || word.length > 36 || /^\p{N}+$/u.test(word) || stopWords.has(word)) return;
      if (word.length < 2 && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(word)) return;
      const existing = words.get(word);
      if (!existing || existing.weight < weight) words.set(word, { label: String(label).trim(), weight });
    };
    for (const tag of tags) add(tag, 4);
    const generatedTitle = item.source === 'wallhaven' && normalize(item.title) ===
      normalize(`wallhaven ${String(item.id).split(':').at(-1)}`);
    if (!generatedTitle) {
      add(item.title, 3);
      for (const part of segmenter.segment(item.title || '')) if (part.isWordLike) add(part.segment, 2);
    }
    if (normalize(item.author) !== `${item.source} community`) add(item.author, 1);
    const filename = typeof item.localPath === 'string' ? item.localPath.split(/[\\/]/).pop() : '';
    const subjectTags = tags.map(subjectText).filter(Boolean);
    const fields = [generatedTitle ? '' : subjectText(item.title), subjectText(filename), ...subjectTags,
      item.source === 'local' ? '' : subjectText(item.description)].filter(Boolean);
    const entry = { text: normalize([item.title, item.author, item.description, item.source, item.sourceLabel, ...tags].join(' ')),
      words, ...classify(item, subjectTags, fields), date: String(item.date || '').replace(/\D/g, '') };
    cache.set(item, entry);
    return entry;
  }

  function indexWithName(item, name) {
    const base = index(item);
    if (!name) return base;
    const cached = nameCache.get(item);
    if (cached?.name === name) return cached.entry;
    const words = new Map(base.words);
    const fullName = normalize(name);
    words.set(fullName, { label: name, weight: 6 });
    for (const part of segmenter.segment(name)) {
      if (!part.isWordLike) continue;
      const word = normalize(part.segment);
      if (word !== fullName) words.set(word, { label: part.segment, weight: 5 });
    }
    const entry = { ...base, text: base.text + ' ' + fullName, words };
    nameCache.set(item, { name, entry });
    return entry;
  }

  function suggest(items, value, recent = [], limit = 6, customName = () => '') {
    const query = normalize(value);
    if (!query) return recent.slice(0, limit);
    const tail = value.match(/[\p{L}\p{M}\p{N}]+$/u)?.[0] || '';
    const prefix = value.slice(0, value.length - tail.length).trimStart();
    const before = terms(prefix);
    const fragment = normalize(tail);
    const phrasePrefix = fragment ? query : query + ' ';
    const scores = new Map();
    const add = (key, result, rank, weight) => {
      const score = scores.get(key);
      if (!score) scores.set(key, { result, rank, weight, count: 1 });
      else {
        score.count++;
        if (rank < score.rank || (rank === score.rank && weight > score.weight)) {
          Object.assign(score, { result, rank, weight });
        }
      }
    };
    for (const label of recent) {
      const word = normalize(label);
      if (word !== query && word.startsWith(phrasePrefix)) add(word, label, 0, 5);
    }
    for (const item of items) {
      const entry = indexWithName(item, customName(item));
      if (!matches(entry, before)) continue;
      for (const [word, candidate] of entry.words) {
        if (word === query || before.includes(word)) continue;
        if (word.startsWith(phrasePrefix)) add(word, candidate.label, 0, candidate.weight);
        else if (before.length && word.startsWith(fragment)) add(before.join(' ') + ' ' + word,
          prefix + candidate.label, 0, candidate.weight);
        else if (fragment && word.includes(fragment)) add((before.length ? before.join(' ') + ' ' : '') + word,
          prefix + candidate.label, 1, candidate.weight);
      }
    }
    return [...scores.values()].sort((left, right) => left.rank - right.rank || right.weight - left.weight ||
      right.count - left.count ||
      left.result.localeCompare(right.result)).slice(0, limit).map(entry => entry.result);
  }

  const matchesGenre = (item, genre) => genre === 'all' || index(item).genres.has(normalizeGenre(genre));
  function compareGenre(left, right, genre, newestFirst) {
    genre = normalizeGenre(genre);
    const leftEntry = index(left);
    const rightEntry = index(right);
    const priority = (rightEntry.genres.get(genre) || 0) - (leftEntry.genres.get(genre) || 0);
    return priority || (newestFirst ? rightEntry.date.localeCompare(leftEntry.date) : 0);
  }
  function matchesAnimeStyle(item, animeOnly, genre = 'all', saved = false) {
    if (typeof animeOnly !== 'boolean') return true;
    const { style, genres, abstractEvidence } = index(item);
    if (animeOnly) return style === 'illustration';
    if (genre === 'abstract' && !abstractEvidence) return false;
    if (style === 'photo') return true;
    if (style !== 'unknown') return false;
    if (genre === 'all' && (item.source === 'local' || saved)) return true;
    return (genre === 'all' || genre === 'abstract') && abstractEvidence && !genres.has('people');
  }
  const compareDate = (left, right) => index(right).date.localeCompare(index(left).date);
  const comparePopularity = (left, right) => (right.stats?.favorites ?? -1) - (left.stats?.favorites ?? -1) ||
    (right.stats?.views ?? -1) - (left.stats?.views ?? -1);
  function selectedBuckets(value) {
    const values = Array.isArray(value) ? value : [value];
    return values.includes('any') ? [] : values.filter(Boolean);
  }
  function matchesBucket(value, bucket) {
    const values = selectedBuckets(value);
    return !values.length || values.includes(bucket);
  }
  const resolutionFloors = { sd: 0, hd: 720, fhd: 1080, qhd: 1440, uhd: 2160 };
  function resolutionTier(item) {
    if (item.sizeFromThumb || !Number.isFinite(item.width) || !Number.isFinite(item.height)) return 'unknown';
    const edge = Math.min(item.width, item.height);
    if (edge <= 0) return 'unknown';
    if (edge >= resolutionFloors.uhd) return 'uhd';
    if (edge >= resolutionFloors.qhd) return 'qhd';
    if (edge >= resolutionFloors.fhd) return 'fhd';
    if (edge >= resolutionFloors.hd) return 'hd';
    return 'sd';
  }

  return { sceneTranslations, matchesTone, cleanSearchSubject, explicitCharacter, standaloneWork, workHints, discoverIdentity, favoriteNameMatches, favoriteMatches, selectedBuckets, matchesBucket, resolutionFloors, resolutionTier, genreIds, normalizeGenre, isNonPeopleGenre, normalize, terms, matches, characterQuery, matchesCharacter, index, indexWithName, suggest, matchesGenre, matchesAnimeStyle, compareGenre, compareDate, comparePopularity };
})();

if (typeof module === 'object') module.exports = wallpaperSearch;
